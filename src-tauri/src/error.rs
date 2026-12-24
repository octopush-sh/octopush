use serde::Serialize;
use thiserror::Error;

/// How a provider call failed, coarse enough to drive a retry decision.
///
/// The split that matters is [`ProviderErrorKind::is_transient`]: a rate limit,
/// an overloaded model, a 5xx, or a connection that couldn't be opened are
/// momentary — the work isn't wrong, the substrate was briefly unavailable, so
/// the right response is to wait and try the SAME call again. Everything else
/// is not retried: auth and bad requests are standing faults, and a request
/// that went out but got no answer (`providers::request_error`) may still be
/// running at the provider.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ProviderErrorKind {
    /// HTTP 429 — the org's tokens/requests-per-minute budget is exhausted.
    RateLimit,
    /// HTTP 529 — the model is temporarily overloaded upstream.
    Overloaded,
    /// HTTP 5xx (other than 529) — a transient server-side fault.
    ServerError,
    /// The connection couldn't be opened (refused, DNS failure, connect
    /// timeout), so the request never reached the provider; or it dropped
    /// after a 200 while the answer's body was arriving
    /// (`providers::body_error`).
    Network,
    /// HTTP 401/403 — missing or invalid credentials.
    Auth,
    /// HTTP 400/404/422 — a malformed or unacceptable request.
    BadRequest,
    /// A 429 for a spend or usage limit the account set (no `retry-after`,
    /// a body that names the limit, `providers::classify_status`). Waiting
    /// a minute doesn't lift it, so it is not retried.
    SpendCap,
    /// Any other non-success status, and a transient status the provider
    /// marked `x-should-retry: false`.
    Other,
}

impl ProviderErrorKind {
    /// True when waiting and re-issuing the identical request can plausibly
    /// succeed. Drives both in-loop auto-retry and the "Resume" recovery path.
    pub fn is_transient(self) -> bool {
        matches!(
            self,
            Self::RateLimit | Self::Overloaded | Self::ServerError | Self::Network
        )
    }

    /// Classify an HTTP status code into a coarse provider-error kind.
    pub fn from_http_status(status: u16) -> Self {
        match status {
            429 => Self::RateLimit,
            529 => Self::Overloaded,
            500..=599 => Self::ServerError,
            401 | 403 => Self::Auth,
            400 | 404 | 422 => Self::BadRequest,
            _ => Self::Other,
        }
    }

    /// A short, human phrase for journal narration ("rate limit reached — …").
    pub fn label(self) -> &'static str {
        match self {
            Self::RateLimit => "rate limit reached",
            Self::Overloaded => "model overloaded",
            Self::ServerError => "provider server error",
            Self::Network => "network error",
            Self::Auth => "authentication failed",
            Self::BadRequest => "request rejected",
            Self::SpendCap => "spend limit reached",
            Self::Other => "provider error",
        }
    }

    /// The stored form: the `error_kind` column of a Talk error row, read
    /// by the error card (`other` for an error that isn't a provider's).
    pub fn as_str(self) -> &'static str {
        match self {
            Self::RateLimit => "rate_limit",
            Self::Overloaded => "overloaded",
            Self::ServerError => "server_error",
            Self::Network => "network",
            Self::Auth => "auth",
            Self::BadRequest => "bad_request",
            Self::SpendCap => "spend_cap",
            Self::Other => "other",
        }
    }
}

/// Application-wide error type. Implements `Serialize` so Tauri commands
/// can return it directly to the JS side as a string (or structured object
/// for variants the frontend needs to pattern-match).
#[derive(Error, Debug)]
pub enum AppError {
    #[error("pty error: {0}")]
    Pty(String),

    #[error("session not found: {0}")]
    SessionNotFound(String),

