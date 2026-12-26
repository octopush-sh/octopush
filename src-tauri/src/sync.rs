//! Cross-machine sync to Octopush's sync API (`octopush-api.vercel.app`) —
//! run history (Pro-real Part B: B1 metadata + B2 detail) and Library sync.
//!
//! **Opt-in, off by default.** Nothing in this module talks to the network
//! unless the user turned the matching toggle on (Settings › Account ›
//! Sync; persisted in `settings.json` as `historySyncEnabled` /
//! `librarySyncEnabled`, both `false` when absent) **and** holds the Pro
//! entitlement. Every network function re-checks the opt-in itself
//! ([`opted_in`]) as defense in depth, so a call site that forgets the gate
//! still sends nothing.
//!
//! What travels when on:
//! - **Run history** — each TERMINAL Direct run's metadata (task / status /
//!   cost / tokens / per-stage role+model+status / timestamps / workspace and
//!   machine name) **and** its detail: per-stage journals, artifact texts and
//!   worktree **diff snapshots** (capped — see [`enforce_detail_budget`]).
//!   Every credential the Secret guard recognises is withheld from both
//!   ([`push_runs_report`], [`build_run_detail`], `withhold.rs`, #1818).
//! - **Library** — custom pipelines and roles (definitions + tombstones), as
//!   they are: they come back to run, so nothing in them is withheld.
//!
//! The server owns each row by the authenticated Clerk principal and never
//! trusts the client for ownership. Terminal runs are immutable ⇒
//! append-only upsert by run id. Everything here is **best-effort**: a failed
//! sync never affects the run or the local library. Turning a toggle off stops
//! future uploads; it does not delete what was already synced (there is no
//! delete endpoint yet).
//!
//! The outcome of the last push per kind ([`SyncAttempt`]: time, outcome,
//! count, HTTP status — nothing else) is kept in memory and in `settings.json`
//! for the status line under each Sync toggle. What the service refused is
//! listed under it too: library items ([`LibraryRejection`], also kept in
//! `settings.json`) and runs or run details ([`HistoryRefusal`], in memory only).
//!
//! The run pull is incremental once it has been through the whole history
//! (#1613, [`pull_runs`]): it asks only for the runs pushed since the last
//! complete pull (`?since=`, the value kept per account in `settings.json`,
//! [`run_since`]) and merges them into the local mirror, the way the library
//! pull already did ([`pull_library`], [`library_since`]).
//!
//! Run details are healed after the launch pull ([`heal_run_details`],
//! #1624): the pull says which runs' details the account holds
//! (`has_detail`), and this Mac re-pushes only the missing ones among its
//! 10 newest terminal runs. While a credential saved in Octopush can't be
//! read, and so not looked for, nothing of a run is sent
//! ([`PushOutcome::Held`]): the next launch sends it, a detail held earlier
//! ([`SyncStatus::history_held_details`]) however many runs ended since.
//!
//! What the account holds is read by [`fetch_sync_summary`] (#1633), counts,
//! times and the names of the Macs the runs came from (#1940), when Settings ›
//! Account › Sync opens and after a sync there. It is behind the toggles like
//! every call here: with run-history and library sync both off it sends
//! nothing, and either one on is enough. It keeps the opt-in gate but not the Pro one, since the service answers Free
//! accounts too, so an account whose Pro lapsed with a sync still on can see
//! what is stored. It sends nothing but the session token.

use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::secret_scan::KnownSecret;
use crate::withhold::{Seen, Withholder};
use serde::{Deserialize, Serialize};

/// Production Octopush sync API (the same Vercel project as the billing webhook).
pub(crate) const SYNC_API_BASE: &str = "https://octopush-api.vercel.app";

/// Which cloud-sync stream a gate is about — each has its own user opt-in and
/// its own Pro feature.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SyncKind {
    /// Run-history sync (`history.sync`): metadata + journals/artifacts/diffs.
    History,
    /// Library sync (`library.sync`): custom pipelines & roles.
    Library,
}

impl SyncKind {
    /// The entitlement feature that must ALSO be granted.
    pub fn feature(self) -> &'static str {
        match self {
            SyncKind::History => crate::entitlement::feature::HISTORY_SYNC,
            SyncKind::Library => crate::entitlement::feature::LIBRARY_SYNC,
        }
    }

    /// Parse the IPC spelling (`"history"` / `"library"`).
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "history" => Some(SyncKind::History),
            "library" => Some(SyncKind::Library),
            _ => None,
        }
    }
}

/// Has the user turned this sync on? (Local settings read — no network.)
pub fn opted_in(kind: SyncKind) -> bool {
    crate::settings::sync_opted_in(kind)
}

/// The gate every call site uses: opted in (checked FIRST — a cheap local read
/// that also spares the keychain-backed entitlement lookup when off) and Pro.
pub fn sync_active(kind: SyncKind) -> bool {
    // Short-circuit: when off, the entitlement (keychain) is never consulted.
    opted_in(kind) && crate::entitlement::Entitlement::current().has_feature(kind.feature())
}

/// The error a pull/fetch returns when its sync is turned off — the network
/// is never touched.
pub fn sync_off_error(kind: SyncKind) -> AppError {
    AppError::Other(match kind {
        SyncKind::History => "History sync is off".into(),
        SyncKind::Library => "Library sync is off".into(),
    })
}

/// What a best-effort push did — lets tests prove the opt-in short-circuits
/// before any token lookup or request.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PushOutcome {
    /// The user has not opted in — nothing was read or sent.
    Disabled,
    /// Nothing to send — no request made.
    Empty,
    /// No valid session — no request made.
    SignedOut,
    /// Every request succeeded.
    Sent,
    /// A request failed (network or non-2xx); logged.
    Failed,
    /// A run detail push only ([`push_run_detail`]): not stored because the
    /// service refuses it, whether it named it in its answer's `refused` or
    /// this Mac didn't send it because the service would (over
    /// [`MAX_DETAIL_BYTES`]). Listed in [`SyncStatus`], never recorded as an
    /// attempt, and not a failure. A run push with some runs refused is
    /// still `Sent`: it stored the rest.
    Refused,
    /// Nothing of a run, or of its detail, was sent in this launch: a
    /// credential saved in Octopush couldn't be read, and so not looked for in
    /// it ([`SavedCredentials::unread`]). The next launch sends it. Never
    /// recorded as an attempt; Settings › Sync says that runs wait
    /// ([`SyncStatus::history_runs_held`]).
    Held,
}

impl PushOutcome {
    /// Whether the caller should report the push as having failed.
    pub fn is_failure(self) -> bool {
        matches!(self, PushOutcome::Failed | PushOutcome::SignedOut)
    }
}

/// Cap a single push batch to the server's documented limit.
pub(crate) const MAX_PUSH: usize = 500;

// ─── Last sync attempt (Settings › Account › Sync status line, #518) ─────────

/// How the last push attempt for one kind ended. Only a request that was
/// actually made records: `Disabled`, `Empty` and `SignedOut` never do (a
/// signed-out push only happens after the session was revoked and cleared, and
/// the owner-bound status then reads as off anyway).
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum AttemptOutcome {
    Sent,
    Failed,
}

/// The last push attempt for one sync kind. **Exactly these four fields** —
/// never a payload, a run title or an error body (privacy: this lands in
/// `settings.json`).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SyncAttempt {
    /// RFC3339 UTC, second precision.
    pub at: String,
    pub outcome: AttemptOutcome,
    /// Runs (history) or library items in the attempt.
    #[serde(default)]
    pub count: u32,
    /// The non-2xx status of a failed request; `None` for a network error and
    /// for every non-failure.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub http_status: Option<u16>,
}

/// One library item the sync service did not store (or that this Mac refused
/// to send because the service would not store it). Kept until a later push
/// of the same item is accepted, so the item stays **unsent** and Settings ›
/// Sync can name it. Stored in `settings.json`: kind, local id and the
/// service's reason code — never the item's data.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LibraryRejection {
    /// `"pipeline"` or `"role"`.
    pub kind: String,
    /// The pipeline id or role key (the push envelope's `item_id`).
    pub id: String,
    /// The service's reason code (`oversize`, `bad_stamp`, `future_stamp`, …).
    pub reason: String,
    /// The item's local display name. Filled in by `get_sync_status` from the
    /// local library when it answers; never recorded or written to disk.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

/// At most this many rejected items are remembered (oldest dropped first).
const MAX_LIBRARY_REJECTIONS_KEPT: usize = 50;

/// One run, or one run's detail, that the sync service did not store (or
/// that this Mac did not send because the service would refuse it), #1603.
/// Kept **in memory only** until a later push of the same run (or detail) is
/// stored, so Settings › Sync can say so; never written to `settings.json`.
/// The launch backfill re-pushes the newest runs, and the detail heal the
/// newest runs' details the account lacks ([`heal_run_details`]), so a
/// refusal among them is found again after a restart.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HistoryRefusal {
    /// `"run"` (its metadata, `POST /api/sync-runs`) or `"detail"` (its
    /// journals, artifacts and diffs, `POST /api/sync-run-detail`).
    pub kind: String,
    /// The run id.
    pub id: String,
    /// The service's reason code, an open set read as sent (`too_large`,
    /// `invalid_value`, `run_cap`, …).
    pub reason: String,
    /// For a detail refused because it still held a credential
    /// (`secret_in_detail`, octopush-api#71): the rule it matched, by the
    /// Secret guard's id, and its stage's index, `None` outside the stages.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rule: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stage: Option<u32>,
}

/// One run uploaded with credentials withheld (#1818), for Settings › Account
/// › Sync: its id and how many different ones. In memory only, like
/// [`HistoryRefusal`].
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HistoryWithheld {
    pub id: String,
    pub count: u32,
    /// Which ones, in what travels with its figures and in its detail: the
    /// two are uploaded apart, and one in both counts once.
    #[serde(skip)]
    in_run: Seen,
    #[serde(skip)]
    in_detail: Seen,
}

/// Which of a run's two uploads [`record_withheld`] is about.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Upload {
    /// `POST /api/sync-runs`: the figures, with the task and the names.
    Run,
    /// `POST /api/sync-run-detail`: the journals, artifacts and diffs.
    Detail,
}

/// What a [`HistoryRefusal`] is about.
pub const REFUSED_RUN: &str = "run";
pub const REFUSED_DETAIL: &str = "detail";

/// The reason of a new run refused because the account holds its run cap
/// (octopush-api#49): the account keeps the runs it already holds.
pub const RUN_CAP_REASON: &str = "run_cap";

/// The reason of a detail refused because the account doesn't hold its run
/// (octopush-api#52): the run's push failed, was refused, or hasn't landed
/// yet. **Transient**, unlike every other detail refusal: once the run is
/// stored, the pull shows its detail missing and the heal sends it again
/// (while the run is among this Mac's newest it looks at).
pub const UNKNOWN_RUN_REASON: &str = "unknown_run";

/// Is a detail refused for this reason refused for good, so that sending
/// the same detail again can't help (`too_large`, `invalid_value`)? Every
/// reason but [`UNKNOWN_RUN_REASON`] is: a reason this build doesn't know
/// is read as permanent, and a restart (the list is in memory only) tries
/// it once more.
pub fn detail_refused_for_good(reason: &str) -> bool {
    reason != UNKNOWN_RUN_REASON
}

/// At most this many refused runs, and separately this many refused
/// details, are remembered (oldest first out): one backfill's worth, so a
/// backfill refused at the run cap is counted in full, and the details of
/// those runs (refused `unknown_run`) never push them out.
const MAX_HISTORY_REFUSALS_KEPT: usize = MAX_PUSH;

/// The last attempt per kind — the wire shape of `get_sync_status` and the
/// `lastSyncAttempt` field of `settings.json`.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SyncStatus {
    #[serde(default)]
    pub history: Option<SyncAttempt>,
    #[serde(default)]
    pub library: Option<SyncAttempt>,
    /// Library items still unsent because the service refused them (#799).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub library_rejected: Vec<LibraryRejection>,
    /// Runs the service refused (#1603), kind `run`. Part of
    /// `get_sync_status`'s answer, but in memory only: [`Self::for_disk`]
    /// leaves it out of `settings.json` and [`Self::deserialize_lenient`]
    /// never reads it.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub history_refused: Vec<HistoryRefusal>,
    /// Run details the service refused (#1603), kind `detail`. A list of its
    /// own (#1624), so a run refused at the run cap, whose detail is then
    /// refused `unknown_run`, takes one slot in each list rather than two in
    /// one, and the run cap line's count stays whole. Also what the detail
    /// heal skips ([`detail_refused_for_good`]). In memory only, like
    /// `history_refused`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub history_detail_refused: Vec<HistoryRefusal>,
    /// The account's run cap, as the last run push answer gave it (`cap`,
    /// octopush-api#49), for the line a `run_cap` refusal shows. In memory
    /// only, like `history_refused`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history_run_cap: Option<u64>,
    /// The runs uploaded with credentials withheld (#1818).
    /// In memory only, like `history_refused`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub history_withheld: Vec<HistoryWithheld>,
    /// The runs whose detail waits ([`PushOutcome::Held`]), the first held
    /// first: ids alone. In `settings.json` too, so the next launch's heal
    /// sends each of them ([`heal_run_details`]); one leaves the list when its
    /// detail is sent or refused.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub history_held_details: Vec<String>,
    /// Whether a push of runs was held in this launch: it stays until the
    /// next one, which sends the newest runs again. In memory only, like
    /// `history_refused`.
    #[serde(default, skip_serializing_if = "is_false")]
    pub history_runs_held: bool,
}

impl SyncStatus {
    /// `settings.json`'s reader: any unreadable value falls back to the
    /// default, and one bad kind drops only that kind.
    pub fn deserialize_lenient<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let v = serde_json::Value::deserialize(d).unwrap_or(serde_json::Value::Null);
        let entry = |key: &str| {
            v.get(key)
                .cloned()
                .and_then(|e| serde_json::from_value::<Option<SyncAttempt>>(e).ok())
                .flatten()
        };
        let library_rejected = v
            .get("libraryRejected")
            .and_then(|r| r.as_array())
            .map(|rows| {
                rows.iter()
                    .filter_map(|r| serde_json::from_value::<LibraryRejection>(r.clone()).ok())
                    .map(|mut r| {
                        r.name = None; // names are never kept on disk
                        r
                    })
                    .take(MAX_LIBRARY_REJECTIONS_KEPT)
                    .collect()
            })
            .unwrap_or_default();
        let history_held_details = v
            .get("historyHeldDetails")
            .and_then(|r| r.as_array())
            .map(|ids| ids.iter().filter_map(|id| id.as_str().map(String::from)).take(MAX_HISTORY_REFUSALS_KEPT).collect())
            .unwrap_or_default();
        // `history_refused`, `history_detail_refused`, `history_run_cap`,
        // `history_withheld` and `history_runs_held` are in memory only:
        // never read from disk.
        Ok(SyncStatus {
            history: entry("history"),
            library: entry("library"),
            library_rejected,
            history_held_details,
            ..Default::default()
        })
    }

    pub fn is_empty(&self) -> bool {
        self.history.is_none()
            && self.library.is_none()
            && self.library_rejected.is_empty()
            && self.history_refused.is_empty()
            && self.history_detail_refused.is_empty()
            && self.history_run_cap.is_none()
            && self.history_withheld.is_empty()
            && self.history_held_details.is_empty()
            && !self.history_runs_held
    }

    /// Forget everything recorded for one kind (its last attempt and its
    /// refused items).
    pub fn clear(&mut self, kind: SyncKind) {
        self.set(kind, None);
        match kind {
            SyncKind::History => {
                self.history_refused.clear();
                self.history_detail_refused.clear();
                self.history_run_cap = None;
                self.history_withheld.clear();
                self.history_held_details.clear();
                self.history_runs_held = false;
            }
            SyncKind::Library => self.library_rejected.clear(),
        }
    }

    /// The same record without what stays in memory only, for `settings.json`.
    pub fn for_disk(self) -> Self {
        SyncStatus {
            history_refused: Vec::new(),
            history_detail_refused: Vec::new(),
            history_run_cap: None,
            history_withheld: Vec::new(),
            history_runs_held: false,
            ..self
        }
    }

    /// The runs whose detail the service refused for good
    /// ([`detail_refused_for_good`]): the detail heal doesn't send them
    /// again this session.
    pub fn details_refused_for_good(&self) -> std::collections::HashSet<String> {
        self.history_detail_refused
            .iter()
            .filter(|r| detail_refused_for_good(&r.reason))
            .map(|r| r.id.clone())
            .collect()
    }

    pub fn get(&self, kind: SyncKind) -> Option<&SyncAttempt> {
        match kind {
            SyncKind::History => self.history.as_ref(),
            SyncKind::Library => self.library.as_ref(),
        }
    }
    pub fn set(&mut self, kind: SyncKind, attempt: Option<SyncAttempt>) {
        match kind {
            SyncKind::History => self.history = attempt,
            SyncKind::Library => self.library = attempt,
        }
    }
}

