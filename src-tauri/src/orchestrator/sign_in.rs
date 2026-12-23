//! A stage stopped by an expired Claude sign-in (#1501).
//!
//! Since Claude Code 2.1.340 a stage whose Team or Enterprise login expires
//! usually stops instead of carrying on on a saved Console sign-in
//! (`cli_runner::apply_sign_in_expired`). No retry or model fixes that, so the
//! drive never escalates it: the stage keeps its spend and its session, the
//! run waits for the director, and Routines hold their Claude Code fires
//! (`claude_login::mark_stopped`). Resume first runs Readiness's
//! `claude auth status` check (`commands::resolve_checkpoint`), then
//! continues the same session.

use chrono::Utc;

use crate::orchestrator::cli_runner::is_sign_in_expired;
use crate::orchestrator::Orchestrator;

/// The journal line of the park: the stop, and that nothing after it ran on
/// another sign-in, so the ledger's spend for the stage is the plan's alone.
pub const SIGN_IN_PARK_NOTICE: &str =
    "Parked: Claude sign-in expired. Claude Code stopped here, so nothing after this ran on another sign-in. Run `claude auth login`, then Resume.";

/// What a Resume refused by the sign-in check says.
pub const STILL_SIGNED_OUT: &str =
    "Claude Code still isn't signed in. Run `claude auth login` in a terminal, then resume.";

/// Whether the stages of a run, `(status, error)` each, hold one an expired
/// sign-in stopped. Pure.
pub fn holds_sign_in_stop<'a>(stages: impl IntoIterator<Item = (&'a str, Option<&'a str>)>) -> bool {
    stages
        .into_iter()
        .any(|(status, error)| status == "failed" && error.is_some_and(is_sign_in_expired))
}

impl Orchestrator {
    /// Park `run_id` after `stage_id` stopped on an expired sign-in: journal
    /// it and hold Routines until a sign-in check passes. Best effort: the
    /// halt itself is already recorded.
    pub(crate) fn park_for_sign_in(&self, run_id: &str, stage_id: &str) {
        if let Err(e) = crate::claude_login::mark_stopped(&self.db.lock(), Utc::now().timestamp()) {
            tracing::warn!(run_id = %run_id, error = %e, "sign-in stop: marking it failed");
        }
        self.journal_notice(run_id, stage_id, SIGN_IN_PARK_NOTICE);
    }

    /// Whether `run_id` holds a stage an expired sign-in stopped.
    pub fn run_holds_sign_in_stop(&self, run_id: &str) -> bool {
        let Ok(stages) = self.db.lock().list_run_stages(run_id) else {
            return false;
        };
        holds_sign_in_stop(stages.iter().map(|s| (s.status.as_str(), s.error.as_deref())))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::orchestrator::cli_runner::{SIGN_IN_EXPIRED, SIGN_IN_EXPIRED_LINE};

    #[test]
    fn only_a_stopped_stage_with_the_marker_holds_the_run() {
        let marked = format!("{SIGN_IN_EXPIRED_LINE}\n{SIGN_IN_EXPIRED}\nOAuth token has expired");
        assert!(holds_sign_in_stop([("done", None), ("failed", Some(marked.as_str()))]));
        // A stage already reset for the Resume doesn't hold it any more.
        assert!(!holds_sign_in_stop([("pending", Some(marked.as_str()))]));
        // The words alone, without the marker, are another halt.
        assert!(!holds_sign_in_stop([("failed", Some("OAuth token has expired · Please run /login"))]));
        assert!(!holds_sign_in_stop(std::iter::empty()));
    }

    #[test]
    fn the_copy_names_the_fix() {
        // The one sign-in command every hint names (#1570).
        let login = crate::readiness::CLAUDE_LOGIN;
        assert!(SIGN_IN_EXPIRED_LINE.contains(login));
        assert!(SIGN_IN_PARK_NOTICE.contains(login) && SIGN_IN_PARK_NOTICE.contains("another sign-in"));
        assert!(STILL_SIGNED_OUT.contains(login));
        assert!(![SIGN_IN_EXPIRED_LINE, SIGN_IN_PARK_NOTICE, STILL_SIGNED_OUT].iter().any(|s| s.contains("claude /login")));
    }
}
