//! Run cost from Claude Code's own OpenTelemetry events (#1304): the wiring
//! around `otel_receiver`.
//!
//! Opt-in (Settings › Usage, [`crate::settings::run_cost_telemetry`], off by
//! default). While it is off nothing here runs: no listener, no variable in
//! any terminal. While it is on:
//!
//! - A Run terminal Octopush opens ([`run_terminal_env`]) gets Claude Code's
//!   documented logs variables ([`telemetry_env`]), pointed at the receiver
//!   with that terminal's own token and id in the request headers. Nothing of
//!   Octopush's goes into `OTEL_RESOURCE_ATTRIBUTES`, so nothing of it rides
//!   on another program's telemetry. The receiver starts with the first such
//!   terminal.
//! - **When in doubt, nothing is injected** ([`detect`]). A terminal gets
//!   nothing when the user has a telemetry preference of their own: any
//!   `OTEL_*` or `CLAUDE_CODE_OTEL_*` variable, `CLAUDE_CODE_ENABLE_TELEMETRY`,
//!   `DISABLE_TELEMETRY` or `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`
//!   ([`is_telemetry_key`]) in the app's or the login shell's environment, in
//!   the `env` of Claude Code's user settings or of a managed source, or an
//!   `otelHeadersHelper`. It also gets nothing when one of those sources
//!   can't be read: a login-shell probe that failed or timed out, a user
//!   settings file or managed settings file that exists but doesn't parse, a
//!   configuration profile `plutil` couldn't convert. The app's environment
//!   and the settings files are read each time a Run terminal opens; the
//!   login shell's environment is the one probed at launch, probed again
//!   when the switch is turned on. A preference of the user's own also turns
//!   the switch off for good ([`give_way`]), so injection never resumes on
//!   its own if that preference later goes away. Not seen: server-managed
//!   settings, a `--settings` file, and variables a tool such as direnv sets
//!   per folder. A repository's `.claude/settings.json` isn't read: Claude
//!   Code ignores exporter variables there.
//! - Each `api_request` event the receiver reads is booked ([`record_usage`])
//!   as one RUN ledger row, priced with Octopush's own table ([`price_usage`]):
//!   on the reported model, or, only when nobody knows that name, on Claude
//!   Code's provider-neutral `canonical_model` (kept on the row beside the
//!   reported model, which stays as it was). A model the user's catalog lists
//!   without a price, or a request neither name prices, is booked unpriced, a
//!   fast-mode request at the fast rate or unpriced. The row is keyed
//!   `cc:<request id>`, the key the transcript ingester (`transcripts.rs`)
//!   books the same request under, so whichever source sees a request first
//!   writes its row and the other adds none. The transcript doesn't carry the
//!   canonical name: this stream leaves it on a row the ingester wrote first,
//!   and the ingester prices an unknown model on the one it finds there.
//!   Each try of a retried request has its own request id, so each is its
//!   own row (#1735). A reply that broke before its headers has no request
//!   id ([`keying`]): it is keyed `cc:client:<client request id>`, which no
//!   transcript row can have (the transcript holds nothing of such a reply),
//!   but only when it ended early, in a Claude Code session whose other
//!   replies have carried a request id under this receiver. A whole reply
//!   without one came through a gateway that doesn't always send the header,
//!   and in a session where none has carried one no reply brings it: the
//!   transcript may know the same reply by its message id, so those events
//!   are left to the transcripts. An event with neither id isn't booked: it
//!   adds one to its terminal's `otel_unbooked:<terminal id>` tally
//!   ([`unbooked`]). The output count of a reply that ended early
//!   (`request_status` `cancelled` or `failed`) may be Claude Code's
//!   estimate: its row is marked so (`ended_early`) and keeps the larger
//!   of this count and the transcript's, which may have stopped at the
//!   stream's first one.
//!   Its source is the one a transcript row gets: the legacy RUN session
//!   opened on the terminal's worktree when there is one (whose live token
//!   counters it then moves), else `cc:<session id>`. It is attributed to
//!   the terminal's workspace. An event of a terminal this database doesn't
//!   have is dropped.
//! - While a receiver runs, a terminal it has booked for is flagged
//!   `otel_seen:<terminal id>` with that receiver's generation ([`metering`]):
//!   the PTY `Total cost:` scrape skips it, keeping its running total current
//!   so a scrape that resumes later books only what is new, and any row the
//!   scrape booked from the first event on is removed. The flag counts only
//!   while that receiver runs and is cleared when it stops.
//!
//! Turning the setting off stops the receiver at once ([`stop_receiver`]):
//! from then on nothing is booked, not even a request already on its way.
//! Terminals opened while it was on keep their variables, so their Claude
//! Code keeps exporting to a loopback port nothing listens on (or, after a
//! restart, to the new receiver, which refuses their old token); their Run
//! cost comes from the transcripts, as before. The receiver prefers the port
//! it used last (`app_meta` [`PORT_META`]) for that reason.

use crate::db::{Db, SpendEvent};
use crate::error::AppResult;
use crate::otel_receiver::{Receiver, Sink, UsageEvent, TERMINAL_HEADER, TOKEN_HEADER};
use crate::token_engine::{lookup_for, priced_name, prices_at_speed, request_cost_split, PriceLookup};
use chrono::{DateTime, Utc};
use parking_lot::Mutex;
use serde::Serialize;
use serde_json::Value;
use std::collections::{BTreeSet, HashMap};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

/// `app_meta` key holding the port the receiver last listened on.
pub const PORT_META: &str = "otel_receiver_port";
/// `app_meta` prefix of the per-terminal "metered by telemetry" flags.
const SEEN_PREFIX: &str = "otel_seen:";
/// `app_meta` prefix of the per-terminal tally of events with neither id.
const UNBOOKED_PREFIX: &str = "otel_unbooked:";
/// The ledger key prefix of a request known only by its client request id.
pub const CLIENT_KEY_PREFIX: &str = "cc:client:";

/// Where the user's own telemetry preference was found.
pub const SOURCE_ENV: &str = "Octopush's environment";
pub const SOURCE_SHELL: &str = "your shell environment";
pub const SOURCE_USER_SETTINGS: &str = "Claude Code's user settings";
pub const SOURCE_MANAGED: &str = "Claude Code's managed settings";

/// What couldn't be read, when that keeps the switch from doing anything.
pub const UNREADABLE_SHELL: &str = "your login shell's environment";
pub const UNREADABLE_USER_SETTINGS: &str = "Claude Code's user settings";

/// The user's own telemetry preference, found first: the variable (or
/// setting) and where it is set.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnTelemetry {
    pub key: String,
    pub source: String,
}

/// Whether a Run terminal may get the telemetry variables.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Detection {
    /// Nothing of the user's: inject.
    Clear,
    /// A preference of the user's own: never inject.
    Theirs(OwnTelemetry),
    /// A source couldn't be read (named): don't inject, it might hold one.
    Unknown(String),
}

/// What Settings › Usage shows for the toggle.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunCostTelemetryStatus {
    /// The saved setting.
    pub enabled: bool,
    /// The user's own telemetry preference, when there is one: the switch is
    /// then off and unavailable.
    pub own_config: Option<OwnTelemetry>,
    /// A source that couldn't be read: nothing is injected until it can be.
    pub unreadable: Option<String>,
    /// Whether the receiver is listening now.
    pub listening: bool,
}

/// An environment variable that says the user has a telemetry preference
/// for Claude Code: its OpenTelemetry configuration, its telemetry switches,
/// or its nonessential-traffic switch.
pub fn is_telemetry_key(key: &str) -> bool {
    key.starts_with("OTEL_")
        || key.starts_with("CLAUDE_CODE_OTEL_")
        || matches!(key, "CLAUDE_CODE_ENABLE_TELEMETRY" | "DISABLE_TELEMETRY" | "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC")
}

/// The first telemetry key a Claude Code settings document sets: in its
/// `env` block, else its `otelHeadersHelper`.
fn settings_telemetry_key(doc: &Value) -> Option<String> {
    let in_env = doc
        .get("env")
        .and_then(Value::as_object)
        .and_then(|env| env.keys().filter(|k| is_telemetry_key(k)).min().cloned());
    in_env.or_else(|| doc.get("otelHeadersHelper").map(|_| "otelHeadersHelper".to_string()))
}

/// A Claude Code settings file, as read.
#[derive(Clone, Debug, PartialEq)]
pub enum SettingsFile {
    Missing,
    Read(Value),
    /// It exists but can't be read, or isn't a JSON object.
    Unreadable,
}

/// Read a Claude Code settings file.
pub fn read_settings_file(path: &Path) -> SettingsFile {
    match std::fs::read_to_string(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => SettingsFile::Missing,
        Err(_) => SettingsFile::Unreadable,
        Ok(text) => match serde_json::from_str::<Value>(&text) {
            Ok(doc) if doc.is_object() => SettingsFile::Read(doc),
            _ => SettingsFile::Unreadable,
        },
    }
}

/// Whether a Run terminal may get the telemetry variables, from:
/// `process_env` (the app's variable names), `shell_env` (the login shell's,
/// `None` when the probe gave nothing), `user` (Claude Code's user settings)
/// and `managed` (the managed sources, or what couldn't be read). A
/// preference found anywhere wins over a source that couldn't be read. Pure.
pub fn detect(
    process_env: &[String],
    shell_env: Option<&[String]>,
    user: &SettingsFile,
    managed: &Result<Vec<Value>, &'static str>,
) -> Detection {
    let first_key = |keys: &[String]| keys.iter().map(String::as_str).filter(|k| is_telemetry_key(k)).min().map(str::to_string);
    let theirs = |key: String, source: &str| Detection::Theirs(OwnTelemetry { key, source: source.to_string() });
    if let Some(key) = first_key(process_env) {
        return theirs(key, SOURCE_ENV);
    }
    if let Some(key) = shell_env.and_then(first_key) {
        return theirs(key, SOURCE_SHELL);
    }
    if let SettingsFile::Read(doc) = user {
        if let Some(key) = settings_telemetry_key(doc) {
            return theirs(key, SOURCE_USER_SETTINGS);
        }
    }
    if let Ok(docs) = managed {
        if let Some(key) = docs.iter().find_map(settings_telemetry_key) {
            return theirs(key, SOURCE_MANAGED);
        }
    }
    if shell_env.is_none() {
        return Detection::Unknown(UNREADABLE_SHELL.to_string());
    }
    if *user == SettingsFile::Unreadable {
        return Detection::Unknown(UNREADABLE_USER_SETTINGS.to_string());
    }
    if let Err(what) = managed {
        return Detection::Unknown(what.to_string());
    }
    Detection::Clear
}

/// Claude Code's user settings file: `$CLAUDE_CONFIG_DIR/settings.json`
/// when that is an absolute path, else `~/.claude/settings.json`.
pub(crate) fn user_settings_path() -> Option<std::path::PathBuf> {
    let config = crate::orchestrator::cli_runner::stage_env_value("CLAUDE_CONFIG_DIR").filter(|d| d.starts_with('/'));
    match config {
        Some(dir) => Some(std::path::PathBuf::from(dir).join("settings.json")),
        None => dirs::home_dir().map(|h| h.join(".claude").join("settings.json")),
    }
}

/// The login shell's variable names this module goes by: the launch probe's
/// until the switch is turned on, then that moment's ([`reprobe_shell`]).
/// The inner `None`: the probe gave nothing (failed or timed out).
static SHELL_KEYS: std::sync::Mutex<Option<Option<Vec<String>>>> = std::sync::Mutex::new(None);