/// Would replacing `prev` with `next` change what the user can see (outcome,
/// count, HTTP status, or the displayed minute)? A burst of identical pushes
/// within the same minute then writes `settings.json` once, not every time.
pub fn attempt_matters(prev: Option<&SyncAttempt>, next: &SyncAttempt) -> bool {
    let minute = |s: &str| s.get(..16).unwrap_or(s).to_string();
    match prev {
        None => true,
        Some(p) => {
            p.outcome != next.outcome
                || p.count != next.count
                || p.http_status != next.http_status
                || minute(&p.at) != minute(&next.at)
        }
    }
}

/// The in-memory record of the last attempt per kind, seeded from
/// `settings.json` on first use so it survives a restart. Writes to disk happen
/// off the push path ([`persist_status`]) and never fail a push.
pub mod status {
    use super::{SyncKind, SyncStatus};

    #[cfg(not(test))]
    static STORE: parking_lot::Mutex<Option<SyncStatus>> = parking_lot::const_mutex(None);

    #[cfg(not(test))]
    pub(crate) fn with<R>(f: impl FnOnce(&mut SyncStatus) -> R) -> R {
        let mut guard = STORE.lock();
        let store = guard.get_or_insert_with(|| {
            crate::settings::load_settings().map(|s| s.last_sync_attempt).unwrap_or_default()
        });
        f(store)
    }

    // Tests: per-thread and never seeded from (or written to) the developer's
    // real `~/.octopush/settings.json`.
    #[cfg(test)]
    thread_local! {
        static STORE: std::cell::RefCell<SyncStatus> = std::cell::RefCell::new(SyncStatus::default());
    }

    #[cfg(test)]
    pub(crate) fn with<R>(f: impl FnOnce(&mut SyncStatus) -> R) -> R {
        STORE.with(|s| f(&mut s.borrow_mut()))
    }

    /// The last attempt per kind, as recorded.
    pub fn snapshot() -> SyncStatus {
        with(|s| s.clone())
    }

    /// Drop one kind's record from memory (the caller clears disk, under the
    /// settings write lock).
    pub(crate) fn forget(kind: SyncKind) {
        with(|s| s.clear(kind));
    }
}

/// Fold one push's results into the unsent list: every item the service
/// accepted leaves it, every refused item joins it (or updates its reason).
/// Returns whether the list changed. Pure, so the merge rule is testable.
pub fn apply_library_rejections(
    list: &mut Vec<LibraryRejection>,
    accepted: &[(String, String)],
    rejected: Vec<LibraryRejection>,
) -> bool {
    let before = list.clone();
    list.retain(|r| !accepted.iter().any(|(k, i)| r.kind == *k && r.id == *i));
    for mut r in rejected {
        r.name = None;
        match list.iter_mut().find(|e| e.kind == r.kind && e.id == r.id) {
            Some(e) => e.reason = r.reason,
            None => list.push(r),
        }
    }
    if list.len() > MAX_LIBRARY_REJECTIONS_KEPT {
        let drop = list.len() - MAX_LIBRARY_REJECTIONS_KEPT;
        list.drain(..drop);
    }
    *list != before
}

/// Record which library items a push got stored and which were refused.
/// Records nothing once the toggle is off (same rule as [`record_push`]).
pub(crate) fn record_library_rejections(accepted: &[(String, String)], rejected: Vec<LibraryRejection>) {
    if !crate::settings::sync_flag_on(SyncKind::Library) {
        return;
    }
    let changed = status::with(|s| apply_library_rejections(&mut s.library_rejected, accepted, rejected));
    if changed {
        persist_status();
    }
}

/// Fold one run or detail push's results into a refused list: every
/// `(kind, run id)` the service stored leaves it, every refused one joins it
/// (or updates its reason). Returns whether the list changed. Pure; the
/// caller keeps runs and details in separate lists
/// ([`record_history_refusals`]).
pub fn apply_history_refusals(
    list: &mut Vec<HistoryRefusal>,
    stored: &[(&str, &str)],
    refused: Vec<HistoryRefusal>,
) -> bool {
    let before = list.clone();
    list.retain(|r| !stored.iter().any(|(k, i)| r.kind == *k && r.id == *i));
    for r in refused {
        match list.iter_mut().find(|e| e.kind == r.kind && e.id == r.id) {
            Some(e) => *e = r,
            None => list.push(r),
        }
    }
    if list.len() > MAX_HISTORY_REFUSALS_KEPT {
        let drop = list.len() - MAX_HISTORY_REFUSALS_KEPT;
        list.drain(..drop);
    }
    *list != before
}

/// Record which runs (or details) a push got stored and which were refused,
/// and the account's run cap when the answer gave it. A refused run goes to
/// `history_refused`, a refused detail to `history_detail_refused`, each
/// bounded on its own. In memory only, and nothing once the toggle is off.
pub(crate) fn record_history_refusals(
    stored: &[(&str, &str)],
    refused: Vec<HistoryRefusal>,
    run_cap: Option<u64>,
) {
    if !crate::settings::sync_flag_on(SyncKind::History) {
        return;
    }
    let (details, runs): (Vec<HistoryRefusal>, Vec<HistoryRefusal>) =
        refused.into_iter().partition(|r| r.kind == REFUSED_DETAIL);
    status::with(|s| {
        // `stored` is keyed by kind, so each list only drops its own entries.
        apply_history_refusals(&mut s.history_refused, stored, runs);
        apply_history_refusals(&mut s.history_detail_refused, stored, details);
        if run_cap.is_some() {
            s.history_run_cap = run_cap;
        }
    });
}

/// Record that the details of `runs` wait ([`PushOutcome::Held`]), bounded
/// like the refusals. Nothing once the toggle is off.
pub(crate) fn hold_details<'a>(runs: impl IntoIterator<Item = &'a String>) {
    if !crate::settings::sync_flag_on(SyncKind::History) {
        return;
    }
    let changed = status::with(|s| {
        let held = &mut s.history_held_details;
        let before = held.clone();
        for run in runs {
            if !held.contains(run) {
                held.push(run.clone());
            }
        }
        held.drain(..held.len().saturating_sub(MAX_HISTORY_REFUSALS_KEPT));
        *held != before
    });
    if changed {
        persist_status();
    }
}

/// The detail of `run_id` waits no more: it was sent, or it never will be.
fn release_detail(run_id: &str) {
    let changed = status::with(|s| {
        let before = s.history_held_details.len();
        s.history_held_details.retain(|id| id != run_id);
        s.history_held_details.len() != before
    });
    if changed {
        persist_status();
    }
}

/// Record which credentials a run, or its detail, was stored without
/// (#1818), in place of what the same upload said before. None in either: the
/// run leaves the list. In memory only, and nothing once the toggle is off.
pub(crate) fn record_withheld(run_id: &str, upload: Upload, seen: Seen) {
    if !crate::settings::sync_flag_on(SyncKind::History) {
        return;
    }
    status::with(|s| {
        let listed = s.history_withheld.iter().position(|w| w.id == run_id);
        if listed.is_none() && seen.is_empty() {
            return;
        }
        let mut run = match listed {
            Some(at) => s.history_withheld.remove(at),
            None => HistoryWithheld { id: run_id.to_string(), ..Default::default() },
        };
        match upload {
            Upload::Run => run.in_run = seen,
            Upload::Detail => run.in_detail = seen,
        }
        run.count = u32::try_from(run.in_run.count_with(&run.in_detail)).unwrap_or(u32::MAX);
        if run.count > 0 {
            s.history_withheld.push(run);
        }
        if s.history_withheld.len() > MAX_HISTORY_REFUSALS_KEPT {
            s.history_withheld.remove(0);
        }
    });
}

/// Record what a push did. `Disabled`, `Empty`, `SignedOut` and `Refused`
/// record nothing (a refused detail is listed instead, and nothing was
/// stored to count), and neither does an attempt that finishes after the user
/// turned the toggle off (checked here, and again under the settings write
/// lock when persisting).
pub(crate) fn record_push(kind: SyncKind, outcome: PushOutcome, count: usize, http_status: Option<u16>) {
    let outcome = match outcome {
        PushOutcome::Disabled | PushOutcome::Empty | PushOutcome::SignedOut | PushOutcome::Refused | PushOutcome::Held => return,
        PushOutcome::Sent => AttemptOutcome::Sent,
        PushOutcome::Failed => AttemptOutcome::Failed,
    };
    if !crate::settings::sync_flag_on(kind) {
        return;
    }
    let next = SyncAttempt {
        at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
        outcome,
        count: u32::try_from(count).unwrap_or(u32::MAX),
        http_status: if outcome == AttemptOutcome::Failed { http_status } else { None },
    };
    let changed = status::with(|s| {
        let changed = attempt_matters(s.get(kind), &next);
        s.set(kind, Some(next));
        changed
    });
    if changed {
        persist_status();
    }
}

/// A run-detail push is the second half of one run's upload: its metadata went
/// first (`push_runs`), so a *successful* detail push leaves an existing record
/// alone — it never turns "3 runs" into "1 run", and never hides a metadata
/// failure. A failed detail push records like any other, counting the one run
/// whose detail didn't go.
pub(crate) fn record_detail_push(outcome: PushOutcome, http_status: Option<u16>) {
    if outcome == PushOutcome::Sent && status::with(|s| s.history.is_some()) {
        return;
    }
    record_push(SyncKind::History, outcome, 1, http_status);
}

/// Fold the in-memory record into `settings` (called under the settings write
/// lock). A kind whose flag is off on disk is forgotten in memory and kept off
/// disk, so an attempt racing a toggle-off can never be re-added. The refused
/// runs and details stay in memory.
pub(crate) fn merge_status_into(settings: &mut crate::settings::AppSettings) {
    let prefs = settings.sync_prefs();
    for (kind, on) in [(SyncKind::History, prefs.history_sync), (SyncKind::Library, prefs.library_sync)] {
        if !on {
            status::forget(kind);
        }
    }
    settings.last_sync_attempt = status::snapshot().for_disk();
}

/// The background persist's write itself (a read-modify-write that refuses to
/// touch an unparseable `settings.json`).
pub(crate) fn persist_status_now() -> AppResult<()> {
    crate::settings::update_settings(merge_status_into)
}

/// Write the in-memory record to `settings.json` off the push path. The
/// snapshot is taken under the settings write lock, so the last write always
/// carries the newest record; a failure is logged and otherwise ignored.
pub(crate) fn persist_status() {
    if cfg!(test) {
        return; // tests never touch the real settings file
    }
    let job = || {
        if let Err(e) = persist_status_now() {
            tracing::debug!("sync status: could not persist the last attempt: {e}");
        }
    };
    match tokio::runtime::Handle::try_current() {
        Ok(handle) => {
            handle.spawn_blocking(job);
        }
        Err(_) => {
            std::thread::spawn(job);
        }
    }
}

/// The sync API base URL (tests point it at a local server).
fn api_base() -> String {
    #[cfg(test)]
    if let Some(base) = test_net::base() {
        return base;
    }
    SYNC_API_BASE.to_string()
}

/// The session's access token (tests inject one, or none). In the app this
/// reads the keychain, and refreshes an expired token.
async fn access_token() -> Option<String> {
    #[cfg(test)]
    {
        // Counted whether or not a token is injected, so a test can prove a
        // gate comes before the keychain read (#1653).
        test_net::count_token_read();
        if let Some(token) = test_net::token() {
            return token;
        }
    }
    crate::auth::current_access_token().await
}

/// Test-only, per-thread overrides of the sync API base URL and the access
/// token, so push outcomes can be exercised against a local server without
/// the keychain or the real service, and a count of the token reads.
#[cfg(test)]
pub mod test_net {
    use std::cell::{Cell, RefCell};
    thread_local! {
        static BASE: RefCell<Option<String>> = const { RefCell::new(None) };
        static TOKEN: RefCell<Option<Option<String>>> = const { RefCell::new(None) };
        static READS: Cell<usize> = const { Cell::new(0) };
        static ROTATE: Cell<bool> = const { Cell::new(false) };
    }
    pub fn base() -> Option<String> {
        BASE.with(|b| b.borrow().clone())
    }
    /// The injected token. Once [`rotate_tokens`] is on, read `n` (from 1)
    /// of an injected `t` answers `t-n`, as if each read had refreshed it.
    pub fn token() -> Option<Option<String>> {
        let token = TOKEN.with(|t| t.borrow().clone());
        if !ROTATE.with(|r| r.get()) {
            return token;
        }
        let n = READS.with(|r| r.get());
        token.map(|t| t.map(|t| format!("{t}-{n}")))
    }
    /// Sets both overrides, and starts the token count over (rotation off).
    pub fn set(base: Option<String>, token: Option<Option<String>>) {
        BASE.with(|b| *b.borrow_mut() = base);
        TOKEN.with(|t| *t.borrow_mut() = token);
        READS.with(|r| r.set(0));
        ROTATE.with(|r| r.set(false));
    }
    pub(crate) fn count_token_read() {
        READS.with(|r| r.set(r.get() + 1));
    }
    /// How many times the access token was read since [`set`].
    pub fn token_reads() -> usize {
        READS.with(|r| r.get())
    }
    /// Make every read of the injected token answer a new one (see [`token`]).
    pub fn rotate_tokens() {
        ROTATE.with(|r| r.set(true));
    }
}

// ─── Figures with no value (#1601) ───────────────────────────────────────────
//
// `#[serde(default)]` covers a missing field, not an explicit `null`. The
// service accepts `null` for a cost or a token count ("no figure"), and
// serde_json writes a non-finite `f64` as `null`, so a stored run can carry
// one. Read strictly, that `null` drops the whole run on pull.

/// Read a figure where `null` means "no figure": the type's zero.
fn null_as_zero<'de, D, T>(d: D) -> Result<T, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de> + Default,
{
    Ok(Option::<T>::deserialize(d)?.unwrap_or_default())
}

/// With `#[serde(default)]`: a missing field reads `None`, a `null` reads
/// `Some(None)`, a value reads `Some(Some(v))`.
fn present<'de, D, T>(d: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(d).map(Some)
}

/// A cost as it is sent: `None` when it has no finite value, which goes out
/// as 0.0 marked unpriced, never as the `null` serde_json would write.
fn finite_cost(cost: f64) -> Option<f64> {
    cost.is_finite().then_some(cost)
}

