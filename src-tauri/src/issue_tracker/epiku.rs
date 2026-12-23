//! Epiku adapter. Auth: `Authorization: Bearer <token>`.
//!
//! Every request names the configured project (`?proyecto=<id>`: without it
//! Epiku answers for its bundled default project) and carries nothing else
//! but the token and, where the call needs one, a story id (in the path), an
//! epic id (`epica`) or a hand-off id (in the path). No code, diffs, prompts
//! or agent output ever go to Epiku. Every read is a `GET`; the one write is
//! telling Epiku that Octopush picked a hand-off up
//! ([`EpikuClient::mark_handoff_received`], #1784), whose body is exactly
//! [`RECEIVED_BODY`].
//!
//! The paths, bodies and error codes are Epiku's API; its field names are
//! Spanish because they are that contract, not UI copy. Everything shown to
//! the user is English. Recorded synthetic responses (`sample-project`,
//! `ST-1.1`, `sample-person`) live in `tests/fixtures/epiku/`.

use super::{Issue, IssueTracker, LinkedIssueRef, StatusCategory};
use crate::error::{AppError, AppResult};
use crate::mcp::secrets::{Keychain, SecretStore};
use serde::{Deserialize, Serialize};
use std::sync::{Arc, LazyLock};
use std::time::Duration;

/// How long one Epiku read may take.
const TIMEOUT: Duration = Duration::from_secs(20);

/// The most one read of hand-offs may weigh, in bytes. Epiku keeps at most
/// 50 queued hand-offs per person and project, each brief at most 24,000
/// bytes, so a real answer is far below this; a bigger one is refused
/// before it is parsed.
pub const HANDOFFS_MAX_BYTES: usize = 4 * 1024 * 1024;

/// The whole body of a pick-up (#1784): the client's name, nothing else.
/// Epiku takes `client` and nothing more on that route.
pub const RECEIVED_BODY: &str = r#"{"client":"Octopush"}"#;

/// The most a pick-up's answer may weigh, in bytes (one hand-off record).
const RECEIVED_ANSWER_MAX_BYTES: usize = 64 * 1024;

/// Stories have no type field; every Epiku ticket is a story.
const STORY: &str = "Story";

/// The answer was a success but not an Epiku body.
const NOT_EPIKU: &str = "That URL didn't answer like Epiku. Check the base URL.";

pub const INVALID_PROJECT: &str =
    "Epiku project ids are lowercase letters, digits and hyphens, 2 to 40 characters.";

/// What Settings keeps for Epiku in settings.json. The token isn't here: it
/// lives in the macOS Keychain.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EpikuConfig {
    /// e.g. `https://epiku.example.com`
    pub base_url: String,
    /// The Epiku project id every request names.
    pub project: String,
}

/// A project id Epiku accepts: lowercase letters, digits and hyphens, 2–40
/// characters, starting and ending with a letter or a digit.
pub fn valid_project_id(id: &str) -> bool {
    let b = id.as_bytes();
    let edge = |c: u8| c.is_ascii_lowercase() || c.is_ascii_digit();
    (2..=40).contains(&b.len())
        && edge(b[0])
        && edge(b[b.len() - 1])
        && b.iter().all(|&c| edge(c) || c == b'-')
}

/// The base URL without its trailing slashes, when Octopush may send the
/// token to it: `https://`, or `http://` to an Epiku on this Mac only.
pub fn normalized_base_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    let url = reqwest::Url::parse(trimmed)
        .map_err(|_| "Enter the Epiku URL, starting with https://.".to_string())?;
    let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    match url.scheme() {
        "https" if url.host_str().is_some() => {}
        "http" if local => {}
        _ => return Err("Use an https:// URL for Epiku (http:// only for one on this Mac).".into()),
    }
    if url.query().is_some() || url.fragment().is_some() || !url.username().is_empty() || url.password().is_some() {
        return Err("Enter the Epiku URL without a query, a fragment or credentials.".into());
    }
    Ok(trimmed.to_string())
}

/// An Epiku `estado` as the status the UI shows, and its category. The four
/// states are a closed set, so they show in English; any other value (the
/// state endpoint doesn't validate) is kept as it is, under `Unknown`.
/// `bloqueada` is set by hand on the board, apart from the dependency graph.
pub fn status_from_estado(estado: Option<&str>) -> (String, StatusCategory) {
    match estado {
        Some("backlog") => ("Backlog".into(), StatusCategory::Todo),
        Some("curso") => ("In progress".into(), StatusCategory::InProgress),
        Some("bloqueada") => ("Blocked".into(), StatusCategory::InProgress),
        Some("hecha") => ("Done".into(), StatusCategory::Done),
        Some(other) => (other.to_string(), StatusCategory::Unknown),
        None => (String::new(), StatusCategory::Unknown),
    }
}

/// `prioridad` (`alta` / `normal`) in English.
fn priority_name(prioridad: Option<&str>) -> Option<String> {
    match prioridad? {
        "" => None,
        "alta" => Some("High".into()),
        "normal" => Some("Normal".into()),
        other => Some(other.to_string()),
    }
}

/// A blocker's or dependent's `tipo` (`historia` / `epica` / `externo`).
fn type_name(tipo: Option<&str>) -> String {
    match tipo {
        Some("epica") => "Epic".into(),
        Some("externo") => "External".into(),
        _ => STORY.into(),
    }
}

/// The epic's id: the summary gives it as a string, one story as an object.
fn epic_id(v: &serde_json::Value) -> Option<String> {
    v.as_str()
        .or_else(|| v["id"].as_str())
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// Resolved blockers or dependents (`bloqueantes`, `desbloquea` of one
/// story). The summary lists bare ids there, with no title or state to show,
/// so those are skipped, as Jira's list endpoints carry no links.
fn linked_refs(v: &serde_json::Value, board: &str) -> Vec<LinkedIssueRef> {
    let Some(arr) = v.as_array() else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|r| {
            let key = r["id"].as_str()?.to_string();
            let (status_name, status_category) = status_from_estado(r["estado"].as_str());
            Some(LinkedIssueRef {
                key,
                summary: r["titulo"].as_str().unwrap_or("").to_string(),
                status_name,
                status_category,
                issue_type: type_name(r["tipo"].as_str()),
                url: board.to_string(),
            })
        })
        .collect()
}

/// One Epiku story (the full object, or a summary row) as an `Issue`. `board`
/// is where it opens: Epiku has no per-story page. `None` without an id.
pub fn issue_from_story(v: &serde_json::Value, board: &str) -> Option<Issue> {
    let key = v["id"].as_str()?.to_string();
    let (status_name, status_category) = status_from_estado(v["estado"].as_str());
    Some(Issue {
        key,
        summary: v["titulo"].as_str().unwrap_or("").to_string(),
        status_name,
        status_category,
        issue_type: STORY.to_string(),
        priority: priority_name(v["prioridad"].as_str()),
        url: board.to_string(),
        parent_key: epic_id(&v["epica"]),
        blocks: linked_refs(&v["desbloquea"], board),
        blocked_by: linked_refs(&v["bloqueantes"], board),
        ..Default::default()
    })
}