/// The variable names of a probed environment; `None` for an empty one (a
/// probe that failed or timed out gives nothing).
fn keys_of(env: &[(String, String)]) -> Option<Vec<String>> {
    (!env.is_empty()).then(|| env.iter().map(|(k, _)| k.clone()).collect())
}

fn shell_keys() -> Option<Vec<String>> {
    let mut cached = SHELL_KEYS.lock().unwrap_or_else(|e| e.into_inner());
    cached.get_or_insert_with(|| keys_of(crate::orchestrator::cli_runner::login_shell_env())).clone()
}

/// Probe the login shell again (blocking, bounded by the probe's timeout),
/// so a variable the user exported since launch counts.
pub fn reprobe_shell() {
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
    let env = crate::orchestrator::cli_runner::probe_login_shell_env(&shell, crate::orchestrator::cli_runner::LOGIN_SHELL_PROBE_TIMEOUT);
    *SHELL_KEYS.lock().unwrap_or_else(|e| e.into_inner()) = Some(keys_of(&env));
}

/// [`detect`] on this Mac. Blocking: it may wait for the launch's shell
/// probe and read the configuration profile through `plutil`.
pub fn detect_now() -> Detection {
    let process: Vec<String> = std::env::vars_os().filter_map(|(k, _)| k.into_string().ok()).collect();
    let shell = shell_keys();
    let user = user_settings_path().map_or(SettingsFile::Unreadable, |p| read_settings_file(&p));
    let managed = crate::agent_adapter::managed_settings_sources_checked();
    detect(&process, shell.as_deref(), &user, &managed)
}

/// The user's own preference wins for good: a switch left on behind it is
/// turned off (and the receiver stopped), so injection never resumes on its
/// own when that preference goes away.
fn give_way(detection: &Detection) {
    if matches!(detection, Detection::Theirs(_)) && crate::settings::run_cost_telemetry() {
        if let Err(e) = crate::settings::set_run_cost_telemetry(false) {
            tracing::warn!(error = %e, "couldn't turn Run cost from telemetry off");
        }
        stop_receiver();
    }
}

/// A terminal id that can go into a header as it is: ASCII letters, digits,
/// `-`, `_` and `.` (no percent-encoding needed).
fn plain_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 128 && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

/// The variables that send a Claude Code process's events to the receiver
/// at `endpoint`, as Run terminal `terminal_id` with its `token`. Only the
/// logs signal is configured (no metrics, no traces, no prompt text),
/// through its own `_LOGS_` variables; the terminal travels in the request
/// headers, never in resource attributes. Empty for a terminal id that
/// can't be carried as it is. Pure.
pub fn telemetry_env(endpoint: &str, token: &str, terminal_id: &str) -> Vec<(String, String)> {
    if !plain_id(terminal_id) {
        return Vec::new();
    }
    [
        ("CLAUDE_CODE_ENABLE_TELEMETRY", "1".to_string()),
        ("OTEL_LOGS_EXPORTER", "otlp".to_string()),
        ("OTEL_EXPORTER_OTLP_LOGS_PROTOCOL", "http/json".to_string()),
        ("OTEL_EXPORTER_OTLP_LOGS_ENDPOINT", endpoint.to_string()),
        ("OTEL_EXPORTER_OTLP_LOGS_HEADERS", format!("{TOKEN_HEADER}={token},{TERMINAL_HEADER}={terminal_id}")),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_string(), v))
    .collect()
}

/// The running receiver and the database its sink books into.
struct Live {
    receiver: Receiver,
    db: Arc<Mutex<Db>>,
}

/// The receiver while the setting is on and a Run terminal has needed it.
/// Taken before the DB lock, never after it.
static RECEIVER: std::sync::Mutex<Option<Live>> = std::sync::Mutex::new(None);

fn receiver_slot() -> std::sync::MutexGuard<'static, Option<Live>> {
    RECEIVER.lock().unwrap_or_else(|e| e.into_inner())
}

/// The running receiver's generation, `0` while none runs. Set and cleared
/// under the DB lock, which is where bookings check it.
static LIVE_GENERATION: AtomicU64 = AtomicU64::new(0);

#[cfg(test)]
thread_local! {
    static LIVE_GENERATION_STUB: std::cell::Cell<Option<u64>> = const { std::cell::Cell::new(None) };
}

/// The running receiver's generation (`0`: none runs).
pub fn live_generation() -> u64 {
    #[cfg(test)]
    if let Some(g) = LIVE_GENERATION_STUB.with(|s| s.get()) {
        return g;
    }
    LIVE_GENERATION.load(Ordering::SeqCst)
}

/// Test seam: run `f` with [`live_generation`] answering `generation`, on
/// this thread only.
#[cfg(test)]
pub(crate) fn with_live_generation<R>(generation: u64, f: impl FnOnce() -> R) -> R {
    struct Reset(Option<u64>);
    impl Drop for Reset {
        fn drop(&mut self) {
            LIVE_GENERATION_STUB.with(|s| s.set(self.0));
        }
    }
    let _reset = Reset(LIVE_GENERATION_STUB.with(|s| s.replace(Some(generation))));
    f()
}

/// A fresh, non-zero generation.
fn new_generation() -> u64 {
    uuid::Uuid::new_v4().as_u64_pair().0 | 1
}

/// Drop every "metered by telemetry" flag.
fn clear_seen(db: &Db) {
    for (key, _) in db.meta_list_prefix(SEEN_PREFIX).unwrap_or_default() {
        let _ = db.meta_delete(&key);
    }
}

/// The receiver's endpoint and Run terminal `terminal_id`'s token, starting
/// the receiver if it isn't running. `None` when the setting was turned off
/// meanwhile (read again under the slot lock, so off means no listener) or
/// the receiver can't start (logged; the terminal then opens without
/// telemetry).
fn ensure_receiver(db: &Arc<Mutex<Db>>, terminal_id: &str) -> Option<(String, String)> {
    let mut slot = receiver_slot();
    if !crate::settings::run_cost_telemetry() {
        return None;
    }
    if slot.is_none() {
        let preferred = db.lock().meta_get(PORT_META).ok().flatten().and_then(|p| p.parse::<u16>().ok());
        let generation = new_generation();
        let sink_db = Arc::clone(db);
        let sink: Sink = Arc::new(move |events: Vec<UsageEvent>| {
            record_usage(&sink_db, generation, events);
        });
        let receiver = match Receiver::start(preferred, sink) {
            Ok(rx) => rx,
            Err(e) => {
                tracing::warn!(error = %e, "the Run-cost telemetry receiver didn't start");
                return None;
            }
        };
        {
            let d = db.lock();
            let _ = d.meta_set(PORT_META, &receiver.port().to_string());
            clear_seen(&d);
            LIVE_GENERATION.store(generation, Ordering::SeqCst);
        }
        *slot = Some(Live { receiver, db: Arc::clone(db) });
    }
    let live = slot.as_ref()?;
    Some((live.receiver.endpoint(), live.receiver.token_for(terminal_id)?))
}

/// Stop the receiver, if it runs: from the moment this returns nothing more
/// is booked and every terminal's flag is gone, so its scrape resumes. The
/// port is freed outside the lock.
pub fn stop_receiver() {
    let stopped = {
        let mut slot = receiver_slot();
        let live = slot.take();
        if let Some(live) = &live {
            let db = live.db.lock();
            LIVE_GENERATION.store(0, Ordering::SeqCst);
            clear_seen(&db);
        }
        live
    };
    drop(stopped);
}

/// Whether the receiver is listening.
pub fn listening() -> bool {
    receiver_slot().is_some()
}

/// The toggle's state, read fresh. A preference of the user's own turns a
/// saved "on" off ([`give_way`]). Blocking (see [`detect_now`]).
pub fn status() -> RunCostTelemetryStatus {
    let detection = detect_now();
    give_way(&detection);
    let (own_config, unreadable) = match detection {
        Detection::Theirs(own) => (Some(own), None),
        Detection::Unknown(what) => (None, Some(what)),
        Detection::Clear => (None, None),
    };
    RunCostTelemetryStatus { enabled: crate::settings::run_cost_telemetry(), own_config, unreadable, listening: listening() }
}

/// Turn the switch on or off (its only writer) and answer the new state.
/// On probes the login shell again first and saves "on" only when the user
/// has no telemetry preference of their own; off stops the receiver.
/// Blocking.
pub fn set(enabled: bool) -> AppResult<RunCostTelemetryStatus> {
    if enabled {
        reprobe_shell();
        let theirs = matches!(detect_now(), Detection::Theirs(_));
        crate::settings::set_run_cost_telemetry(!theirs)?;
    } else {
        crate::settings::set_run_cost_telemetry(false)?;
        stop_receiver();
    }
    Ok(status())
}

/// The telemetry variables for the Run terminal `terminal_id` Octopush is
/// about to open: empty while the setting is off, when the user has a
/// preference of their own or a source can't be read, or when the receiver
/// can't start. Blocking: call it off the async runtime.
pub fn run_terminal_env(db: &Arc<Mutex<Db>>, terminal_id: &str) -> HashMap<String, String> {
    if !crate::settings::run_cost_telemetry() {
        return HashMap::new();
    }
    match detect_now() {
        Detection::Clear => run_terminal_env_with(db, terminal_id),
        theirs @ Detection::Theirs(_) => {
            give_way(&theirs);
            HashMap::new()
        }
        Detection::Unknown(_) => HashMap::new(),
    }
}

/// [`run_terminal_env`] once the user's sources are known to be clear.
fn run_terminal_env_with(db: &Arc<Mutex<Db>>, terminal_id: &str) -> HashMap<String, String> {
    if !plain_id(terminal_id) {
        return HashMap::new();
    }
    let Some((endpoint, token)) = ensure_receiver(db, terminal_id) else { return HashMap::new() };
    telemetry_env(&endpoint, &token, terminal_id).into_iter().collect()
}

/// `app_meta` key of Run terminal `terminal_id`'s flag.
pub fn seen_key(terminal_id: &str) -> String {
    format!("{SEEN_PREFIX}{terminal_id}")
}

/// Whether the running receiver meters Run terminal `terminal_id`, so the
/// PTY scrape must skip it. A flag a stopped receiver (or an earlier launch)
/// left counts for nothing.
pub fn metering(db: &Db, terminal_id: &str) -> bool {
    let live = live_generation();
    live != 0 && db.meta_get(&seen_key(terminal_id)).ok().flatten().is_some_and(|g| g == live.to_string())
}

/// How far from now a request's own time is taken as it is: an hour back
/// (an export retried after a stall), five minutes ahead (clock skew).
const TS_BACK_SECS: i64 = 60 * 60;
const TS_AHEAD_SECS: i64 = 5 * 60;

/// A request's time for the ledger: its own (RFC3339) held within
/// [`TS_BACK_SECS`] before and [`TS_AHEAD_SECS`] after `now`, or `now` when
/// it doesn't read. So an odd time can neither date a row far off nor reach
/// far back when the scrape's rows are replaced. Pure.
pub fn clamp_ts(ts: Option<&str>, now: DateTime<Utc>) -> String {
    let earliest = now - chrono::Duration::seconds(TS_BACK_SECS);
    let latest = now + chrono::Duration::seconds(TS_AHEAD_SECS);
    let t = ts
        .and_then(|t| DateTime::parse_from_rfc3339(t.trim()).ok())
        .map(|d| d.with_timezone(&Utc))
        .unwrap_or(now);
    t.clamp(earliest, latest).to_rfc3339()
}