/// One synced run's metadata. This IS the wire + storage format — the server
/// stores the JSON blob verbatim, keyed by `run_id`, and the desktop's History
/// view renders it back. `snake_case` matches the server's `run_id`/`machine_id`
/// destructuring; every non-identity field is `#[serde(default)]` so an older
/// build can still parse a blob written by a newer one (forward-compat).
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct SyncRun {
    // `run_id` is the primary key — a blob without it is dropped on parse. Every
    // other field is `#[serde(default)]`, so a field a newer build dropped reads
    // its default. A `null` cost or token count is "no figure" (#1601): the
    // run's cost reads 0.0 (a stage with a `null` cost reads unpriced, see
    // [`SyncStage`]) and a token count reads 0, so the run is kept. Any other
    // wrong type still fails the run, and `pull_runs` skips it.
    pub run_id: String,
    #[serde(default)]
    pub machine_id: String,
    #[serde(default)]
    pub machine_name: Option<String>,
    #[serde(default)]
    pub workspace_name: Option<String>,
    #[serde(default)]
    pub task: String,
    #[serde(default)]
    pub status: String,
    #[serde(default, deserialize_with = "null_as_zero")]
    pub cost_usd: f64,
    #[serde(default, deserialize_with = "null_as_zero")]
    pub input_tokens: i64,
    #[serde(default, deserialize_with = "null_as_zero")]
    pub output_tokens: i64,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub finished_at: Option<String>,
    #[serde(default)]
    pub stages: Vec<SyncStage>,
    /// Whether the account holds this run's detail, as a pull states it
    /// (`has_detail`, octopush-api#50): what the detail heal reads
    /// ([`details_to_heal`]). `None` from an older service that doesn't send
    /// it, and for a value that isn't a boolean (never a reason to drop the
    /// run). The service's to state, so it is **never written**: not in a
    /// push (a run's payload and size are unchanged), not in the local mirror
    /// and not to the frontend. The service reads it when it answers, so it
    /// is current for every run a pull carries; an incremental pull
    /// ([`pull_runs`]) carries only the runs pushed since the last one, and
    /// says nothing of the others ([`details_to_heal`]).
    #[serde(default, skip_serializing, deserialize_with = "bool_or_none")]
    pub has_detail: Option<bool>,
}

/// Read a flag where anything but a boolean (a `null`, a number, a string)
/// reads `None`, so an odd value never fails the record it is on.
fn bool_or_none<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<bool>, D::Error> {
    Ok(serde_json::Value::deserialize(d)?.as_bool())
}

/// A compact per-stage summary — which role ran on which model, and its outcome.
/// The list-row summary only — the heavy per-stage detail (journals, artifacts,
/// diffs) travels separately as [`SyncRunDetail`], and only when opted in.
///
/// Read through [`SyncStageIn`] (`#[serde(from)]`), whose fields carry the
/// defaults: a field attribute here applies to writing only.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(from = "SyncStageIn")]
pub struct SyncStage {
    pub role: String,
    pub model: Option<String>,
    pub status: String,
    pub cost_usd: f64,
    /// On the summary stage [`cap_run_payload`] folds trailing stages into:
    /// at least one of them had no cost and a model this Mac can't price, so
    /// History keeps the run's "+ unpriced" (#978). Also on a stage whose cost
    /// had no figure (#1601): [`sync_stage_of`] sends a non-finite cost as
    /// 0.0 with this marker, and a `null` cost reads the same way. Sent only
    /// when true, so every other stage, and every run that isn't cut, goes out
    /// exactly as before; an older payload reads as false.
    #[serde(skip_serializing_if = "is_false")]
    pub includes_unpriced: bool,
}

/// How a [`SyncStage`] is read: the same fields, with the cost's `null`
/// told apart from a missing cost. A missing cost reads 0.0, as before; a
/// `null` one reads 0.0 marked unpriced, never as a free stage.
#[derive(Deserialize)]
struct SyncStageIn {
    #[serde(default)]
    role: String,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    status: String,
    #[serde(default, deserialize_with = "present")]
    cost_usd: Option<Option<f64>>,
    #[serde(default)]
    includes_unpriced: bool,
}

impl From<SyncStageIn> for SyncStage {
    fn from(s: SyncStageIn) -> Self {
        let no_figure = matches!(s.cost_usd, Some(None));
        SyncStage {
            role: s.role,
            model: s.model,
            status: s.status,
            cost_usd: s.cost_usd.flatten().unwrap_or(0.0),
            includes_unpriced: s.includes_unpriced || no_figure,
        }
    }
}

fn is_false(b: &bool) -> bool {
    !*b
}

/// A friendly label for this machine ("MacBook Pro"), for "from …" attribution.
pub fn machine_name_label() -> String {
    sysinfo::System::host_name().unwrap_or_else(|_| "Unknown machine".to_string())
}

// ─── B2: the heavy per-run detail (journals · artifacts · diffs) ────────────

/// Caps applied when BUILDING a detail payload (the server backstops at 1.5MB
/// per blob). Journals dominate volume, so they get per-stage entry AND byte
/// budgets; artifacts and diffs are head+tail capped like dossier sections.
const JOURNAL_ENTRIES_PER_STAGE: usize = 200;
const JOURNAL_BYTES_PER_STAGE: usize = 48_000;
const ARTIFACT_CAP_CHARS: usize = 16_000;
const DIFF_CAP_CHARS: usize = 96_000;

/// One synced run's full story: per-stage journals, artifact texts, and diff
/// snapshots. Pushed ONCE when the run turns terminal; fetched lazily when the
/// user opens the run in History on another machine. Same wire discipline as
/// [`SyncRun`]: snake_case, `run_id` is the only required field, everything
/// else `#[serde(default)]` for forward/back compat. Rendered as INERT TEXT.
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct SyncRunDetail {
    pub run_id: String,
    #[serde(default)]
    pub stages: Vec<SyncStageDetail>,
    /// How many different credentials its texts held, each written as
    /// `[redacted]` in them (#1818). Left out when there were none.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub withheld: u32,
}

fn is_zero(n: &u32) -> bool {
    *n == 0
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct SyncStageDetail {
    #[serde(default)]
    pub position: i64,
    #[serde(default)]
    pub role: String,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub status: String,
    /// A `null` (no figure, #1601) reads 0.0 rather than failing the detail.
    #[serde(default, deserialize_with = "null_as_zero")]
    pub cost_usd: f64,
    #[serde(default)]
    pub error: Option<String>,
    /// The stage artifact's human-readable text (plan/review/summary), capped.
    #[serde(default)]
    pub artifact: Option<String>,
    /// The persisted work journal — LiveEntry-shaped JSON values plus
    /// `{kind:"reset"}` markers, passed through verbatim (capped). The
    /// receiving view renders known kinds as inert text and skips the rest.
    #[serde(default)]
    pub journal: Vec<serde_json::Value>,
    /// The worktree diff snapshot as this stage left it, capped.
    #[serde(default)]
    pub diff: Option<String>,
}

/// Head+tail cap on char boundaries — intent and conclusions survive,
/// boilerplate middles drop (the dossier `cap_section` convention).
fn cap_str(s: &str, max: usize) -> String {
    if s.len() <= max {
        return s.to_string();
    }
    let head_budget = max * 3 / 4;
    let tail_budget = max - head_budget;
    let mut head_end = head_budget.min(s.len());
    while !s.is_char_boundary(head_end) {
        head_end -= 1;
    }
    let mut tail_start = s.len() - tail_budget;
    while !s.is_char_boundary(tail_start) {
        tail_start += 1;
    }
    format!(
        "{}\n… [truncated for sync — beginning and end preserved] …\n{}",
        &s[..head_end],
        &s[tail_start..]
    )
}

/// One journal entry's own text budget. Entries are persisted UNCAPPED (a
/// plan/report stage's final message can exceed the whole per-stage budget),
/// so without a per-entry cap one oversized newest line would empty the
/// journal (the budget loop broke on it before admitting anything).
const JOURNAL_ENTRY_TEXT_CAP: usize = 6_000;

/// Serialized whole-payload budget, under the service's [`MAX_DETAIL_BYTES`]
/// with headroom. Enforced by degradation (oldest diffs drop first, then
/// oldest journals) — a many-stage run must arrive trimmed, not be refused.
pub(crate) const DETAIL_TOTAL_BUDGET: usize = 1_200_000;

/// The most a run detail may be on the service (octopush-api#47): the UTF-8
/// bytes of its `data` JSON. A bigger one is answered 200 with the run named
/// in `refused` (`too_large`) and not stored, so this Mac never sends one
/// ([`push_run_detail`]). Measured as serde_json writes it ([`detail_json_len`]),
/// which is close to, not exactly, what the service measures (its
/// `JSON.stringify`): a whole float is written `0.0` where the service writes
/// `0` (2 bytes more), but a float in [1e-6, 1e-5) is written `3.2e-6` where
/// the service writes `0.0000032` (up to 4 bytes fewer), and one in
/// [1e16, 1e21) in exponent form too. So a detail within a few bytes of the
/// limit can pass here and still be refused `too_large` by the service,
/// which names it in its answer: it is then listed like any refused detail.
pub(crate) const MAX_DETAIL_BYTES: usize = 1_500_000;

/// A detail's size as the service measures it, see [`MAX_DETAIL_BYTES`].
pub(crate) fn detail_json_len(detail: &SyncRunDetail) -> usize {
    json_len(detail)
}

/// The bytes serde_json writes for `value`, counted without building the
/// string: `serde_json::to_string(value)`'s length, or `usize::MAX` if it
/// can't be written.
fn json_len<T: Serialize + ?Sized>(value: &T) -> usize {
    struct ByteCount(usize);
    impl std::io::Write for ByteCount {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0 += buf.len();
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let mut count = ByteCount(0);
    match serde_json::to_writer(&mut count, value) {
        Ok(()) => count.0,
        Err(_) => usize::MAX,
    }
}

/// One run's detail as it is uploaded: every stage's journal, artifact and
/// diff with their credentials withheld (`withhold.rs`, #1818), cut to size.
/// `log` reads one stage's journal, under its own short lock: the string work
/// is all outside it. `saved` are the credentials saved in Octopush
/// ([`saved_credentials`]). The rows are only read: this Mac keeps the
/// original.
pub fn build_run_detail(
    run_id: String,
    stages: &[crate::db::RunStageRow],
    mut log: impl FnMut(&str) -> Vec<String>,
    saved: &SavedCredentials,
) -> TrimmedDetail {
    let mut withholder = Withholder::new(&saved.known);
    let stages = stages.iter().map(|s| build_stage_detail(s, log(&s.id), &mut withholder)).collect();
    let withheld = u32::try_from(withholder.count()).unwrap_or(u32::MAX);
    let trimmed = enforce_detail_budget(SyncRunDetail { run_id, stages, withheld });
    TrimmedDetail { seen: withholder.into_seen(), unread: saved.unread, ..trimmed }
}

/// Withhold the credentials of everything a run's metadata says in words
/// (#1818): its task, the workspace's and this Mac's names, and each stage's
/// role and model. Answers which. Every field is named here, so a new one
/// doesn't compile until someone says whether it is words.
pub(crate) fn withhold_run(run: &mut SyncRun, known: &[KnownSecret]) -> Seen {
    let SyncRun {
        task,
        workspace_name,
        machine_name,
        stages,
        // The app's own ids, words, times and figures.
        run_id: _,
        machine_id: _,
        status: _,
        cost_usd: _,
        input_tokens: _,
        output_tokens: _,
        created_at: _,
        finished_at: _,
        has_detail: _,
    } = run;
    let mut texts = vec![task];
    texts.extend([workspace_name, machine_name].into_iter().flatten());
    for stage in stages {
        let SyncStage { role, model, status: _, cost_usd: _, includes_unpriced: _ } = stage;
        texts.push(role);
        texts.extend(model.as_mut());
    }
    let mut withholder = Withholder::new(known);
    for text in texts {
        *text = withholder.text(text);
    }
    withholder.into_seen()
}

/// The credentials saved in Octopush, which an uploaded run never carries:
/// from `settings.json`, the provider keys, the git hosts' tokens and the
/// Jira token; from the Keychain, the Epiku token and the values the MCP
/// servers of Settings (`~/.claude/mcp.json`) are started with. Read once per
/// push, and only with sync on.
pub fn saved_credentials() -> SavedCredentials {
    #[cfg(test)]
    if crate::settings::test_settings_path::get().is_none() {
        return SavedCredentials::default(); // never the developer's own settings
    }
    let settings = crate::settings::load_settings().unwrap_or_default();
    let mut known = crate::secret_scan::known_secrets_from(&settings);
    #[cfg(test)]
    let (servers, mcp, epiku) = test_keychain::get();
    #[cfg(not(test))]
    let (servers, mcp, epiku) = (
        crate::mcp::read_user_config(),
        crate::mcp::secrets::keychain(),
        crate::issue_tracker::epiku::token_store(),
    );
    // With no list of the servers, nothing says which values are theirs.
    let unlisted = servers.is_err();
    let (kept, unread) =
        crate::secret_scan::known_secrets_in_keychain(&settings, &servers.unwrap_or_default(), &*mcp, &*epiku);
    known.extend(kept);
    SavedCredentials { known, unread: unread || unlisted }
}

/// What [`saved_credentials`] read.
#[derive(Default)]
pub struct SavedCredentials {
    pub known: Vec<KnownSecret>,
    /// One of them couldn't be read, so it can't be looked for.
    pub unread: bool,
}

/// Test-only, per-thread stand-in for Settings' MCP servers and the two
/// Keychain services [`saved_credentials`] reads: empty unless a test sets
/// it, never this Mac's own.
#[cfg(test)]
pub mod test_keychain {
    use crate::mcp::{secrets::{MemoryStore, SecretStore}, McpServerConfig};
    use std::{cell::RefCell, collections::HashMap, sync::Arc};
    type Kept = (Result<HashMap<String, McpServerConfig>, String>, Arc<dyn SecretStore>, Arc<dyn SecretStore>);
    thread_local! {
        static KEPT: RefCell<Option<Kept>> = const { RefCell::new(None) };
    }
    pub fn set(kept: Option<Kept>) {
        KEPT.with(|k| *k.borrow_mut() = kept);
    }
    pub(super) fn get() -> Kept {
        let none = || (Ok(HashMap::new()), Arc::new(MemoryStore::default()) as _, Arc::new(MemoryStore::default()) as _);
        KEPT.with(|k| k.borrow().clone()).unwrap_or_else(none)
    }
}

/// Run `work`, a run's string work, without holding up the runtime: a large
/// run's texts take a while to read, and so do a backfill's 500 tasks.
pub(crate) fn off_the_runtime<R>(work: impl FnOnce() -> R) -> R {
    use tokio::runtime::{Handle, RuntimeFlavor};
    match Handle::try_current().map(|h| h.runtime_flavor()) {
        Ok(RuntimeFlavor::MultiThread) => tokio::task::block_in_place(work),
        _ => work(),
    }
}

/// Build ONE stage's detail from its row + raw journal lines. Pure — no DB
/// access — so the caller can read each stage's journal under its own short
/// lock and do all the string work outside (the global DB mutex must stay
/// short: every live run://log line of every other run takes it). Each text
/// has its credentials withheld BEFORE it is cut: a cut through a key would
/// leave a piece no rule knows.
pub fn build_stage_detail(
    s: &crate::db::RunStageRow,
    raw_log: Vec<String>,
    withholder: &mut Withholder,
) -> SyncStageDetail {
    // Journal: newest entries win the budget (the tail explains the outcome);
    // oversized text entries are truncated rather than sinking the whole
    // journal; malformed lines are skipped WITHOUT consuming an entry slot.
    let mut journal: Vec<serde_json::Value> = Vec::new();
    let mut bytes = 0usize;
    for line in raw_log.iter().rev() {
        if journal.len() >= JOURNAL_ENTRIES_PER_STAGE {
            break;
        }
        let Ok(mut v) = serde_json::from_str::<serde_json::Value>(line) else {
            continue; // malformed — skip, don't burn an entry slot
        };
        // Only the check at a batch's end reads which files an edit changed
        // (#1944): they stay on this Mac.
        if let Some(entry) = v.as_object_mut() {
            entry.remove("files");
            entry.remove("filesCut");
        }
        withholder.entry(&mut v);
        // Cap the entry's own text so no single line can dominate (or, worse,
        // exceed) the per-stage budget.
        if let Some(text) = v.get("text").and_then(|t| t.as_str()) {
            if text.len() > JOURNAL_ENTRY_TEXT_CAP {
                let capped = cap_str(text, JOURNAL_ENTRY_TEXT_CAP);
                v["text"] = serde_json::Value::String(capped);
            }
        }
        let size = v.to_string().len();
        if bytes + size > JOURNAL_BYTES_PER_STAGE {
            break; // older entries only from here — the budget is spent
        }
        bytes += size;
        journal.push(v);
    }
    journal.reverse(); // back to chronological order

    // Artifact: the human-readable text inside the StageArtifact JSON;
    // a legacy/opaque artifact falls back to its raw (capped) form.
    let artifact = s.artifact.as_deref().map(|json| {
        let text = serde_json::from_str::<crate::orchestrator::types::StageArtifact>(json)
            .map(|a| a.text)
            .unwrap_or_else(|_| json.to_string());
        cap_str(&withholder.text(&text), ARTIFACT_CAP_CHARS)
    });

    SyncStageDetail {
        position: s.position,
        role: withholder.text(&s.role),
        model: Some(withholder.text(&s.agent_model)),
        status: s.status.clone(),
        // Never `null` on the wire (#1601). The detail has no marker of its
        // own; the run's stage summary carries it ([`sync_stage_of`]).
        cost_usd: finite_cost(s.cost_usd).unwrap_or(0.0),
        error: s.error.as_deref().map(|e| cap_str(&withholder.cut_text(e), 2_000)),
        artifact,
        journal,
        diff: s.diff_snapshot.as_deref().map(|d| cap_str(&withholder.diff(d), DIFF_CAP_CHARS)),
    }
}

/// Enforce the whole-payload budget by degradation, never by a refusal at
/// the server: drop diffs oldest-first, then journals oldest-first, then
/// artifacts oldest-first. The story survives trimmed. A run with hundreds of
/// stages can still be over budget after all three (its stage rows and errors
/// alone); [`push_run_detail`] then keeps it on this Mac when it is over
/// [`MAX_DETAIL_BYTES`]. Answers the detail with the size the trim measured,
/// so the push doesn't measure it again (#1642).
pub fn enforce_detail_budget(mut detail: SyncRunDetail) -> TrimmedDetail {
    let bytes = trim_detail(&mut detail, DETAIL_TOTAL_BUDGET);
    TrimmedDetail { detail, bytes, seen: Seen::default(), unread: false }
}

/// A run detail past [`enforce_detail_budget`], the only way to make one,
/// with its size as the trim measured it ([`detail_json_len`]). Read-only:
/// nothing can change the detail without its size, so [`push_run_detail`]
/// takes the size as given rather than measuring the detail a second time.
#[derive(Clone, Debug)]
pub struct TrimmedDetail {
    detail: SyncRunDetail,
    bytes: usize,
    /// The credentials withheld from it, for [`record_withheld`].
    seen: Seen,
    /// [`SavedCredentials::unread`]: it isn't sent.
    unread: bool,
}

impl TrimmedDetail {
    /// The detail's [`detail_json_len`], `usize::MAX` if it can't be written.
    pub fn bytes(&self) -> usize {
        self.bytes
    }

    /// A detail whose size can't be measured ([`json_len`] answered
    /// `usize::MAX`), which no real detail is: the push's refusal of one is
    /// tested with this.
    #[cfg(test)]
    pub(crate) fn unmeasured(detail: SyncRunDetail) -> Self {
        TrimmedDetail { detail, bytes: usize::MAX, seen: Seen::default(), unread: false }
    }
}

impl std::ops::Deref for TrimmedDetail {
    type Target = SyncRunDetail;
    fn deref(&self) -> &SyncRunDetail {
        &self.detail
    }
}

/// [`enforce_detail_budget`] against `budget`; answers the trimmed detail's
/// size ([`detail_json_len`]). The detail is measured once; each field
/// dropped then takes its own bytes off that size and adds what it is
/// written as once dropped (`null`, `[]`). That is exact because every field
/// of a [`SyncStageDetail`] is always written, under its key, whatever its
/// value: a drop changes only that value's bytes. So the trim costs about
/// the detail's size once, not once per stage: measuring the whole detail
/// again after each stage made an 800-stage detail take about a minute in a
/// debug build (#1626). It drops the same fields, in the same order, and
/// stops at the same one as that trim did.
pub(crate) fn trim_detail(detail: &mut SyncRunDetail, budget: usize) -> usize {
    let mut size = detail_json_len(detail);
    if size <= budget {
        return size;
    }
    if size == usize::MAX {
        // Can't happen (every value is a string, a number or JSON), but a
        // detail that can't be measured was over budget after every drop.
        for stage in &mut detail.stages {
            stage.diff = None;
            stage.journal.clear();
            stage.artifact = None;
        }
        return size;
    }
    // A dropped value is part of `size`, so `size - dropped` never
    // underflows; a drop can add bytes (`""` is written in 2, `null` in 4).
    for stage in &mut detail.stages {
        if let Some(diff) = stage.diff.take() {
            size = size - json_len(&diff) + json_len(&stage.diff);
            if size <= budget {
                return size;
            }
        }
    }
    for stage in &mut detail.stages {
        let journal = json_len(&stage.journal);
        stage.journal.clear();
        size = size - journal + json_len(&stage.journal);
        if size <= budget {
            return size;
        }
    }
    for stage in &mut detail.stages {
        if let Some(artifact) = stage.artifact.take() {
            size = size - json_len(&artifact) + json_len(&stage.artifact);
            if size <= budget {
                return size;
            }
        }
    }
    size
}

/// One entry of a 2xx push answer's `refused` list (`POST /api/sync-runs`,
/// octopush-api#42/#43; `POST /api/sync-run-detail`, octopush-api#47, #71):
/// `{ id, reason, field?, bytes?, limit?, rule?, stage? }`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RefusedEntry {
    pub id: String,
    pub reason: String,
    /// The first invalid figure, for `invalid_value` (`stages[2].cost_usd`).
    pub field: Option<String>,
    /// The size the service measured, for `too_large`.
    pub bytes: Option<u64>,
    /// The service's limit, for a detail's `too_large`.
    pub limit: Option<u64>,
    /// The rule and the stage, for a detail's `secret_in_detail`.
    pub rule: Option<String>,
    pub stage: Option<u32>,
}

impl RefusedEntry {
    /// The reason with whatever the service added, for the log.
    pub fn describe(&self) -> String {
        let mut extra: Vec<String> = Vec::new();
        extra.extend(self.field.iter().chain(&self.rule).cloned());
        if let Some(stage) = self.stage {
            extra.push(format!("stages[{stage}]"));
        }
        if let Some(bytes) = self.bytes {
            extra.push(format!("{bytes} bytes"));
        }
        if let Some(limit) = self.limit {
            extra.push(format!("limit {limit}"));
        }
        if extra.is_empty() {
            self.reason.clone()
        } else {
            format!("{} ({})", self.reason, extra.join(", "))
        }
    }

    fn refusal(&self, kind: &str) -> HistoryRefusal {
        HistoryRefusal {
            kind: kind.to_string(),
            id: self.id.clone(),
            reason: self.reason.clone(),
            rule: self.rule.clone(),
            stage: self.stage,
        }
    }
}

/// What a run or detail push's 2xx answer says. Read leniently, so an older
/// service's answer reads as before: with no `count` and no `refused` (or no
/// JSON at all), every run sent was stored; with no `total` or `cap`, nothing
/// is known about the account's run cap.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct HistoryPushAnswer {
    /// `count`: how many runs the service stored, when it says.
    pub count: Option<usize>,
    /// `skipped`: runs it skipped for a malformed id (the app sends none).
    pub skipped: usize,
    /// `refused`: an entry with no string `id` is dropped. Its `reason` is an
    /// open set, read as sent.
    pub refused: Vec<RefusedEntry>,
    /// `total`: the runs the account holds once the push is stored
    /// (octopush-api#49).
    pub total: Option<u64>,
    /// `cap`: the most runs the account may hold (octopush-api#49).
    pub cap: Option<u64>,
}