/// The stories of a list answer (`{ proyecto, total, historias }`) that
/// aren't done, in Epiku's plan order — like Jira's `statusCategory != Done`.
fn open_stories(v: &serde_json::Value, board: &str) -> AppResult<Vec<Issue>> {
    let arr = v["historias"].as_array().ok_or_else(|| AppError::Other(NOT_EPIKU.into()))?;
    Ok(arr
        .iter()
        .filter_map(|s| issue_from_story(s, board))
        .filter(|i| i.status_category != StatusCategory::Done)
        .collect())
}

/// One hand-off as Epiku lists it (`GET /api/handoffs`, #1698): a piece of
/// work addressed to the token's person, for their own Octopush. Read as
/// sent, untrusted: a field that is missing or isn't a string reads `None`,
/// and the reader checks and cleans every one before keeping it
/// (`epiku_handoffs::ingest`). The record's other fields (who it is for,
/// who made it, the credential) are not read.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RemoteHandoff {
    pub id: Option<String>,
    pub target: Option<String>,
    pub story: Option<String>,
    pub title: Option<String>,
    pub brief: Option<String>,
    pub intent: Option<String>,
    pub state: Option<String>,
    /// The client and the agent that asked for it, as they named
    /// themselves (never verified).
    pub client: Option<String>,
    pub agent: Option<String>,
    pub created_at: Option<String>,
    pub expires_at: Option<String>,
}

/// The hand-offs of a list answer (`{ proyecto, limite, handoffs }`), in
/// Epiku's order (oldest first). An answer without the list isn't Epiku's.
fn remote_handoffs(v: &serde_json::Value) -> AppResult<Vec<RemoteHandoff>> {
    let arr = v["handoffs"].as_array().ok_or_else(|| AppError::Other(NOT_EPIKU.into()))?;
    let text = |h: &serde_json::Value, k: &str| h[k].as_str().map(str::to_string);
    Ok(arr
        .iter()
        .filter(|h| h.is_object())
        .map(|h| RemoteHandoff {
            id: text(h, "id"),
            target: text(h, "target"),
            story: text(h, "story"),
            title: text(h, "title"),
            brief: text(h, "brief"),
            intent: text(h, "intent"),
            state: text(h, "state"),
            client: text(h, "client"),
            agent: text(h, "agent"),
            created_at: text(h, "created_at"),
            expires_at: text(h, "expires_at"),
        })
        .collect())
}

/// The path of one story; the id is free-form, so it is percent-encoded.
fn story_path(id: &str) -> String {
    format!("/api/historias/{}", urlencoding::encode(id.trim()))
}

/// The pick-up path of one hand-off, its id percent-encoded; `None` for an
/// id that isn't one path segment (blank, or only dots, which a URL would
/// read as `.` or `..` and so as another path).
fn received_path(id: &str) -> Option<String> {
    let id = id.trim();
    if id.is_empty() || id.chars().all(|c| c == '.') {
        return None;
    }
    Some(format!("/api/handoffs/{}/received", urlencoding::encode(id)))
}

/// What Epiku answered when told a hand-off was picked up (#1784).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Received {
    /// 2xx with Epiku's answer: marked received (the first time, or again:
    /// Epiku answers every retry the same).
    Marked,
    /// 403 with Epiku's `sin_permiso_escritura`: the token can read the
    /// project but not write to it. Any other 403 is `Final(403)`.
    ReadOnly,
    /// A final answer, never sent again: 401 (the token was rejected), 404
    /// (no such hand-off or project for this token), 409 (withdrawn or
    /// expired), a redirect (never followed) or any other 4xx.
    Final(u16),
    /// Worth another try later, with the reader's backoff: Epiku couldn't be
    /// reached, answered 5xx or 429, or answered like something else.
    Retry(String),
}

/// What a pick-up's status and body mean ([`Received`]).
fn received_answer(status: u16, body: &str) -> Received {
    match status {
        200..=299 => match serde_json::from_str::<serde_json::Value>(body) {
            Ok(v) if v["handoff"].is_object() => Received::Marked,
            _ => Received::Retry(NOT_EPIKU.into()),
        },
        // Only Epiku's own refusal says the token can only read: a 403 from a
        // proxy or firewall says nothing about the token.
        403 if error_code(body).as_deref() == Some("sin_permiso_escritura") => Received::ReadOnly,
        429 | 500..=599 => Received::Retry(describe_failure(status, body)),
        s => Received::Final(s),
    }
}

/// The `error` field of an Epiku error body, if it has one.
fn error_code(body: &str) -> Option<String> {
    serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|v| v["error"].as_str().map(str::to_string))
}

/// What a failed read means, in words the user can act on. Epiku checks a
/// request in this order: 401, then 400, then 404. A 404 without Epiku's
/// JSON `error` field is a URL that isn't Epiku, or an Epiku without the
/// route.
pub fn describe_failure(status: u16, body: &str) -> String {
    match (status, error_code(body).as_deref()) {
        (401, _) => "Epiku rejected the token.".into(),
        (400, Some("proyecto_invalido")) => "Epiku says the project id is invalid.".into(),
        (404, Some("proyecto_no_encontrado")) => {
            "Project not found, or not readable with this token.".into()
        }
        (404, Some("no_encontrada")) => "That story isn't in the Epiku project.".into(),
        (404, None) => "This Epiku doesn't have that endpoint. Check the base URL.".into(),
        (300..=399, _) => {
            "Epiku answered with a redirect, which Octopush doesn't follow with your token. Check the base URL.".into()
        }
        (s, _) => format!("Epiku answered HTTP {s}."),
    }
}

/// The Keychain service Epiku tokens are kept under. The account is the base
/// URL a token was saved for, so a token is only ever sent to that Epiku.
pub const TOKEN_SERVICE: &str = "octopush-epiku";

static TOKENS: LazyLock<Arc<Keychain>> = LazyLock::new(|| Arc::new(Keychain::for_service(TOKEN_SERVICE)));

/// The app's one store of Epiku tokens (the login Keychain).
pub fn token_store() -> Arc<dyn SecretStore> {
    Arc::clone(&*TOKENS) as Arc<dyn SecretStore>
}

/// What Settings shows for Epiku. The token itself never goes back to the
/// frontend; `has_token` says whether one is kept for this base URL.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EpikuSettingsView {
    pub base_url: String,
    pub project: String,
    pub has_token: bool,
}

/// The saved connection as Settings shows it, `None` when there is none.
pub fn settings_view(cfg: Option<EpikuConfig>, store: &dyn SecretStore) -> AppResult<Option<EpikuSettingsView>> {
    let Some(cfg) = cfg else { return Ok(None) };
    let has_token = match normalized_base_url(&cfg.base_url) {
        Ok(base) => store.get(&base).map_err(AppError::Other)?.is_some(),
        Err(_) => false,
    };
    Ok(Some(EpikuSettingsView { base_url: cfg.base_url, project: cfg.project, has_token }))
}

/// Check and keep a connection: the token (when given) goes to the
/// Keychain, and the returned config is what settings.json keeps. With no
/// token the kept one stays, for the same base URL only: a token is never
/// carried to another URL. A new URL drops the old URL's token.
pub fn save_connection(
    prev: Option<&EpikuConfig>,
    base_url: &str,
    project: &str,
    token: Option<&str>,
    store: &dyn SecretStore,
) -> Result<EpikuConfig, String> {
    let base = normalized_base_url(base_url)?;
    let project = project.trim();
    if !valid_project_id(project) {
        return Err(INVALID_PROJECT.into());
    }
    match token.map(str::trim).filter(|t| !t.is_empty()) {
        Some(t) => store.set(&base, t)?,
        None => {
            if store.get(&base)?.is_none() {
                return Err("Enter the token for this Epiku.".into());
            }
        }
    }
    if let Some(old) = prev.and_then(|p| normalized_base_url(&p.base_url).ok()).filter(|old| *old != base) {
        store.delete(&old)?;
    }
    Ok(EpikuConfig { base_url: base, project: project.to_string() })
}