/// The legacy RUN session opened on `root` that a transcript row would name
/// (the most recently active), as written or through links.
fn legacy_run_session(db: &Db, root: &str) -> AppResult<Option<String>> {
    let canonical = std::fs::canonicalize(root).ok();
    let same = |other: &str| other == root || canonical.as_ref().is_some_and(|c| std::fs::canonicalize(other).ok().as_ref() == Some(c));
    Ok(db.list_sessions()?.into_iter().find(|s| same(&s.project_root)).map(|s| s.id))
}

/// One request's cost and basis, on the name [`priced_name`] picks: its
/// reported `model`, or, only when nobody knows that name, its
/// `canonical_model`. No price: `"unpriced"` at $0. A fast-mode request costs
/// the fast rate, or is unpriced on a model fast mode doesn't support; never
/// the standard rate.
pub fn price_usage(e: &UsageEvent, lookup: &mut dyn FnMut(&str) -> PriceLookup) -> (f64, &'static str) {
    let name = priced_name(&e.model, e.canonical_model.as_deref(), &mut |m| lookup(m));
    match prices_at_speed(name.model, name.base, e.speed.as_deref()) {
        Some(p) => {
            let cost = request_cost_split(
                name.model,
                p,
                e.input_tokens,
                e.output_tokens,
                e.cache_read_tokens,
                e.cache_creation_tokens,
                e.cache_creation_1h_tokens,
            );
            (cost, name.basis)
        }
        None => (0.0, "unpriced"),
    }
}

/// The most (generation, session) pairs [`KEYED_SESSIONS`] holds; past it
/// the set starts over, which only leaves a few early-ended replies to the
/// transcripts.
const MAX_KEYED_SESSIONS: usize = 4096;

/// Claude Code sessions, by receiver generation, whose replies have carried
/// a request id: their responses bring request id headers, so a reply of
/// theirs without one broke before its headers and has no transcript row.
static KEYED_SESSIONS: std::sync::Mutex<BTreeSet<(u64, String)>> = std::sync::Mutex::new(BTreeSet::new());

/// Note the sessions of `events` whose replies carry a request id.
fn note_keyed_sessions(generation: u64, events: &[UsageEvent]) {
    let mut set = KEYED_SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
    for session in events.iter().filter(|e| e.request_id.is_some()).filter_map(|e| e.session_id.as_ref()) {
        if set.len() >= MAX_KEYED_SESSIONS {
            set.clear();
        }
        set.insert((generation, session.clone()));
    }
}

fn session_is_keyed(generation: u64, session: &str) -> bool {
    KEYED_SESSIONS.lock().unwrap_or_else(|e| e.into_inner()).contains(&(generation, session.to_string()))
}

/// What an event of the receiver of `generation` is booked under.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Keying {
    /// This ledger key.
    Book(String),
    /// Nothing: the transcripts may hold the same reply under a key this
    /// event can't name (a whole reply without a request id, or a session
    /// whose replies carry none).
    LeaveToTranscripts,
    /// Nothing: neither id. Counted in the terminal's tally.
    Tally,
}

/// The ledger key of `e` (see the module docs): `cc:<request id>`, else
/// `cc:client:<client request id>` for a reply that ended early in a session
/// whose replies carry request ids under this receiver.
pub fn keying(e: &UsageEvent, generation: u64) -> Keying {
    if let Some(id) = &e.request_id {
        return Keying::Book(format!("cc:{id}"));
    }
    match (&e.client_request_id, &e.session_id) {
        (None, _) => Keying::Tally,
        (Some(client), Some(session)) if e.ended_early && session_is_keyed(generation, session) => {
            Keying::Book(format!("{CLIENT_KEY_PREFIX}{client}"))
        }
        (Some(_), _) => Keying::LeaveToTranscripts,
    }
}

/// `app_meta` key of Run terminal `terminal_id`'s tally of unbooked events.
pub fn unbooked_key(terminal_id: &str) -> String {
    format!("{UNBOOKED_PREFIX}{terminal_id}")
}

/// How many `api_request` events of Run terminal `terminal_id` came with
/// neither a request id nor a client request id, so weren't booked.
pub fn unbooked(db: &Db, terminal_id: &str) -> u64 {
    db.meta_get(&unbooked_key(terminal_id)).ok().flatten().and_then(|n| n.parse().ok()).unwrap_or(0)
}

/// Add one to Run terminal `terminal`'s tally, for a terminal this database has.
fn tally_unbooked(db: &Db, terminal: &str) -> AppResult<()> {
    if db.workspace_for_terminal(terminal)?.is_none() {
        return Ok(());
    }
    db.meta_set(&unbooked_key(terminal), &(unbooked(db, terminal) + 1).to_string())
}