/// Read a 2xx answer of `POST /api/sync-runs` or `POST /api/sync-run-detail`.
pub fn read_history_push_answer(body: &str) -> HistoryPushAnswer {
    let Ok(serde_json::Value::Object(obj)) = serde_json::from_str::<serde_json::Value>(body) else {
        return HistoryPushAnswer::default();
    };
    let text = |v: &serde_json::Value, key: &str, max: usize| {
        v.get(key).and_then(|s| s.as_str()).map(|s| s.chars().take(max).collect::<String>())
    };
    let refused = obj
        .get("refused")
        .and_then(|r| r.as_array())
        .map(|rows| {
            rows.iter()
                .filter_map(|r| {
                    Some(RefusedEntry {
                        id: r.get("id")?.as_str()?.to_string(),
                        reason: text(r, "reason", 32).unwrap_or_else(|| "refused".into()),
                        field: text(r, "field", 64),
                        bytes: r.get("bytes").and_then(|b| b.as_u64()),
                        limit: r.get("limit").and_then(|l| l.as_u64()),
                        rule: text(r, "rule", 32),
                        stage: r.get("stage").and_then(|s| s.as_u64()).and_then(|s| u32::try_from(s).ok()),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let number = |key: &str| obj.get(key).and_then(|n| n.as_u64());
    let size = |key: &str| number(key).map(|n| usize::try_from(n).unwrap_or(usize::MAX));
    HistoryPushAnswer {
        count: size("count"),
        skipped: size("skipped").unwrap_or(0),
        refused,
        total: number("total"),
        cap: number("cap"),
    }
}

/// POST a run's detail blob. **Best-effort** — logs and returns on any error;
/// the run (and its already-pushed metadata) are never affected. A detail
/// still over [`MAX_DETAIL_BYTES`] after [`enforce_detail_budget`] (the size
/// is the one that trim measured, #1642) is not sent, since the service would
/// refuse it: it is recorded as refused (`too_large`), and so is one whose
/// size couldn't be measured (`usize::MAX`, #1653). A detail the service
/// names in its answer's `refused` (octopush-api#47, #52) is recorded the same
/// way. Both answer [`PushOutcome::Refused`] and record no attempt: nothing
/// was stored. A detail refused `unknown_run` (its run isn't in the account
/// yet) is listed too, but is transient: the heal sends it again once its run
/// is stored ([`detail_refused_for_good`]). One built while a credential saved
/// in Octopush couldn't be read isn't sent at all ([`PushOutcome::Held`]): the
/// next launch's heal sends it.
pub async fn push_run_detail(client: &reqwest::Client, detail: TrimmedDetail) -> PushOutcome {
    if !opted_in(SyncKind::History) {
        return PushOutcome::Disabled;
    }
    let TrimmedDetail { detail, bytes, seen, unread } = detail;
    if unread {
        tracing::warn!("history sync: a saved credential couldn't be read; the detail of run {} waits", detail.run_id);
        hold_details([&detail.run_id]);
        return PushOutcome::Held;
    }
    // `usize::MAX` is no size: the detail couldn't be measured, so the
    // carried figure is not trusted as one. Refused as before #1643, when the
    // push measured the detail itself and read that as over the limit (#1653).
    let unmeasured = bytes == usize::MAX;
    if unmeasured || bytes > MAX_DETAIL_BYTES {
        if unmeasured {
            tracing::warn!(
                "history sync: the detail of run {} couldn't be measured; not sent",
                detail.run_id
            );
        } else {
            tracing::warn!(
                "history sync: the detail of run {} is {bytes} bytes after trimming, over the sync service's {MAX_DETAIL_BYTES}; not sent",
                detail.run_id
            );
        }
        let refusal = HistoryRefusal {
            kind: REFUSED_DETAIL.into(),
            id: detail.run_id.clone(),
            reason: "too_large".into(),
            ..Default::default()
        };
        release_detail(&detail.run_id);
        record_history_refusals(&[], vec![refusal], None);
        return PushOutcome::Refused;
    }
    let Some(token) = access_token().await else {
        return PushOutcome::SignedOut; // signed out → skip silently
    };
    let body = serde_json::json!({ "run_id": detail.run_id, "data": detail });
    let url = format!("{}/api/sync-run-detail", api_base());
    let (outcome, http_status) = match client.post(&url).bearer_auth(token).json(&body).send().await {
        Ok(resp) if resp.status().is_success() => {
            let answer = read_history_push_answer(&resp.text().await.unwrap_or_default());
            match answer.refused.iter().find(|r| r.id == detail.run_id) {
                Some(r) => {
                    // With its run refused too, nothing will take it.
                    let run_refused = || status::with(|s| s.history_refused.iter().any(|run| run.id == r.id));
                    if detail_refused_for_good(&r.reason) || run_refused() {
                        release_detail(&r.id);
                    }
                    if detail_refused_for_good(&r.reason) {
                        tracing::warn!(
                            "history sync: the sync service refused the detail of run {}: {}",
                            r.id,
                            r.describe()
                        );
                    } else {
                        // Expected while the run's own push hasn't landed
                        // (or was refused at the run cap): not a warning.
                        tracing::debug!(
                            "history sync: the detail of run {} waits for its run ({})",
                            r.id,
                            r.describe()
                        );
                    }
                    record_history_refusals(&[], vec![r.refusal(REFUSED_DETAIL)], None);
                    return PushOutcome::Refused; // answered, not stored: no attempt to count
                }
                None => {
                    tracing::debug!("history sync: pushed run detail");
                    release_detail(&detail.run_id);
                    record_history_refusals(&[(REFUSED_DETAIL, detail.run_id.as_str())], Vec::new(), None);
                    record_withheld(&detail.run_id, Upload::Detail, seen);
                    (PushOutcome::Sent, None)
                }
            }
        }
        Ok(resp) => {
            tracing::warn!("history sync detail push failed: HTTP {}", resp.status());
            (PushOutcome::Failed, Some(resp.status().as_u16()))
        }
        Err(e) => {
            tracing::warn!("history sync detail push error: {}", crate::tls::describe_request_error(&e));
            (PushOutcome::Failed, None)
        }
    };
    record_detail_push(outcome, http_status);
    outcome
}

/// Is this 404 body the service's `{"error":"no_detail"}`?
pub fn is_no_detail_body(body: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|v| v.get("error").and_then(|e| e.as_str()).map(|e| e == "no_detail"))
        .unwrap_or(false)
}

/// GET one run's detail. `Ok(None)` when the server has none (a run synced
/// before B2, or whose detail push failed) — the view says so honestly. Only a
/// 404 whose body is `{"error":"no_detail"}` means that; any other 404 errors.
pub async fn pull_run_detail(
    client: &reqwest::Client,
    run_id: &str,
) -> AppResult<Option<SyncRunDetail>> {
    if !opted_in(SyncKind::History) {
        return Err(sync_off_error(SyncKind::History));
    }
    let token = access_token()
        .await
        .ok_or_else(|| AppError::Other("not signed in".into()))?;
    let url = format!("{}/api/sync-run-detail", api_base());
    let resp = client
        .get(&url)
        .query(&[("run_id", run_id)])
        .bearer_auth(token)
        .send()
        .await
        .map_err(|e| AppError::Other(format!("history detail fetch failed: {}", crate::tls::describe_request_error(&e))))?;
    if resp.status() == reqwest::StatusCode::NOT_FOUND {
        // Only the service's own answer means "no detail for this run"
        // (octopush-api#25). Any other 404 (a moved route, a proxy page) is
        // an error, so it can't pass for an honest "no detail".
        let body = resp.text().await.unwrap_or_default();
        if is_no_detail_body(&body) {
            return Ok(None);
        }
        return Err(AppError::Other("history detail fetch failed: HTTP 404 Not Found".into()));
    }
    if !resp.status().is_success() {
        return Err(AppError::Other(format!(
            "history detail fetch failed: HTTP {}",
            resp.status()
        )));
    }
    #[derive(Deserialize)]
    struct DetailResp {
        detail: serde_json::Value,
    }
    let parsed: DetailResp = resp
        .json()
        .await
        .map_err(|e| AppError::Other(format!("history detail decode failed: {e}")))?;
    // Lenient parse — an unreadable blob is "no detail", not a hard failure.
    Ok(serde_json::from_value::<SyncRunDetail>(parsed.detail).ok())
}

/// Build a run's sync payload from the local DB (stages summed for tokens,
/// workspace name resolved, name attached). `machine_id` is resolved ONCE by the
/// caller and passed in — so a rare DB failure to mint it aborts the whole push
/// rather than sending rows with an empty (mis-attributing) machine id. Reads
/// only — the caller holds the DB lock for the duration.
pub fn build_run_payload(db: &Db, run: &crate::db::RunRow, machine_id: &str) -> SyncRun {
    let stages = db.list_run_stages(&run.id).unwrap_or_default();
    let input_tokens = stages.iter().map(|s| s.input_tokens).sum();
    let output_tokens = stages.iter().map(|s| s.output_tokens).sum();
    let workspace_name = db.get_workspace(&run.workspace_id).ok().flatten().map(|w| w.name);
    SyncRun {
        run_id: run.id.clone(),
        machine_id: machine_id.to_string(),
        machine_name: Some(machine_name_label()),
        workspace_name,
        task: run.task.clone(),
        status: run.status.clone(),
        // A run's cost is the sum of its stages' (`orchestrator`), so a
        // non-finite total comes from a non-finite stage, which is sent marked
        // unpriced: History then reads the total as unpriced, never $0.
        cost_usd: finite_cost(run.cost_usd).unwrap_or(0.0),
        input_tokens,
        output_tokens,
        created_at: run.created_at.clone(),
        finished_at: run.finished_at.clone(),
        stages: stages.iter().map(sync_stage_of).collect(),
        has_detail: None, // the service's to state; never sent
    }
}

/// One stage's summary as it is sent. A cost with no finite value goes out as
/// 0.0 marked `includes_unpriced` (#1601), never as `null`.
pub(crate) fn sync_stage_of(s: &crate::db::RunStageRow) -> SyncStage {
    let cost = finite_cost(s.cost_usd);
    SyncStage {
        role: s.role.clone(),
        model: Some(s.agent_model.clone()),
        status: s.status.clone(),
        cost_usd: cost.unwrap_or(0.0),
        includes_unpriced: cost.is_none(),
    }
}

/// The service refuses a run whose JSON is over 256 KiB (262,144 bytes): it
/// answers 200 with the run named in `refused` (`too_large`, octopush-api#43)
/// and stores the rest of the push. Each run is capped under this, with
/// headroom, so the app's runs are never refused for size.
pub(crate) const MAX_RUN_PAYLOAD_BYTES: usize = 250_000;

/// The most one run push request may send, its `{"runs":[…]}` envelope and
/// commas included. Vercel answers a request body over 4.5 MB with 413 before
/// the service runs, which would lose the whole push; this leaves headroom.
/// A run is at most [`MAX_RUN_PAYLOAD_BYTES`], so a request always fits one.
pub(crate) const MAX_PUSH_BYTES: usize = 4_000_000;

/// `{"runs":[]}`: what a push request adds around its runs.
const RUN_PUSH_ENVELOPE_BYTES: usize = 11;

/// Split capped runs into the requests [`push_runs`] sends, in order: each at
/// most [`MAX_PUSH`] runs and [`MAX_PUSH_BYTES`] bytes (the envelope and the
/// commas between runs included). Pure, so the split is testable.
pub(crate) fn split_run_push(runs: Vec<SyncRun>) -> Vec<Vec<SyncRun>> {
    let mut batches: Vec<Vec<SyncRun>> = Vec::new();
    let mut batch: Vec<SyncRun> = Vec::new();
    let mut bytes = RUN_PUSH_ENVELOPE_BYTES;
    for run in runs {
        let size = run_json_len(&run);
        let with = |bytes: usize, batch: &[SyncRun]| {
            bytes.saturating_add(size).saturating_add(usize::from(!batch.is_empty()))
        };
        if !batch.is_empty() && (batch.len() >= MAX_PUSH || with(bytes, &batch) > MAX_PUSH_BYTES) {
            batches.push(std::mem::take(&mut batch));
            bytes = RUN_PUSH_ENVELOPE_BYTES;
        }
        bytes = with(bytes, &batch);
        batch.push(run);
    }
    if !batch.is_empty() {
        batches.push(batch);
    }
    batches
}

/// What a cut-short text field ends with.
pub const TRUNCATION_MARK: &str = "… (truncated)";

/// Caps for the short text fields, applied only to a run that is over budget.
const RUN_NAME_CAP_BYTES: usize = 1_024;
const RUN_STAGE_FIELD_CAP_BYTES: usize = 256;
/// How much of the task survives while stage summaries can still be dropped.
pub(crate) const TASK_FLOOR_BYTES: usize = 4_096;

/// Cut `s` to at most `max_bytes` (on a char boundary) ending in
/// [`TRUNCATION_MARK`]. Returns whether it changed.
fn truncate_with_mark(s: &mut String, max_bytes: usize) -> bool {
    if s.len() <= max_bytes {
        return false;
    }
    let mut keep = max_bytes.saturating_sub(TRUNCATION_MARK.len());
    while keep > 0 && !s.is_char_boundary(keep) {
        keep -= 1;
    }
    s.truncate(keep);
    s.push_str(TRUNCATION_MARK);
    true
}

fn run_json_len(run: &SyncRun) -> usize {
    serde_json::to_string(run).map(|s| s.len()).unwrap_or(usize::MAX)
}

/// Keep one run's payload under [`MAX_RUN_PAYLOAD_BYTES`] so the service never
/// refuses it for size (octopush-api#25, #43). A run already under it is
/// untouched. Otherwise the short text fields are capped, then the `task` is
/// cut to fit (but not below 4,096 bytes while stages remain), each cut field
/// ending in "… (truncated)"; if that is not enough, trailing stage summaries
/// are replaced by one `… (N stages truncated)` summary stage
/// ([`drop_trailing_stages`]), and only then is the task cut further. Ids and timestamps are never
/// changed. Returns whether anything was cut.
pub fn cap_run_payload(run: &mut SyncRun) -> bool {
    if run_json_len(run) <= MAX_RUN_PAYLOAD_BYTES {
        return false;
    }
    // Only a run that is over budget reads the price catalog: the summary
    // stage needs it to say whether a folded stage was unpriced.
    let catalog = crate::token_engine::catalog();
    let unpriced = |model: &str| crate::token_engine::prices_in(catalog.as_deref(), model).is_none();
    cap_run_payload_with(run, &unpriced)
}

/// [`cap_run_payload`] with the price check injected: `unpriced_model` says
/// whether this Mac can't price a model (the same test as `unpriced_models`).
pub(crate) fn cap_run_payload_with(run: &mut SyncRun, unpriced_model: &dyn Fn(&str) -> bool) -> bool {
    if run_json_len(run) <= MAX_RUN_PAYLOAD_BYTES {
        return false;
    }
    for name in [&mut run.machine_name, &mut run.workspace_name].into_iter().flatten() {
        truncate_with_mark(name, RUN_NAME_CAP_BYTES);
    }
    truncate_with_mark(&mut run.status, RUN_STAGE_FIELD_CAP_BYTES);
    for stage in &mut run.stages {
        truncate_with_mark(&mut stage.role, RUN_STAGE_FIELD_CAP_BYTES);
        truncate_with_mark(&mut stage.status, RUN_STAGE_FIELD_CAP_BYTES);
        if let Some(model) = stage.model.as_mut() {
            truncate_with_mark(model, RUN_STAGE_FIELD_CAP_BYTES);
        }
    }
    // The task is cut first, but not below TASK_FLOOR_BYTES while stage
    // summaries can still go; only then is it cut further. Every raw byte cut
    // takes at least one serialized byte with it, so one cut by the
    // overshoot brings the run under budget when the task is what made it big.
    let cut_task = |run: &mut SyncRun, floor: usize| {
        let size = run_json_len(run);
        if size > MAX_RUN_PAYLOAD_BYTES {
            let over = size - MAX_RUN_PAYLOAD_BYTES;
            let target = run.task.len().saturating_sub(over).max(floor.min(run.task.len()));
            truncate_with_mark(&mut run.task, target);
        }
    };
    cut_task(run, TASK_FLOOR_BYTES);
    if run_json_len(run) > MAX_RUN_PAYLOAD_BYTES {
        drop_trailing_stages(run, unpriced_model);
    }
    cut_task(run, 0);
    true
}

/// The status of the summary stage that stands in for dropped stages.
pub const TRUNCATED_STAGES_STATUS: &str = "truncated";

/// The role text of that summary stage: `… (N stages truncated)`.
pub fn truncated_stages_label(n: usize) -> String {
    format!("… ({n} stage{} truncated)", if n == 1 { "" } else { "s" })
}

/// Would History flag this stage "unpriced"? Its rule (`HistorySheet`'s
/// `unpricedIn`): no cost, and a model the Mac can't price. A summary stage
/// that already carries the marker counts too.
fn stage_unpriced(s: &SyncStage, unpriced_model: &dyn Fn(&str) -> bool) -> bool {
    s.includes_unpriced
        || (s.cost_usd == 0.0 && s.model.as_deref().is_some_and(|m| !m.is_empty() && unpriced_model(m)))
}

/// Last resort of [`cap_run_payload`]: drop trailing stage summaries until the
/// run fits, and say so honestly with one final summary stage in the existing
/// shape (role `… (N stages truncated)`, status `truncated`, no model, the
/// dropped stages' summed cost), so the run's stage costs still add up and the
/// list never silently looks complete. The one field it may add is
/// `includes_unpriced: true`, when a dropped stage was unpriced
/// ([`stage_unpriced`]), so History's "+ unpriced" survives the fold.
fn drop_trailing_stages(run: &mut SyncRun, unpriced_model: &dyn Fn(&str) -> bool) {
    if run.stages.is_empty() {
        return;
    }
    let stage_len = |s: &SyncStage| serde_json::to_string(s).map(|j| j.len()).unwrap_or(usize::MAX);
    let summary = |dropped: &[SyncStage]| SyncStage {
        role: truncated_stages_label(dropped.len()),
        model: None,
        status: TRUNCATED_STAGES_STATUS.to_string(),
        cost_usd: dropped.iter().map(|s| s.cost_usd).sum(),
        includes_unpriced: dropped.iter().any(|s| stage_unpriced(s, unpriced_model)),
    };
    let mut dropped: Vec<SyncStage> = Vec::new();
    // Pop by size first (each stage plus its comma), leaving room for the
    // summary, so a run with thousands of stages isn't re-serialized per pop.
    let over = run_json_len(run).saturating_sub(MAX_RUN_PAYLOAD_BYTES);
    let room = stage_len(&summary(&run.stages)) + 1;
    let mut freed = 0usize;
    while freed < over.saturating_add(room) {
        let Some(stage) = run.stages.pop() else { break };
        freed = freed.saturating_add(stage_len(&stage) + 1);
        dropped.push(stage);
    }
    loop {
        run.stages.push(summary(&dropped));
        if run_json_len(run) <= MAX_RUN_PAYLOAD_BYTES {
            break;
        }
        run.stages.pop();
        match run.stages.pop() {
            Some(stage) => dropped.push(stage),
            None => {
                run.stages.push(summary(&dropped)); // the task cut handles the rest
                break;
            }
        }
    }
    // `dropped` holds the stages newest-popped-first; only the count, the
    // cost and whether any was unpriced are kept, so the order doesn't matter.
}

/// What a run push did: its outcome, and how many runs the service stored.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RunPushReport {
    pub outcome: PushOutcome,
    /// Runs the service stored, over every request that succeeded.
    pub stored: usize,
}

/// POST runs to the sync API; see [`push_runs_report`].
pub async fn push_runs(client: &reqwest::Client, runs: Vec<SyncRun>) -> PushOutcome {
    push_runs_report(client, runs).await.outcome
}

/// POST runs to the sync API. **Best-effort**: logs and returns on any error
/// (signed-out, network, non-2xx). A failed sync must never surface to the
/// run. Each run has its credentials withheld ([`withhold_run`], #1818: here,
/// so no caller can send one that hasn't), and is then capped under
/// [`MAX_RUN_PAYLOAD_BYTES`] ([`cap_run_payload`]), in that order: a cut
/// through a key would leave a piece no rule knows. While a credential saved
/// in Octopush can't be read, none goes, figures included
/// ([`PushOutcome::Held`]): the service keeps a run's last copy whole, so
/// one without its brief would take the place of the one it has. The next
/// launch sends the newest runs again. Then the runs go in
/// requests of at most [`MAX_PUSH`] runs and [`MAX_PUSH_BYTES`] bytes
/// ([`split_run_push`]), one after another; the opt-in is re-checked before
/// each. The server upserts by run id: a re-push of an already-synced terminal
/// run writes the same again, and one it holds with a credential in its texts
/// is replaced by the copy without it.
///
/// Each 2xx answer is read ([`read_history_push_answer`]): the runs stored are
/// its `count`, and each run it names in `refused` is logged with its reason
/// and kept in the refused list until a later push of it is stored. New runs
/// refused at the account's run cap (`run_cap`, octopush-api#49) are logged
/// as one line, and the answer's `cap` is kept for Settings › Sync. An older
/// service's answer with none of these reads as every run stored. `Sent`
/// records the runs stored; `Failed` (any request failed) records the runs
/// attempted.
pub async fn push_runs_report(client: &reqwest::Client, runs: Vec<SyncRun>) -> RunPushReport {
    let report = |outcome: PushOutcome, stored: usize| RunPushReport { outcome, stored };
    if !opted_in(SyncKind::History) {
        return report(PushOutcome::Disabled, 0);
    }
    if runs.is_empty() {
        return report(PushOutcome::Empty, 0);
    }
    let checked = off_the_runtime(|| {
        let saved = saved_credentials();
        if saved.unread {
            return None;
        }
        let checked: (Vec<SyncRun>, std::collections::HashMap<String, Seen>) = runs
            .into_iter()
            .map(|mut run| {
                let seen = withhold_run(&mut run, &saved.known);
                if cap_run_payload(&mut run) {
                    tracing::debug!("history sync: a run was cut to fit the per-run size limit");
                }
                let id = run.run_id.clone();
                (run, (id, seen))
            })
            .unzip();
        Some(checked)
    });
    let Some((runs, mut withheld)) = checked else {
        tracing::warn!("history sync: a saved credential couldn't be read; runs wait for the next launch");
        if crate::settings::sync_flag_on(SyncKind::History) {
            status::with(|s| s.history_runs_held = true);
        }
        return report(PushOutcome::Held, 0);
    };
    let attempted = runs.len();
    let Some(token) = access_token().await else {
        return report(PushOutcome::SignedOut, 0); // signed out / no valid token → skip silently
    };
    let url = format!("{}/api/sync-runs", api_base());
    let mut outcome = PushOutcome::Sent;
    let mut failed_status: Option<u16> = None;
    let mut stored = 0usize;
    let mut stored_ids: Vec<String> = Vec::new();
    let mut refused: Vec<HistoryRefusal> = Vec::new();
    let mut run_cap: Option<u64> = None;
    for batch in split_run_push(runs) {
        // Re-check between requests: turning sync off mid-backfill stops the rest.
        if !opted_in(SyncKind::History) {
            return report(PushOutcome::Disabled, stored);
        }
        let body = serde_json::json!({ "runs": batch });
        match client.post(&url).bearer_auth(&token).json(&body).send().await {
            Ok(resp) if resp.status().is_success() => {
                let answer = read_history_push_answer(&resp.text().await.unwrap_or_default());
                let mut named: Vec<&RefusedEntry> = Vec::new();
                for r in &answer.refused {
                    if batch.iter().any(|run| run.run_id == r.id) && !named.iter().any(|n| n.id == r.id) {
                        // At the cap every launch refuses a backfill's worth:
                        // one summary line below, the ids at debug level.
                        if r.reason == RUN_CAP_REASON {
                            tracing::debug!("history sync: the sync service refused run {}: {}", r.id, r.describe());
                        } else {
                            tracing::warn!("history sync: the sync service refused run {}: {}", r.id, r.describe());
                        }
                        named.push(r);
                    }
                }
                let at_cap = named.iter().filter(|r| r.reason == RUN_CAP_REASON).count();
                if at_cap > 0 {
                    let cap = answer.cap.map(|c| format!(" of {c}")).unwrap_or_default();
                    tracing::warn!(
                        "history sync: the account is at its run limit{cap}; the sync service refused {at_cap} new run(s) (run_cap)"
                    );
                }
                if let (Some(total), Some(cap)) = (answer.total, answer.cap) {
                    tracing::debug!("history sync: the account holds {total} of {cap} runs");
                }
                if answer.cap.is_some() {
                    run_cap = answer.cap;
                }
                if answer.skipped > 0 {
                    tracing::warn!("history sync: the sync service skipped {} run(s) with a malformed id", answer.skipped);
                }
                let here = answer.count.unwrap_or(batch.len() - named.len()).min(batch.len());
                tracing::debug!("history sync: pushed {} run(s), {here} stored", batch.len());
                stored += here;
                for run in &batch {
                    if !named.iter().any(|n| n.id == run.run_id) {
                        record_withheld(&run.run_id, Upload::Run, withheld.remove(&run.run_id).unwrap_or_default());
                        stored_ids.push(run.run_id.clone());
                    }
                }
                refused.extend(named.iter().map(|r| r.refusal(REFUSED_RUN)));
            }
            Ok(resp) => {
                tracing::warn!("history sync push failed: HTTP {}", resp.status());
                outcome = PushOutcome::Failed;
                failed_status = Some(resp.status().as_u16());
            }
            Err(e) => {
                tracing::warn!("history sync push error: {}", crate::tls::describe_request_error(&e));
                outcome = PushOutcome::Failed;
                failed_status = None; // the latest failure was a network error
            }
        }
    }
    let stored_keys: Vec<(&str, &str)> = stored_ids.iter().map(|id| (REFUSED_RUN, id.as_str())).collect();
    record_history_refusals(&stored_keys, refused, run_cap);
    let recorded = if outcome == PushOutcome::Failed { attempted } else { stored };
    record_push(SyncKind::History, outcome, recorded, failed_status);
    report(outcome, stored)
}

/// Most pages one run pull follows. The service keeps at most 10,000 runs per
/// account, and a page holds at most 1,000 runs and ends before 4,000,000
/// bytes (octopush-api#44). One run is at most 262,144 bytes, so a page holds
/// at least 15, and the largest history the service allows needs about 667
/// pages. A pull that would need more is an error, so the local mirror is
/// kept as it was rather than written from a partial set; a repeated cursor
/// stops the pull long before this.
pub(crate) const MAX_RUN_PULL_PAGES: usize = 700;

/// What one run pull returned: every page of it, for one write to the local
/// mirror (`commands::pull_history`).
#[derive(Clone, Debug, Default)]
pub struct RunPull {
    /// The runs of every page, each once, in the service's order (newest run
    /// first). After a full pull, the whole history, which replaces the
    /// mirror. After an incremental one, only the runs pushed since the last
    /// pull, merged into the mirror by run id: a run missing here is
    /// unchanged, never removed (the service never deletes a run).
    pub runs: Vec<SyncRun>,
    /// The `since` for the next pull ([`earliest_next_since`]), when the
    /// pages sent a usable one.
    pub next_since: Option<String>,
    /// Whether the requests carried `?since=`.
    pub incremental: bool,
    /// The account (`syncOwner`) the run-history opt-in belonged to when the
    /// pull began. `next_since` is stored only while it still does, so a pull
    /// racing an account switch never stores one account's value under
    /// another.
    pub owner: Option<String>,
    /// Runs the service sent that this build couldn't read (skipped).
    pub unreadable: usize,
}

/// The `since` for the next run pull, from the `next_since` of each page of
/// this one. The service sends one on every page, the time it read that page
/// less an overlap, so the **earliest** is kept: a run pushed while the pull
/// was walking its pages, into a part it had already passed, is pushed after
/// that time and comes back in the next pull. A page without one (`null` or
/// missing) says nothing; a page with one this build can't use
/// ([`run_since_usable`]) makes the answer `None`, so the next pull is full.
pub(crate) fn earliest_next_since(
    pages: &[Option<serde_json::Value>],
    now: chrono::DateTime<chrono::Utc>,
) -> Option<String> {
    let mut earliest: Option<(chrono::DateTime<chrono::Utc>, &str)> = None;
    for value in pages {
        match value {
            None | Some(serde_json::Value::Null) => {}
            Some(serde_json::Value::String(s)) if run_since_usable(s, now) => {
                let at = chrono::DateTime::parse_from_rfc3339(s).ok()?.with_timezone(&chrono::Utc);
                if earliest.is_none_or(|(e, _)| at < e) {
                    earliest = Some((at, s));
                }
            }
            Some(_) => return None,
        }
    }
    earliest.map(|(_, s)| s.to_string())
}

/// Is a stored run-pull `next_since` usable as `?since=` at `now`? The
/// library's rule ([`library_since_usable`]): RFC 3339, at most 90 days old,
/// not more than a day ahead. The service never deletes a run, so age alone
/// loses nothing; past 90 days without a pull, the whole history is read
/// again, which also re-checks the mirror.
pub fn run_since_usable(since: &str, now: chrono::DateTime<chrono::Utc>) -> bool {
    library_since_usable(since, now)
}

/// GET the signed-in user's run history from the sync API, **every page of
/// it** (`next_cursor`, octopush-api#27). With a usable stored `next_since`
/// ([`run_since`]) and `resume` (the caller's mirror holds runs to merge
/// into), it sends `?since=` and gets only the runs pushed since the last
/// pull (#1613). Otherwise it is a full pull, whose first request has no
/// query, as before: nothing stored (first pull, sign-in), an account
/// switch, run-history sync turned off or on again, sign-out, a stored value
/// older than 90 days or unreadable, an empty mirror (one lost or reset apart
/// from `settings.json`), and after the service answers the first page
/// `400 {"error":"bad_since"}` (the stored value is dropped and the pull
/// retried once without it). Each further page sends the same `since` and the
/// previous page's `next_cursor`.
///
/// Any failed or unreadable page, a repeated cursor, more than
/// [`MAX_RUN_PULL_PAGES`] pages, or run-history sync turned off before a page
/// is asked for or while it is in flight fails the whole pull (`Err`): the
/// caller applies nothing and the stored `next_since` is kept. A `401` on a
/// page after the first reads the access token again, refreshing an expired
/// one, and asks for that page once more, since a pull of hundreds of pages
/// can outlive the token it began with; a second `401` for the page fails the
/// pull. An older service that answers everything in one `{ runs }` with no
/// cursor is a single page, and one that ignores `since` answers the whole
/// history, which merges the same way.
///
/// Lenient: a run this build can't read is skipped and counted
/// ([`RunPull::unreadable`]), never fatal; a run repeated across pages is kept
/// once. Storing the answer's `next_since` is the caller's step
/// ([`commit_run_pull`]), once the runs are in the mirror.
pub async fn pull_runs(client: &reqwest::Client, resume: bool) -> AppResult<RunPull> {
    if !opted_in(SyncKind::History) {
        return Err(sync_off_error(SyncKind::History));
    }
    let mut token = access_token()
        .await
        .ok_or_else(|| AppError::Other("not signed in".into()))?;
    let url = format!("{}/api/sync-runs", api_base());

    let owner = run_since::owner();
    let stored = if resume { run_since::load() } else { None };
    let mut since = stored.clone().filter(|s| run_since_usable(s, chrono::Utc::now()));
    if stored.is_some() && since.is_none() {
        run_since::store(None); // too old or unreadable: start over
    }

    #[derive(Deserialize)]
    struct PullResp {
        #[serde(default)]
        runs: Vec<serde_json::Value>,
        #[serde(default)]
        next_cursor: Option<String>,
        #[serde(default)]
        next_since: Option<serde_json::Value>,
    }
    let mut runs: Vec<SyncRun> = Vec::new();
    let mut unreadable = 0usize;
    let mut page_since: Vec<Option<serde_json::Value>> = Vec::new();
    let mut seen_runs = std::collections::HashSet::new();
    let mut seen_cursors = std::collections::HashSet::new();
    let mut cursor: Option<String> = None;
    let mut token_retried = false;
    loop {
        // Turning sync off mid-pull stops it, and nothing is applied.
        if !opted_in(SyncKind::History) {
            return Err(sync_off_error(SyncKind::History));
        }
        if page_since.len() >= MAX_RUN_PULL_PAGES {
            return Err(AppError::Other("history sync pull failed: too many pages".into()));
        }
        let mut req = client.get(&url).bearer_auth(&token);
        if let Some(s) = since.as_deref() {
            req = req.query(&[("since", s)]); // the same `since` on every page
        }
        if let Some(c) = cursor.as_deref() {
            req = req.query(&[("cursor", c)]);
        }
        let resp = req
            .send()
            .await
            .map_err(|e| AppError::Other(format!("history sync pull failed: {}", crate::tls::describe_request_error(&e))))?;
        let status = resp.status();
        if status == reqwest::StatusCode::UNAUTHORIZED && !page_since.is_empty() && !token_retried {
            token = access_token()
                .await
                .ok_or_else(|| AppError::Other("not signed in".into()))?;
            token_retried = true;
            continue; // the same page, with the token read again
        }
        // Only the first page is retried for its `since`: a later page sends
        // the `since` the first one accepted.
        if status == reqwest::StatusCode::BAD_REQUEST && since.is_some() && cursor.is_none() {
            let body = resp.text().await.unwrap_or_default();
            if is_error_body(&body, "bad_since") {
                run_since::store(None);
                since = None; // one full pull, then stop
                continue;
            }
            return Err(AppError::Other(format!("history sync pull failed: HTTP {status}")));
        }
        if !status.is_success() {
            return Err(AppError::Other(format!("history sync pull failed: HTTP {status}")));
        }
        let parsed: PullResp = resp
            .json()
            .await
            .map_err(|e| AppError::Other(format!("history sync pull decode failed: {e}")))?;
        token_retried = false;
        page_since.push(parsed.next_since);
        for value in parsed.runs {
            match serde_json::from_value::<SyncRun>(value) {
                Ok(run) => {
                    if seen_runs.insert(run.run_id.clone()) {
                        runs.push(run);
                    }
                }
                Err(_) => unreadable += 1,
            }
        }
        // Turned off while this page was in flight, the last one included.
        if !opted_in(SyncKind::History) {
            return Err(sync_off_error(SyncKind::History));
        }
        match parsed.next_cursor.filter(|c| !c.is_empty()) {
            None => {
                return Ok(RunPull {
                    runs,
                    next_since: earliest_next_since(&page_since, chrono::Utc::now()),
                    incremental: since.is_some(),
                    owner,
                    unreadable,
                });
            }
            Some(next) => {
                if !seen_cursors.insert(next.clone()) {
                    return Err(AppError::Other(
                        "history sync pull failed: the service repeated a page".into(),
                    ));
                }
                cursor = Some(next);
            }
        }
    }
}

/// Is this body the service's `{"error": <code>}`?
fn is_error_body(body: &str, code: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|v| v.get("error").and_then(|e| e.as_str()).map(|e| e == code))
        .unwrap_or(false)
}

/// Should this run pull's `next_since` be kept? Only when nothing could have
/// been missed: every run was read, and the pages sent a usable one.
/// Otherwise the next pull is full, so a run this build skipped comes back
/// once it can read it, instead of being missed by incremental pulls.
pub fn run_since_to_keep(pull: &RunPull) -> Option<&str> {
    if pull.unreadable > 0 {
        return None;
    }
    pull.next_since.as_deref()
}

/// After the caller wrote a pull to the mirror: keep its `next_since` for the
/// next pull, or drop the stored one so the next pull is full
/// ([`run_since_to_keep`]). A value is stored only while run-history sync is
/// on and still owned by the account the pull began under, so a pull racing a
/// toggle-off, sign-out or account switch stores nothing for anyone.
pub fn commit_run_pull(pull: &RunPull) {
    match (run_since_to_keep(pull), pull.owner.as_deref()) {
        (Some(next), Some(owner)) if opted_in(SyncKind::History) => {
            run_since::store_for(owner, next.to_string());
        }
        _ => run_since::store(None),
    }
}

// ─── Detail heal: re-push the newest details the account lacks (#1624) ──────
//
// A run's detail is pushed once, fire-and-forget, when the run ends; a push
// lost offline or to a 5xx is healed here, after the launch pull. The heal
// keeps to the window it has always had, this Mac's newest
// [`DETAIL_HEAL_RECENT`] terminal runs (the published privacy policy says
// "full detail for the 10 most recent"), and with a service that says which
// details it holds (`has_detail`) it sends only the ones the account lacks,
// instead of re-pushing all ten every launch. After an incremental pull it
// reads only the runs that pull carries (#1613): those are the runs pushed
// since the last pull, the launch backfill's among them, so a run whose
// detail push failed is there (its own push moved it), and a run that lands
// late is there once it lands.

/// The heal's window: this Mac's newest this-many terminal runs. Never
/// widened without the owner's word (privacy policy).
pub(crate) const DETAIL_HEAL_RECENT: usize = 10;

/// Which run details a heal sends, as [`details_to_heal`] reads a pull. Both
/// lists are among this Mac's newest [`DETAIL_HEAL_RECENT`] terminal runs,
/// newest first, without the details refused for good this session.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DetailHeal {
    /// The pull said which details the account holds: the runs whose detail
    /// it lacks (`has_detail` false).
    Missing(Vec<String>),
    /// A full pull none of whose runs carries `has_detail` (an older
    /// service): every one of them, blindly, as before #1624.
    Blind(Vec<String>),
}

/// Read a run pull for the heal. Pure. `newest` is this Mac's newest terminal
/// runs, newest first (at most [`DETAIL_HEAL_RECENT`]); `refused_for_good`
/// the runs whose detail the service refused for good this session
/// ([`SyncStatus::details_refused_for_good`]), never sent again. A run of
/// `newest` is sent only when the pull has it with `has_detail` false: one the
/// pull lacks, or has without the field, is not (the account doesn't hold the
/// run, so the service would refuse its detail `unknown_run`; or, after an
/// incremental pull, nothing was pushed for it since the last pull). The
/// blind fallback is only for a **full** pull whose runs carry no field: an
/// incremental pull says nothing of the runs it doesn't carry, so one with
/// few runs, or none, would otherwise re-send all ten details every launch.
pub fn details_to_heal(
    pull: &RunPull,
    newest: &[String],
    refused_for_good: &std::collections::HashSet<String>,
) -> DetailHeal {
    let newest = newest.iter().take(DETAIL_HEAL_RECENT).filter(|id| !refused_for_good.contains(*id));
    if !pull.incremental && !pull.runs.iter().any(|r| r.has_detail.is_some()) {
        return DetailHeal::Blind(newest.cloned().collect());
    }
    let missing: std::collections::HashSet<&str> =
        pull.runs.iter().filter(|r| r.has_detail == Some(false)).map(|r| r.run_id.as_str()).collect();
    DetailHeal::Missing(newest.filter(|id| missing.contains(id.as_str())).cloned().collect())
}

/// This Mac's runs, as the heal reads them: the local database in the app
/// (`commands::history_sync_pull`), a fixed set in tests.
pub trait LocalRunDetails {
    /// The detail of this Mac's terminal run `run_id`, built and trimmed as
    /// at terminal time ([`build_run_detail`]),
    /// or `None` when this Mac holds no terminal run with that id.
    fn detail(&self, run_id: &str) -> Option<TrimmedDetail>;
    /// The ids of this Mac's newest `n` terminal runs, newest first.
    fn newest_terminal(&self, n: usize) -> Vec<String>;
}

/// What a heal did.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct DetailHealReport {
    /// Whether it was the blind fallback ([`DetailHeal::Blind`]).
    pub blind: bool,
    /// The runs whose detail it tried to send, in order: stored, refused or
    /// failed.
    pub attempted: Vec<String>,
}

/// After a run pull ([`pull_runs`]), send the details of this Mac's newest
/// [`DETAIL_HEAL_RECENT`] terminal runs that the account lacks
/// ([`details_to_heal`]: among the runs the pull carries, so after an
/// incremental pull only those pushed since the last one), newest first, or
/// all of them after a full pull from a service that doesn't say. A detail
/// refused for good this session is skipped either way; one refused
/// `unknown_run` is not, so it goes again once its run is stored. Then the
/// details held earlier ([`SyncStatus::history_held_details`]), the last held
/// first, whatever the pull says: each belongs to a run that ended with sync
/// on, or was in this window when it was held.
/// **Best-effort**: each detail goes through [`push_run_detail`] (so it is
/// listed if refused); the heal stops when sync is turned off, the session
/// ends, one is held ([`PushOutcome::Held`], and so are the rest), or a
/// request fails (the next launch tries again).
pub async fn heal_run_details<L: LocalRunDetails + Sync + ?Sized>(
    client: &reqwest::Client,
    pull: &RunPull,
    local: &L,
) -> DetailHealReport {
    let mut report = DetailHealReport::default();
    if !opted_in(SyncKind::History) {
        return report;
    }
    let (skip, held) = status::with(|s| (s.details_refused_for_good(), s.history_held_details.clone()));
    let newest = local.newest_terminal(DETAIL_HEAL_RECENT);
    let mut candidates = match details_to_heal(pull, &newest, &skip) {
        DetailHeal::Missing(ids) => ids,
        DetailHeal::Blind(ids) => {
            report.blind = true;
            ids
        }
    };
    for id in held.into_iter().rev() {
        if !candidates.contains(&id) {
            candidates.push(id);
        }
    }
    for (at, id) in candidates.iter().enumerate() {
        let Some(detail) = off_the_runtime(|| local.detail(id)) else {
            release_detail(id); // gone from this Mac, or running again: its end sends it
            continue;
        };
        let outcome = push_run_detail(client, detail).await;
        if matches!(outcome, PushOutcome::Disabled | PushOutcome::SignedOut) {
            break; // nothing was sent
        }
        if outcome == PushOutcome::Held {
            hold_details(&candidates[at..]); // nor will the others be
            break;
        }
        report.attempted.push(id.clone());
        if outcome == PushOutcome::Failed {
            break;
        }
    }
    if !report.attempted.is_empty() {
        tracing::debug!(
            "history sync: healed {} run detail(s), {}",
            report.attempted.len(),
            if report.blind {
                "the newest (the service doesn't say which it holds)"
            } else {
                "the newest the account lacked"
            }
        );
    }
    report
}

// ─── Library sync: custom pipelines + roles follow the user (Pro) ───────────

/// One custom pipeline as it travels: the exact [`StageDraft`] shape the
/// builder's `save_pipeline` consumes, so sync round-trips losslessly.
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct SyncPipeline {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub description: String,
    /// The item's LWW timestamp (RFC3339 — lexicographic order IS time order).
    #[serde(default)]
    pub updated_at: String,
    #[serde(default)]
    pub stages: Vec<crate::db::StageDraft>,
}

/// The generic per-item envelope the server stores verbatim. `kind` is
/// "pipeline" (item_id = pipeline id) or "role" (item_id = role key).
/// A `deleted` item is a TOMBSTONE: it wins LWW like any edit, so a delete on
/// machine A propagates — and an EDIT made after the delete revives the item
/// (newer timestamp beats the tombstone), which is the least surprising rule.
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct SyncLibraryItem {
    pub kind: String,
    pub item_id: String,
    #[serde(default)]
    pub updated_at: String,
    #[serde(default)]
    pub deleted: bool,
    #[serde(default)]
    pub data: Option<serde_json::Value>,
}

impl SyncLibraryItem {
    pub fn pipeline(sp: &SyncPipeline) -> Self {
        Self {
            kind: "pipeline".into(),
            item_id: sp.id.clone(),
            updated_at: sp.updated_at.clone(),
            deleted: false,
            data: serde_json::to_value(sp).ok(),
        }
    }
    pub fn role(role: &crate::orchestrator::roles::RoleDef, updated_at: &str) -> Self {
        Self {
            kind: "role".into(),
            item_id: role.key.clone(),
            updated_at: updated_at.to_string(),
            deleted: false,
            data: serde_json::to_value(role).ok(),
        }
    }
    /// A deletion, stamped NOW so it beats every earlier edit under LWW.
    pub fn tombstone(kind: &str, item_id: &str) -> Self {
        Self {
            kind: kind.into(),
            item_id: item_id.into(),
            updated_at: chrono::Utc::now().to_rfc3339(),
            deleted: true,
            data: None,
        }
    }
}

/// POST library items (edits and tombstones alike — the server does per-item
/// LWW). **Best-effort**: a failed push never affects the local library; the
/// launch push-all heals it later.
/// Server batch limit is 300 — chunk under it so a large library's heal push
/// can never be rejected wholesale.
const LIBRARY_PUSH_CHUNK: usize = 200;

/// The service stores a library item only when its `data` JSON is at most this
/// many bytes (UTF-8), and refuses it with reason `oversize` otherwise.
pub const MAX_LIBRARY_ITEM_BYTES: usize = 64_000;

/// The size the service measures for an item: the bytes of its `data` as JSON
/// (a tombstone sends no data). serde_json writes floats as `120.0` where the
/// service's `JSON.stringify` writes `120`, so this never undercounts.
pub fn library_item_bytes(item: &SyncLibraryItem) -> usize {
    if item.deleted {
        return 0;
    }
    let data = item.data.clone().unwrap_or(serde_json::Value::Null);
    serde_json::to_string(&data).map(|s| s.len()).unwrap_or(usize::MAX)
}

impl LibraryRejection {
    fn of(item: &SyncLibraryItem, reason: &str) -> Self {
        Self { kind: item.kind.clone(), id: item.item_id.clone(), reason: reason.to_string(), name: None }
    }
}

/// Read the library POST's 2xx answer: the `rejected` list, empty when the
/// service sent none (a service older than octopush-api#27 answers
/// `{ ok, count }`, which reads as "all stored"). `None` when the answer is
/// unreadable (not a JSON object, or `rejected` not a list): the caller then
/// treats the chunk as failed, so nothing is taken as stored and earlier
/// refusals stay listed.
pub fn read_library_push_answer(body: &str) -> Option<Vec<serde_json::Value>> {
    let v: serde_json::Value = serde_json::from_str(body).ok()?;
    let obj = v.as_object()?;
    match obj.get("rejected") {
        None | Some(serde_json::Value::Null) => Some(Vec::new()),
        Some(serde_json::Value::Array(rows)) => Some(rows.clone()),
        Some(_) => None,
    }
}

/// Which items of `chunk` the service listed in `rejected` (`{id, kind,
/// reason}`, `kind` matched when present since a pipeline and a role can share
/// an id), with the service's reason.
fn chunk_rejections(chunk: &[SyncLibraryItem], rejected: &[serde_json::Value]) -> Vec<LibraryRejection> {
    let mut out: Vec<LibraryRejection> = Vec::new();
    for r in rejected {
        let Some(id) = r.get("id").and_then(|v| v.as_str()) else { continue };
        let kind = r.get("kind").and_then(|v| v.as_str());
        let reason: String = r
            .get("reason")
            .and_then(|v| v.as_str())
            .unwrap_or("refused")
            .chars()
            .take(32)
            .collect();
        for item in chunk.iter().filter(|i| i.item_id == id && kind.is_none_or(|k| k == i.kind)) {
            if !out.iter().any(|o| o.kind == item.kind && o.id == item.item_id) {
                out.push(LibraryRejection::of(item, &reason));
            }
        }
    }
    out
}

pub async fn push_library_items(
    client: &reqwest::Client,
    items: Vec<SyncLibraryItem>,
) -> PushOutcome {
    if !opted_in(SyncKind::Library) {
        return PushOutcome::Disabled;
    }
    if items.is_empty() {
        return PushOutcome::Empty;
    }
    // Refuse locally what the service would refuse for size (same limit, same
    // reason): it stays unsent and Settings › Sync names it.
    let (oversize, sendable): (Vec<SyncLibraryItem>, Vec<SyncLibraryItem>) =
        items.into_iter().partition(|i| library_item_bytes(i) > MAX_LIBRARY_ITEM_BYTES);
    let mut rejected: Vec<LibraryRejection> =
        oversize.iter().map(|i| LibraryRejection::of(i, "oversize")).collect();
    if sendable.is_empty() {
        record_library_rejections(&[], rejected);
        return PushOutcome::Empty;
    }
    let count = sendable.len();
    let Some(token) = access_token().await else {
        record_library_rejections(&[], rejected);
        return PushOutcome::SignedOut; // signed out → skip silently
    };
    let url = format!("{}/api/sync-library", api_base());
    let mut outcome = PushOutcome::Sent;
    let mut failed_status: Option<u16> = None;
    let mut accepted: Vec<(String, String)> = Vec::new();
    for chunk in sendable.chunks(LIBRARY_PUSH_CHUNK) {
        // Re-check between chunks: turning sync off mid-heal stops the rest.
        if !opted_in(SyncKind::Library) {
            return PushOutcome::Disabled;
        }
        let body = serde_json::json!({ "items": chunk });
        match client.post(&url).bearer_auth(token.clone()).json(&body).send().await {
            Ok(resp) if resp.status().is_success() => {
                let body = resp.text().await.unwrap_or_default();
                let Some(answer) = read_library_push_answer(&body) else {
                    tracing::warn!("library sync push: unreadable answer; the chunk stays unsent");
                    outcome = PushOutcome::Failed;
                    failed_status = None;
                    continue;
                };
                let refused = chunk_rejections(chunk, &answer);
                for item in chunk {
                    if !refused.iter().any(|r| r.kind == item.kind && r.id == item.item_id) {
                        accepted.push((item.kind.clone(), item.item_id.clone()));
                    }
                }
                tracing::debug!(
                    "library sync: pushed {} item(s), {} refused",
                    chunk.len(),
                    refused.len()
                );
                rejected.extend(refused);
            }
            Ok(resp) => {
                tracing::warn!("library sync push failed: HTTP {}", resp.status());
                outcome = PushOutcome::Failed;
                failed_status = Some(resp.status().as_u16());
            }
            Err(e) => {
                tracing::warn!("library sync push error: {}", crate::tls::describe_request_error(&e));
                outcome = PushOutcome::Failed;
                failed_status = None; // the latest failure was a network error
            }
        }
    }
    // A failed chunk's items keep whatever state they had (an earlier refusal
    // stays listed until a push of that item is stored).
    let stored = accepted.len();
    record_library_rejections(&accepted, rejected);
    // Sent counts the items the service stored; Failed counts the attempt.
    let recorded = if outcome == PushOutcome::Failed { count } else { stored };
    record_push(SyncKind::Library, outcome, recorded, failed_status);
    outcome
}

/// What one library pull returned: every page of it, applied as one merge.
#[derive(Clone, Debug, Default)]
pub struct LibraryPull {
    /// The items (and tombstones) of every page, in the service's order, to
    /// apply by per-item LWW in **one** merge (`apply_pulled_library` applies
    /// role tombstones last, so a role that a pipeline on a later page still
    /// uses survives). After an incremental pull these are only what changed:
    /// an item missing here is **unchanged**, never deleted.
    pub items: Vec<SyncLibraryItem>,
    /// The last page's `next_since` (the `since` for the next pull), when it
    /// sent a usable one. With octopush-api#46 a page with a `next_cursor`
    /// answers `next_since: null` and the last page carries the pull's value;
    /// an older service sends one on every page, or none at all.
    pub next_since: Option<String>,
    /// Whether the requests carried `?since=`.
    pub incremental: bool,
    /// The account (`syncOwner`) the opt-in belonged to when the pull began.
    /// `next_since` is stored only while it still does, so a pull racing an
    /// account switch never stores one account's value under another.
    pub owner: Option<String>,
    /// Items the service sent that this build couldn't read: not an envelope,
    /// or an envelope of a kind it doesn't know ([`LIBRARY_KINDS`]).
    pub unreadable: usize,
}

/// The library kinds this build applies (`commands::apply_pulled_library`).
pub const LIBRARY_KINDS: [&str; 2] = ["pipeline", "role"];

/// Read a pull's raw items: the envelopes this build can apply, and how many
/// it can't. An envelope of an unknown kind (one a newer build added) counts
/// as unreadable, like one that doesn't parse, so the pull's `next_since` is
/// dropped and the next pull is full: the item comes back once this build
/// knows its kind, instead of being missed for good by incremental pulls.
pub fn read_library_items(raw: Vec<serde_json::Value>) -> (Vec<SyncLibraryItem>, usize) {
    let received = raw.len();
    let items: Vec<SyncLibraryItem> = raw
        .into_iter()
        .filter_map(|v| serde_json::from_value::<SyncLibraryItem>(v).ok())
        .filter(|i| LIBRARY_KINDS.contains(&i.kind.as_str()))
        .collect();
    let unreadable = received - items.len();
    (items, unreadable)
}

/// Most pages one library pull follows. A page holds at most 2,000 items and,
/// with octopush-api#46, ends before 4,000,000 bytes; one item is at most 64,000
/// bytes, so a page holds at least 62, and the service's quota of 1,000 items
/// per account needs at most 17 pages. This leaves room for a larger quota. A
/// pull that would need more is an error, like any failed page: nothing is
/// applied and the stored `next_since` is kept.
pub(crate) const MAX_LIBRARY_PULL_PAGES: usize = 100;

/// Tombstones older than this are pruned server-side, so a stored `since`
/// older than this could miss a deletion: such a pull is a full one.
pub(crate) const LIBRARY_SINCE_MAX_AGE_DAYS: i64 = 90;

/// Is a stored `next_since` usable as `?since=` at `now`? It must parse as
/// RFC 3339, be at most 90 days old, and not be more than a day ahead.
pub fn library_since_usable(since: &str, now: chrono::DateTime<chrono::Utc>) -> bool {
    if since.is_empty() || since.len() > 64 {
        return false;
    }
    let Ok(t) = chrono::DateTime::parse_from_rfc3339(since) else { return false };
    let t = t.with_timezone(&chrono::Utc);
    t >= now - chrono::Duration::days(LIBRARY_SINCE_MAX_AGE_DAYS) && t <= now + chrono::Duration::days(1)
}

/// A pull's stored `next_since`, per sync kind, for the account that owns
/// the kind's opt-in (`settings.json` `libraryPullSince` / `runPullSince`,
/// beside the other sync markers). [`library_since`] and [`run_since`] are
/// this, for their kind.
mod pull_since {
    use super::SyncKind;

    /// The stored value, if one is stored for the account that turned this
    /// kind's sync on. Any read failure reads as none (a full pull).
    pub(super) fn load(kind: SyncKind) -> Option<String> {
        #[cfg(test)]
        if crate::settings::test_settings_path::get().is_none() {
            return None; // tests never read the developer's real settings
        }
        crate::settings::load_settings()
            .ok()
            .and_then(|s| s.pull_since_for_owner(kind).map(str::to_string))
    }

    /// The account that owns this kind's opt-in now (`syncOwner`, only while
    /// the kind's sync is on). Any read failure reads as none.
    pub(super) fn owner(kind: SyncKind) -> Option<String> {
        #[cfg(test)]
        if crate::settings::test_settings_path::get().is_none() {
            return None;
        }
        crate::settings::load_settings()
            .ok()
            .filter(|s| s.sync_flag(kind))
            .and_then(|s| s.sync_owner)
            .filter(|o| !o.is_empty())
    }

    /// Store `value` for `owner`, only if `owner` still owns the kind's
    /// opt-in when the write happens (checked under the settings write lock).
    pub(super) fn store_for(kind: SyncKind, owner: &str, value: String) {
        #[cfg(test)]
        if crate::settings::test_settings_path::get().is_none() {
            return;
        }
        if let Err(e) = crate::settings::update_settings(|s| s.set_pull_since_for(kind, owner, value)) {
            tracing::debug!("{kind:?} sync: could not store next_since: {e}");
        }
    }

    /// Store (or, with `None`, drop) the value for the account that turned
    /// this kind's sync on. A failure is logged: the next pull is then a full
    /// one.
    pub(super) fn store(kind: SyncKind, value: Option<String>) {
        #[cfg(test)]
        if crate::settings::test_settings_path::get().is_none() {
            return; // tests never write the developer's real settings
        }
        if let Err(e) = crate::settings::update_settings(|s| s.set_pull_since(kind, value)) {
            tracing::debug!("{kind:?} sync: could not store next_since: {e}");
        }
    }
}

/// The stored library `next_since` for the account that owns the opt-in
/// (`settings.json` `libraryPullSince`).
pub mod library_since {
    use super::{pull_since, SyncKind};

    /// The stored value, if one is stored for the account that turned library
    /// sync on. Any read failure reads as none (a full pull).
    pub fn load() -> Option<String> {
        pull_since::load(SyncKind::Library)
    }

    /// The account that owns the library opt-in now (`syncOwner`, only while
    /// library sync is on). Any read failure reads as none.
    pub fn owner() -> Option<String> {
        pull_since::owner(SyncKind::Library)
    }

    /// Store `value` for `owner`, only if `owner` still owns the library
    /// opt-in when the write happens (checked under the settings write lock).
    pub fn store_for(owner: &str, value: String) {
        pull_since::store_for(SyncKind::Library, owner, value)
    }

    /// Store (or, with `None`, drop) the value for the account that turned
    /// library sync on. A failure is logged: the next pull is then a full one.
    pub fn store(value: Option<String>) {
        pull_since::store(SyncKind::Library, value)
    }
}

/// The stored run-pull `next_since` for the account that owns the
/// run-history opt-in (`settings.json` `runPullSince`, #1613): the same
/// mechanism and the same resets as [`library_since`].
pub mod run_since {
    use super::{pull_since, SyncKind};

    /// The stored value, if one is stored for the account that turned
    /// run-history sync on. Any read failure reads as none (a full pull).
    pub fn load() -> Option<String> {
        pull_since::load(SyncKind::History)
    }

    /// The account that owns the run-history opt-in now (`syncOwner`, only
    /// while run-history sync is on). Any read failure reads as none.
    pub fn owner() -> Option<String> {
        pull_since::owner(SyncKind::History)
    }

    /// Store `value` for `owner`, only if `owner` still owns the run-history
    /// opt-in when the write happens (checked under the settings write lock).
    pub fn store_for(owner: &str, value: String) {
        pull_since::store_for(SyncKind::History, owner, value)
    }

    /// Store (or, with `None`, drop) the value for the account that turned
    /// run-history sync on. A failure is logged: the next pull is then full.
    pub fn store(value: Option<String>) {
        pull_since::store(SyncKind::History, value)
    }
}

/// Should this pull's `next_since` be kept? Only when nothing could have been
/// missed: every item was read (`unreadable`) and applied (`skipped`: items
/// the caller couldn't apply for a parse or DB error), and the last page sent
/// one. Otherwise the next pull must be a full one, so a skipped item comes
/// back once this build can apply it. A cut answer can't reach here: a pull
/// ends only on a page whose `next_cursor` is null ([`pull_library`]), however
/// many items that page holds, and fails otherwise.
pub fn library_since_to_keep(pull: &LibraryPull, skipped: usize) -> Option<&str> {
    if skipped > 0 || pull.unreadable > 0 {
        return None;
    }
    pull.next_since.as_deref()
}

/// After the caller applied a pull (`skipped` = items it couldn't apply for a
/// parse or DB error): keep its `next_since` for the next pull, or drop the
/// stored one so the next pull is full ([`library_since_to_keep`]). A value
/// is stored only while library sync is on and still owned by the account the
/// pull began under, so a pull racing a toggle-off, sign-out or account switch
/// stores nothing for anyone.
pub fn commit_library_pull(pull: &LibraryPull, skipped: usize) {
    match (library_since_to_keep(pull, skipped), pull.owner.as_deref()) {
        (Some(next), Some(owner)) if opted_in(SyncKind::Library) => {
            library_since::store_for(owner, next.to_string());
        }
        _ => library_since::store(None),
    }
}

/// GET the user's library (items + tombstones), **every page of it**. With a
/// usable stored `next_since` it sends `?since=` and gets only what changed
/// since; with none (first pull, sign-in, account switch), one older than 90
/// days, or after the service answers the first page with
/// `400 {"error":"bad_since"}` (the stored value is dropped and the pull
/// retried once without it) it is a full pull. An older service that ignores
/// `since` answers the whole library, which applies the same way.
///
/// **Paging (octopush-api#39, #46):** the first request sends no `cursor`;
/// each further one sends the same `since` and the previous page's
/// `next_cursor`, until a page's `next_cursor` is null. The items of every page
/// are returned together, for one merge. Any failed or unreadable page, a
/// repeated cursor, more than [`MAX_LIBRARY_PULL_PAGES`] pages or the toggle
/// going off mid-pull (before a page is asked for, or while it is in flight)
/// fails the whole pull (`Err`): nothing is applied and the
/// stored `next_since` is kept. Only the last page's `next_since` is returned
/// ([`LibraryPull::next_since`]). An older service that sends no cursor is one
/// page.
///
/// Lenient: an item this build can't parse, or of a kind it doesn't know, is
/// skipped and counted as unreadable ([`read_library_items`]), never fatal.
/// Storing the answer's `next_since` is the caller's step
/// ([`commit_library_pull`]), after the items are applied.
pub async fn pull_library(client: &reqwest::Client) -> AppResult<LibraryPull> {
    if !opted_in(SyncKind::Library) {
        return Err(sync_off_error(SyncKind::Library));
    }
    let token = access_token()
        .await
        .ok_or_else(|| AppError::Other("not signed in".into()))?;
    let url = format!("{}/api/sync-library", api_base());

    let owner = library_since::owner();
    let stored = library_since::load();
    let mut since = stored.clone().filter(|s| library_since_usable(s, chrono::Utc::now()));
    if stored.is_some() && since.is_none() {
        library_since::store(None); // too old or unreadable: start over
    }

    #[derive(Deserialize)]
    struct PullResp {
        #[serde(default)]
        items: Vec<serde_json::Value>,
        #[serde(default)]
        next_since: Option<serde_json::Value>,
        #[serde(default)]
        next_cursor: Option<String>,
    }
    let mut raw: Vec<serde_json::Value> = Vec::new();
    let mut seen_cursors = std::collections::HashSet::new();
    let mut cursor: Option<String> = None;
    let mut pages = 0usize;
    loop {
        // Turning sync off mid-pull stops it, and nothing is applied.
        if !opted_in(SyncKind::Library) {
            return Err(sync_off_error(SyncKind::Library));
        }
        if pages >= MAX_LIBRARY_PULL_PAGES {
            return Err(AppError::Other("library sync pull failed: too many pages".into()));
        }
        let mut req = client.get(&url).bearer_auth(&token);
        if let Some(s) = since.as_deref() {
            req = req.query(&[("since", s)]); // the same `since` on every page
        }
        if let Some(c) = cursor.as_deref() {
            req = req.query(&[("cursor", c)]);
        }
        let resp = req
            .send()
            .await
            .map_err(|e| AppError::Other(format!("library sync pull failed: {}", crate::tls::describe_request_error(&e))))?;
        let status = resp.status();
        // Only the first page is retried for its `since`: a later page sends
        // the `since` the first one accepted.
        if status == reqwest::StatusCode::BAD_REQUEST && since.is_some() && cursor.is_none() {
            let body = resp.text().await.unwrap_or_default();
            if is_error_body(&body, "bad_since") {
                library_since::store(None);
                since = None; // one full pull, then stop
                continue;
            }
            return Err(AppError::Other(format!("library sync pull failed: HTTP {status}")));
        }
        if !status.is_success() {
            return Err(AppError::Other(format!("library sync pull failed: HTTP {status}")));
        }
        let parsed: PullResp = resp
            .json()
            .await
            .map_err(|e| AppError::Other(format!("library sync decode failed: {e}")))?;
        pages += 1;
        raw.extend(parsed.items);
        // Turned off while this page was in flight, the last one included.
        if !opted_in(SyncKind::Library) {
            return Err(sync_off_error(SyncKind::Library));
        }
        match parsed.next_cursor.filter(|c| !c.is_empty()) {
            Some(next) => {
                if !seen_cursors.insert(next.clone()) {
                    return Err(AppError::Other(
                        "library sync pull failed: the service repeated a page".into(),
                    ));
                }
                cursor = Some(next);
            }
            None => {
                // The last page: its `next_since` is the pull's (with
                // octopush-api#46 a page with a cursor sends `null`).
                let next_since = parsed
                    .next_since
                    .and_then(|v| v.as_str().map(str::to_string))
                    .filter(|s| library_since_usable(s, chrono::Utc::now()));
                let (items, unreadable) = read_library_items(raw);
                return Ok(LibraryPull {
                    unreadable,
                    items,
                    next_since,
                    incremental: since.is_some(),
                    owner,
                });
            }
        }
    }
}

// ─── What the account holds (Settings › Account › Sync, #1633) ───────────────

/// What the sync service holds for the signed-in account (`GET
/// /api/sync-summary`, octopush-api#55): counts, times and the names of the
/// Macs the runs came from, never a payload.
/// Read from the service's snake_case, sent to the frontend in camelCase.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all(serialize = "camelCase"))]
pub struct SyncSummary {
    #[serde(default)]
    pub runs: SyncSummaryRuns,
    #[serde(default)]
    pub library: SyncSummaryLibrary,
}

impl SyncSummary {
    /// Mark the Mac whose id is `id` as this one.
    pub fn with_this_mac(mut self, id: Option<&str>) -> Self {
        let id = id.filter(|id| !id.is_empty());
        for mac in &mut self.runs.machines {
            mac.this_mac = id.is_some() && mac.machine_id.as_deref() == id;
        }
        self
    }
}

/// The account's run history on the service.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all(serialize = "camelCase"), from = "ServedRuns")]
pub struct SyncSummaryRuns {
    /// Runs held.
    pub count: u64,
    /// Runs whose detail (journals, artifacts, diffs) is held.
    pub details: u64,
    /// The newest held run's own `created_at`, as stored: when that run was
    /// made, not when anything was pushed, so it is never "last synced".
    /// `None` when no run is held (or none has a time).
    pub last_updated_at: Option<String>,
    /// The Macs those runs came from (#1940), the one with the newest run
    /// first, at most 20. Empty from a service that doesn't say.
    pub machines: Vec<SyncSummaryMachine>,
    /// How many more Macs there are: past those 20, or listed in a way this
    /// build can't read.
    pub machines_more: u64,
}

/// [`SyncSummaryRuns`] as the service answers it: what it says of the Macs is
/// read apart, so that nothing wrong there takes the counts with it.
#[derive(Deserialize)]
struct ServedRuns {
    #[serde(default, deserialize_with = "null_as_zero")]
    count: u64,
    #[serde(default, deserialize_with = "null_as_zero")]
    details: u64,
    #[serde(default)]
    last_updated_at: Option<String>,
    #[serde(default)]
    machines: serde_json::Value,
    #[serde(default)]
    machines_more: serde_json::Value,
}

impl From<ServedRuns> for SyncSummaryRuns {
    fn from(served: ServedRuns) -> Self {
        let listed = served.machines.as_array().map(Vec::as_slice).unwrap_or_default();
        let machines: Vec<SyncSummaryMachine> =
            listed.iter().filter_map(|mac| SyncSummaryMachine::deserialize(mac).ok()).collect();
        let unread = (listed.len() - machines.len()) as u64;
        Self {
            count: served.count,
            details: served.details,
            last_updated_at: served.last_updated_at,
            // Anything but a count (`-1`, `"4"`, `1.5`) says nothing: 0.
            machines_more: served.machines_more.as_u64().unwrap_or_default().saturating_add(unread),
            machines,
        }
    }
}

/// One Mac's runs on the service (#1940), as the runs themselves name it.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all(serialize = "camelCase"))]
pub struct SyncSummaryMachine {
    /// The id its runs were pushed with. `None` for the runs that carry none,
    /// which may come from several Macs.
    #[serde(default)]
    pub machine_id: Option<String>,
    /// The name its newest run carries, if it carries one, as it can be shown
    /// ([`name_to_show`]).
    #[serde(default, deserialize_with = "name_to_show")]
    pub machine_name: Option<String>,
    /// Its runs held. A Mac that doesn't say how many can't be read.
    pub count: u64,
    /// Of those, runs whose detail is held.
    #[serde(default, deserialize_with = "null_as_zero")]
    pub details: u64,
    /// Its newest run's own `created_at`, as
    /// [`SyncSummaryRuns::last_updated_at`] is of all of them.
    #[serde(default)]
    pub newest_created_at: Option<String>,
    /// Whether it is this Mac: said here ([`SyncSummary::with_this_mac`]),
    /// never by the service.
    #[serde(default, skip_deserializing)]
    pub this_mac: bool,
}

/// A Mac's name on one line, each character that could hide or reorder it
/// written as its code point, as the rows of a repo's hooks write theirs.
/// `None` for one with nothing else in it: it would show as no name does.
fn name_to_show<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    let name = Option::<String>::deserialize(d)?.unwrap_or_default();
    let nothing = |c: char| c.is_whitespace() || crate::crew::is_hidden_char(c);
    Ok((!name.chars().all(nothing)).then(|| crate::repo_hooks::shown(name.trim())))
}