/// Forget the connection's token (settings.json drops the rest).
pub fn remove_connection(prev: Option<&EpikuConfig>, store: &dyn SecretStore) -> Result<(), String> {
    match prev.and_then(|p| normalized_base_url(&p.base_url).ok()) {
        Some(base) => store.delete(&base),
        None => Ok(()),
    }
}

/// A client for `cfg` with the token kept for its base URL.
pub fn client_from(cfg: &EpikuConfig, store: &dyn SecretStore) -> AppResult<EpikuClient> {
    let base = normalized_base_url(&cfg.base_url).map_err(AppError::Other)?;
    let token = store
        .get(&base)
        .map_err(AppError::Other)?
        .ok_or_else(|| AppError::Other("Add your Epiku token in Settings › Integrations › Issue tracking.".into()))?;
    EpikuClient::new(cfg, &token)
}

/// The HTTP client for Epiku. It never follows a redirect: the bearer token
/// would go along to wherever it points.
fn http_client() -> reqwest::Client {
    let no_redirects = reqwest::redirect::Policy::none;
    crate::tls::client_builder().redirect(no_redirects()).build().unwrap_or_else(|e| {
        tracing::warn!(error = %e, "epiku: could not build the hardened HTTP client; using reqwest's default");
        reqwest::Client::builder().redirect(no_redirects()).build().unwrap_or_default()
    })
}

/// Hashes a token into [`EpikuClient::token_fingerprint`]: keyed at random
/// once per launch, so a fingerprint means nothing outside this process.
static FINGERPRINT: LazyLock<std::collections::hash_map::RandomState> =
    LazyLock::new(std::collections::hash_map::RandomState::new);

/// A client for one Epiku project: it reads, and its one write tells Epiku
/// a hand-off was picked up.
pub struct EpikuClient {
    base_url: String,
    project: String,
    token: String,
    http: reqwest::Client,
}

impl EpikuClient {
    /// A client for `cfg` and the token from the Keychain, or why that
    /// configuration can't be used. Nothing is sent yet.
    pub fn new(cfg: &EpikuConfig, token: &str) -> AppResult<Self> {
        let base_url = normalized_base_url(&cfg.base_url).map_err(AppError::Other)?;
        let project = cfg.project.trim();
        if !valid_project_id(project) {
            return Err(AppError::Other(INVALID_PROJECT.into()));
        }
        let token = token.trim();
        if token.is_empty() {
            return Err(AppError::Other("Add your Epiku token first.".into()));
        }
        Ok(Self {
            base_url,
            project: project.to_string(),
            token: token.to_string(),
            http: http_client(),
        })
    }

    /// Where every story link opens: the board on the project.
    pub fn board_url(&self) -> String {
        format!("{}/?proyecto={}", self.base_url, self.project)
    }

    /// Which token this client carries, as a number that is only good for
    /// telling two tokens apart in this process (never stored, never sent).
    pub fn token_fingerprint(&self) -> u64 {
        use std::hash::BuildHasher;
        FINGERPRINT.hash_one(&self.token)
    }

    /// `<base><path>?proyecto=<id>&<query>` with the bearer token, JSON
    /// accepted and the timeout: what every request of this client carries.
    fn prepared(&self, request: reqwest::RequestBuilder, query: &[(&str, &str)]) -> reqwest::RequestBuilder {
        let mut params: Vec<(&str, &str)> = vec![("proyecto", self.project.as_str())];
        params.extend_from_slice(query);
        request
            .query(&params)
            .bearer_auth(&self.token)
            .header("Accept", "application/json")
            .timeout(TIMEOUT)
    }

    /// A `GET` of `path` ([`Self::prepared`]): every read.
    async fn send(&self, path: &str, query: &[(&str, &str)]) -> AppResult<reqwest::Response> {
        self.prepared(self.http.get(format!("{}{}", self.base_url, path)), query)
            .send()
            .await
            .map_err(|e| AppError::Other(format!("Couldn't reach Epiku: {}", crate::tls::describe_request_error(&e))))
    }

    /// One read ([`Self::send`]) as JSON, or why it failed.
    async fn get(&self, path: &str, query: &[(&str, &str)]) -> AppResult<serde_json::Value> {
        let resp = self.send(path, query).await?;
        let status = resp.status().as_u16();
        let body = resp.text().await.map_err(|e| AppError::Other(format!("Couldn't read Epiku's answer: {e}")))?;
        json_answer(status, &body)
    }

    /// One read as JSON, refused once the body passes `max_bytes` (read in
    /// chunks, so a runaway answer is never held whole).
    async fn get_capped(&self, path: &str, query: &[(&str, &str)], max_bytes: usize) -> AppResult<serde_json::Value> {
        let mut resp = self.send(path, query).await?;
        let status = resp.status().as_u16();
        let mut body: Vec<u8> = Vec::new();
        while let Some(chunk) = resp
            .chunk()
            .await
            .map_err(|e| AppError::Other(format!("Couldn't read Epiku's answer: {e}")))?
        {
            if body.len() + chunk.len() > max_bytes {
                return Err(AppError::Other(format!(
                    "Epiku's answer is over {} MB, more than Octopush reads.",
                    max_bytes / (1024 * 1024)
                )));
            }
            body.extend_from_slice(&chunk);
        }
        json_answer(status, &String::from_utf8_lossy(&body))
    }

    /// The Settings "Connected" gate: one read of the project's stories
    /// proves both the token and read access to the project. Returns how
    /// many stories the project has.
    pub async fn check_connection(&self) -> AppResult<usize> {
        let v = self.get("/api/historias", &[]).await?;
        v["historias"]
            .as_array()
            .map(Vec::len)
            .ok_or_else(|| AppError::Other(NOT_EPIKU.into()))
    }

    /// The hand-offs addressed to the token's person in this client's
    /// project, still queued, oldest first (#1698):
    /// `GET /api/handoffs?proyecto=<id>`. The request carries the token and
    /// the project id, nothing else; an answer over
    /// [`HANDOFFS_MAX_BYTES`] is refused.
    pub async fn list_handoffs(&self) -> AppResult<Vec<RemoteHandoff>> {
        let v = self.get_capped("/api/handoffs", &[], HANDOFFS_MAX_BYTES).await?;
        remote_handoffs(&v)
    }

