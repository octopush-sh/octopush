//! When the stored claude.ai sign-in ends: the latest `credential_expires_at`
//! a CLI stage's `result` event reported (Claude Code 2.1.318+), kept in
//! `app_meta` (`claude_login:expiry`) with the moment it was seen.
//!
//! No outbound traffic and no credential reads: the date is what Claude Code
//! already streams to the stage. Older CLIs never send it, so nothing is
//! stored and every reader keeps its old behaviour.

use crate::agent_adapter::ClaudeLoginProbe;
use crate::db::Db;
use crate::error::AppResult;
use serde::{Deserialize, Serialize};

/// Event name: a stage reported the sign-in end (mirrors `LOGIN_EVENT` in
/// `src/lib/claudeLogin.ts`). Payload `{ expiresAt: number }` (epoch seconds).
pub const LOGIN_EVENT: &str = "claude-login://updated";

const KEY: &str = "claude_login:expiry";

/// Within this many days of the end, Readiness and the notes turn amber.
pub const WARN_DAYS: i64 = 10;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LoginExpiry {
    /// When the sign-in ends, epoch seconds.
    pub expires_at: i64,
    /// When a stage reported it, RFC3339 UTC.
    pub seen_at: String,
}

/// Where the sign-in stands at `now` (epoch seconds).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LoginState {
    /// More than [`WARN_DAYS`] away.
    Ok,
    /// Within [`WARN_DAYS`].
    EndingSoon,
    Ended,
}

pub fn state(expires_at: i64, now: i64) -> LoginState {
    if expires_at <= now {
        LoginState::Ended
    } else if expires_at - now <= WARN_DAYS * 86_400 {
        LoginState::EndingSoon
    } else {
        LoginState::Ok
    }
}

/// Store the latest reported end, stamped `seen_at`. The latest report wins:
/// signing in again moves the date forward. An end still ahead also lifts a
/// stage's sign-in stop ([`clear_stopped`]): the sign-in works again.
pub fn record(db: &Db, expires_at: i64, seen_at: &str) -> AppResult<()> {
    let v = LoginExpiry { expires_at, seen_at: seen_at.to_string() };
    db.meta_set(KEY, &serde_json::to_string(&v)?)?;
    if expires_at > chrono::Utc::now().timestamp() {
        clear_stopped(db)?;
    }
    Ok(())
}

// ─── A stage stopped by an expired sign-in (#1501) ───────────────────────

const STOPPED_KEY: &str = "claude_login:stopped";

/// A Claude Code stage stopped because its sign-in expired, at `at` (epoch
/// seconds). Routines hold their Claude Code fires until a sign-in check
/// passes ([`sign_in_check`]).
pub fn mark_stopped(db: &Db, at: i64) -> AppResult<()> {
    db.meta_set(STOPPED_KEY, &at.to_string())
}

/// When a stage last stopped on an expired sign-in, while no check has
/// passed since; `None` otherwise.
pub fn stopped(db: &Db) -> AppResult<Option<i64>> {
    Ok(db.meta_get(STOPPED_KEY)?.and_then(|v| v.trim().parse().ok()))
}

/// A sign-in check passed, or a stage reported a sign-in end still ahead.
pub fn clear_stopped(db: &Db) -> AppResult<()> {
    db.meta_delete(STOPPED_KEY)
}

/// What one `claude auth status --json` says about signing in again:
/// `Some(false)` when it is signed out or its sign-in end is past,
/// `Some(true)` when it is signed in (with an end ahead, or none given),
/// `None` when nothing is known (not found, timed out, unreadable). Pure.
pub fn sign_in_check(s: crate::agent_adapter::ClaudeSignIn, now: i64) -> Option<bool> {
    if s.logged_in == Some(false) {
        return Some(false);
    }
    match s.login {
        ClaudeLoginProbe::SignedOut => Some(false),
        ClaudeLoginProbe::SignedIn(end) => Some(end > now),
        ClaudeLoginProbe::Unknown => s.logged_in,
    }
}