/// The account's custom pipelines and roles on the service.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all(serialize = "camelCase"))]
pub struct SyncSummaryLibrary {
    /// Live items held; a deletion (tombstone) is not counted.
    #[serde(default, deserialize_with = "null_as_zero")]
    pub count: u64,
    /// When the service last received an item, a deletion included, so a
    /// library of only deletions has a count of 0 and a time.
    #[serde(default)]
    pub last_updated_at: Option<String>,
}

/// How long the summary read may take: the pane shows nothing until it
/// answers, so a stalled request must not hold the line open for good.
const SYNC_SUMMARY_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

/// GET what the account holds ([`SyncSummary`]). **Best-effort**: `None`,
/// which Settings shows as nothing, with run-history and library sync both
/// off or when signed out (no request is made either way), on an older
/// service without the route (404), on any other non-2xx (401, 503, …), a
/// network error, a timeout, or an answer it can't read. Either opt-in is
/// enough ([`opted_in`]); Pro is not required, since the service answers Free
/// accounts too. The request sends nothing but the session token.
pub async fn fetch_sync_summary(client: &reqwest::Client) -> Option<SyncSummary> {
    // The published privacy policy: traffic to the sync service only once
    // the user turned a sync on. Checked first, so the keychain isn't read.
    if !opted_in(SyncKind::History) && !opted_in(SyncKind::Library) {
        return None;
    }
    let token = access_token().await?; // signed out → no request
    let url = format!("{}/api/sync-summary", api_base());
    let resp = match client.get(&url).bearer_auth(token).timeout(SYNC_SUMMARY_TIMEOUT).send().await {
        Ok(resp) => resp,
        Err(e) => {
            tracing::debug!("sync summary: {}", crate::tls::describe_request_error(&e));
            return None;
        }
    };
    if !resp.status().is_success() {
        // 404: a service from before the route. Either way, nothing to show.
        tracing::debug!("sync summary: HTTP {}", resp.status());
        return None;
    }
    match resp.json::<SyncSummary>().await {
        Ok(summary) => Some(summary),
        Err(e) => {
            tracing::debug!("sync summary: unreadable answer: {e}");
            None
        }
    }
}