/// Book the usage the receiver of `generation` read: one RUN row per request
/// not already in the ledger (see the module docs). A row the transcript
/// pass wrote first is completed ([`complete_row`]). Returns the rows added.
/// A receiver stopped since, or another one, books nothing. A row that can't
/// be written is skipped and logged without its content.
pub fn record_usage(db: &Mutex<Db>, generation: u64, events: Vec<UsageEvent>) -> usize {
    note_keyed_sessions(generation, &events);
    // Price before taking the DB lock: `lookup_for` reads the catalog (kept
    // in memory until the file changes).
    let mut prices: HashMap<String, PriceLookup> = HashMap::new();
    let mut lookup = |m: &str| *prices.entry(m.to_string()).or_insert_with(|| lookup_for(m));
    let priced: Vec<(UsageEvent, f64, &'static str)> = events
        .into_iter()
        .map(|e| {
            let (cost, basis) = price_usage(&e, &mut lookup);
            (e, cost, basis)
        })
        .collect();
    let db = db.lock();
    // `stop_receiver` clears the generation under this lock: a request still
    // in flight when the switch went off books nothing.
    if generation == 0 || live_generation() != generation {
        return 0;
    }
    let now = Utc::now();
    let mut booked = 0usize;
    for (e, cost, basis) in priced {
        let Some(terminal) = e.terminal_id.clone() else { continue };
        let written = match keying(&e, generation) {
            Keying::Book(key) => book_one(&db, &e, &key, &terminal, (cost, basis), now, generation, &mut lookup),
            Keying::LeaveToTranscripts => Ok(false),
            Keying::Tally => tally_unbooked(&db, &terminal).map(|()| false),
        };
        match written {
            Ok(true) => booked += 1,
            Ok(false) => {}
            Err(err) => tracing::warn!(error = %err, "a Run-cost telemetry row wasn't written"),
        }
    }
    booked
}

/// Bring the row the transcript pass wrote for this request up to date with
/// what only `e` said and the row now carries: its canonical name, which may
/// price it if it is unpriced, and, when `cut_off` (the reply ended early),
/// this event's output count if it is the larger. The row keeps its own model
/// and other counts, and is priced with this event's share of 1-hour cache
/// writes (the ledger doesn't keep that).
fn complete_row(db: &Db, key: &str, e: &UsageEvent, cut_off: bool, lookup: &mut dyn FnMut(&str) -> PriceLookup) -> AppResult<()> {
    let Some((row, priced)) = db.spend_by_key(key)? else { return Ok(()) };
    let count = |n: i64| n.max(0) as u64;
    let had = count(row.output_tokens);
    let output_tokens = if cut_off { had.max(e.output_tokens) } else { had };
    if priced && output_tokens == had {
        return Ok(());
    }
    let request = UsageEvent {
        model: row.model,
        canonical_model: row.canonical_model,
        speed: row.speed,
        input_tokens: count(row.input_tokens),
        output_tokens,
        cache_read_tokens: count(row.cache_read_tokens),
        cache_creation_tokens: count(row.cache_creation_tokens),
        ..e.clone()
    };
    let (cost, basis) = price_usage(&request, lookup);
    db.set_spend_usage(row.id, output_tokens as i64, cost, basis)
}

/// Write one event of Run terminal `terminal` under ledger key `key`, with
/// its cost and basis; whether a row was added.
#[allow(clippy::too_many_arguments)]
fn book_one(
    db: &Db,
    e: &UsageEvent,
    key: &str,
    terminal: &str,
    (cost, basis): (f64, &str),
    now: DateTime<Utc>,
    generation: u64,
    lookup: &mut dyn FnMut(&str) -> PriceLookup,
) -> AppResult<bool> {
    let Some(workspace) = db.workspace_for_terminal(terminal)? else { return Ok(false) };
    let ws_row = db.get_workspace(&workspace)?;
    let project = ws_row.as_ref().map(|w| w.project_id.clone());
    let legacy = match ws_row.as_ref().and_then(|w| w.worktree_path.as_deref()) {
        Some(root) => legacy_run_session(db, root)?,
        None => None,
    };
    let ts = clamp_ts(e.ts_utc.as_deref(), now);
    let seen = seen_key(terminal);
    let mark = generation.to_string();
    if db.meta_get(&seen)?.as_deref() != Some(mark.as_str()) {
        // The scrape skips this terminal while this receiver runs; what it
        // booked from this request on is this stream's to count.
        db.meta_set(&seen, &mark)?;
        db.delete_scraped_run_spend(&[terminal.to_string()], &ts)?;
    }
    let mission_id = db.mission_for_workspace_at(&workspace, &ts)?;
    let source_id = legacy
        .clone()
        .or_else(|| e.session_id.as_ref().map(|s| format!("cc:{s}")))
        .unwrap_or_else(|| terminal.to_string());
    let spend = SpendEvent {
        ts_utc: ts,
        surface: "run".into(),
        project_id: project,
        workspace_id: Some(workspace.clone()),
        mission_id,
        source_id: Some(source_id),
        attempt: 1,
        model_raw: e.model.clone(),
        model: e.model.clone(),
        input_tokens: e.input_tokens as i64,
        output_tokens: e.output_tokens as i64,
        cache_read_tokens: e.cache_read_tokens as i64,
        cache_creation_tokens: e.cache_creation_tokens as i64,
        provider_cost_usd: None,
        computed_cost_usd: Some(cost),
        cost_usd: cost,
        cost_basis: basis.to_string(),
        idempotency_key: Some(key.to_string()),
        thread_id: None,
        origin: None,
        speed: e.speed.clone(),
        inference_geo: None,
    };
    let added = db.insert_spend_event_if_new(&spend)?;
    // Kept beside the reported model, for the transcript pass and the
    // re-pricer to price the row on.
    let named = match &e.canonical_model {
        Some(name) => db.fill_spend_canonical_model(key, name)?,
        None => false,
    };
    let cut_off = e.ended_early && db.mark_ended_early(key)?;
    if added {
        // The transcript pass moves these only for a row it adds itself, and
        // this one is already in.
        if let Some(session) = &legacy {
            db.increment_session_tokens(session, e.input_tokens, e.output_tokens)?;
        }
        let _ = db.record_activity(&workspace, "run", "telemetry");
    } else if named || cut_off {
        complete_row(db, key, e, cut_off, lookup)?;
    }
    Ok(added)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::provider_router::TestConfigDir;
    use crate::token_engine::{builtin_prices, prices_for, BASIS_CANONICAL};
    use crate::transcripts::{project_dir_name, TranscriptIngestor};
    use serde_json::json;
    use std::io::{Read, Write};

    fn names(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    fn shell() -> Vec<String> {
        names(&["PATH", "HOME"])
    }

    fn theirs(key: &str, source: &str) -> Detection {
        Detection::Theirs(OwnTelemetry { key: key.into(), source: source.into() })
    }

    #[test]
    fn a_telemetry_preference_is_any_of_claude_codes_telemetry_or_traffic_variables() {
        for k in [
            "OTEL_EXPORTER_OTLP_ENDPOINT",
            "OTEL_LOGS_EXPORTER",
            "OTEL_RESOURCE_ATTRIBUTES",
            "CLAUDE_CODE_ENABLE_TELEMETRY",
            "DISABLE_TELEMETRY",
            "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
            "CLAUDE_CODE_OTEL_SHUTDOWN_TIMEOUT_MS",
        ] {
            assert!(is_telemetry_key(k), "{k}");
        }
        for k in ["PATH", "OTELX", "otel_logs_exporter", "CLAUDE_CODE_ENABLE_TELEMETRY_X", "CLAUDE_CODE_OTELX"] {
            assert!(!is_telemetry_key(k), "{k}");
        }
    }

    #[test]
    fn a_user_with_a_telemetry_preference_of_their_own_is_left_alone() {
        assert_eq!(detect(&names(&["PATH"]), Some(&shell()), &SettingsFile::Missing, &Ok(Vec::new())), Detection::Clear);
        let app = names(&["PATH", "OTEL_EXPORTER_OTLP_ENDPOINT", "CLAUDE_CODE_ENABLE_TELEMETRY"]);
        assert_eq!(detect(&app, Some(&shell()), &SettingsFile::Missing, &Ok(Vec::new())), theirs("CLAUDE_CODE_ENABLE_TELEMETRY", SOURCE_ENV));
        let mut sh = shell();
        sh.push("DISABLE_TELEMETRY".into());
        assert_eq!(detect(&names(&["PATH"]), Some(&sh), &SettingsFile::Missing, &Ok(Vec::new())), theirs("DISABLE_TELEMETRY", SOURCE_SHELL));
        // Turned off on purpose is still theirs.
        let user = SettingsFile::Read(json!({"env": {"CLAUDE_CODE_ENABLE_TELEMETRY": "0", "FOO": "1"}}));
        assert_eq!(detect(&[], Some(&shell()), &user, &Ok(Vec::new())), theirs("CLAUDE_CODE_ENABLE_TELEMETRY", SOURCE_USER_SETTINGS));
        let quiet = SettingsFile::Read(json!({"env": {"CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1"}}));
        assert!(matches!(detect(&[], Some(&shell()), &quiet, &Ok(Vec::new())), Detection::Theirs(_)));
        let helper = SettingsFile::Read(json!({"otelHeadersHelper": "/usr/local/bin/otel-headers"}));
        assert_eq!(detect(&[], Some(&shell()), &helper, &Ok(Vec::new())), theirs("otelHeadersHelper", SOURCE_USER_SETTINGS));
        let managed = Ok(vec![json!({"permissions": {}}), json!({"env": {"OTEL_EXPORTER_OTLP_ENDPOINT": "https://collector.example"}})]);
        let plain = SettingsFile::Read(json!({"env": {"FOO": "1"}}));
        assert_eq!(detect(&[], Some(&shell()), &plain, &managed), theirs("OTEL_EXPORTER_OTLP_ENDPOINT", SOURCE_MANAGED));
        // Settings without an env block, or one that sets nothing of the kind.
        let odd = SettingsFile::Read(json!({"env": "x"}));
        assert_eq!(detect(&[], Some(&shell()), &odd, &Ok(vec![json!([1, 2])])), Detection::Clear);
    }

    #[test]
    fn a_source_that_cant_be_read_means_dont_inject() {
        assert_eq!(
            detect(&names(&["PATH"]), None, &SettingsFile::Missing, &Ok(Vec::new())),
            Detection::Unknown(UNREADABLE_SHELL.into()),
            "an empty or failed shell probe"
        );
        assert_eq!(
            detect(&[], Some(&shell()), &SettingsFile::Unreadable, &Ok(Vec::new())),
            Detection::Unknown(UNREADABLE_USER_SETTINGS.into())
        );
        let files = "Claude Code's managed settings files";
        assert_eq!(detect(&[], Some(&shell()), &SettingsFile::Missing, &Err(files)), Detection::Unknown(files.into()));
        let profile = "Claude Code's managed configuration profile";
        assert_eq!(
            detect(&[], Some(&shell()), &SettingsFile::Missing, &Err(profile)),
            Detection::Unknown(profile.into()),
            "plutil failed or timed out"
        );
        // A preference found elsewhere still wins: it says more.
        let mut sh = shell();
        sh.push("OTEL_LOGS_EXPORTER".into());
        assert!(matches!(detect(&[], Some(&sh), &SettingsFile::Unreadable, &Err(files)), Detection::Theirs(_)));
        let user = SettingsFile::Read(json!({"env": {"OTEL_LOGS_EXPORTER": "none"}}));
        assert!(matches!(detect(&[], None, &user, &Ok(Vec::new())), Detection::Theirs(_)));
        // A probe that gave nothing reads as unknown, not as "no variables".
        assert_eq!(keys_of(&[]), None);
        assert_eq!(keys_of(&[("PATH".to_string(), "/bin".to_string())]), Some(names(&["PATH"])));
    }

    #[test]
    fn a_settings_file_that_exists_but_doesnt_read_is_unreadable() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        assert_eq!(read_settings_file(&path), SettingsFile::Missing);
        for bad in ["{ not json", "[1]", ""] {
            std::fs::write(&path, bad).unwrap();
            assert_eq!(read_settings_file(&path), SettingsFile::Unreadable, "{bad:?}");
        }
        std::fs::write(&path, r#"{"env": {"FOO": "1"}}"#).unwrap();
        assert_eq!(read_settings_file(&path), SettingsFile::Read(json!({"env": {"FOO": "1"}})));
        let folder = dir.path().join("folder.json");
        std::fs::create_dir(&folder).unwrap();
        assert_eq!(read_settings_file(&folder), SettingsFile::Unreadable, "a folder where the file should be");
    }

    #[test]
    fn a_managed_file_that_doesnt_parse_is_unreadable() {
        use crate::agent_adapter::read_managed_files_checked;
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(read_managed_files_checked(&dir.path().join("absent")), Some(Vec::new()), "no managed settings");
        std::fs::write(dir.path().join("managed-settings.json"), r#"{"env": {"OTEL_LOGS_EXPORTER": "otlp"}}"#).unwrap();
        let drop_in = dir.path().join("managed-settings.d");
        std::fs::create_dir(&drop_in).unwrap();
        std::fs::write(drop_in.join("10-team.json"), r#"{"permissions": {}}"#).unwrap();
        std::fs::write(drop_in.join(".hidden.json"), "not json").unwrap();
        std::fs::write(drop_in.join("notes.txt"), "not json").unwrap();
        assert_eq!(read_managed_files_checked(dir.path()).map(|d| d.len()), Some(2));
        std::fs::write(drop_in.join("20-broken.json"), "{ nope").unwrap();
        assert_eq!(read_managed_files_checked(dir.path()), None, "a drop-in that doesn't parse");
        std::fs::remove_file(drop_in.join("20-broken.json")).unwrap();
        std::fs::write(dir.path().join("managed-settings.json"), "[]").unwrap();
        assert_eq!(read_managed_files_checked(dir.path()), None, "a main file that isn't an object");
    }

    #[test]
    fn a_run_terminal_gets_the_logs_signal_only_with_its_terminal_in_the_headers() {
        let env: HashMap<String, String> = telemetry_env("http://127.0.0.1:4318/v1/logs", "abc123", "term-1").into_iter().collect();
        assert_eq!(env.len(), 5);
        assert_eq!(env["CLAUDE_CODE_ENABLE_TELEMETRY"], "1");
        assert_eq!(env["OTEL_LOGS_EXPORTER"], "otlp");
        assert_eq!(env["OTEL_EXPORTER_OTLP_LOGS_PROTOCOL"], "http/json");
        assert_eq!(env["OTEL_EXPORTER_OTLP_LOGS_ENDPOINT"], "http://127.0.0.1:4318/v1/logs");
        assert_eq!(env["OTEL_EXPORTER_OTLP_LOGS_HEADERS"], format!("{TOKEN_HEADER}=abc123,{TERMINAL_HEADER}=term-1"));
        for k in [
            "OTEL_RESOURCE_ATTRIBUTES",
            "OTEL_METRICS_EXPORTER",
            "OTEL_TRACES_EXPORTER",
            "OTEL_EXPORTER_OTLP_ENDPOINT",
            "OTEL_EXPORTER_OTLP_HEADERS",
            "OTEL_LOG_USER_PROMPTS",
        ] {
            assert!(!env.contains_key(k), "{k} is never set");
        }
        // Every injected key is one the preference check recognises, so a
        // terminal's own variables can never pass for the user's.
        assert!(env.keys().all(|k| is_telemetry_key(k)));
        assert!(telemetry_env("http://127.0.0.1:1/v1/logs", "t", "a,b=c").is_empty(), "an id that needs encoding gets nothing");
        assert!(telemetry_env("http://127.0.0.1:1/v1/logs", "t", "").is_empty());
    }

    #[test]
    fn with_the_setting_off_a_terminal_gets_nothing_and_nothing_listens() {
        // Tests read the setting as off unless they point it at a file.
        let file = tempfile::NamedTempFile::new().unwrap();
        let db = Arc::new(Mutex::new(Db::open(file.path()).unwrap()));
        assert!(run_terminal_env(&db, "term-1").is_empty());
        assert!(db.lock().meta_get(PORT_META).unwrap().is_none(), "no receiver was started");
    }

    fn seeded_at(worktree: Option<&str>) -> (tempfile::NamedTempFile, Mutex<Db>) {
        let file = tempfile::NamedTempFile::new().unwrap();
        let db = Db::open(file.path()).unwrap();
        db.insert_project("proj-1", "Sample", "/tmp/sample-project").unwrap();
        db.insert_workspace("ws-1", "proj-1", "ws", "", "main", worktree, "", None).unwrap();
        db.create_terminal("term-1", "ws-1", "Main", 0, Utc::now().timestamp()).unwrap();
        (file, Mutex::new(db))
    }

    fn seeded() -> (tempfile::NamedTempFile, Mutex<Db>) {
        seeded_at(None)
    }

    fn event(request_id: &str, model: &str) -> UsageEvent {
        UsageEvent {
            terminal_id: Some("term-1".into()),
            session_id: Some("sess-1".into()),
            request_id: Some(request_id.into()),
            client_request_id: None,
            ended_early: false,
            ts_utc: Some(Utc::now().to_rfc3339()),
            model: model.into(),
            canonical_model: None,
            input_tokens: 1000,
            output_tokens: 200,
            cache_read_tokens: 5000,
            cache_creation_tokens: 300,
            cache_creation_1h_tokens: 100,
            speed: None,
        }
    }

    /// The generation the booking tests run under.
    const GEN: u64 = 41;

    fn book(db: &Mutex<Db>, events: Vec<UsageEvent>) -> usize {
        with_live_generation(GEN, || record_usage(db, GEN, events))
    }

    type Row = (String, Option<String>, Option<String>, String, f64, String, i64);

    fn rows(db: &Mutex<Db>) -> Vec<Row> {
        let db = db.lock();
        let mut stmt = db
            .conn_ref()
            .prepare(
                "SELECT idempotency_key, source_id, workspace_id, model, cost_usd, cost_basis, input_tokens
                 FROM spend_events WHERE surface = 'run' ORDER BY id",
            )
            .unwrap();
        let out = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?)))
            .unwrap()
            .collect::<Result<Vec<Row>, _>>()
            .unwrap();
        out
    }

    fn export(port: u16, terminal: &str, token: &str, body: &str) -> String {
        let mut conn = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
        conn.set_read_timeout(Some(std::time::Duration::from_secs(10))).unwrap();
        write!(
            conn,
            "POST /v1/logs HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n{TERMINAL_HEADER}: {terminal}\r\n{TOKEN_HEADER}: {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        )
        .unwrap();
        let mut answer = String::new();
        let _ = conn.read_to_string(&mut answer);
        answer
    }

    #[test]
    fn a_run_terminal_is_wired_to_the_receiver_and_its_export_is_booked_until_the_switch_goes_off() {
        // The only test that starts the shared receiver.
        let dir = tempfile::tempdir().unwrap();
        crate::settings::test_settings_path::set(Some(dir.path().join("settings.json")));
        crate::settings::set_run_cost_telemetry(true).unwrap();
        let (_file, db) = seeded();
        let db = Arc::new(db);
        assert!(!listening());

        let env = run_terminal_env_with(&db, "term-1");
        assert!(listening());
        let generation = LIVE_GENERATION.load(Ordering::SeqCst);
        assert_ne!(generation, 0);
        let port: u16 = db.lock().meta_get(PORT_META).unwrap().unwrap().parse().unwrap();
        let endpoint = env["OTEL_EXPORTER_OTLP_LOGS_ENDPOINT"].clone();
        assert_eq!(endpoint, format!("http://127.0.0.1:{port}/v1/logs"));
        let headers = env["OTEL_EXPORTER_OTLP_LOGS_HEADERS"].clone();
        let token = headers
            .strip_prefix(&format!("{TOKEN_HEADER}="))
            .and_then(|rest| rest.strip_suffix(&format!(",{TERMINAL_HEADER}=term-1")))
            .unwrap()
            .to_string();
        assert_eq!(token.len(), 64);
        let other = run_terminal_env_with(&db, "term-2");
        assert_eq!(other["OTEL_EXPORTER_OTLP_LOGS_ENDPOINT"], endpoint, "one receiver for every terminal");
        assert_ne!(other["OTEL_EXPORTER_OTLP_LOGS_HEADERS"], headers, "each terminal with its own token");

        // Claude Code's export, sent where the terminal's variables say, is booked as that terminal.
        let body = json!({"resourceLogs": [{"scopeLogs": [{"logRecords": [{"attributes": [
            {"key": "event.name", "value": {"stringValue": "api_request"}},
            {"key": "session.id", "value": {"stringValue": "sess-9"}},
            {"key": "model", "value": {"stringValue": "claude-sonnet-5"}},
            {"key": "request_id", "value": {"stringValue": "req_e2e"}},
            {"key": "input_tokens", "value": {"stringValue": "10"}},
            {"key": "output_tokens", "value": {"stringValue": "5"}}
        ]}]}]}]})
        .to_string();
        let answer = export(port, "term-1", &token, &body);
        assert!(answer.starts_with("HTTP/1.1 200 "), "{answer}");
        let mut booked = Vec::new();
        for _ in 0..200 {
            booked = rows(&db);
            if !booked.is_empty() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        assert_eq!(booked.len(), 1);
        assert_eq!(booked[0].0, "cc:req_e2e");
        assert_eq!((booked[0].1.as_deref(), booked[0].2.as_deref()), (Some("cc:sess-9"), Some("ws-1")));
        assert!(metering(&db.lock(), "term-1"), "the scrape skips term-1 while this receiver runs");

        // Off: nothing more is booked, not even a request on its way, and the
        // terminal's flag is gone, so its scrape resumes.
        crate::settings::set_run_cost_telemetry(false).unwrap();
        stop_receiver();
        assert!(!listening());
        assert_eq!(live_generation(), 0);
        assert!(db.lock().meta_get(&seen_key("term-1")).unwrap().is_none());
        assert!(!metering(&db.lock(), "term-1"));
        assert_eq!(record_usage(&db, generation, vec![event("req_late", "claude-sonnet-5")]), 0);
        assert_eq!(rows(&db).len(), 1);
        // With the switch off, a terminal opening now starts nothing.
        assert!(run_terminal_env_with(&db, "term-3").is_empty());
        assert!(!listening());
        crate::settings::test_settings_path::set(None);
    }

    #[test]
    fn a_request_is_booked_once_under_the_transcripts_key_and_routed_to_its_terminal() {
        let (_file, db) = seeded();
        assert_eq!(book(&db, vec![event("req_1", "claude-sonnet-5")]), 1);
        // The exporter retrying, or the transcript's row for the same
        // request, adds nothing.
        assert_eq!(book(&db, vec![event("req_1", "claude-sonnet-5")]), 0);
        let got = rows(&db);
        assert_eq!(got.len(), 1);
        let (key, source, workspace, model, cost, basis, input) = &got[0];
        assert_eq!(key, "cc:req_1");
        assert_eq!(source.as_deref(), Some("cc:sess-1"), "the transcripts' source for the session");
        assert_eq!(workspace.as_deref(), Some("ws-1"));
        assert_eq!((model.as_str(), *input), ("claude-sonnet-5", 1000));
        let want = request_cost_split("claude-sonnet-5", prices_for("claude-sonnet-5").unwrap(), 1000, 200, 5000, 300, 100);
        assert!((cost - want).abs() < 1e-12 && *cost > 0.0, "priced with Octopush's table: {cost} vs {want}");
        assert_eq!(basis, "computed");
        assert_eq!(db.lock().meta_get(&seen_key("term-1")).unwrap(), Some(GEN.to_string()));
        assert!(with_live_generation(GEN, || metering(&db.lock(), "term-1")));
        assert!(!with_live_generation(GEN + 2, || metering(&db.lock(), "term-1")), "another receiver's flag counts for nothing");
    }

    /// The 2.1.349 export (see that fixture's README), as the receiver hands
    /// it over for `terminal`, every time moved to now.
    fn tries_export(terminal: &str) -> Vec<UsageEvent> {
        let body = include_str!("../tests/fixtures/claude-code/2.1.349/otel/logs-api-request-tries.json");
        let mut events = crate::otel_receiver::parse_logs(body.as_bytes()).unwrap();
        for e in &mut events {
            e.terminal_id = Some(terminal.into());
            e.ts_utc = Some(Utc::now().to_rfc3339());
        }
        events
    }

    fn basis_of(db: &Mutex<Db>, key: &str) -> Option<String> {
        rows(db).into_iter().find(|r| r.0 == key).map(|r| r.5)
    }

    /// A row's output count, and whether it may be Claude Code's estimate.
    fn output_of(db: &Mutex<Db>, key: &str) -> (i64, bool) {
        let db = db.lock();
        let row = db
            .conn_ref()
            .query_row("SELECT output_tokens, ended_early IS 1 FROM spend_events WHERE idempotency_key = ?1", [key], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap();
        row
    }

    /// [`event`], stopped by the user after `output` tokens.
    fn stopped(request_id: &str, model: &str, output: u64) -> UsageEvent {
        let mut e = event(request_id, model);
        (e.ended_early, e.output_tokens) = (true, output);
        e
    }

    #[test]
    fn every_try_and_a_reply_stopped_before_its_headers_are_booked_and_one_with_neither_id_is_tallied() {
        let (_file, db) = seeded();
        assert_eq!(unbooked(&db.lock(), "term-1"), 0);
        assert_eq!(book(&db, tries_export("term-1")), 4);
        let keys: Vec<String> = rows(&db).into_iter().map(|r| r.0).collect();
        assert_eq!(
            keys,
            [
                "cc:req_011SAMPLE0000000000000011",
                "cc:req_011SAMPLE0000000000000012",
                "cc:req_011SAMPLE0000000000000013",
                "cc:client:7d1f4b9e-0000-4000-8000-00000000c004",
            ],
            "each try is its own row; the stopped reply is keyed by its client request id"
        );
        // The two broken tries and the stopped reply are priced on output
        // Claude Code may have estimated; the try that answered is exact.
        let estimated: Vec<bool> = keys.iter().map(|k| output_of(&db, k).1).collect();
        assert_eq!(estimated, [true, true, false, true]);
        assert!(rows(&db).iter().all(|r| r.4 > 0.0 && r.5 == "computed"), "priced like any other row");
        assert_eq!(unbooked(&db.lock(), "term-1"), 1, "the reply with neither id is tallied, not booked");
        // The exporter sending the batch again adds nothing but the tally.
        assert_eq!(book(&db, tries_export("term-1")), 0);
        assert_eq!(rows(&db).len(), 4);
        assert_eq!(unbooked(&db.lock(), "term-1"), 2);
        // A terminal this database doesn't have keeps no tally.
        book(&db, tries_export("term-elsewhere"));
        assert_eq!(unbooked(&db.lock(), "term-elsewhere"), 0);
    }

    #[test]
    fn a_client_keyed_reply_is_left_to_the_transcripts_in_a_session_whose_replies_carry_no_request_id() {
        let (_file, db) = seeded();
        let stopped = |session: &str, client: &str| {
            let mut e = event("unused", "claude-sonnet-5");
            e.request_id = None;
            e.client_request_id = Some(client.into());
            e.session_id = Some(session.into());
            e.ended_early = true;
            e
        };
        // A gateway that sends no request id header: the transcript keys the
        // same reply by its message id, so telemetry books none of them.
        assert_eq!(book(&db, vec![stopped("sess-gateway", "c-1"), stopped("sess-gateway", "c-2")]), 0);
        assert!(rows(&db).is_empty());
        assert_eq!(unbooked(&db.lock(), "term-1"), 0, "left to the transcripts, not tallied");
        // Without a session, it can't be told either.
        let mut sessionless = stopped("x", "c-3");
        sessionless.session_id = None;
        assert_eq!(keying(&sessionless, GEN), Keying::LeaveToTranscripts);
        // Once a reply of the session carried a request id, a cut-off reply
        // without one broke before its headers: booked, under its own key.
        let mut answered = event("req_g1", "claude-sonnet-5");
        answered.session_id = Some("sess-gateway".into());
        assert_eq!(book(&db, vec![answered, stopped("sess-gateway", "c-4")]), 2);
        assert_eq!(keying(&stopped("sess-gateway", "c-4"), GEN), Keying::Book("cc:client:c-4".into()));
        assert_eq!(keying(&stopped("sess-gateway", "c-4"), GEN + 2), Keying::LeaveToTranscripts, "another receiver's sessions count for nothing");
        // A request id always wins over the client's.
        let mut both = event("req_b", "claude-sonnet-5");
        both.client_request_id = Some("c-5".into());
        assert_eq!(keying(&both, GEN), Keying::Book("cc:req_b".into()));
    }

    #[test]
    #[serial_test::serial(pricing_catalog)]
    fn a_whole_reply_without_a_request_id_is_left_to_the_transcripts_even_beside_ones_that_have_it() {
        let _cfg = TestConfigDir::new();
        let root = tempfile::tempdir().unwrap();
        let (_file, db) = seeded_at(Some(WORKTREE));
        let db = Arc::new(db);
        // A gateway only some of whose backends send the header: the second
        // reply is whole, and the transcript knows it by its message id.
        let mut headerless = event("unused", "claude-sonnet-5");
        (headerless.request_id, headerless.client_request_id) = (None, Some("c-9".into()));
        assert_eq!(book(&db, vec![event("req_8", "claude-sonnet-5"), headerless.clone()]), 1);
        let mut line: Value = serde_json::from_str(&transcript_line("9", "claude-sonnet-5", 200)).unwrap();
        line.as_object_mut().unwrap().remove("requestId");
        assert_eq!(transcript_pass(&db, root.path(), &[transcript_line("req_8", "claude-sonnet-5", 200), line.to_string()]), 1);
        let keys: Vec<String> = rows(&db).into_iter().map(|r| r.0).collect();
        assert_eq!(keys, ["cc:req_8", "cc:msg:msg_9"], "two replies, two rows");
        assert_eq!(unbooked(&db.lock(), "term-1"), 0, "left to the transcripts, not tallied");
        // Cut off, it is booked: the transcript may hold nothing of it.
        headerless.ended_early = true;
        assert_eq!(keying(&headerless, GEN), Keying::Book("cc:client:c-9".into()));
    }

    #[test]
    #[serial_test::serial(pricing_catalog)]
    fn a_cut_off_reply_keeps_the_larger_output_count_whichever_source_books_it_first() {
        let _cfg = TestConfigDir::new();
        let root = tempfile::tempdir().unwrap();
        let (_file, db) = seeded_at(Some(WORKTREE));
        let db = Arc::new(db);
        let is_on = |key: &str, model: &str, output: u64, basis: &str| {
            let (cost, b) = cost_and_basis(&db, key);
            assert_eq!(output_of(&db, key), (output as i64, true), "{key}");
            assert!((cost - on(model, output)).abs() < 1e-12 && b == basis, "{key}: {cost} {b}");
        };
        // Telemetry first. The transcript stopped at the stream's first count.
        book(&db, vec![stopped("req_t", "claude-sonnet-5", 4_000)]);
        transcript_pass(&db, root.path(), &[transcript_line("req_t", "claude-sonnet-5", 1)]);
        is_on("cc:req_t", "claude-sonnet-5", 4_000, "computed");
        // The transcript first: the row is brought up to the estimate, on the
        // canonical name when its model has no price.
        transcript_pass(&db, root.path(), &[transcript_line("req_u", "claude-sonnet-5", 1), transcript_line("req_a", ALIAS, 1)]);
        let mut alias = stopped("req_a", ALIAS, 4_000);
        alias.canonical_model = Some("claude-sonnet-5-5".into());
        assert_eq!(book(&db, vec![stopped("req_u", "claude-sonnet-5", 4_000), alias.clone()]), 0, "no row added");
        is_on("cc:req_u", "claude-sonnet-5", 4_000, "computed");
        is_on("cc:req_a", "claude-sonnet-5-5", 4_000, BASIS_CANONICAL);
        // Neither the export sent again nor a later pass takes it down.
        assert_eq!(book(&db, vec![alias]), 0);
        transcript_pass(&db, root.path(), &[transcript_line("req_u", "claude-sonnet-5", 1), transcript_line("req_a", ALIAS, 1)]);
        is_on("cc:req_u", "claude-sonnet-5", 4_000, "computed");
        is_on("cc:req_a", "claude-sonnet-5-5", 4_000, BASIS_CANONICAL);
        // A larger count of the transcript's own wins over the estimate.
        transcript_pass(&db, root.path(), &[transcript_line("req_t", "claude-sonnet-5", 5_000)]);
        is_on("cc:req_t", "claude-sonnet-5", 5_000, "computed");
        // A whole reply takes the transcript's count, smaller or not.
        book(&db, vec![event("req_w", "claude-sonnet-5")]);
        transcript_pass(&db, root.path(), &[transcript_line("req_w", "claude-sonnet-5", 150)]);
        assert_eq!(output_of(&db, "cc:req_w"), (150, false));
        assert!((cost_and_basis(&db, "cc:req_w").0 - on("claude-sonnet-5", 150)).abs() < 1e-12);
    }

    #[test]
    #[serial_test::serial(pricing_catalog)]
    fn an_estimated_count_and_a_canonical_price_are_two_marks_and_a_re_price_keeps_the_first() {
        let _cfg = TestConfigDir::new();
        let (_file, db) = seeded();
        let db = Arc::new(db);
        let named = |mut e: UsageEvent, canonical: &str| {
            e.canonical_model = Some(canonical.into());
            e
        };
        let approximate = || {
            let db = db.lock();
            let by_source = db.usage_report("2000-01-01T00:00:00Z", "2100-01-01T00:00:00Z", Some("run"), 0).unwrap().by_source;
            let companion = db.run_session_ledger("cc:sess-1").unwrap().unwrap().estimated_calls;
            assert_eq!(by_source.iter().map(|s| s.estimated_calls).sum::<i64>(), companion, "Usage and the Companion agree");
            companion
        };
        // Priced on the canonical name with exact counts: no estimate.
        book(&db, vec![with_canonical("req_whole", "my-team-haiku", "claude-haiku-5-5")]);
        assert_eq!((basis_of(&db, "cc:req_whole").as_deref(), output_of(&db, "cc:req_whole").1), (Some(BASIS_CANONICAL), false));
        assert_eq!(approximate(), 0);
        // Cut off: on its own price, on the canonical name, on a model nobody
        // prices, and on one an earlier release priced wrong.
        book(
            &db,
            vec![
                named(stopped("req_own", "claude-sonnet-5-5", 300), "claude-sonnet-5-5"),
                named(stopped("req_alias", ALIAS, 300), "claude-sonnet-5-5"),
                stopped("req_house", "house-model", 300),
                stopped("req_stale", "claude-sonnet-5", 300),
            ],
        );
        db.lock().conn_ref().execute("UPDATE spend_events SET cost_usd = 9, computed_cost_usd = 9 WHERE idempotency_key = 'cc:req_stale'", []).unwrap();
        let cut_off = ["cc:req_alias", "cc:req_house", "cc:req_stale"];
        let bases = || cut_off.map(|k| basis_of(&db, k).unwrap());
        assert_eq!(bases(), [BASIS_CANONICAL, "unpriced", "computed"]);
        let own = cost_and_basis(&db, "cc:req_own");
        assert_eq!(own, (on("claude-sonnet-5-5", 300), "computed".to_string()));
        assert_eq!(approximate(), 3, "an unpriced call is in no cost, so it makes none approximate");
        // The one-time pass corrects the stale price; the alias and the house
        // model get prices of their own.
        catalog_lists(ALIAS, Some(1.0));
        crate::commands::reprice_ledger(&db).unwrap();
        catalog_lists("house-model", Some(1.0));
        crate::commands::reprice_ledger(&db).unwrap();
        assert!((cost_and_basis(&db, "cc:req_stale").0 - (1_000.0 * 2.0 + 300.0 * 10.0 + 5_000.0 * 0.20 + 300.0 * 2.50) / 1e6).abs() < 1e-12);
        assert_eq!(bases(), ["computed", "computed", "computed"]);
        assert!(cut_off.iter().all(|k| output_of(&db, k) == (300, true)), "a new price doesn't make the count exact");
        assert_eq!(cost_and_basis(&db, "cc:req_own"), own, "a row on its own price isn't priced again, its 1-hour writes included");
        assert_eq!(approximate(), 4);
        assert_eq!((basis_of(&db, "cc:req_whole").as_deref(), output_of(&db, "cc:req_whole").1), (Some(BASIS_CANONICAL), false));
    }

    #[test]
    fn an_early_ended_reply_stays_marked_whichever_source_books_it_first() {
        let (_file, db) = seeded();
        let transcript_row = |key: &str| SpendEvent {
            ts_utc: Utc::now().to_rfc3339(),
            surface: "run".into(),
            project_id: Some("proj-1".into()),
            workspace_id: Some("ws-1".into()),
            mission_id: None,
            source_id: Some("cc:sess-1".into()),
            attempt: 1,
            model_raw: "claude-sonnet-5".into(),
            model: "claude-sonnet-5".into(),
            input_tokens: 1000,
            output_tokens: 200,
            cache_read_tokens: 0,
            cache_creation_tokens: 0,
            provider_cost_usd: None,
            computed_cost_usd: Some(0.01),
            cost_usd: 0.01,
            cost_basis: "computed".into(),
            idempotency_key: Some(key.into()),
            thread_id: None,
            origin: None,
            speed: None,
            inference_geo: None,
        };
        let mut stopped = event("req_t1", "claude-sonnet-5");
        stopped.ended_early = true;
        // Telemetry first: the transcript's pass brings the counts up to date
        // and keeps the mark.
        book(&db, vec![stopped.clone()]);
        assert!(db.lock().upsert_spend_event_by_key(&transcript_row("cc:req_t1")).is_ok());
        assert!(output_of(&db, "cc:req_t1").1);
        // The transcript first: telemetry adds no row but marks it.
        assert!(db.lock().upsert_spend_event_by_key(&transcript_row("cc:req_t2")).unwrap());
        stopped.request_id = Some("req_t2".into());
        assert_eq!(book(&db, vec![stopped.clone()]), 0);
        assert!(output_of(&db, "cc:req_t2").1);
        // A whole reply isn't marked.
        assert_eq!(book(&db, vec![event("req_t3", "claude-sonnet-5")]), 1);
        assert!(!output_of(&db, "cc:req_t3").1);
        // A model without a price is unpriced, never an estimate of $0.
        let mut unknown = event("req_t4", "sample-local-model");
        unknown.ended_early = true;
        book(&db, vec![unknown]);
        assert_eq!(basis_of(&db, "cc:req_t4").as_deref(), Some("unpriced"));
        // The Companion's figures count the estimated rows.
        let ledger = db.lock().run_session_ledger("cc:sess-1").unwrap().unwrap();
        assert_eq!((ledger.calls, ledger.estimated_calls, ledger.unpriced_calls), (4, 2, 1));
    }

    #[test]
    fn a_stopped_or_other_receiver_books_nothing() {
        let (_file, db) = seeded();
        assert_eq!(with_live_generation(0, || record_usage(&db, GEN, vec![event("req_a", "claude-sonnet-5")])), 0);
        assert_eq!(with_live_generation(GEN + 2, || record_usage(&db, GEN, vec![event("req_b", "claude-sonnet-5")])), 0);
        assert!(rows(&db).is_empty());
    }

    #[test]
    fn an_unknown_model_or_unpriceable_speed_is_unpriced_never_free() {
        let (_file, db) = seeded();
        let mut fast = event("req_fast", "sample-local-model");
        fast.speed = Some("fast".into());
        book(&db, vec![event("req_unknown", "sample-local-model"), fast]);
        let got = rows(&db);
        assert_eq!(got.len(), 2);
        for (_, _, _, _, cost, basis, _) in &got {
            assert_eq!((*cost, basis.as_str()), (0.0, "unpriced"));
        }
    }

    fn canonical_of(db: &Mutex<Db>, key: &str) -> Option<String> {
        let db = db.lock();
        let canonical = db
            .conn_ref()
            .query_row("SELECT canonical_model FROM spend_events WHERE idempotency_key = ?1", [key], |r| r.get(0))
            .unwrap();
        canonical
    }

    fn with_canonical(request_id: &str, model: &str, canonical: &str) -> UsageEvent {
        let mut e = event(request_id, model);
        e.canonical_model = Some(canonical.into());
        e
    }

    #[test]
    fn an_alias_is_priced_at_its_canonical_models_rates_and_kept_as_reported() {
        let (_file, db) = seeded();
        assert_eq!(prices_for("my-team-sonnet"), None, "an alias the table can't place");
        book(&db, vec![with_canonical("req_alias", "my-team-sonnet", "claude-sonnet-5")]);
        let got = rows(&db);
        let (_, _, _, model, cost, basis, _) = &got[0];
        assert_eq!(model, "my-team-sonnet", "the model stays as reported");
        let want = request_cost_split("claude-sonnet-5", prices_for("claude-sonnet-5").unwrap(), 1000, 200, 5000, 300, 100);
        assert!((cost - want).abs() < 1e-12 && *cost > 0.0, "{cost} vs {want}");
        assert_eq!(basis, BASIS_CANONICAL, "told apart from a row priced on its own model");
        assert_eq!(canonical_of(&db, "cc:req_alias").as_deref(), Some("claude-sonnet-5"));
    }

    #[test]
    fn the_reported_models_price_comes_first() {
        let (_file, db) = seeded();
        book(&db, vec![with_canonical("req_own", "claude-opus-5-5", "claude-sonnet-5")]);
        let want = request_cost_split("claude-opus-5-5", prices_for("claude-opus-5-5").unwrap(), 1000, 200, 5000, 300, 100);
        assert!((rows(&db)[0].4 - want).abs() < 1e-12 && rows(&db)[0].5 == "computed");
        assert_eq!(canonical_of(&db, "cc:req_own").as_deref(), Some("claude-sonnet-5"));
    }

    #[test]
    fn when_neither_name_has_a_price_the_request_stays_unpriced() {
        let (_file, db) = seeded();
        // Claude Code hands back a name it can't place unchanged.
        let mut fast = with_canonical("req_fast", "my-team-sonnet", "claude-sonnet-5");
        fast.speed = Some("fast".into());
        book(&db, vec![with_canonical("req_both", "my-team-alias", "my-team-alias"), fast]);
        for (_, _, _, _, cost, basis, _) in rows(&db) {
            assert_eq!((cost, basis.as_str()), (0.0, "unpriced"));
        }
        assert_eq!(canonical_of(&db, "cc:req_both").as_deref(), Some("my-team-alias"), "kept for the re-pricer");
    }

    #[test]
    fn without_a_canonical_model_a_request_is_booked_as_before() {
        let (_file, db) = seeded();
        book(&db, vec![event("req_plain", "claude-sonnet-5"), event("req_odd", "my-team-sonnet")]);
        let got = rows(&db);
        let want = request_cost_split("claude-sonnet-5", prices_for("claude-sonnet-5").unwrap(), 1000, 200, 5000, 300, 100);
        assert!((got[0].4 - want).abs() < 1e-12 && got[0].5 == "computed");
        assert_eq!((got[1].4, got[1].5.as_str()), (0.0, "unpriced"));
        assert_eq!((canonical_of(&db, "cc:req_plain"), canonical_of(&db, "cc:req_odd")), (None, None));
    }

    #[test]
    fn a_row_without_a_canonical_model_gets_it_from_a_later_event_and_a_price_if_it_had_none() {
        let (_file, db) = seeded();
        book(&db, vec![event("req_dup", "my-team-sonnet"), event("req_own", "claude-opus-5-5")]);
        let own = rows(&db)[1].4;
        // The same requests again, now with a canonical name: no row is
        // added, and only the unpriced one is priced.
        let named = || vec![with_canonical("req_dup", "my-team-sonnet", "claude-sonnet-5"), with_canonical("req_own", "claude-opus-5-5", "claude-sonnet-5")];
        assert_eq!(book(&db, named()), 0);
        let got = rows(&db);
        assert_eq!(got.len(), 2);
        let want = request_cost_split("claude-sonnet-5", prices_for("claude-sonnet-5").unwrap(), 1000, 200, 5000, 300, 100);
        assert!((got[0].4 - want).abs() < 1e-12, "1-hour writes at their own rate: {} vs {want}", got[0].4);
        assert_eq!((got[0].3.as_str(), got[0].5.as_str()), ("my-team-sonnet", BASIS_CANONICAL));
        assert_eq!((got[1].4, got[1].5.as_str()), (own, "computed"));
        for key in ["cc:req_dup", "cc:req_own"] {
            assert_eq!(canonical_of(&db, key).as_deref(), Some("claude-sonnet-5"), "{key}");
        }
        // The first name stays, and so does its price.
        assert_eq!(book(&db, vec![with_canonical("req_dup", "my-team-sonnet", "claude-opus-5-5")]), 0);
        assert_eq!(canonical_of(&db, "cc:req_dup").as_deref(), Some("claude-sonnet-5"));
        assert_eq!(rows(&db)[0].4, got[0].4);
    }

    #[test]
    fn fast_mode_and_long_prompts_are_looked_up_by_the_canonical_name() {
        let price = |e: &UsageEvent| price_usage(e, &mut |m| builtin_prices(m).into());
        let near = |(cost, basis): (f64, &str), want: f64| (cost - want / 1e6).abs() < 1e-12 && basis == BASIS_CANONICAL;
        // Opus 5.5 in fast mode: twice $4 / $20, a hit $0.40, writes $10 and $16.
        let mut fast = with_canonical("req_fast", "my-team-opus", "claude-opus-5-5");
        fast.speed = Some("fast".into());
        let got = price(&fast);
        assert!(near(got, 1_000.0 * 8.0 + 200.0 * 40.0 + 5_000.0 * 0.40 + 200.0 * 10.0 + 100.0 * 16.0), "{got:?}");
        // Haiku 5.5: 5x on every column once the prompt is over 100K tokens.
        let mut long = with_canonical("req_long", "my-team-haiku", "claude-haiku-5-5");
        long.input_tokens = 94_700;
        let at_the_threshold = 94_700.0 * 0.10 + 200.0 * 0.50 + 5_000.0 * 0.01 + 200.0 * 0.125 + 100.0 * 0.20;
        let got = price(&long);
        assert!(near(got, at_the_threshold), "{got:?}");
        long.input_tokens = 94_701;
        let got = price(&long);
        assert!(near(got, 5.0 * (at_the_threshold + 0.10)), "{got:?}");
    }

    /// The worktree the transcript tests' terminal runs in.
    const WORKTREE: &str = "/tmp/sample-project/alias-worktree";
    const ALIAS: &str = "team-claude-sonnet-5-5";

    /// Claude Code's transcript of [`event`]'s request, with `output` tokens so far.
    fn transcript_line(request_id: &str, model: &str, output: u64) -> String {
        json!({
            "type": "assistant", "requestId": request_id, "sessionId": "sess-1", "cwd": WORKTREE,
            "timestamp": Utc::now().to_rfc3339(),
            "message": {"id": format!("msg_{request_id}"), "role": "assistant", "model": model, "usage": {
                "input_tokens": 1000, "output_tokens": output, "cache_read_input_tokens": 5000, "cache_creation_input_tokens": 300,
                "cache_creation": {"ephemeral_5m_input_tokens": 200, "ephemeral_1h_input_tokens": 100}
            }}
        })
        .to_string()
    }

    /// One transcript pass after `lines` land in the session's file; the rows it added.
    fn transcript_pass(db: &Arc<Mutex<Db>>, root: &Path, lines: &[String]) -> usize {
        let dir = root.join(project_dir_name(WORKTREE));
        std::fs::create_dir_all(&dir).unwrap();
        let mut file = std::fs::OpenOptions::new().create(true).append(true).open(dir.join("sess-1.jsonl")).unwrap();
        for line in lines {
            writeln!(file, "{line}").unwrap();
        }
        TranscriptIngestor::with_root(Arc::clone(db), root.to_path_buf()).ingest().unwrap().rows_inserted
    }

    /// What [`event`]'s request costs on `model` with `output` tokens.
    fn on(model: &str, output: u64) -> f64 {
        request_cost_split(model, prices_for(model).unwrap(), 1000, output, 5000, 300, 100)
    }

    /// The person's own catalog lists `model` at `input` $/MTok (output 5x,
    /// cache hits 0.1x), or without a price.
    fn catalog_lists(model: &str, input: Option<f64>) {
        let mut list = crate::provider_router::default_providers_list();
        let mut gateway = list.iter().find(|p| p.name == "openai").unwrap().clone();
        gateway.name = "sample-gateway".into();
        gateway.models.truncate(1);
        let m = &mut gateway.models[0];
        let per_m = input.unwrap_or(0.0);
        m.id = model.into();
        m.unpriced = input.is_none();
        (m.input_cost_per_m, m.output_cost_per_m) = (per_m, 5.0 * per_m);
        (m.cache_read_cost_per_m, m.cache_creation_cost_per_m) = (0.1 * per_m, per_m);
        list.push(gateway);
        crate::provider_router::write_providers(&list).unwrap();
        assert_eq!(prices_for(model).map(|p| p.input_per_m), input);
    }

    fn cost_and_basis(db: &Mutex<Db>, key: &str) -> (f64, String) {
        let row = rows(db).into_iter().find(|r| r.0 == key).unwrap();
        (row.4, row.5)
    }

    #[test]
    #[serial_test::serial(pricing_catalog)]
    fn the_transcript_pass_keeps_the_price_telemetry_booked_on_the_canonical_name() {
        let _cfg = TestConfigDir::new();
        let root = tempfile::tempdir().unwrap();
        let (_file, db) = seeded_at(Some(WORKTREE));
        let db = Arc::new(db);
        book(&db, vec![with_canonical("req_t", ALIAS, "claude-sonnet-5-5")]);
        let booked = cost_and_basis(&db, "cc:req_t");
        assert!((booked.0 - on("claude-sonnet-5-5", 200)).abs() < 1e-12 && booked.1 == BASIS_CANONICAL, "{booked:?}");
        // The next pass brings the same request's row up to date.
        assert_eq!(transcript_pass(&db, root.path(), &[transcript_line("req_t", ALIAS, 200)]), 0);
        assert_eq!(cost_and_basis(&db, "cc:req_t"), booked);
        // So does one that reads a later block of the message, at the same rates.
        assert_eq!(transcript_pass(&db, root.path(), &[transcript_line("req_t", ALIAS, 900)]), 0);
        let (cost, basis) = cost_and_basis(&db, "cc:req_t");
        assert!((cost - on("claude-sonnet-5-5", 900)).abs() < 1e-12 && basis == BASIS_CANONICAL, "{cost} {basis}");
        assert_eq!(rows(&db).len(), 1);
        assert_eq!(rows(&db)[0].3, ALIAS);
        // A fast request keeps the canonical model's fast rate.
        let mut fast = with_canonical("req_fast", "my-team-opus", "claude-opus-5-5");
        fast.speed = Some("fast".into());
        book(&db, vec![fast]);
        let booked = cost_and_basis(&db, "cc:req_fast");
        assert!((booked.0 - 2.0 * on("claude-opus-5-5", 200)).abs() < 1e-12, "{booked:?}");
        let mut line: Value = serde_json::from_str(&transcript_line("req_fast", "my-team-opus", 200)).unwrap();
        line["message"]["usage"]["speed"] = json!("fast");
        assert_eq!(transcript_pass(&db, root.path(), &[line.to_string()]), 0);
        assert_eq!(cost_and_basis(&db, "cc:req_fast"), booked);
        // Listed without a price later on, the alias keeps what is booked
        // until a pass updates the row.
        catalog_lists(ALIAS, None);
        crate::commands::reprice_ledger(&db).unwrap();
        assert_eq!(cost_and_basis(&db, "cc:req_t"), (on("claude-sonnet-5-5", 900), BASIS_CANONICAL.to_string()));
        transcript_pass(&db, root.path(), &[transcript_line("req_t", ALIAS, 950)]);
        assert_eq!(cost_and_basis(&db, "cc:req_t"), (0.0, "unpriced".to_string()));
    }

    #[test]
    #[serial_test::serial(pricing_catalog)]
    fn a_transcript_row_booked_first_is_named_and_priced_when_its_telemetry_lands() {
        let _cfg = TestConfigDir::new();
        let root = tempfile::tempdir().unwrap();
        let (_file, db) = seeded_at(Some(WORKTREE));
        let db = Arc::new(db);
        // Read while the message was still being written.
        assert_eq!(transcript_pass(&db, root.path(), &[transcript_line("req_t", ALIAS, 20)]), 1);
        assert_eq!(cost_and_basis(&db, "cc:req_t"), (0.0, "unpriced".to_string()));
        assert_eq!(canonical_of(&db, "cc:req_t"), None);
        let earlier_plan = {
            let candidates = db.lock().reprice_candidates(false).unwrap();
            crate::db::plan_reprice(&candidates, &|m| builtin_prices(m).into())
        };
        assert_eq!(book(&db, vec![with_canonical("req_t", ALIAS, "claude-sonnet-5-5")]), 0, "one row per request");
        assert_eq!(canonical_of(&db, "cc:req_t").as_deref(), Some("claude-sonnet-5-5"));
        let priced = cost_and_basis(&db, "cc:req_t");
        assert!((priced.0 - on("claude-sonnet-5-5", 20)).abs() < 1e-12 && priced.1 == BASIS_CANONICAL, "on the row's own counts: {priced:?}");
        // A re-price that read the row before that doesn't take it away.
        assert_eq!(earlier_plan.unpriced.len(), 1);
        db.lock().apply_reprice(&earlier_plan).unwrap();
        assert_eq!(cost_and_basis(&db, "cc:req_t"), priced);
        // The message's last block completes the row.
        assert_eq!(transcript_pass(&db, root.path(), &[transcript_line("req_t", ALIAS, 200)]), 0);
        let (cost, basis) = cost_and_basis(&db, "cc:req_t");
        assert!((cost - on("claude-sonnet-5-5", 200)).abs() < 1e-12 && basis == BASIS_CANONICAL, "{cost} {basis}");
    }

    #[test]
    #[serial_test::serial(pricing_catalog)]
    fn a_model_the_catalog_lists_without_a_price_stays_unpriced_until_it_has_its_own() {
        let _cfg = TestConfigDir::new();
        let root = tempfile::tempdir().unwrap();
        let (_file, db) = seeded_at(Some(WORKTREE));
        let db = Arc::new(db);
        let unpriced = (0.0, "unpriced".to_string());
        catalog_lists(ALIAS, None);
        // Telemetry first, then the transcript; and the transcript first.
        book(&db, vec![with_canonical("req_t", ALIAS, "claude-sonnet-5-5")]);
        assert_eq!(cost_and_basis(&db, "cc:req_t"), unpriced);
        transcript_pass(&db, root.path(), &[transcript_line("req_t", ALIAS, 200), transcript_line("req_u", ALIAS, 200)]);
        book(&db, vec![with_canonical("req_u", ALIAS, "claude-sonnet-5-5")]);
        assert_eq!(crate::commands::reprice_ledger(&db).unwrap(), 0);
        for key in ["cc:req_t", "cc:req_u"] {
            assert_eq!(cost_and_basis(&db, key), unpriced, "{key}");
            assert_eq!(canonical_of(&db, key).as_deref(), Some("claude-sonnet-5-5"), "{key}");
        }
        // Its own price, once set, prices both, once.
        catalog_lists(ALIAS, Some(1.0));
        assert_eq!(crate::commands::reprice_ledger(&db).unwrap(), 2);
        catalog_lists(ALIAS, Some(3.25));
        assert_eq!(crate::commands::reprice_ledger(&db).unwrap(), 0);
        for key in ["cc:req_t", "cc:req_u"] {
            let (cost, basis) = cost_and_basis(&db, key);
            assert!((cost - (1_000.0 + 200.0 * 5.0 + 5_000.0 * 0.1 + 300.0) / 1e6).abs() < 1e-12 && basis == "computed", "{key}: {cost} {basis}");
        }
    }

    #[test]
    #[serial_test::serial(pricing_catalog)]
    fn a_row_priced_on_its_canonical_name_is_priced_again_once_when_its_model_has_a_price() {
        let _cfg = TestConfigDir::new();
        let (_file, db) = seeded();
        let db = Arc::new(db);
        let mut fast = with_canonical("req_fast", "my-team-opus", "claude-opus-5-5");
        fast.speed = Some("fast".into());
        book(&db, vec![with_canonical("req_a", ALIAS, "claude-sonnet-5-5"), with_canonical("req_free", "my-team-haiku", "claude-haiku-5-5"), fast]);
        let at_first = |key: &str| cost_and_basis(&db, key);
        let booked = ["cc:req_a", "cc:req_free", "cc:req_fast"].map(at_first);
        assert!(booked.iter().all(|(cost, basis)| *cost > 0.0 && basis == BASIS_CANONICAL), "{booked:?}");
        // Still no price of their own: left as they are, listed or not.
        assert_eq!(crate::commands::reprice_ledger(&db).unwrap(), 0);
        catalog_lists(ALIAS, None);
        assert_eq!(crate::commands::reprice_ledger(&db).unwrap(), 0);
        assert_eq!(["cc:req_a", "cc:req_free", "cc:req_fast"].map(at_first), booked);
        // The person's own price replaces it, once: a later change of price
        // is for later requests.
        catalog_lists(ALIAS, Some(1.0));
        assert_eq!(crate::commands::reprice_ledger(&db).unwrap(), 1);
        let own = cost_and_basis(&db, "cc:req_a");
        assert!((own.0 - (1_000.0 + 200.0 * 5.0 + 5_000.0 * 0.1 + 300.0) / 1e6).abs() < 1e-12 && own.1 == "computed", "{own:?}");
        catalog_lists(ALIAS, Some(3.25));
        assert_eq!(crate::commands::reprice_ledger(&db).unwrap(), 0);
        assert_eq!(cost_and_basis(&db, "cc:req_a"), own);
        // An explicit $0 is a price.
        catalog_lists("my-team-haiku", Some(0.0));
        assert_eq!(crate::commands::reprice_ledger(&db).unwrap(), 1, "its cost changed, so it counts");
        assert_eq!(cost_and_basis(&db, "cc:req_free"), (0.0, "computed".to_string()));
        // Its own price has no fast rate: unpriced, as a new request on it is.
        catalog_lists("my-team-opus", Some(1.0));
        assert_eq!(crate::commands::reprice_ledger(&db).unwrap(), 1, "a price given back counts too");
        assert_eq!(cost_and_basis(&db, "cc:req_fast"), (0.0, "unpriced".to_string()));
        let mut later = with_canonical("req_later", "my-team-opus", "claude-opus-5-5");
        later.speed = Some("fast".into());
        book(&db, vec![later]);
        assert_eq!(cost_and_basis(&db, "cc:req_later"), (0.0, "unpriced".to_string()));
    }

    #[test]
    fn an_event_from_an_unknown_terminal_or_without_one_is_dropped() {
        let (_file, db) = seeded();
        let mut stranger = event("req_x", "claude-sonnet-5");
        stranger.terminal_id = Some("term-elsewhere".into());
        let mut unnamed = event("req_y", "claude-sonnet-5");
        unnamed.terminal_id = None;
        assert_eq!(book(&db, vec![stranger, unnamed]), 0);
        assert!(rows(&db).is_empty());
        assert!(db.lock().meta_get(&seen_key("term-elsewhere")).unwrap().is_none());
    }

    #[test]
    fn without_a_session_the_row_names_the_terminal() {
        let (_file, db) = seeded();
        let mut e = event("req_2", "claude-sonnet-5");
        e.session_id = None;
        e.ts_utc = None;
        book(&db, vec![e]);
        assert_eq!(rows(&db)[0].1.as_deref(), Some("term-1"));
    }

    #[test]
    fn a_legacy_run_session_on_the_worktree_is_the_source_and_its_counters_move_once() {
        use crate::session::{CreateSessionArgs, Session};
        let worktree = tempfile::tempdir().unwrap();
        let root = worktree.path().to_string_lossy().to_string();
        let (_file, db) = seeded_at(Some(&root));
        let session = Session::from_args(
            "legacy-1".into(),
            CreateSessionArgs {
                name: "legacy".into(),
                project_root: root.clone(),
                color: None,
                icon: None,
                agent: None,
                token_budget: None,
                tags: vec![],
                context_files: vec![],
            },
        );
        db.lock().upsert_session(&session).unwrap();
        book(&db, vec![event("req_l", "claude-sonnet-5")]);
        book(&db, vec![event("req_l", "claude-sonnet-5")]);
        assert_eq!(rows(&db)[0].1.as_deref(), Some("legacy-1"), "the source a transcript row gets");
        let s = db.lock().get_session("legacy-1").unwrap().unwrap();
        assert_eq!((s.tokens_input, s.tokens_output), (1000, 200), "moved once, for the row this stream added");
    }

    #[test]
    fn a_requests_time_is_held_near_now() {
        let now = DateTime::parse_from_rfc3339("2026-12-09T12:00:00+00:00").unwrap().with_timezone(&Utc);
        assert_eq!(clamp_ts(Some("2026-12-09T11:59:30Z"), now), "2026-12-09T11:59:30+00:00");
        assert_eq!(clamp_ts(Some("2026-12-06T12:00:00Z"), now), "2026-12-09T11:00:00+00:00", "three days back: an hour back");
        assert_eq!(clamp_ts(Some("2027-01-01T00:00:00Z"), now), "2026-12-09T12:05:00+00:00", "far ahead: five minutes ahead");
        assert_eq!(clamp_ts(Some("not a time"), now), "2026-12-09T12:00:00+00:00");
        assert_eq!(clamp_ts(None, now), "2026-12-09T12:00:00+00:00");
    }

    #[test]
    fn the_first_event_of_a_terminal_replaces_what_the_scrape_booked_since_and_no_further_back() {
        let (_file, db) = seeded();
        let now = Utc::now();
        let ago = |mins: i64| (now - chrono::Duration::minutes(mins)).to_rfc3339();
        {
            let db = db.lock();
            let scraped = |ts: String| crate::token_engine::TokenEvent {
                id: None,
                session_id: "term-1".into(),
                timestamp: ts,
                input_tokens: 10,
                output_tokens: 1,
                cache_read_tokens: 0,
                cache_creation_tokens: 0,
                model: "unknown".into(),
                cost_usd: 1.0,
            };
            db.record_token_spend(&scraped(ago(120)), "run").unwrap();
            db.record_token_spend(&scraped(ago(10)), "run").unwrap();
        }
        // A request claiming to be three days old reaches back an hour at most.
        let mut e = event("req_3", "claude-sonnet-5");
        e.ts_utc = Some((now - chrono::Duration::days(3)).to_rfc3339());
        book(&db, vec![e]);
        let keys: Vec<Option<String>> = {
            let db = db.lock();
            let mut stmt = db.conn_ref().prepare("SELECT idempotency_key FROM spend_events WHERE surface = 'run' ORDER BY ts_utc").unwrap();
            let out = stmt.query_map([], |r| r.get(0)).unwrap().collect::<Result<Vec<Option<String>>, _>>().unwrap();
            out
        };
        assert_eq!(keys, vec![None, Some("cc:req_3".to_string())], "the scrape from two hours ago stays, the one from ten minutes ago goes");
    }
}