/// Run the Readiness sign-in check (`claude auth status`, up to 15 s), keep
/// what it says as Readiness does ([`apply_probe`]), and lift the stop when
/// it passes. Returns [`sign_in_check`]'s answer. Blocking.
pub fn recheck(db: &std::sync::Arc<parking_lot::Mutex<Db>>) -> Option<bool> {
    let probe = crate::agent_adapter::probe_claude_sign_in();
    let now = chrono::Utc::now().timestamp();
    let ok = sign_in_check(probe, now);
    let seen_at = chrono::Utc::now().to_rfc3339();
    let db = db.lock();
    if let Err(e) = apply_probe(&db, probe.login, &seen_at) {
        tracing::warn!(error = %e, "sign-in check: storing the sign-in end failed");
    }
    if ok == Some(true) {
        if let Err(e) = clear_stopped(&db) {
            tracing::warn!(error = %e, "sign-in check: lifting the stop failed");
        }
    }
    ok
}

/// Forget the stored end: a Claude Code stage ran as an API-key session, so
/// stages no longer use the sign-in and none will report a new date, or
/// `claude auth status` said signed out ([`apply_probe`]).
pub fn clear(db: &Db) -> AppResult<()> {
    db.meta_delete(KEY)
}

/// What a Readiness `claude auth status` answer does to the stored end:
/// signed in with a date records it; signed out clears it (no sign-in, so the
/// old date no longer applies); unknown leaves it. Returns the `expiresAt`
/// for a [`LOGIN_EVENT`] when something changed (`None` inside: cleared), so
/// the launcher and the sign-in notes agree with the row.
pub fn apply_probe(db: &Db, probe: ClaudeLoginProbe, seen_at: &str) -> AppResult<Option<Option<i64>>> {
    match probe {
        ClaudeLoginProbe::SignedIn(expires_at) => {
            record(db, expires_at, seen_at)?;
            Ok(Some(Some(expires_at)))
        }
        ClaudeLoginProbe::SignedOut if load(db)?.is_some() => {
            clear(db)?;
            Ok(Some(None))
        }
        ClaudeLoginProbe::SignedOut | ClaudeLoginProbe::Unknown => Ok(None),
    }
}

/// The stored end; `None` until a stage reported one (or if unreadable).
pub fn load(db: &Db) -> AppResult<Option<LoginExpiry>> {
    Ok(db.meta_get(KEY)?.and_then(|v| serde_json::from_str(&v).ok()))
}

/// What `get_claude_login` returns: the stored end, key or not (see
/// [`has_anthropic_key`]).
pub fn shown(db: &Db) -> AppResult<Option<LoginExpiry>> {
    load(db)
}

/// An Anthropic key (settings or `ANTHROPIC_API_KEY`) is set; Readiness then
/// reports "API key" unless a sign-in end is stored. The key never hides the
/// end: Claude Code stages don't get the Settings key (`cli_runner`), so a
/// stored end means they run on the claude.ai sign-in.
pub fn has_anthropic_key() -> bool {
    #[cfg(test)]
    if let Some(v) = test_key_override::get() {
        return v;
    }
    crate::settings::get_anthropic_key().is_some_and(|k| !k.trim().is_empty())
}