    #[error("db error: {0}")]
    Db(#[from] rusqlite::Error),

    #[error("io error: {0}")]
    Io(#[from] std::io::Error),

    #[error("serde error: {0}")]
    Serde(#[from] serde_json::Error),

    #[error("other: {0}")]
    Other(String),

    /// A provider (LLM) call failed with a classified cause. The `message`
    /// preserves the full provider response (status + body) so the existing
    /// string-based UI and journals keep working; `kind`/`retry_after` let the
    /// retry layer decide whether — and how long — to wait before re-issuing.
    #[error("{message}")]
    Provider {
        kind: ProviderErrorKind,
        /// Server-advised wait (seconds) parsed from a `retry-after` header.
        retry_after: Option<u64>,
        message: String,
    },

    /// Returned when a git clone fails with HTTP 401/403.
    /// The frontend detects `kind == "AuthRequired"` to show the credential panel.
    #[error("Authentication required for {host}")]
    AuthRequired { host: String },

    /// Returned when an SSH clone fails because no key is available in the agent.
    /// The frontend detects `kind == "SshKeyMissing"` to show the SSH help panel.
    #[error("SSH key not found in agent for {host}")]
    SshKeyMissing { host: String },

    /// Returned when a gated action exceeds the current plan's quota (e.g. the
    /// monthly Direct-run cap). The frontend detects `kind == "UpgradeRequired"`
    /// to show an upgrade sheet. Inert in P0 (Free grants everything).
    #[error("upgrade required: {feature} ({used}/{limit})")]
    UpgradeRequired {
        feature: String,
        used: u32,
        limit: u32,
    },

    /// The secret guard (#730) found possible credentials in what a commit,
    /// push or pull request would send, or couldn't scan all of it
    /// (`partial`). The frontend detects `kind == "SecretsFound"` to show the
    /// confirm dialog, and echoes `fingerprint` back to override exactly what
    /// it showed. Findings carry the file, line and kind only — never any
    /// part of the value; `findings` is capped, `total` is not.
    #[error("possible secret: {}", crate::secret_scan::refusal_summary(.findings, *.total, *.partial))]
    SecretsFound {
        findings: Vec<crate::secret_scan::SecretFinding>,
        total: usize,
        partial: bool,
        fingerprint: String,
    },

    /// An MCP server failed Settings' Test or Reconnect, classified
    /// (`mcp::classify_failure`). The frontend detects `kind == "McpFailure"`
    /// to show the summary and hint, with the redacted output behind Details.
    #[error("{0}")]
    McpFailure(crate::mcp::McpFailure),

    /// Returned when a backend budget gate blocks a spend (Phase 3 enforcement).
    /// The frontend detects `kind == "BudgetExceeded"` to surface the budget UI /
    /// override affordance. `scope` is a human string like "workspace daily".
    #[error("budget exceeded: {scope} — spent {} of {}", usd(.spent), usd(.limit))]
    BudgetExceeded {
        scope: String,
        spent: f64,
        limit: f64,
    },
}

/// [`crate::token_engine::format_usd`] for a field borrowed by `#[error]`.
fn usd(n: &f64) -> String {
    crate::token_engine::format_usd(*n)
}

impl From<anyhow::Error> for AppError {
    fn from(e: anyhow::Error) -> Self {
        AppError::Other(e.to_string())
    }
}

impl AppError {
    /// When this is a *transient* provider failure, return its kind and any
    /// server-advised retry delay; otherwise `None`. The retry layer uses this
    /// to distinguish "wait and try again" from "give up and surface it".
    pub fn transient_retry(&self) -> Option<(ProviderErrorKind, Option<u64>)> {
        match self {
            AppError::Provider {
                kind,
                retry_after,
                ..
            } if kind.is_transient() => Some((*kind, *retry_after)),
            _ => None,
        }
    }

    /// The kind a Talk error row keeps: a provider error's own, `Other` for
    /// anything else.
    pub fn provider_kind(&self) -> ProviderErrorKind {
        match self {
            AppError::Provider { kind, .. } => *kind,
            _ => ProviderErrorKind::Other,
        }
    }
}

/// Serialise `AppError` in a way the frontend can pattern-match.
///
/// Most variants produce a plain string (backwards-compatible).
/// `AuthRequired` produces `{"kind":"AuthRequired","host":"<host>"}`.
impl Serialize for AppError {
    fn serialize<S: serde::Serializer>(&self, ser: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeMap;
        match self {
            AppError::AuthRequired { host } => {
                let mut map = ser.serialize_map(Some(2))?;
                map.serialize_entry("kind", "AuthRequired")?;
                map.serialize_entry("host", host)?;
                map.end()
            }
            AppError::SshKeyMissing { host } => {
                let mut map = ser.serialize_map(Some(2))?;
                map.serialize_entry("kind", "SshKeyMissing")?;
                map.serialize_entry("host", host)?;
                map.end()
            }
            AppError::UpgradeRequired { feature, used, limit } => {
                let mut map = ser.serialize_map(Some(4))?;
                map.serialize_entry("kind", "UpgradeRequired")?;
                map.serialize_entry("feature", feature)?;
                map.serialize_entry("used", used)?;
                map.serialize_entry("limit", limit)?;
                map.end()
            }
            AppError::BudgetExceeded { scope, spent, limit } => {
                let mut map = ser.serialize_map(Some(4))?;
                map.serialize_entry("kind", "BudgetExceeded")?;
                map.serialize_entry("scope", scope)?;
                map.serialize_entry("spent", spent)?;
                map.serialize_entry("limit", limit)?;
                map.end()
            }
            AppError::SecretsFound { findings, total, partial, fingerprint } => {
                let mut map = ser.serialize_map(Some(6))?;
                map.serialize_entry("kind", "SecretsFound")?;
                map.serialize_entry("message", &self.to_string())?;
                map.serialize_entry("findings", findings)?;
                map.serialize_entry("total", total)?;
                map.serialize_entry("partial", partial)?;
                map.serialize_entry("fingerprint", fingerprint)?;
                map.end()
            }
            AppError::McpFailure(f) => {
                let mut map = ser.serialize_map(Some(5))?;
                map.serialize_entry("kind", "McpFailure")?;
                map.serialize_entry("message", &f.summary)?;
                map.serialize_entry("summary", &f.summary)?;
                map.serialize_entry("hint", &f.hint)?;
                map.serialize_entry("detail", &f.detail)?;
                map.end()
            }
            other => ser.serialize_str(&other.to_string()),
        }
    }
}

pub type AppResult<T> = Result<T, AppError>;

/// The most a failed command's output keeps inside an error.
pub const KEPT_OUTPUT_MAX_CHARS: usize = 4_000;

/// What a failed command printed, for an error the person reads whole
/// (#1898): trimmed, its line breaks kept. Past [`KEPT_OUTPUT_MAX_CHARS`] it
/// keeps the end, where the cause usually is, and says how much it left out.
pub fn kept_output(text: &str) -> String {
    let text = text.trim();
    let len = text.chars().count();
    if len <= KEPT_OUTPUT_MAX_CHARS {
        return text.to_string();
    }
    let left_out = len - KEPT_OUTPUT_MAX_CHARS;
    let end: String = text.chars().skip(left_out).collect();
    format!("(the first {left_out} characters are left out)\n…{end}")
}

#[cfg(test)]
mod tests {
    #[test]
    fn kept_output_is_whole_and_says_what_it_leaves_out() {
        use super::{kept_output, KEPT_OUTPUT_MAX_CHARS};
        // Longer than the 300 characters `gh` errors were cut to.
        let whole = format!("first line\n{}\nlast line", "é".repeat(1_000));
        assert_eq!(kept_output(&format!("\n{whole}  \n")), whole);
        assert_eq!(kept_output("  \n"), "");
        let kept = kept_output(&format!("{}the cause", "é".repeat(KEPT_OUTPUT_MAX_CHARS)));
        assert!(kept.starts_with("(the first 9 characters are left out)\n…é"), "{}", &kept[..60]);
        assert!(kept.ends_with("the cause"));
    }

    use super::*;

    #[test]
    fn auth_required_serializes_correctly() {
        let err = AppError::AuthRequired {
            host: "github.com".to_string(),
        };
        let json = serde_json::to_string(&err).unwrap();
        let val: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(val["kind"], "AuthRequired");
        assert_eq!(val["host"], "github.com");
    }

    #[test]
    fn ssh_key_missing_serializes_correctly() {
        let err = AppError::SshKeyMissing { host: "github.com".into() };
        let json = serde_json::to_string(&err).unwrap();
        let val: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(val["kind"], "SshKeyMissing");
        assert_eq!(val["host"], "github.com");
    }

    #[test]
    fn upgrade_required_serializes_as_structured_object() {
        let err = AppError::UpgradeRequired {
            feature: "direct.unlimited".into(),
            used: 25,
            limit: 25,
        };
        let val: serde_json::Value =
            serde_json::from_str(&serde_json::to_string(&err).unwrap()).unwrap();
        assert_eq!(val["kind"], "UpgradeRequired");
        assert_eq!(val["feature"], "direct.unlimited");
        assert_eq!(val["used"], 25);
        assert_eq!(val["limit"], 25);
    }

    #[test]
    fn mcp_failure_serializes_as_structured_object() {
        let err = AppError::McpFailure(crate::mcp::classify_failure("MCP server closed the connection"));
        let val: serde_json::Value = serde_json::from_str(&serde_json::to_string(&err).unwrap()).unwrap();
        assert_eq!(val["kind"], "McpFailure");
        assert_eq!(val["summary"], "The server exited before it answered.");
        assert_eq!(val["message"], val["summary"]);
        assert_eq!(val["hint"], "Run its command in Terminal to see why.");
        assert_eq!(val["detail"], "MCP server closed the connection");
        assert_eq!(err.to_string(), "The server exited before it answered.");
    }

    #[test]
    fn budget_exceeded_message_groups_dollars() {
        let err = AppError::BudgetExceeded { scope: "workspace daily".into(), spent: 1234.5, limit: 1000.0 };
        assert_eq!(err.to_string(), "budget exceeded: workspace daily — spent $1,234.50 of $1,000.00");
    }

    #[test]
    fn format_usd_groups_thousands_like_the_frontend() {
        use crate::token_engine::format_usd;
        assert_eq!(format_usd(0.0), "$0.00");
        assert_eq!(format_usd(0.004), "$0.00");
        assert_eq!(format_usd(1.275), format!("${:.2}", 1.275));
        assert_eq!(format_usd(999.999), "$1,000.00");
        assert_eq!(format_usd(12345.6), "$12,345.60");
        assert_eq!(format_usd(1234567.0), "$1,234,567.00");
        assert_eq!(format_usd(-3.0), "-$3.00");
        assert_eq!(format_usd(-0.001), "$0.00");
    }

    #[test]
    fn other_error_serializes_as_string() {
        let err = AppError::Other("something went wrong".to_string());
        let json = serde_json::to_string(&err).unwrap();
        // Should be a JSON string, not an object
        assert!(json.starts_with('"'));
        assert!(json.contains("something went wrong"));
    }

    #[test]
    fn classifies_http_statuses() {
        use ProviderErrorKind::*;
        assert_eq!(ProviderErrorKind::from_http_status(429), RateLimit);
        assert_eq!(ProviderErrorKind::from_http_status(529), Overloaded);
        assert_eq!(ProviderErrorKind::from_http_status(500), ServerError);
        assert_eq!(ProviderErrorKind::from_http_status(503), ServerError);
        assert_eq!(ProviderErrorKind::from_http_status(401), Auth);
        assert_eq!(ProviderErrorKind::from_http_status(400), BadRequest);
        assert_eq!(ProviderErrorKind::from_http_status(418), Other);
    }

    #[test]
    fn only_transient_kinds_are_retryable() {
        use ProviderErrorKind::*;
        for k in [RateLimit, Overloaded, ServerError, Network] {
            assert!(k.is_transient(), "{k:?} should be transient");
        }
        for k in [Auth, BadRequest, SpendCap, Other] {
            assert!(!k.is_transient(), "{k:?} should not be transient");
        }
    }

    #[test]
    fn stored_kind_matches_its_serialized_name() {
        use ProviderErrorKind::*;
        for k in [RateLimit, Overloaded, ServerError, Network, Auth, BadRequest, SpendCap, Other] {
            assert_eq!(serde_json::to_value(k).unwrap(), k.as_str(), "{k:?}");
        }
        assert_eq!(AppError::Other("x".into()).provider_kind(), Other);
    }

    #[test]
    fn transient_retry_extracts_kind_and_delay() {
        let rate = AppError::Provider {
            kind: ProviderErrorKind::RateLimit,
            retry_after: Some(12),
            message: "Anthropic API error 429: too many requests".into(),
        };
        assert_eq!(
            rate.transient_retry(),
            Some((ProviderErrorKind::RateLimit, Some(12)))
        );

        let auth = AppError::Provider {
            kind: ProviderErrorKind::Auth,
            retry_after: None,
            message: "401".into(),
        };
        assert_eq!(auth.transient_retry(), None);
        assert_eq!(AppError::Other("x".into()).transient_retry(), None);
    }

    #[test]
    fn provider_error_serializes_as_its_message() {
        // The DB persists stage errors as strings; the Provider variant must
        // serialize to its human message (not a struct) for that path + the UI.
        let err = AppError::Provider {
            kind: ProviderErrorKind::RateLimit,
            retry_after: Some(5),
            message: "Anthropic API error 429 Too Many Requests: …".into(),
        };
        let json = serde_json::to_string(&err).unwrap();
        assert!(json.starts_with('"'));
        assert!(json.contains("429"));
    }
}