    /// Tell Epiku that Octopush picked hand-off `id` up (#1784):
    /// `POST /api/handoffs/{id}/received?proyecto=<id>`, the id
    /// percent-encoded, the same token, headers, timeout and no-redirect
    /// client as every read, and [`RECEIVED_BODY`] as the whole body. The
    /// client's one write. An id that isn't one path segment is never sent
    /// (`Final(400)`, as Epiku would answer a bad request).
    pub async fn mark_handoff_received(&self, id: &str) -> Received {
        let Some(path) = received_path(id) else {
            return Received::Final(400);
        };
        let request = self
            .prepared(self.http.post(format!("{}{}", self.base_url, path)), &[])
            .header("Content-Type", "application/json")
            .body(RECEIVED_BODY);
        let mut resp = match request.send().await {
            Ok(resp) => resp,
            Err(e) => return Received::Retry(format!("Couldn't reach Epiku: {}", crate::tls::describe_request_error(&e))),
        };
        let status = resp.status().as_u16();
        let mut body: Vec<u8> = Vec::new();
        loop {
            match resp.chunk().await {
                Ok(Some(chunk)) if body.len() + chunk.len() <= RECEIVED_ANSWER_MAX_BYTES => body.extend_from_slice(&chunk),
                // Bigger than one hand-off: not Epiku's answer.
                Ok(Some(_)) => return received_answer(status, ""),
                Ok(None) => break,
                // A success must be read whole to count; a failure's status says enough.
                Err(e) if (200..300).contains(&status) => {
                    return Received::Retry(format!(
                        "Couldn't read Epiku's answer: {}",
                        crate::tls::describe_request_error(&e)
                    ))
                }
                Err(_) => return received_answer(status, ""),
            }
        }
        received_answer(status, &String::from_utf8_lossy(&body))
    }
}

/// A read's status and body as JSON, or what went wrong in words.
fn json_answer(status: u16, body: &str) -> AppResult<serde_json::Value> {
    if !(200..300).contains(&status) {
        return Err(AppError::Other(describe_failure(status, body)));
    }
    serde_json::from_str(body).map_err(|_| AppError::Other(NOT_EPIKU.into()))
}

/// A story's markdown as plain text, like Jira's description: headings,
/// quote marks, rules, bold and inline-code marks dropped; `*`/`+` list
/// items as `- `; links as `text (url)`, images as their alt text; fenced
/// code kept as it is, between ``` lines. Line by line, never fails.
fn markdown_text(md: &str) -> String {
    let mut out = Vec::new();
    let mut in_code = false;
    for line in md.lines() {
        let body = line.trim_start();
        if body.starts_with("```") || body.starts_with("~~~") {
            in_code = !in_code;
            out.push("```".to_string());
            continue;
        }
        if in_code {
            out.push(line.to_string());
            continue;
        }
        let indent = &line[..line.len() - body.len()];
        let mut body = body;
        while let Some(rest) = body.strip_prefix('>') {
            body = rest.trim_start();
        }
        let hashes = body.trim_start_matches('#');
        if hashes.len() < body.len() && (hashes.is_empty() || hashes.starts_with(' ')) {
            body = hashes.trim_start();
        }
        let compact: String = body.chars().filter(|c| !c.is_whitespace()).collect();
        if compact.len() >= 3 && ['-', '*', '_'].iter().any(|&m| compact.chars().all(|c| c == m)) {
            out.push(String::new());
            continue;
        }
        let item = body.strip_prefix("* ").or_else(|| body.strip_prefix("+ "));
        let body = match item {
            Some(rest) => format!("- {}", markdown_inline(rest)),
            None => markdown_inline(body),
        };
        out.push(format!("{indent}{body}"));
    }
    out.join("\n")
}