/// Per-thread stand-in for the settings key, so tests never read `~/.octopush`.
#[cfg(test)]
pub mod test_key_override {
    use std::cell::Cell;
    thread_local! {
        static KEY_SET: Cell<Option<bool>> = const { Cell::new(None) };
    }
    pub fn get() -> Option<bool> {
        KEY_SET.with(|c| c.get())
    }
    pub fn set(v: Option<bool>) {
        KEY_SET.with(|c| c.set(v));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn state_turns_amber_within_ten_days_and_rouge_once_passed() {
        let now = 1_800_000_000;
        assert_eq!(state(now + 11 * 86_400, now), LoginState::Ok);
        assert_eq!(state(now + 10 * 86_400, now), LoginState::EndingSoon);
        assert_eq!(state(now + 60, now), LoginState::EndingSoon);
        assert_eq!(state(now, now), LoginState::Ended);
        assert_eq!(state(now - 86_400, now), LoginState::Ended);
    }

    #[test]
    fn the_latest_report_is_kept() {
        let tmp = tempfile::NamedTempFile::new().unwrap();
        let db = Db::open(tmp.path()).unwrap();
        assert_eq!(load(&db).unwrap(), None);
        record(&db, 100, "2026-11-01T00:00:00Z").unwrap();
        record(&db, 900, "2026-11-02T00:00:00Z").unwrap();
        assert_eq!(load(&db).unwrap(), Some(LoginExpiry { expires_at: 900, seen_at: "2026-11-02T00:00:00Z".into() }));
        clear(&db).unwrap();
        assert_eq!(load(&db).unwrap(), None);
        clear(&db).unwrap();
    }

    #[test]
    fn a_sign_in_stop_holds_until_a_check_or_a_stage_reports_a_sign_in_ahead() {
        let tmp = tempfile::NamedTempFile::new().unwrap();
        let db = Db::open(tmp.path()).unwrap();
        let now = chrono::Utc::now().timestamp();
        assert_eq!(stopped(&db).unwrap(), None);
        mark_stopped(&db, 1_800_000_000).unwrap();
        assert_eq!(stopped(&db).unwrap(), Some(1_800_000_000));
        // The stage that stopped may report its own, past, end: the stop stands.
        record(&db, now - 60, "2026-12-08T02:10:00Z").unwrap();
        assert_eq!(stopped(&db).unwrap(), Some(1_800_000_000));
        // Signed in again: a later stage (or the check) reports an end ahead.
        record(&db, now + 30 * 86_400, "2026-12-09T08:00:00Z").unwrap();
        assert_eq!(stopped(&db).unwrap(), None);
        mark_stopped(&db, 1).unwrap();
        clear_stopped(&db).unwrap();
        assert_eq!(stopped(&db).unwrap(), None);
    }

    #[test]
    fn the_sign_in_check_fails_only_on_a_clear_no() {
        use crate::agent_adapter::ClaudeSignIn;
        let now = 1_800_000_000;
        let probe = |logged_in: Option<bool>, login: ClaudeLoginProbe| ClaudeSignIn { found: true, timed_out: false, logged_in, login };
        assert_eq!(sign_in_check(probe(Some(false), ClaudeLoginProbe::SignedOut), now), Some(false));
        assert_eq!(sign_in_check(probe(Some(false), ClaudeLoginProbe::Unknown), now), Some(false));
        assert_eq!(sign_in_check(probe(Some(true), ClaudeLoginProbe::SignedIn(now - 1)), now), Some(false), "its end is past");
        assert_eq!(sign_in_check(probe(Some(true), ClaudeLoginProbe::SignedIn(now + 3_600)), now), Some(true));
        assert_eq!(sign_in_check(probe(None, ClaudeLoginProbe::SignedIn(now + 3_600)), now), Some(true));
        assert_eq!(sign_in_check(probe(Some(true), ClaudeLoginProbe::Unknown), now), Some(true), "an older CLI gives no end");
        assert_eq!(sign_in_check(probe(None, ClaudeLoginProbe::Unknown), now), None);
        let timed_out = ClaudeSignIn { found: true, timed_out: true, logged_in: None, login: ClaudeLoginProbe::Unknown };
        assert_eq!(sign_in_check(timed_out, now), None);
    }

    #[test]
    fn get_claude_login_returns_the_stored_end_when_a_key_is_set() {
        let tmp = tempfile::NamedTempFile::new().unwrap();
        let db = Db::open(tmp.path()).unwrap();
        record(&db, 900, "2026-11-02T00:00:00Z").unwrap();
        test_key_override::set(Some(true));
        assert!(has_anthropic_key());
        let got = shown(&db).unwrap();
        test_key_override::set(None);
        assert_eq!(got, Some(LoginExpiry { expires_at: 900, seen_at: "2026-11-02T00:00:00Z".into() }));
    }
}