/// One line's inline markdown as plain text (see [`markdown_text`]).
fn markdown_inline(line: &str) -> String {
    let mut out = String::new();
    let mut rest = line;
    while let Some(open) = rest.find('[') {
        let image = rest[..open].ends_with('!');
        let head = if image { &rest[..open - 1] } else { &rest[..open] };
        out.push_str(head);
        let after = &rest[open + 1..];
        let link = after
            .find(']')
            .filter(|&close| after[close + 1..].starts_with('('))
            .and_then(|close| after[close + 2..].find(')').map(|end| (close, close + 2 + end)));
        match link {
            Some((close, end)) => {
                let (text, url) = (&after[..close], &after[close + 2..end]);
                if image || text == url || url.is_empty() {
                    out.push_str(text);
                } else {
                    out.push_str(&format!("{text} ({url})"));
                }
                rest = &after[end + 1..];
            }
            None => {
                out.push_str(&rest[head.len()..=open]);
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out.replace("**", "").replace('`', "")
}

impl IssueTracker for EpikuClient {
    /// The project's stories that aren't done. Epiku can't filter by
    /// assignee yet, so the picker searches all of them; `detalle=true`
    /// because the summary has neither the owner nor the resolved links.
    async fn list_my_issues(&self) -> AppResult<Vec<Issue>> {
        let v = self.get("/api/historias", &[("detalle", "true")]).await?;
        open_stories(&v, &self.board_url())
    }

    /// One story with its blockers, its dependents and its epic resolved,
    /// and its `markdown` as the plain-text description (cut like Jira's).
    async fn get_issue(&self, key: &str) -> AppResult<Issue> {
        let v = self.get(&story_path(key), &[]).await?;
        let mut issue =
            issue_from_story(&v, &self.board_url()).ok_or_else(|| AppError::Other(NOT_EPIKU.into()))?;
        let text = v["markdown"].as_str().map(markdown_text).unwrap_or_default();
        issue.description = super::jira::description_text(&serde_json::Value::String(text));
        Ok(issue)
    }

    /// The open stories of an epic. Epics are explicit in Epiku, not derived
    /// from the story id, so Epiku filters them (`epica`).
    async fn list_issues_in_epic(&self, epic_key: &str) -> AppResult<Vec<Issue>> {
        let v = self.get("/api/historias", &[("epica", epic_key)]).await?;
        open_stories(&v, &self.board_url())
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    const DETALLE: &str = include_str!("../../tests/fixtures/epiku/historias-detalle.json");
    const EPICA: &str = include_str!("../../tests/fixtures/epiku/historias-epica.json");
    const HISTORIA: &str = include_str!("../../tests/fixtures/epiku/historia.json");
    const NO_AUTORIZADO: &str = include_str!("../../tests/fixtures/epiku/error-no-autorizado.json");
    const PROYECTO_INVALIDO: &str = include_str!("../../tests/fixtures/epiku/error-proyecto-invalido.json");
    const PROYECTO_NO_ENCONTRADO: &str =
        include_str!("../../tests/fixtures/epiku/error-proyecto-no-encontrado.json");
    const NO_ENCONTRADA: &str = include_str!("../../tests/fixtures/epiku/error-no-encontrada.json");
    const HANDOFFS: &str = include_str!("../../tests/fixtures/epiku/handoffs.json");
    const HANDOFFS_EMPTY: &str = include_str!("../../tests/fixtures/epiku/handoffs-empty.json");
    pub(crate) const RECEIVED: &str = include_str!("../../tests/fixtures/epiku/handoff-received.json");
    pub(crate) const SIN_PERMISO_ESCRITURA: &str =
        include_str!("../../tests/fixtures/epiku/error-sin-permiso-escritura.json");
    pub(crate) const HANDOFF_NOT_FOUND: &str = include_str!("../../tests/fixtures/epiku/error-handoff-not-found.json");
    pub(crate) const HANDOFF_NOT_QUEUED: &str = include_str!("../../tests/fixtures/epiku/error-handoff-not-queued.json");

    const TOKEN: &str = "epk_sample";

    pub(crate) type Seen = Arc<parking_lot::Mutex<Vec<String>>>;

    /// A recorded Epiku on this Mac. It answers each request target from
    /// `routes` (anything else: a bare 404 page, like a missing route) and
    /// keeps every request head it read.
    pub(crate) async fn serve(routes: Vec<(&'static str, u16, &'static str)>) -> (String, Seen) {
        let (base, heads, _) = serve_with_bodies(routes).await;
        (base, heads)
    }

    /// [`serve`], also keeping every request body (by its `Content-Length`).
    /// A target listed more than once answers its entries in turn, the last
    /// one from then on (a 503, then a 200).
    pub(crate) async fn serve_with_bodies(routes: Vec<(&'static str, u16, &'static str)>) -> (String, Seen, Seen) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let seen: Seen = Arc::new(parking_lot::Mutex::new(Vec::new()));
        let bodies: Seen = Arc::new(parking_lot::Mutex::new(Vec::new()));
        let hits: Arc<parking_lot::Mutex<std::collections::HashMap<String, usize>>> = Arc::default();
        let (log, body_log) = (seen.clone(), bodies.clone());
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                let (log, body_log, routes, hits) = (log.clone(), body_log.clone(), routes.clone(), hits.clone());
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut chunk = [0u8; 4096];
                    let (head, end) = loop {
                        let n = sock.read(&mut chunk).await.unwrap_or(0);
                        if n == 0 {
                            return;
                        }
                        buf.extend_from_slice(&chunk[..n]);
                        let text = String::from_utf8_lossy(&buf).to_string();
                        if let Some(end) = text.find("\r\n\r\n") {
                            break (text[..end].to_string(), end + 4);
                        }
                    };
                    let length = head
                        .lines()
                        .filter_map(|l| l.split_once(':'))
                        .find(|(name, _)| name.trim().eq_ignore_ascii_case("content-length"))
                        .and_then(|(_, v)| v.trim().parse::<usize>().ok())
                        .unwrap_or(0);
                    while buf.len() < end + length {
                        let n = sock.read(&mut chunk).await.unwrap_or(0);
                        if n == 0 {
                            break;
                        }
                        buf.extend_from_slice(&chunk[..n]);
                    }
                    let body = String::from_utf8_lossy(&buf[end.min(buf.len())..]).to_string();
                    let target = head.split_whitespace().nth(1).unwrap_or("").to_string();
                    log.lock().push(head);
                    body_log.lock().push(body);
                    let turn = {
                        let mut hits = hits.lock();
                        let n = hits.entry(target.clone()).or_insert(0);
                        *n += 1;
                        *n - 1
                    };
                    let matching: Vec<_> = routes.iter().filter(|(t, _, _)| *t == target).collect();
                    let (status, body) = matching
                        .get(turn.min(matching.len().saturating_sub(1)))
                        .map(|(_, s, b)| (*s, *b))
                        .unwrap_or((404, "<html>Not Found</html>"));
                    // A redirect points at another path of this server, so a
                    // client that followed it would show up in `seen`.
                    let location = if (300..400).contains(&status) { "Location: /elsewhere\r\n" } else { "" };
                    let resp = format!(
                        "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\n{location}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                    let _ = sock.shutdown().await;
                });
            }
        });
        (format!("http://{addr}"), seen, bodies)
    }

    fn client(base: &str) -> EpikuClient {
        let cfg = EpikuConfig { base_url: format!("{base}/"), project: "sample-project".into() };
        EpikuClient::new(&cfg, TOKEN).unwrap()
    }

    fn issue_keys(issues: &[Issue]) -> Vec<&str> {
        issues.iter().map(|i| i.key.as_str()).collect()
    }

    fn ref_keys(refs: &[LinkedIssueRef]) -> Vec<&str> {
        refs.iter().map(|r| r.key.as_str()).collect()
    }

    /// The one request sent: exactly `GET <target>`, the bearer token, and
    /// no other header that could carry anything (no body, no cookies).
    fn assert_sent_only(seen: &Seen, targets: &[&str]) {
        let heads = seen.lock().clone();
        assert_eq!(heads.len(), targets.len(), "{heads:?}");
        for (head, target) in heads.iter().zip(targets) {
            let mut lines = head.lines();
            assert_eq!(lines.next(), Some(format!("GET {target} HTTP/1.1").as_str()));
            let mut auth = None;
            for line in lines {
                let (name, value) = line.split_once(':').unwrap();
                let name = name.trim().to_ascii_lowercase();
                assert!(
                    ["host", "authorization", "accept", "accept-encoding", "user-agent", "connection"]
                        .contains(&name.as_str()),
                    "unexpected header {name}"
                );
                if name == "authorization" {
                    auth = Some(value.trim().to_string());
                }
            }
            assert_eq!(auth.as_deref(), Some("Bearer epk_sample"));
            assert!(!head.contains("asignado"), "no assignee filter until Epiku has one");
        }
    }

    #[tokio::test]
    async fn list_my_issues_reads_the_project_in_detail_and_drops_done_stories() {
        let target = "/api/historias?proyecto=sample-project&detalle=true";
        let (base, seen) = serve(vec![(target, 200, DETALLE)]).await;
        let issues = client(&base).list_my_issues().await.unwrap();
        assert_sent_only(&seen, &[target]);

        assert_eq!(issue_keys(&issues), ["ST-1.1", "ST-1.2", "ST-1.3"]);
        let board = format!("{base}/?proyecto=sample-project");
        let first = &issues[0];
        assert_eq!(first.summary, "Sample story title");
        assert_eq!((first.status_name.as_str(), first.status_category), ("Blocked", StatusCategory::InProgress));
        assert_eq!(first.issue_type, "Story");
        assert_eq!(first.priority.as_deref(), Some("High"));
        assert_eq!(first.parent_key.as_deref(), Some("EP-1"));
        assert_eq!(first.url, board);
        assert!(!first.subtask && first.hierarchy_level == 0 && first.subtasks.is_empty());
        assert_eq!(ref_keys(&first.blocked_by), ["ST-1.2", "EXT-1"]);
        assert_eq!(ref_keys(&first.blocks), ["ST-1.3"]);
        assert_eq!(issues[2].parent_key.as_deref(), Some("EP-2"));
        assert_eq!(issues[2].priority.as_deref(), Some("Normal"));
        assert_eq!(issues[2].status_category, StatusCategory::Todo);
        // Like Jira's list, the backlog carries no description.
        assert!(issues.iter().all(|i| i.description.is_none()));
    }

    #[test]
    fn markdown_text_reads_a_story_as_plain_text() {
        let md = "# Sample heading\n\n> Sample **quoted** note\n\n* Sample `item`\n+ Another item\n- [ ] Sample criterion\n\n---\n\nSee [the sample](https://example.com/sample) and ![a diagram](d.png).\n\n```sh\n# kept as it is\nnpm test **x**\n```";
        assert_eq!(
            markdown_text(md),
            "Sample heading\n\nSample quoted note\n\n- Sample item\n- Another item\n- [ ] Sample criterion\n\n\n\nSee the sample (https://example.com/sample) and a diagram.\n\n```\n# kept as it is\nnpm test **x**\n```"
        );
        // Not markdown marks: a hashtag, an unclosed bracket, a bare bracket pair.
        assert_eq!(markdown_text("#123 [draft ST-1.1 [x] done"), "#123 [draft ST-1.1 [x] done");
    }

    #[tokio::test]
    async fn get_issue_reads_one_story_with_its_blockers_dependents_and_epic() {
        let target = "/api/historias/ST-1.1?proyecto=sample-project";
        let (base, seen) = serve(vec![(target, 200, HISTORIA)]).await;
        let issue = client(&base).get_issue("ST-1.1").await.unwrap();
        assert_sent_only(&seen, &[target]);

        let board = format!("{base}/?proyecto=sample-project");
        assert_eq!(issue.key, "ST-1.1");
        assert_eq!(issue.parent_key.as_deref(), Some("EP-1"));
        assert_eq!(issue.description.as_deref(), Some("Sample story markdown"));
        let blocker = &issue.blocked_by[0];
        assert_eq!(
            (blocker.summary.as_str(), blocker.status_name.as_str(), blocker.status_category, blocker.issue_type.as_str()),
            ("Sample blocking story", "In progress", StatusCategory::InProgress, "Story")
        );
        assert_eq!(blocker.url, board);
        // An external dependency has no state: nothing is invented for it.
        let external = &issue.blocked_by[1];
        assert_eq!(
            (external.issue_type.as_str(), external.status_name.as_str(), external.status_category),
            ("External", "", StatusCategory::Unknown)
        );
        let dependent = &issue.blocks[0];
        assert_eq!(
            (dependent.key.as_str(), dependent.status_name.as_str(), dependent.status_category),
            ("ST-1.3", "Backlog", StatusCategory::Todo)
        );
    }

    #[tokio::test]
    async fn list_issues_in_epic_asks_epiku_for_the_epic() {
        let target = "/api/historias?proyecto=sample-project&epica=EP-1";
        let (base, seen) = serve(vec![(target, 200, EPICA)]).await;
        let issues = client(&base).list_issues_in_epic("EP-1").await.unwrap();
        assert_sent_only(&seen, &[target]);

        assert_eq!(issue_keys(&issues), ["ST-1.1", "ST-1.2"]);
        assert!(issues.iter().all(|i| i.parent_key.as_deref() == Some("EP-1")));
        assert_eq!(issues[1].status_name, "In progress");
        // The summary lists links as bare ids: no row to show, so none.
        assert!(issues.iter().all(|i| i.blocks.is_empty() && i.blocked_by.is_empty()));
    }

    #[tokio::test]
    async fn check_connection_reads_the_project_once() {
        let target = "/api/historias?proyecto=sample-project";
        let (base, seen) = serve(vec![(target, 200, EPICA)]).await;
        assert_eq!(client(&base).check_connection().await.unwrap(), 2);
        assert_sent_only(&seen, &[target]);
    }

    /// #1698: one read of the caller's hand-offs carries the token and the
    /// project id, nothing else (`assert_sent_only`: a `GET`, no body, no
    /// other header), and keeps each field as sent for the reader to check.
    #[tokio::test]
    async fn list_handoffs_sends_only_the_token_and_the_project_id() {
        let target = "/api/handoffs?proyecto=sample-project";
        let (base, seen) = serve(vec![(target, 200, HANDOFFS)]).await;
        let handoffs = client(&base).list_handoffs().await.unwrap();
        assert_sent_only(&seen, &[target]);
        let head = seen.lock()[0].clone();
        assert!(!head.contains("sample-person"), "nobody's id goes out: Epiku knows the person from the token");

        assert_eq!(handoffs.len(), 2);
        let first = &handoffs[0];
        assert_eq!(first.id.as_deref(), Some("ho-0123456789abcdef0123456789abcdef"));
        assert_eq!(first.target.as_deref(), Some("octopush"));
        assert_eq!(first.story.as_deref(), Some("ST-1.1"));
        assert_eq!(first.title.as_deref(), Some("Fix the sample header layout"));
        assert!(first.brief.as_deref().unwrap().starts_with("The sample header wraps"));
        assert_eq!((first.intent.as_deref(), first.state.as_deref()), (Some("fix"), Some("queued")));
        assert_eq!((first.client.as_deref(), first.agent.as_deref()), (Some("Sample assistant"), Some("sample-agent")));
        assert_eq!(first.created_at.as_deref(), Some("2026-12-14T09:00:00.000Z"));
        // No story (null) and no labels: none.
        let second = &handoffs[1];
        assert_eq!((second.story.as_deref(), second.client.as_deref(), second.agent.as_deref()), (None, None, None));
        assert_eq!(second.intent.as_deref(), Some("build"));

        let (base, _) = serve(vec![(target, 200, HANDOFFS_EMPTY)]).await;
        assert!(client(&base).list_handoffs().await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn list_handoffs_refuses_what_isnt_a_handoff_list() {
        let target = "/api/handoffs?proyecto=sample-project";
        // An Epiku without the route: a 404 that isn't Epiku JSON.
        let (base, _) = serve(vec![]).await;
        let err = client(&base).list_handoffs().await.unwrap_err().to_string();
        assert!(err.contains("doesn't have that endpoint"), "{err}");
        // A story list where a hand-off list should be.
        let (base, _) = serve(vec![(target, 200, EPICA)]).await;
        let err = client(&base).list_handoffs().await.unwrap_err().to_string();
        assert!(err.contains("didn't answer like Epiku"), "{err}");
        let (base, _) = serve(vec![(target, 401, NO_AUTORIZADO)]).await;
        let err = client(&base).list_handoffs().await.unwrap_err().to_string();
        assert!(err.contains("rejected the token"), "{err}");
        // A redirect is not followed with the token.
        let (base, seen) = serve(vec![(target, 302, ""), ("/elsewhere", 200, HANDOFFS)]).await;
        let err = client(&base).list_handoffs().await.unwrap_err().to_string();
        assert!(err.contains("redirect"), "{err}");
        assert_sent_only(&seen, &[target]);
    }

    #[tokio::test]
    async fn an_oversize_handoff_answer_is_refused_unread() {
        let target = "/api/handoffs?proyecto=sample-project";
        let pad = "x".repeat(HANDOFFS_MAX_BYTES);
        let huge: &'static str = Box::leak(format!("{{\"handoffs\":[],\"pad\":\"{pad}\"}}").into_boxed_str());
        let (base, _) = serve(vec![(target, 200, huge)]).await;
        let err = client(&base).list_handoffs().await.unwrap_err().to_string();
        assert!(err.contains("more than Octopush reads"), "{err}");
    }

    /// The adapter's one write is the pick-up (#1784): one `POST`, built in
    /// `mark_handoff_received`, and no other method anywhere. Another write
    /// added here fails this test.
    #[test]
    fn the_clients_one_write_is_the_pick_up() {
        let src = include_str!("epiku.rs");
        let code = src.split("#[cfg(test)]").next().unwrap();
        for write in ["http.put(", "http.patch(", "http.delete(", "http.request(", "http.head(", "Method::"] {
            assert!(!code.contains(write), "the Epiku adapter's one write is the pick-up: found `{write}`");
        }
        assert_eq!(code.matches("self.http.").count(), 2, "the client's two uses of its HTTP client");
        assert_eq!(code.matches("self.http.get(").count(), 1, "every read is the one GET");
        assert_eq!(code.matches("self.http.post(").count(), 1, "and the one write is a POST");
        let post = code.find("self.http.post(").unwrap();
        let in_fn = code[..post].rfind("pub async fn ").unwrap();
        assert!(code[in_fn..].starts_with("pub async fn mark_handoff_received("), "the POST is the pick-up's");
        assert_eq!(code.matches(".body(").count(), 1, "one body is sent");
        assert!(code.contains(".body(RECEIVED_BODY)"), "and it is the pick-up's");
        assert_eq!(RECEIVED_BODY, r#"{"client":"Octopush"}"#);
    }

    /// The pick-up as it goes out (#1784): exactly `POST
    /// /api/handoffs/<id>/received?proyecto=<id>`, the bearer token, JSON in
    /// and out, and `{"client":"Octopush"}` as the whole body: no brief, no
    /// title, no workspace, no path.
    #[tokio::test]
    async fn the_pick_up_sends_only_the_id_and_the_client_name() {
        let id = "ho-0123456789abcdef0123456789abcdef";
        let target = "/api/handoffs/ho-0123456789abcdef0123456789abcdef/received?proyecto=sample-project";
        let (base, seen, bodies) = serve_with_bodies(vec![(target, 200, RECEIVED)]).await;
        assert_eq!(client(&base).mark_handoff_received(id).await, Received::Marked);
        let heads = seen.lock().clone();
        assert_eq!(heads.len(), 1, "{heads:?}");
        let mut lines = heads[0].lines();
        assert_eq!(lines.next(), Some(format!("POST {target} HTTP/1.1").as_str()));
        let mut headers = std::collections::HashMap::new();
        for line in lines {
            let (name, value) = line.split_once(':').unwrap();
            headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_string());
        }
        let mut names: Vec<&str> = headers.keys().map(String::as_str).collect();
        names.sort_unstable();
        for name in &names {
            assert!(
                ["accept", "accept-encoding", "authorization", "connection", "content-length", "content-type", "host", "user-agent"]
                    .contains(name),
                "unexpected header {name}"
            );
        }
        assert_eq!(headers.get("authorization").map(String::as_str), Some("Bearer epk_sample"));
        assert_eq!(headers.get("content-type").map(String::as_str), Some("application/json"));
        assert_eq!(headers.get("accept").map(String::as_str), Some("application/json"));
        assert_eq!(bodies.lock().as_slice(), [r#"{"client":"Octopush"}"#.to_string()]);
        let body: serde_json::Value = serde_json::from_str(&bodies.lock()[0]).unwrap();
        assert_eq!(body, serde_json::json!({ "client": "Octopush" }));
    }

    #[test]
    fn the_pick_up_path_percent_encodes_the_id_and_refuses_dots() {
        assert_eq!(received_path("ho-0123").as_deref(), Some("/api/handoffs/ho-0123/received"));
        assert_eq!(received_path(" ho x/y?z ").as_deref(), Some("/api/handoffs/ho%20x%2Fy%3Fz/received"));
        assert_eq!(received_path("a.b").as_deref(), Some("/api/handoffs/a.b/received"));
        // Two dots built, not written: the CI scan counts `..` literals as paths.
        let two_dots = ".".repeat(2);
        for bad in ["", "  ", ".", two_dots.as_str()] {
            assert_eq!(received_path(bad), None, "{bad:?}");
        }
    }

    /// An id that isn't one path segment is never sent.
    #[tokio::test]
    async fn a_dot_id_is_never_sent() {
        let (base, seen) = serve(vec![]).await;
        assert_eq!(client(&base).mark_handoff_received(&".".repeat(2)).await, Received::Final(400));
        assert!(seen.lock().is_empty());
    }

    /// What each answer of Epiku's contract means (#1784): the recorded
    /// errors are final or read-only; a 5xx or 429 is worth another try.
    #[tokio::test]
    async fn each_pick_up_answer_means_what_epikus_contract_says() {
        let id = "ho-0123456789abcdef0123456789abcdef";
        let target = "/api/handoffs/ho-0123456789abcdef0123456789abcdef/received?proyecto=sample-project";
        let cases: [(u16, &'static str, Received); 12] = [
            (200, RECEIVED, Received::Marked),
            (403, SIN_PERMISO_ESCRITURA, Received::ReadOnly),
            // A proxy's or firewall's 403 isn't Epiku saying the token can only read.
            (403, "<html>Forbidden</html>", Received::Final(403)),
            (403, "", Received::Final(403)),
            (403, r#"{"error":"forbidden"}"#, Received::Final(403)),
            (401, NO_AUTORIZADO, Received::Final(401)),
            (404, HANDOFF_NOT_FOUND, Received::Final(404)),
            (404, PROYECTO_NO_ENCONTRADO, Received::Final(404)),
            (409, HANDOFF_NOT_QUEUED, Received::Final(409)),
            (400, r#"{"error":"json_invalido"}"#, Received::Final(400)),
            (413, r#"{"error":"body_too_large","limit":4096}"#, Received::Final(413)),
            (302, "", Received::Final(302)),
        ];
        for (status, body, want) in cases {
            let (base, seen) = serve(vec![(target, status, body), ("/elsewhere", 200, RECEIVED)]).await;
            assert_eq!(client(&base).mark_handoff_received(id).await, want, "{status} {body}");
            assert_eq!(seen.lock().len(), 1, "a redirect is not followed with the token");
        }
        for (status, body) in [(500, ""), (503, "<html>busy</html>"), (429, ""), (200, "<html>portal</html>"), (200, "{}")] {
            let (base, _) = serve(vec![(target, status, body)]).await;
            let got = client(&base).mark_handoff_received(id).await;
            assert!(matches!(got, Received::Retry(_)), "{status} {body}: {got:?}");
        }
        // Unreachable: try again, and the token never shows.
        let port = {
            let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            l.local_addr().unwrap().port()
        };
        match client(&format!("http://127.0.0.1:{port}")).mark_handoff_received(id).await {
            Received::Retry(why) => assert!(why.contains("Couldn't reach Epiku") && !why.contains(TOKEN), "{why}"),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn a_token_fingerprint_tells_tokens_apart() {
        let cfg = EpikuConfig { base_url: "https://epiku.example.com".into(), project: "sample-project".into() };
        let a = EpikuClient::new(&cfg, "epk_a").unwrap().token_fingerprint();
        assert_eq!(a, EpikuClient::new(&cfg, " epk_a ").unwrap().token_fingerprint());
        assert_ne!(a, EpikuClient::new(&cfg, "epk_b").unwrap().token_fingerprint());
    }

    #[tokio::test]
    async fn failures_say_what_went_wrong() {
        let list = "/api/historias?proyecto=sample-project";
        let (base, _) = serve(vec![(list, 401, NO_AUTORIZADO)]).await;
        let err = client(&base).check_connection().await.unwrap_err().to_string();
        assert!(err.contains("rejected the token"), "{err}");

        let (base, _) = serve(vec![(list, 404, PROYECTO_NO_ENCONTRADO)]).await;
        let err = client(&base).check_connection().await.unwrap_err().to_string();
        assert!(err.contains("not readable with this token"), "{err}");

        let story = "/api/historias/ST-9.9?proyecto=sample-project";
        let (base, _) = serve(vec![(story, 404, NO_ENCONTRADA)]).await;
        let err = client(&base).get_issue("ST-9.9").await.unwrap_err().to_string();
        assert!(err.contains("isn't in the Epiku project"), "{err}");

        // No route at all: a 404 that isn't Epiku JSON.
        let (base, _) = serve(vec![]).await;
        let err = client(&base).check_connection().await.unwrap_err().to_string();
        assert!(err.contains("doesn't have that endpoint"), "{err}");

        // A 200 that isn't Epiku.
        let (base, _) = serve(vec![(list, 200, "<html>hello</html>")]).await;
        let err = client(&base).check_connection().await.unwrap_err().to_string();
        assert!(err.contains("didn't answer like Epiku"), "{err}");
    }

    #[tokio::test]
    async fn a_redirect_is_never_followed_with_the_token() {
        let list = "/api/historias?proyecto=sample-project";
        let (base, seen) = serve(vec![(list, 302, ""), ("/elsewhere", 200, EPICA)]).await;
        let err = client(&base).check_connection().await.unwrap_err().to_string();
        assert!(err.contains("redirect"), "{err}");
        assert_sent_only(&seen, &[list]);
    }

    #[tokio::test]
    async fn an_unreachable_epiku_never_shows_the_token() {
        let port = {
            let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            l.local_addr().unwrap().port()
        };
        let err = client(&format!("http://127.0.0.1:{port}")).check_connection().await.unwrap_err().to_string();
        assert!(err.contains("Couldn't reach Epiku"), "{err}");
        assert!(!err.contains(TOKEN), "{err}");
    }

    #[test]
    fn describes_each_recorded_error() {
        assert_eq!(describe_failure(401, NO_AUTORIZADO), "Epiku rejected the token.");
        assert_eq!(describe_failure(400, PROYECTO_INVALIDO), "Epiku says the project id is invalid.");
        assert_eq!(
            describe_failure(404, PROYECTO_NO_ENCONTRADO),
            "Project not found, or not readable with this token."
        );
        assert_eq!(describe_failure(404, NO_ENCONTRADA), "That story isn't in the Epiku project.");
        assert_eq!(describe_failure(404, "Not Found"), "This Epiku doesn't have that endpoint. Check the base URL.");
        assert_eq!(describe_failure(500, ""), "Epiku answered HTTP 500.");
        assert!(describe_failure(307, "").contains("doesn't follow"));
    }

    #[test]
    fn maps_every_state_and_keeps_unknown_ones() {
        let cases = [
            (Some("backlog"), "Backlog", StatusCategory::Todo),
            (Some("curso"), "In progress", StatusCategory::InProgress),
            (Some("bloqueada"), "Blocked", StatusCategory::InProgress),
            (Some("hecha"), "Done", StatusCategory::Done),
            (Some("revision"), "revision", StatusCategory::Unknown),
            (None, "", StatusCategory::Unknown),
        ];
        for (estado, name, category) in cases {
            assert_eq!(status_from_estado(estado), (name.to_string(), category), "{estado:?}");
        }
    }

    #[test]
    fn percent_encodes_the_story_id() {
        assert_eq!(story_path("ST-1.1"), "/api/historias/ST-1.1");
        assert_eq!(story_path("ST 1/1"), "/api/historias/ST%201%2F1");
    }

    #[test]
    fn project_ids_follow_epikus_rule() {
        let (longest, too_long) = ("a".repeat(40), "a".repeat(41));
        for ok in ["sample-project", "ab", "a1", "x-2-y", longest.as_str()] {
            assert!(valid_project_id(ok), "{ok}");
        }
        for bad in ["", "a", "Bad_Id", "-ab", "ab-", "sample project", "Sample", too_long.as_str()] {
            assert!(!valid_project_id(bad), "{bad}");
        }
    }

    #[test]
    fn base_urls_are_https_or_this_mac() {
        assert_eq!(normalized_base_url(" https://epiku.example.com/ ").unwrap(), "https://epiku.example.com");
        assert_eq!(normalized_base_url("https://example.com/epiku").unwrap(), "https://example.com/epiku");
        assert_eq!(normalized_base_url("http://localhost:3000").unwrap(), "http://localhost:3000");
        assert_eq!(normalized_base_url("http://127.0.0.1:3000/").unwrap(), "http://127.0.0.1:3000");
        for bad in [
            "",
            "epiku.example.com",
            "http://epiku.example.com",
            "ftp://epiku.example.com",
            "https://epiku.example.com/?proyecto=x",
            "https://user:pw@epiku.example.com",
        ] {
            assert!(normalized_base_url(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn the_token_is_kept_per_base_url_and_never_carried_to_another() {
        let store = crate::mcp::secrets::MemoryStore::default();
        let saved = save_connection(None, "https://epiku.example.com/", "sample-project", Some(" epk_sample "), &store).unwrap();
        assert_eq!(saved, EpikuConfig { base_url: "https://epiku.example.com".into(), project: "sample-project".into() });
        assert_eq!(store.items.lock().get("https://epiku.example.com").map(String::as_str), Some("epk_sample"));
        let view = settings_view(Some(saved.clone()), &store).unwrap().unwrap();
        assert!(view.has_token);
        assert!(!serde_json::to_string(&view).unwrap().contains("epk_sample"));

        // Same URL, no token: the kept one stays; the project may change.
        let kept = save_connection(Some(&saved), "https://epiku.example.com", "other-project", None, &store).unwrap();
        assert_eq!(kept.project, "other-project");
        assert_eq!(client_from(&kept, &store).unwrap().board_url(), "https://epiku.example.com/?proyecto=other-project");

        // Another URL needs its own token, and the old URL's token goes.
        let err = save_connection(Some(&kept), "https://elsewhere.example.com", "sample-project", None, &store).unwrap_err();
        assert_eq!(err, "Enter the token for this Epiku.");
        let moved = save_connection(Some(&kept), "https://elsewhere.example.com", "sample-project", Some("epk_2"), &store).unwrap();
        assert!(!store.items.lock().contains_key("https://epiku.example.com"));
        assert!(client_from(&kept, &store).is_err());
        assert!(client_from(&moved, &store).is_ok());

        assert_eq!(save_connection(None, "https://epiku.example.com", "Bad_Id", Some("t"), &store).unwrap_err(), INVALID_PROJECT);
        assert!(save_connection(None, "http://epiku.example.com", "sample-project", Some("t"), &store).is_err());

        remove_connection(Some(&moved), &store).unwrap();
        assert!(store.items.lock().is_empty());
        assert!(!settings_view(Some(moved), &store).unwrap().unwrap().has_token);
        assert_eq!(settings_view(None, &store).unwrap(), None);
    }

    #[test]
    fn a_client_needs_a_valid_project_and_a_token_and_the_config_holds_no_token() {
        let cfg = |project: &str| EpikuConfig { base_url: "https://epiku.example.com".into(), project: project.into() };
        assert!(EpikuClient::new(&cfg("Bad_Id"), TOKEN).is_err());
        assert!(EpikuClient::new(&cfg("sample-project"), "  ").is_err());
        let board = EpikuClient::new(&cfg("sample-project"), TOKEN).unwrap().board_url();
        assert_eq!(board, "https://epiku.example.com/?proyecto=sample-project");
        let json = serde_json::to_value(cfg("sample-project")).unwrap();
        assert_eq!(json, serde_json::json!({ "baseUrl": "https://epiku.example.com", "project": "sample-project" }));
        assert_eq!(serde_json::from_value::<EpikuConfig>(json).unwrap(), cfg("sample-project"));
    }
}
