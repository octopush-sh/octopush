//! App settings persisted to ~/.octopush/settings.json

use crate::error::AppResult;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;

/// Stored credentials for a single git host.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct GitCredentialEntry {
    pub username: String,
    pub token: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    #[serde(default)]
    pub provider_keys: HashMap<String, String>,
    #[serde(default)]
    pub provider_base_urls: HashMap<String, String>,

    /// Per-host git credentials (username + PAT).  Key is the host name,
    /// e.g. `"github.com"`.
    #[serde(default)]
    pub git_credentials: HashMap<String, GitCredentialEntry>,

    /// ISO-8601 timestamp of the last successful pricing refresh from LiteLLM.
    #[serde(default)]
    pub last_pricing_refresh: Option<String>,

    /// Issue tracker (Jira Cloud) configuration.
    #[serde(default)]
    pub issue_tracker: Option<crate::issue_tracker::jira::JiraConfig>,

    /// Epiku (#1127; its one write is the hand-off pick-up, #1784): base URL
    /// and project. The token is in the
    /// Keychain (`issue_tracker::epiku::token_store`), never here. Owned by
    /// `save_epiku_config`; whole-file saves carry it over.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub epiku: Option<crate::issue_tracker::epiku::EpikuConfig>,

    /// Optional override command for "Open in editor" (e.g. "code", "cursor").
    /// When empty/None, the app autodetects an installed editor.
    #[serde(default)]
    pub editor_command: Option<String>,

    /// Tool-call rounds a single TALK turn may run before the engine asks the
    /// model to close with what it has. `None` = **no limit** — the turn runs
    /// until the model answers or the user stops it; the engine clamps a set
    /// value to the supported range.
    #[serde(default)]
    pub talk_max_iterations: Option<u32>,

    /// Tool-call rounds one sub-agent run may take (Settings › General ›
    /// "Limit sub-agent tool turns"). `None` = **no limit** — a sub-agent
    /// runs until it finishes or is stopped; a set value is clamped like the
    /// Talk turns and a definition's own `max-turns` never exceeds it.
    /// Independent of `talk_max_iterations`: a director's rounds and a
    /// sub-agent's are different budgets.
    #[serde(default)]
    pub subagent_max_turns: Option<u32>,

    /// Which engine runs a Talk turn (Talk engine v2, #1143), for one
    /// release: `legacy` (the default) or `v2`, which replays the
    /// append-only transcript (`context::transcript`). settings.json only,
    /// no toggle yet; a value this build doesn't know reads as `legacy`.
    #[serde(default, deserialize_with = "enum_or_default", skip_serializing_if = "TalkEngine::is_legacy")]
    pub talk_engine: TalkEngine,

    /// Run-mode attention from Claude Code's own lifecycle hooks
    /// (`Notification`/`Stop`, #287) instead of the terminal bell. `None` =
    /// the default, read as **on** by `claude_hooks::hooks_enabled` once the
    /// Settings toggle ships (#527); an explicit `false` turns it off.
    #[serde(default)]
    pub claude_hooks_enabled: Option<bool>,

    /// Opt-in (Settings › Privacy › "Quiet Claude Code in crews and
    /// Routines", #703): Claude Code launched for crew stages — fresh,
    /// `--resume`d and detached — and the shell commands a Routine runs get
    /// `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`. **Off by default**,
    /// including for every settings file written before this field existed
    /// (`serde(default)` ⇒ `false`). Run terminals and Talk never get it.
    /// Read fresh per stage by [`quiet_claude_code`].
    #[serde(default)]
    pub quiet_claude_code: bool,

    /// Opt-in (Settings › Usage › "Read Run cost from Claude Code's
    /// telemetry", #1304): the Run terminals Octopush opens get Claude
    /// Code's OpenTelemetry variables, pointed at a receiver on 127.0.0.1
    /// (`otel_run_cost`). **Off by default**, including for every settings
    /// file written before this field existed. Owned by
    /// [`set_run_cost_telemetry`]; whole-file saves carry it over.
    #[serde(default)]
    pub run_cost_telemetry: bool,

    /// Opt-in (Settings › General › Attention › "Notify me elsewhere", #964):
    /// POST a short JSON message to `notify_elsewhere_url` when a crew needs a
    /// decision, a crew run fails or a Routine finishes
    /// (`crate::notify_elsewhere`). **Off by default**, including for every
    /// settings file written before this field existed. Owned by
    /// `set_notify_elsewhere`; whole-file saves carry both fields over.
    #[serde(default)]
    pub notify_elsewhere_enabled: bool,

    /// The webhook URL for "Notify me elsewhere", validated before it is
    /// stored (`notify_elsewhere::validate_url`). Never logged: webhook URLs
    /// carry their secret in the path.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notify_elsewhere_url: Option<String>,

    /// Secret guard (#730, Settings › General › "Guard commits against
    /// secrets"): `None` = the default, read as **on** by
    /// `secret_scan::guard_enabled`; an explicit `false` turns it off.
    #[serde(default)]
    pub secret_guard_enabled: Option<bool>,

    /// The menu bar Octo (#718, Settings › General › Attention › "Show in
    /// menu bar"): `None` = the default, read as **on** by
    /// `menu_bar::enabled`; an explicit `false` hides it.
    #[serde(default)]
    pub menu_bar_enabled: Option<bool>,

    /// Provider-agnostic model tiers — `fast`, `balanced`, `strong` → a
    /// configured model id. What a sub-agent definition's `model: haiku`
    /// (or an `Agent` call's `model: "fast"`) resolves to on THIS machine,
    /// whatever provider the user runs. Unset tiers fall back to a
    /// substring match over the configured ids.
    #[serde(default)]
    pub model_tiers: HashMap<String, String>,

    /// The connection the user chose to run crews on (#1319): a
    /// `connection::ConnectionId` id (`claude-code`, `anthropic-key`, …) and,
    /// for a connection that runs one model (Ollama, DeepSeek,
    /// OpenAI-compatible), that model. Never a credential. Absent in every
    /// file written before it existed, which reads as "none chosen"; a value
    /// this build can't read reads the same, never a failed file. Owned by
    /// [`set_preferred_connection`]; whole-file saves carry it over.
    #[serde(default, deserialize_with = "enum_or_default", skip_serializing_if = "Option::is_none")]
    pub preferred_connection: Option<PreferredConnection>,

    /// Opt-in: replicate finished Direct runs — metadata AND detail (per-stage
    /// journals, artifact texts, capped diff snapshots) — to Octopush's sync
    /// service so they appear on the user's other Macs. **Off by default**,
    /// including for every settings file written before this field existed
    /// (`serde(default)` ⇒ `false`). Pro-only on top (`history.sync`).
    #[serde(default)]
    pub history_sync_enabled: bool,

    /// Opt-in: replicate custom pipelines & roles via Library sync. **Off by
    /// default** (same rule as above). Pro-only on top (`library.sync`).
    #[serde(default)]
    pub library_sync_enabled: bool,

    /// The Clerk user id (`sub`) the opt-ins above were granted by. The opt-in
    /// is **per account, not per Mac**: when a different user is signed in (or
    /// nobody is) both opt-ins read as OFF, so a second person signing in on
    /// this Mac can never trigger a backfill of the first person's runs into
    /// their own account. Cleared (with both flags) on sign-out.
    #[serde(default)]
    pub sync_owner: Option<String>,

    /// The last push attempt per sync kind, for the status line under each
    /// Sync toggle (#518): time, outcome, count and HTTP status — **nothing
    /// else** (no payloads, run titles or error bodies). Owned by
    /// `sync::record_push`; cleared when its toggle turns off and on sign-out.
    /// Parsed leniently (per kind): an entry this build can't read — an
    /// outcome from a newer or dev build — drops only that entry, never the
    /// whole file.
    #[serde(
        default,
        skip_serializing_if = "crate::sync::SyncStatus::is_empty",
        deserialize_with = "crate::sync::SyncStatus::deserialize_lenient"
    )]
    pub last_sync_attempt: crate::sync::SyncStatus,

    /// The library pull's `next_since` (#823): a server time, sent as
    /// `?since=` on the next library pull so only what changed comes back.
    /// Bound to the account that owns the opt-ins (`owner` must equal
    /// `sync_owner`); dropped with the library opt-in, on an owner change and
    /// on sign-out, so those start with a full pull. Owned by
    /// `sync::library_since`; whole-file saves carry it over.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub library_pull_since: Option<PullSince>,

    /// The run pull's `next_since` (#1613), the same way: sent as `?since=`
    /// on the next run-history pull, so only the runs pushed since come back
    /// and are merged into the local mirror. Bound to the account that owns
    /// the opt-ins; dropped with the run-history opt-in, on an owner change
    /// and on sign-out, so those start with a full pull. Owned by
    /// `sync::run_since`; whole-file saves carry it over. Read leniently: a
    /// value this build can't read (one a newer build wrote) reads as none, a
    /// full pull, instead of failing the whole file.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "enum_or_default")]
    pub run_pull_since: Option<PullSince>,

    /// Update channel (Settings › About): `stable` (default) or `beta`.
    /// Owned by `set_update_channel` — whole-file saves carry it over.
    /// Parsed leniently: a value this build doesn't know — a channel written
    /// by a newer build, before a downgrade — reads as the default instead
    /// of failing the whole file (#642).
    #[serde(default, deserialize_with = "enum_or_default")]
    pub update_channel: crate::updater::UpdateChannel,

    /// A version the user chose "Skip this version" for: the launch alert
    /// stays quiet for it (a newer one alerts again). Owned by
    /// `set_skipped_update_version`.
    #[serde(default)]
    pub skipped_update_version: Option<String>,

    #[serde(default, rename = "anthropicApiKey", skip_serializing)]
    pub legacy_anthropic_api_key: Option<String>,
    #[serde(default, rename = "openaiApiKey", skip_serializing)]
    pub legacy_openai_api_key: Option<String>,
}

/// [`AppSettings::preferred_connection`]: which connection, and the one
/// model it runs when it runs one. The id is checked when it is read
/// (`connection::ConnectionId::parse`); an unknown one counts as none.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PreferredConnection {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

/// The Talk engine a turn runs on (`AppSettings::talk_engine`).
#[derive(Serialize, Deserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum TalkEngine {
    #[default]
    Legacy,
    V2,
}

impl TalkEngine {
    fn is_legacy(&self) -> bool {
        *self == TalkEngine::Legacy
    }
}

/// `settings.json`'s reader for an enum-valued field: a value this build
/// can't read (an unknown variant, or a wrong shape) falls back to the
/// field's own default, never a failed file (malformed JSON still fails) — the same rule
/// `SyncStatus::deserialize_lenient` applies to `lastSyncAttempt`. Every
/// enum-valued field of [`AppSettings`] uses it, and so do
/// `preferredConnection` and `runPullSince` (a wrong shape reads as none).
fn enum_or_default<'de, D, T>(d: D) -> Result<T, D::Error>
where
    D: serde::Deserializer<'de>,
    T: serde::de::DeserializeOwned + Default,
{
    // A syntax error inside the value is still an error: only a well-formed
    // value this build can't read falls back. Broken JSON must keep failing
    // the whole file, so no writer overwrites it (#641).
    let v = serde_json::Value::deserialize(d)?;
    Ok(serde_json::from_value(v).unwrap_or_default())
}

fn settings_path() -> PathBuf {
    #[cfg(test)]
    if let Some(p) = test_settings_path::get() {
        return p;
    }
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".octopush")
        .join("settings.json")
}

/// Read `settings.json` for the app. Missing ⇒ defaults; **unparseable ⇒
/// defaults too** (the long-standing read-side behaviour, unchanged). Writers
/// must not use this for a read-modify-write — see [`load_settings_for_write`].
pub fn load_settings() -> AppResult<AppSettings> {
    match load_settings_strict() {
        Err(LoadError::Unparseable) => Ok(AppSettings::default()),
        Err(LoadError::Io(e)) => Err(e.into()),
        Ok(s) => Ok(s),
    }
}

enum LoadError {
    Io(std::io::Error),
    Unparseable,
}

/// Read for a read-modify-write: a missing file starts from defaults, but a
/// file that exists and doesn't parse is an **error** — writing defaults back
/// would wipe provider keys, git credentials and the Jira config. Logged
/// without the file's contents.
fn load_settings_for_write() -> AppResult<AppSettings> {
    match load_settings_strict() {
        Ok(s) => Ok(s),
        Err(LoadError::Io(e)) => Err(e.into()),
        Err(LoadError::Unparseable) => {
            tracing::warn!("settings.json exists but doesn't parse; refusing to overwrite it");
            Err(crate::error::AppError::Other(
                "Your change wasn't saved: settings.json couldn't be read, so it was left unchanged.".into(),
            ))
        }
    }
}

/// The path of `settings.json` when it exists but doesn't parse — the app is
/// then showing defaults and every save is refused — so the UI can say so
/// and name the file. `None` when it is missing, readable, or fails for
/// another reason (an I/O error already reaches the caller of
/// [`load_settings`]).
pub fn unreadable_settings_path() -> Option<String> {
    match load_settings_strict() {
        Err(LoadError::Unparseable) => Some(settings_path().to_string_lossy().into_owned()),
        _ => None,
    }
}

fn load_settings_strict() -> Result<AppSettings, LoadError> {
    let path = settings_path();
    if !path.exists() {
        return Ok(AppSettings::default());
    }
    let content = std::fs::read_to_string(&path).map_err(LoadError::Io)?;
    let mut settings: AppSettings = serde_json::from_str(&content).map_err(|e| {
        // Category and position only — never the contents (they hold keys).
        tracing::warn!(
            "settings.json parse failed ({:?} at line {}, column {})",
            e.classify(),
            e.line(),
            e.column()
        );
        LoadError::Unparseable
    })?;

    if let Some(k) = settings.legacy_anthropic_api_key.take() {
        if !k.is_empty() && !settings.provider_keys.contains_key("anthropic") {
            settings.provider_keys.insert("anthropic".to_string(), k);
        }
    }
    if let Some(k) = settings.legacy_openai_api_key.take() {
        if !k.is_empty() && !settings.provider_keys.contains_key("openai") {
            settings.provider_keys.insert("openai".to_string(), k);
        }
    }

    Ok(settings)
}

/// Serializes every read-modify-write of `settings.json` made through
/// [`update_settings`], so a background writer (the sync status, #518) can
/// never resurrect a value another writer just changed — e.g. flip a sync
/// opt-in back on.
static SETTINGS_WRITE_LOCK: parking_lot::Mutex<()> = parking_lot::const_mutex(());

/// Read-modify-write `settings.json` under [`SETTINGS_WRITE_LOCK`]. A read
/// failure aborts without writing.
pub fn update_settings<R>(f: impl FnOnce(&mut AppSettings) -> R) -> AppResult<R> {
    let _guard = SETTINGS_WRITE_LOCK.lock();
    let mut settings = load_settings_for_write()?;
    let out = f(&mut settings);
    save_settings(&settings)?;
    Ok(out)
}

/// Overwrite the whole file. Writers outside this module go through
/// [`update_settings`] (read-modify-write under the write lock) instead.
pub(crate) fn save_settings(settings: &AppSettings) -> AppResult<()> {
    let path = settings_path();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(path, serde_json::to_string_pretty(settings)?)?;
    Ok(())
}

/// A stored pull `next_since` (library or runs) and the account it belongs
/// to.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PullSince {
    /// The Clerk `sub` that owned the opt-ins when it was stored.
    pub owner: String,
    /// The service's `next_since` (RFC 3339, server clock).
    pub next_since: String,
}

/// The two cloud-sync opt-ins as one value — the wire shape of
/// `get_sync_prefs` / `set_sync_pref`.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SyncPrefs {
    pub history_sync: bool,
    pub library_sync: bool,
}

impl AppSettings {
    /// The opt-ins as stored, ignoring who granted them.
    pub fn sync_prefs(&self) -> SyncPrefs {
        SyncPrefs {
            history_sync: self.history_sync_enabled,
            library_sync: self.library_sync_enabled,
        }
    }

    /// The opt-ins as they apply to `current_sub` (the signed-in Clerk user):
    /// both OFF unless that user is the one who granted them.
    pub fn sync_prefs_for(&self, current_sub: Option<&str>) -> SyncPrefs {
        SyncPrefs {
            history_sync: self.sync_opted_in_for(crate::sync::SyncKind::History, current_sub),
            library_sync: self.sync_opted_in_for(crate::sync::SyncKind::Library, current_sub),
        }
    }

    /// Is this kind's opt-in flag set (ignoring which account set it)?
    pub(crate) fn sync_flag(&self, kind: crate::sync::SyncKind) -> bool {
        self.flag(kind)
    }

    fn flag(&self, kind: crate::sync::SyncKind) -> bool {
        match kind {
            crate::sync::SyncKind::History => self.history_sync_enabled,
            crate::sync::SyncKind::Library => self.library_sync_enabled,
        }
    }

    /// Opted in for `kind` AND granted by `current_sub`. Signed out (`None`),
    /// an unowned flag, or a different owner ⇒ `false`.
    pub fn sync_opted_in_for(&self, kind: crate::sync::SyncKind, current_sub: Option<&str>) -> bool {
        match (current_sub, self.sync_owner.as_deref()) {
            (Some(me), Some(owner)) if !me.is_empty() && me == owner => self.flag(kind),
            _ => false,
        }
    }

    /// Set one opt-in on behalf of `sub`. Enabling under a different owner
    /// first clears the previous owner's flags (they never carry over), then
    /// binds the opt-ins to `sub`.
    pub fn set_sync_opted_in_by(&mut self, kind: crate::sync::SyncKind, enabled: bool, sub: &str) {
        if enabled && self.sync_owner.as_deref() != Some(sub) {
            self.history_sync_enabled = false;
            self.library_sync_enabled = false;
            self.sync_owner = Some(sub.to_string());
            // Another account: full pulls.
            self.library_pull_since = None;
            self.run_pull_since = None;
        }
        self.set_flag(kind, enabled);
        if !enabled {
            *self.pull_since_slot(kind) = None;
        }
    }

    /// Where this kind's pull `next_since` is kept.
    fn pull_since_slot(&mut self, kind: crate::sync::SyncKind) -> &mut Option<PullSince> {
        match kind {
            crate::sync::SyncKind::History => &mut self.run_pull_since,
            crate::sync::SyncKind::Library => &mut self.library_pull_since,
        }
    }

    /// The stored pull `next_since` of this kind, only while its sync is on
    /// and it was stored for the account that owns the opt-ins.
    pub fn pull_since_for_owner(&self, kind: crate::sync::SyncKind) -> Option<&str> {
        let stored = match kind {
            crate::sync::SyncKind::History => self.run_pull_since.as_ref(),
            crate::sync::SyncKind::Library => self.library_pull_since.as_ref(),
        }?;
        let owner = self.sync_owner.as_deref()?;
        (self.flag(kind) && !owner.is_empty() && stored.owner == owner).then_some(stored.next_since.as_str())
    }

    /// Store this kind's pull `next_since` for `owner`, only if `owner` still
    /// owns the opt-ins and the kind's sync is on; otherwise nothing changes
    /// (a pull that began under another account never writes over this one's).
    pub fn set_pull_since_for(&mut self, kind: crate::sync::SyncKind, owner: &str, value: String) {
        if self.flag(kind) && !owner.is_empty() && self.sync_owner.as_deref() == Some(owner) {
            *self.pull_since_slot(kind) = Some(PullSince { owner: owner.to_string(), next_since: value });
        }
    }

    /// Store (or drop) this kind's pull `next_since` for the account that owns
    /// the opt-ins. Nothing is stored while the kind's sync is off or unowned.
    pub fn set_pull_since(&mut self, kind: crate::sync::SyncKind, value: Option<String>) {
        let stored = match (value, self.sync_owner.as_deref()) {
            (Some(v), Some(owner)) if self.flag(kind) && !owner.is_empty() => {
                Some(PullSince { owner: owner.to_string(), next_since: v })
            }
            _ => None,
        };
        *self.pull_since_slot(kind) = stored;
    }

    /// [`Self::pull_since_for_owner`] for the library.
    pub fn library_since_for_owner(&self) -> Option<&str> {
        self.pull_since_for_owner(crate::sync::SyncKind::Library)
    }

    /// [`Self::set_pull_since_for`] for the library.
    pub fn set_library_since_for(&mut self, owner: &str, value: String) {
        self.set_pull_since_for(crate::sync::SyncKind::Library, owner, value)
    }

    /// [`Self::set_pull_since`] for the library.
    pub fn set_library_since(&mut self, value: Option<String>) {
        self.set_pull_since(crate::sync::SyncKind::Library, value)
    }

    fn set_flag(&mut self, kind: crate::sync::SyncKind, enabled: bool) {
        match kind {
            crate::sync::SyncKind::History => self.history_sync_enabled = enabled,
            crate::sync::SyncKind::Library => self.library_sync_enabled = enabled,
        }
    }

    /// Forget every opt-in (sign-out), and the last-attempt records with them.
    pub fn clear_sync_opt_ins(&mut self) {
        self.history_sync_enabled = false;
        self.library_sync_enabled = false;
        self.sync_owner = None;
        self.last_sync_attempt = crate::sync::SyncStatus::default();
        self.library_pull_since = None;
        self.run_pull_since = None;
    }

    /// After a toggle change, drop the last-attempt record of every kind that
    /// is now off, just went from off to on, or changed owner (`before` /
    /// `before_owner` are the values prior to the change) — a record never
    /// outlives its toggle or carries over to another account. Returns the
    /// kinds dropped, so the caller can forget them in memory too.
    pub fn drop_stale_sync_attempts(
        &mut self,
        before: SyncPrefs,
        before_owner: Option<&str>,
    ) -> Vec<crate::sync::SyncKind> {
        let owner_changed = self.sync_owner.as_deref() != before_owner;
        let mut dropped = Vec::new();
        for (kind, was_on) in [
            (crate::sync::SyncKind::History, before.history_sync),
            (crate::sync::SyncKind::Library, before.library_sync),
        ] {
            let on = self.flag(kind);
            if !on || !was_on || owner_changed {
                self.last_sync_attempt.clear(kind);
                // Turned on again or another account: start with a full pull.
                *self.pull_since_slot(kind) = None;
                dropped.push(kind);
            }
        }
        dropped
    }

    /// `set_sync_pref` is the ONLY writer of the opt-ins: a whole-file save
    /// from the frontend (read-modify-write in several panes) must never flip
    /// them, so carry the on-disk values over whatever the payload says.
    pub fn preserve_sync_fields_from(&mut self, on_disk: &AppSettings) {
        self.history_sync_enabled = on_disk.history_sync_enabled;
        self.library_sync_enabled = on_disk.library_sync_enabled;
        self.sync_owner = on_disk.sync_owner.clone();
        self.last_sync_attempt = on_disk.last_sync_attempt.clone();
        self.library_pull_since = on_disk.library_pull_since.clone();
        self.run_pull_since = on_disk.run_pull_since.clone();
    }

    /// Same rule for the updater prefs: `set_update_channel` /
    /// `set_skipped_update_version` are their only writers.
    pub fn preserve_update_fields_from(&mut self, on_disk: &AppSettings) {
        self.update_channel = on_disk.update_channel;
        self.skipped_update_version = on_disk.skipped_update_version.clone();
    }

    /// Same rule for "Notify me elsewhere" (#964): `set_notify_elsewhere`,
    /// which validates the URL, is the only writer.
    pub fn preserve_notify_fields_from(&mut self, on_disk: &AppSettings) {
        self.notify_elsewhere_enabled = on_disk.notify_elsewhere_enabled;
        self.notify_elsewhere_url = on_disk.notify_elsewhere_url.clone();
    }
}

/// Persist "Notify me elsewhere" (read-modify-write). Callers validate the
/// URL first (`notify_elsewhere::save`).
pub fn set_notify_elsewhere(enabled: bool, url: Option<String>) -> AppResult<()> {
    update_settings(|s| {
        s.notify_elsewhere_enabled = enabled;
        s.notify_elsewhere_url = url;
    })
}

/// Is "Quiet Claude Code in crews and Routines" on? Reads `settings.json`
/// fresh each call, so a toggle reaches the next stage (in-process or in the
/// detached worker, which reads the same file) without a restart. Any read
/// or parse failure answers **no** — the default.
pub fn quiet_claude_code() -> bool {
    load_settings().map(|s| s.quiet_claude_code).unwrap_or(false)
}

/// Is "Read Run cost from Claude Code's telemetry" on? Read fresh each call
/// (a Run terminal is opened with the answer). Any read or parse failure
/// answers **no**, the default; so does a test that didn't point the
/// settings at a file of its own.
pub fn run_cost_telemetry() -> bool {
    #[cfg(test)]
    if test_settings_path::get().is_none() {
        return false;
    }
    load_settings().map(|s| s.run_cost_telemetry).unwrap_or(false)
}

/// Turn "Read Run cost from Claude Code's telemetry" on or off: its only
/// writer.
pub fn set_run_cost_telemetry(on: bool) -> AppResult<()> {
    update_settings(|s| s.run_cost_telemetry = on)
}

/// The persisted update channel (any read failure ⇒ stable).
pub fn update_channel() -> crate::updater::UpdateChannel {
    load_settings().map(|s| s.update_channel).unwrap_or_default()
}

/// Persist the update channel (read-modify-write).
pub fn set_update_channel(channel: crate::updater::UpdateChannel) -> AppResult<()> {
    update_settings(|s| s.update_channel = channel)
}

/// The version the user skipped, if any.
pub fn skipped_update_version() -> Option<String> {
    load_settings().ok().and_then(|s| s.skipped_update_version)
}

/// Persist (or clear, with `None`) the skipped version.
pub fn set_skipped_update_version(version: Option<String>) -> AppResult<()> {
    update_settings(|s| s.skipped_update_version = version.filter(|v| !v.trim().is_empty()))
}

/// Has the signed-in user opted in to this kind of cloud sync? Reads
/// `settings.json` fresh each call (a toggle takes effect on the very next
/// push/pull); only when a flag is set is the session consulted for the
/// owner check. Any read/parse failure answers **no** — sync never turns
/// itself on.
pub fn sync_opted_in(kind: crate::sync::SyncKind) -> bool {
    #[cfg(test)]
    if let Some(v) = test_sync_override::get(kind) {
        return v;
    }
    let Ok(settings) = load_settings() else { return false };
    if !settings.flag(kind) {
        return false; // fast path: off ⇒ no keychain read
    }
    let sub = crate::auth::current_identity().map(|(sub, _)| sub);
    settings.sync_opted_in_for(kind, sub.as_deref())
}

/// Is this kind's opt-in flag set at all (ignoring which account set it)? The
/// sync status recorder's re-check: an attempt that finishes after the toggle
/// went off records nothing. Any read failure answers **no**.
pub fn sync_flag_on(kind: crate::sync::SyncKind) -> bool {
    #[cfg(test)]
    if let Some(v) = test_sync_override::get(kind) {
        return v;
    }
    load_settings().map(|s| s.flag(kind)).unwrap_or(false)
}

/// The opt-ins as they apply to whoever is signed in now.
pub fn current_sync_prefs() -> AppResult<SyncPrefs> {
    let settings = load_settings()?;
    let sub = crate::auth::current_identity().map(|(sub, _)| sub);
    Ok(settings.sync_prefs_for(sub.as_deref()))
}

/// Persist one sync opt-in for the signed-in user (read-modify-write) and
/// return the new effective pair. Enabling requires a signed-in user (the
/// opt-in is bound to their Clerk id); disabling always succeeds.
pub fn set_sync_opted_in(kind: crate::sync::SyncKind, enabled: bool) -> AppResult<SyncPrefs> {
    // The keychain read stays outside the write lock.
    let sub = crate::auth::current_identity().map(|(sub, _)| sub);
    let _guard = SETTINGS_WRITE_LOCK.lock();
    let mut settings = load_settings_for_write()?;
    let before = settings.sync_prefs();
    let before_owner = settings.sync_owner.clone();
    match sub.as_deref() {
        Some(me) if !me.is_empty() => settings.set_sync_opted_in_by(kind, enabled, me),
        _ if enabled => {
            return Err(crate::error::AppError::Other("Sign in to turn on sync".into()))
        }
        _ => settings.set_flag(kind, false),
    }
    // A toggle that is off shows no status and keeps none; one just turned on
    // (or now owned by another account) starts with none.
    for stale in settings.drop_stale_sync_attempts(before, before_owner.as_deref()) {
        crate::sync::status::forget(stale);
    }
    save_settings(&settings)?;
    Ok(settings.sync_prefs_for(sub.as_deref()))
}

/// Sign-out: drop both opt-ins, their owner and the last-attempt records.
pub fn clear_sync_opt_ins() -> AppResult<()> {
    let _guard = SETTINGS_WRITE_LOCK.lock();
    let mut settings = load_settings_for_write()?;
    settings.clear_sync_opt_ins();
    crate::sync::status::forget(crate::sync::SyncKind::History);
    crate::sync::status::forget(crate::sync::SyncKind::Library);
    save_settings(&settings)
}

/// A whole-settings save coming from the frontend: everything but the sync
/// opt-ins (owned by `set_sync_pref`), the updater prefs (owned by
/// `set_update_channel` / `set_skipped_update_version`), "Notify me
/// elsewhere" (owned by `set_notify_elsewhere`), the chosen connection
/// (owned by `set_preferred_connection`) and the Epiku connection (owned by
/// `save_epiku_config`), which are carried over from disk.
pub fn save_settings_from_ui(mut incoming: AppSettings) -> AppResult<()> {
    let _guard = SETTINGS_WRITE_LOCK.lock();
    let on_disk = load_settings_for_write()?;
    incoming.preserve_sync_fields_from(&on_disk);
    incoming.preserve_update_fields_from(&on_disk);
    incoming.preserve_notify_fields_from(&on_disk);
    incoming.run_cost_telemetry = on_disk.run_cost_telemetry;
    incoming.preferred_connection = on_disk.preferred_connection.clone();
    incoming.epiku = on_disk.epiku;
    save_settings(&incoming)
}

/// The connection the user chose (see [`AppSettings::preferred_connection`]);
/// `None` on any read failure.
pub fn preferred_connection() -> Option<PreferredConnection> {
    load_settings().ok().and_then(|s| s.preferred_connection)
}

/// Persist (or, with `None`, forget) the chosen connection. Callers pass a
/// checked id (`connection::remember`).
pub fn set_preferred_connection(choice: Option<PreferredConnection>) -> AppResult<()> {
    update_settings(|s| s.preferred_connection = choice)
}

/// Merge one provider's key into `providerKeys`, read-modify-write under the
/// settings write lock: the field the genesis key field and Settings › Models
/// write (`save_settings`). Used where the value is read in the backend
/// (`connect_env_key`), so it doesn't pass through the webview on the way
/// in. The value is never logged or returned here.
pub fn set_provider_key(provider: &str, key: &str) -> AppResult<()> {
    let key = key.trim();
    if key.is_empty() {
        return Err(crate::error::AppError::Other("The key is empty.".into()));
    }
    update_settings(|s| {
        s.provider_keys.insert(provider.to_string(), key.to_string());
    })
}

/// Test-only, per-thread override of where `settings.json` lives, so writer
/// tests run against a temp file.
#[cfg(test)]
pub mod test_settings_path {
    use std::cell::RefCell;
    use std::path::PathBuf;
    thread_local! {
        static PATH: RefCell<Option<PathBuf>> = const { RefCell::new(None) };
    }
    pub fn get() -> Option<PathBuf> {
        PATH.with(|p| p.borrow().clone())
    }
    pub fn set(p: Option<PathBuf>) {
        PATH.with(|c| *c.borrow_mut() = p);
    }
}

/// Test-only, per-thread override of [`sync_opted_in`] so gating tests never
/// read (or depend on) the developer's real `~/.octopush/settings.json`.
#[cfg(test)]
pub mod test_sync_override {
    use std::cell::Cell;
    thread_local! {
        static HISTORY: Cell<Option<bool>> = const { Cell::new(None) };
        static LIBRARY: Cell<Option<bool>> = const { Cell::new(None) };
    }
    pub fn get(kind: crate::sync::SyncKind) -> Option<bool> {
        match kind {
            crate::sync::SyncKind::History => HISTORY.with(|c| c.get()),
            crate::sync::SyncKind::Library => LIBRARY.with(|c| c.get()),
        }
    }
    pub fn set(kind: crate::sync::SyncKind, v: Option<bool>) {
        match kind {
            crate::sync::SyncKind::History => HISTORY.with(|c| c.set(v)),
            crate::sync::SyncKind::Library => LIBRARY.with(|c| c.set(v)),
        }
    }
}

/// Get the API key for a named provider (settings file first, then well-known env vars).
pub fn get_provider_key(provider: &str) -> Option<String> {
    load_settings()
        .ok()
        .and_then(|s| s.provider_keys.get(provider).cloned())
        .filter(|k| !k.is_empty())
}

/// Get the base URL override for a named provider (used for Ollama / self-hosted servers).
pub fn get_provider_base_url(provider: &str) -> Option<String> {
    load_settings()
        .ok()
        .and_then(|s| s.provider_base_urls.get(provider).cloned())
        .filter(|u| !u.is_empty())
}

/// Get the Anthropic API key: settings file first, then env var fallback.
pub fn get_anthropic_key() -> Option<String> {
    get_provider_key("anthropic").or_else(|| std::env::var("ANTHROPIC_API_KEY").ok())
}

/// Get stored git credentials for a host (e.g. `"github.com"`).
pub fn get_git_credentials(host: &str) -> Option<GitCredentialEntry> {
    load_settings()
        .ok()
        .and_then(|s| s.git_credentials.get(host).cloned())
}

/// Get the saved issue tracker (Jira) configuration, if any.
pub fn get_issue_tracker_config() -> Option<crate::issue_tracker::jira::JiraConfig> {
    load_settings().ok().and_then(|s| s.issue_tracker)
}

/// Persist the issue tracker configuration.
pub fn save_issue_tracker_config(config: crate::issue_tracker::jira::JiraConfig) -> AppResult<()> {
    update_settings(|s| s.issue_tracker = Some(config))
}

/// Persist (or, with `None`, drop) the Epiku connection. Its token is kept
/// apart, in the Keychain.
pub fn save_epiku_config(config: Option<crate::issue_tracker::epiku::EpikuConfig>) -> AppResult<()> {
    update_settings(|s| s.epiku = config)
}

/// Persist git credentials for a host. Goes through [`update_settings`], so it
/// is a read-modify-write under the settings write lock and can't clobber a
/// concurrent writer's fields.
pub fn save_git_credentials(host: &str, username: &str, token: &str) -> AppResult<()> {
    update_settings(|s| {
        s.git_credentials.insert(
            host.to_string(),
            GitCredentialEntry {
                username: username.to_string(),
                token: token.to_string(),
            },
        );
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_anthropic_key_migrates_to_provider_keys() {
        let json = r#"{"anthropicApiKey":"sk-ant-test"}"#;
        let mut settings: AppSettings = serde_json::from_str(json).unwrap();

        if let Some(k) = settings.legacy_anthropic_api_key.take() {
            if !k.is_empty() && !settings.provider_keys.contains_key("anthropic") {
                settings.provider_keys.insert("anthropic".into(), k);
            }
        }

        assert_eq!(
            settings.provider_keys.get("anthropic").map(String::as_str),
            Some("sk-ant-test")
        );
    }

    #[test]
    fn legacy_openai_key_migrates_to_provider_keys() {
        let json = r#"{"openaiApiKey":"sk-oai-test"}"#;
        let mut settings: AppSettings = serde_json::from_str(json).unwrap();

        if let Some(k) = settings.legacy_openai_api_key.take() {
            if !k.is_empty() && !settings.provider_keys.contains_key("openai") {
                settings.provider_keys.insert("openai".into(), k);
            }
        }

        assert_eq!(
            settings.provider_keys.get("openai").map(String::as_str),
            Some("sk-oai-test")
        );
    }

    #[test]
    fn new_provider_keys_field_round_trips() {
        let json = r#"{"providerKeys":{"anthropic":"sk-ant-new","deepseek":"ds-key"},"providerBaseUrls":{"ollama":"http://localhost:11434"}}"#;
        let settings: AppSettings = serde_json::from_str(json).unwrap();

        assert_eq!(
            settings.provider_keys.get("anthropic").map(String::as_str),
            Some("sk-ant-new")
        );
        assert_eq!(
            settings.provider_keys.get("deepseek").map(String::as_str),
            Some("ds-key")
        );
        assert_eq!(
            settings.provider_base_urls.get("ollama").map(String::as_str),
            Some("http://localhost:11434")
        );
    }

    #[test]
    fn subagent_max_turns_round_trips_and_defaults_to_none() {
        let settings: AppSettings = serde_json::from_str("{}").unwrap();
        assert_eq!(settings.subagent_max_turns, None);
        let settings: AppSettings = serde_json::from_str(r#"{"subagentMaxTurns":40}"#).unwrap();
        assert_eq!(settings.subagent_max_turns, Some(40));
        let json = serde_json::to_string(&settings).unwrap();
        assert!(json.contains(r#""subagentMaxTurns":40"#), "{json}");
    }

    #[test]
    fn claude_hooks_enabled_round_trips_and_defaults_to_none() {
        let settings: AppSettings = serde_json::from_str("{}").unwrap();
        assert_eq!(settings.claude_hooks_enabled, None);
        let settings: AppSettings = serde_json::from_str(r#"{"claudeHooksEnabled":true}"#).unwrap();
        assert_eq!(settings.claude_hooks_enabled, Some(true));
        let json = serde_json::to_string(&settings).unwrap();
        assert!(json.contains(r#""claudeHooksEnabled":true"#), "{json}");
    }

    #[test]
    fn the_menu_bar_octo_is_on_unless_saved_off() {
        let settings: AppSettings = serde_json::from_str("{}").unwrap();
        assert_eq!(settings.menu_bar_enabled, None);
        assert!(crate::menu_bar::enabled(&settings), "on for every older settings.json");
        let settings: AppSettings = serde_json::from_str(r#"{"menuBarEnabled":false}"#).unwrap();
        assert!(!crate::menu_bar::enabled(&settings));
        let json = serde_json::to_string(&settings).unwrap();
        assert!(json.contains(r#""menuBarEnabled":false"#), "{json}");
    }

    #[test]
    fn quiet_claude_code_round_trips_and_defaults_to_off() {
        let settings: AppSettings = serde_json::from_str("{}").unwrap();
        assert!(!settings.quiet_claude_code);
        let settings: AppSettings = serde_json::from_str(r#"{"quietClaudeCode":true}"#).unwrap();
        assert!(settings.quiet_claude_code);
        let json = serde_json::to_string(&settings).unwrap();
        assert!(json.contains(r#""quietClaudeCode":true"#), "{json}");
    }

    #[test]
    fn quiet_claude_code_reads_the_file_fresh_and_fails_to_off() {
        // The detached worker reads the same file per stage, so this is what
        // a toggle flipped mid-crew reaches.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        test_settings_path::set(Some(path.clone()));
        assert!(!quiet_claude_code(), "missing file ⇒ off");
        std::fs::write(&path, r#"{"quietClaudeCode":true}"#).unwrap();
        assert!(quiet_claude_code());
        std::fs::write(&path, r#"{"quietClaudeCode":false}"#).unwrap();
        assert!(!quiet_claude_code());
        std::fs::write(&path, "{ not json").unwrap();
        assert!(!quiet_claude_code(), "unparseable ⇒ off");
        test_settings_path::set(None);
    }

    #[test]
    fn run_cost_telemetry_defaults_off_and_only_its_writer_changes_it() {
        let settings: AppSettings = serde_json::from_str("{}").unwrap();
        assert!(!settings.run_cost_telemetry, "off for every older file");
        assert!(!run_cost_telemetry(), "a test without its own settings file reads off");

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        test_settings_path::set(Some(path.clone()));
        assert!(!run_cost_telemetry(), "missing file ⇒ off");
        set_run_cost_telemetry(true).unwrap();
        assert!(run_cost_telemetry());
        assert!(std::fs::read_to_string(&path).unwrap().contains(r#""runCostTelemetry": true"#));

        // A whole-file save from a pane (stale, or crafted) can't flip it.
        save_settings_from_ui(AppSettings::default()).unwrap();
        assert!(run_cost_telemetry());
        set_run_cost_telemetry(false).unwrap();
        save_settings_from_ui(AppSettings { run_cost_telemetry: true, ..Default::default() }).unwrap();
        assert!(!run_cost_telemetry());

        std::fs::write(&path, "{ not json").unwrap();
        assert!(!run_cost_telemetry(), "unparseable ⇒ off");
        test_settings_path::set(None);
    }

    #[test]
    fn notify_elsewhere_defaults_off_and_only_its_writer_changes_it() {
        let settings: AppSettings = serde_json::from_str("{}").unwrap();
        assert!(!settings.notify_elsewhere_enabled, "off for every older file");
        assert_eq!(settings.notify_elsewhere_url, None);
        let json = serde_json::to_string(&settings).unwrap();
        assert!(!json.contains("notifyElsewhereUrl"), "no URL key until one is saved: {json}");

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        test_settings_path::set(Some(path.clone()));
        set_notify_elsewhere(true, Some("https://ntfy.sh/t".into())).unwrap();
        let on_disk = load_settings().unwrap();
        assert!(on_disk.notify_elsewhere_enabled);
        assert_eq!(on_disk.notify_elsewhere_url.as_deref(), Some("https://ntfy.sh/t"));
        assert!(std::fs::read_to_string(&path).unwrap().contains(r#""notifyElsewhereEnabled": true"#));

        // A whole-file save from a pane (stale, or crafted) can't flip it or
        // slip in an unvalidated URL.
        let stale = AppSettings { notify_elsewhere_url: Some("http://example.com/x".into()), ..Default::default() };
        save_settings_from_ui(stale).unwrap();
        let after = load_settings().unwrap();
        assert!(after.notify_elsewhere_enabled);
        assert_eq!(after.notify_elsewhere_url.as_deref(), Some("https://ntfy.sh/t"));

        set_notify_elsewhere(false, None).unwrap();
        let off = load_settings().unwrap();
        assert!(!off.notify_elsewhere_enabled);
        assert_eq!(off.notify_elsewhere_url, None);
        test_settings_path::set(None);
    }

    #[test]
    fn the_epiku_connection_is_kept_without_a_token_and_only_its_writer_changes_it() {
        use crate::issue_tracker::epiku::EpikuConfig;
        let settings: AppSettings = serde_json::from_str("{}").unwrap();
        assert_eq!(settings.epiku, None);
        assert!(!serde_json::to_string(&settings).unwrap().contains("epiku"), "no key until one is saved");

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        test_settings_path::set(Some(path.clone()));
        let cfg = EpikuConfig { base_url: "https://epiku.example.com".into(), project: "sample-project".into() };
        save_epiku_config(Some(cfg.clone())).unwrap();
        let file = std::fs::read_to_string(&path).unwrap();
        assert!(file.contains(r#""epiku": {"#) && !file.to_lowercase().contains("token"), "{file}");

        // A whole-file save from a pane (stale, or crafted) can't drop or change it.
        save_settings_from_ui(AppSettings::default()).unwrap();
        assert_eq!(load_settings().unwrap().epiku, Some(cfg));
        save_epiku_config(None).unwrap();
        assert_eq!(load_settings().unwrap().epiku, None);
        test_settings_path::set(None);
    }

    #[test]
    fn a_file_from_before_the_chosen_connection_loads_and_only_its_writer_changes_it() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        test_settings_path::set(Some(path.clone()));

        // A file written before the field existed: everything else reads as
        // it did, and no connection is chosen.
        std::fs::write(&path, file_with_update_channel(serde_json::json!("beta"))).unwrap();
        let old = load_settings().unwrap();
        assert_other_keys_intact(&old);
        assert_eq!(old.preferred_connection, None);
        assert_eq!(preferred_connection(), None);
        assert!(!serde_json::to_string(&old).unwrap().contains("preferredConnection"), "no key until one is chosen");

        let chosen = PreferredConnection { id: "ollama".into(), model: Some("llama3.3".into()) };
        set_preferred_connection(Some(chosen.clone())).unwrap();
        assert_eq!(preferred_connection(), Some(chosen.clone()));
        assert_other_keys_intact(&load_settings().unwrap());
        let written: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(written["preferredConnection"], serde_json::json!({"id": "ollama", "model": "llama3.3"}));

        // A whole-file save from a pane (stale, or crafted) can't drop or change it.
        let mut stale = old.clone();
        stale.preferred_connection = Some(PreferredConnection { id: "codex".into(), model: None });
        save_settings_from_ui(stale).unwrap();
        assert_eq!(preferred_connection(), Some(chosen.clone()));
        save_settings_from_ui(AppSettings::default()).unwrap();
        assert_eq!(preferred_connection(), Some(chosen));

        set_preferred_connection(None).unwrap();
        assert_eq!(preferred_connection(), None);
        assert!(!std::fs::read_to_string(&path).unwrap().contains("preferredConnection"));
        test_settings_path::set(None);
    }

    #[test]
    fn a_chosen_connection_this_build_cant_read_is_none_and_the_file_still_loads() {
        let base: serde_json::Value = serde_json::from_str(&file_with_update_channel(serde_json::json!("beta"))).unwrap();
        for junk in [
            serde_json::json!(null),
            serde_json::json!("claude-code"),
            serde_json::json!(7),
            serde_json::json!({"model": "no id"}),
            serde_json::json!([]),
        ] {
            let mut v = base.clone();
            v["preferredConnection"] = junk.clone();
            let s: AppSettings = serde_json::from_value(v).unwrap_or_else(|e| panic!("{junk}: {e}"));
            assert_eq!(s.preferred_connection, None, "{junk}");
            assert_other_keys_intact(&s);
        }
        // An id from a newer build still reads; `connection` decides it means nothing.
        let mut v = base;
        v["preferredConnection"] = serde_json::json!({"id": "from-a-newer-build", "extra": true});
        let s: AppSettings = serde_json::from_value(v).unwrap();
        assert_eq!(s.preferred_connection, Some(PreferredConnection { id: "from-a-newer-build".into(), model: None }));
    }

    #[test]
    fn a_provider_key_merges_into_the_file_without_touching_the_rest() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        test_settings_path::set(Some(path.clone()));
        std::fs::write(&path, file_with_update_channel(serde_json::json!("beta"))).unwrap();

        set_provider_key("openai", "  sk-openai-new  ").unwrap();
        let s = load_settings().unwrap();
        assert_eq!(s.provider_keys.get("openai").map(String::as_str), Some("sk-openai-new"), "trimmed");
        assert_other_keys_intact(&s);
        assert!(set_provider_key("openai", "   ").is_err(), "an empty key is refused");
        assert_eq!(get_provider_key("openai").as_deref(), Some("sk-openai-new"));

        // A file that doesn't parse is never overwritten.
        std::fs::write(&path, "{not json").unwrap();
        assert!(set_provider_key("openai", "sk-other").is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{not json");
        test_settings_path::set(None);
    }

    /// A settings file with every kind of key, and `updateChannel` set to
    /// `channel` (any JSON value).
    fn file_with_update_channel(channel: serde_json::Value) -> String {
        serde_json::json!({
            "providerKeys": {"anthropic": "sk-ant-keep"},
            "providerBaseUrls": {"ollama": "http://localhost:11434"},
            "gitCredentials": {"github.com": {"username": "u", "token": "t"}},
            "issueTracker": {
                "baseUrl": "https://example.invalid",
                "email": "dev@example.invalid",
                "apiToken": "jira-keep"
            },
            "editorCommand": "code",
            "quietClaudeCode": true,
            "secretGuardEnabled": false,
            "updateChannel": channel,
            "skippedUpdateVersion": "9.9.9"
        })
        .to_string()
    }

    fn assert_other_keys_intact(s: &AppSettings) {
        assert_eq!(s.provider_keys.get("anthropic").map(String::as_str), Some("sk-ant-keep"));
        assert_eq!(
            s.provider_base_urls.get("ollama").map(String::as_str),
            Some("http://localhost:11434")
        );
        assert_eq!(s.git_credentials.get("github.com").map(|c| c.token.as_str()), Some("t"));
        assert_eq!(s.issue_tracker.as_ref().map(|j| j.api_token.as_str()), Some("jira-keep"));
        assert_eq!(s.editor_command.as_deref(), Some("code"));
        assert!(s.quiet_claude_code);
        assert_eq!(s.secret_guard_enabled, Some(false));
        assert_eq!(s.skipped_update_version.as_deref(), Some("9.9.9"));
    }

    #[test]
    fn a_known_update_channel_still_reads_as_written() {
        let s: AppSettings =
            serde_json::from_str(&file_with_update_channel(serde_json::json!("beta"))).unwrap();
        assert_eq!(s.update_channel, crate::updater::UpdateChannel::Beta);
        let s: AppSettings = serde_json::from_str("{}").unwrap();
        assert_eq!(s.update_channel, crate::updater::UpdateChannel::Stable);
    }

    #[test]
    fn an_unknown_update_channel_reads_as_the_default_and_the_file_can_be_saved() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        test_settings_path::set(Some(path.clone()));

        // A variant from a newer build, and values of the wrong shape.
        for unknown in [
            serde_json::json!("nightly"),
            serde_json::json!(7),
            serde_json::json!(null),
            serde_json::json!({"name": "beta"}),
        ] {
            std::fs::write(&path, file_with_update_channel(unknown.clone())).unwrap();

            // The read side keeps every other key instead of showing defaults.
            let loaded = load_settings().unwrap();
            assert_eq!(
                loaded.update_channel,
                crate::updater::UpdateChannel::Stable,
                "{unknown} falls back to the default"
            );
            assert_other_keys_intact(&loaded);
            assert_eq!(update_channel(), crate::updater::UpdateChannel::Stable);
            assert!(unreadable_settings_path().is_none(), "the file counts as readable");

            // Every kind of writer goes through, and nothing else is lost.
            update_settings(|s| s.editor_command = Some("code".into())).unwrap();
            save_settings_from_ui(loaded.clone()).unwrap();
            let on_disk: AppSettings =
                serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
            assert_other_keys_intact(&on_disk);
            assert_eq!(on_disk.update_channel, crate::updater::UpdateChannel::Stable);

            // The channel itself can be chosen again.
            set_update_channel(crate::updater::UpdateChannel::Beta).unwrap();
            assert_eq!(update_channel(), crate::updater::UpdateChannel::Beta);
            assert_other_keys_intact(&load_settings().unwrap());
        }
        test_settings_path::set(None);
    }

    #[test]
    fn malformed_json_inside_an_enum_field_still_fails_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        test_settings_path::set(Some(path.clone()));

        // Broken syntax inside the lenient field's own value, with and
        // without keys after it.
        for corrupt in [
            r#"{"providerKeys":{"anthropic":"sk-ant-keep"},"updateChannel":[1,}"#,
            r#"{"providerKeys":{"anthropic":"sk-ant-keep"},"updateChannel":{"name":},"editorCommand":"code"}"#,
            r#"{"providerKeys":{"anthropic":"sk-ant-keep"},"updateChannel":bet"#,
        ] {
            assert!(
                serde_json::from_str::<AppSettings>(corrupt).is_err(),
                "not read leniently: {corrupt}"
            );
            std::fs::write(&path, corrupt).unwrap();
            assert_eq!(
                unreadable_settings_path(),
                Some(path.to_string_lossy().into_owned()),
                "reported as unparseable"
            );
            // Every writer refuses, and the bytes stay as they were.
            assert!(update_settings(|s| s.editor_command = Some("x".into())).is_err());
            assert!(save_settings_from_ui(AppSettings::default()).is_err());
            assert!(set_update_channel(crate::updater::UpdateChannel::Beta).is_err());
            assert_eq!(std::fs::read_to_string(&path).unwrap(), corrupt);
        }
        test_settings_path::set(None);
    }

    #[test]
    fn a_file_that_still_fails_to_parse_is_named_and_the_save_says_so() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        test_settings_path::set(Some(path.clone()));

        assert!(unreadable_settings_path().is_none(), "a missing file is not a problem");
        std::fs::write(&path, r#"{"providerKeys":{"anthropic":"sk-ant-keep"}}"#).unwrap();
        assert!(unreadable_settings_path().is_none(), "nor is a readable one");

        for corrupt in ["{ not json", r#"{"quietClaudeCode":"yes"}"#] {
            std::fs::write(&path, corrupt).unwrap();
            assert_eq!(
                unreadable_settings_path(),
                Some(path.to_string_lossy().into_owned())
            );
            let err = update_settings(|s| s.editor_command = Some("x".into()))
                .unwrap_err()
                .to_string();
            assert!(
                err.contains(
                    "Your change wasn't saved: settings.json couldn't be read, so it was left unchanged."
                ),
                "{err}"
            );
            assert_eq!(std::fs::read_to_string(&path).unwrap(), corrupt, "left as it was");
        }
        test_settings_path::set(None);
    }

    #[test]
    fn talk_max_iterations_round_trips_and_defaults_to_none() {
        let settings: AppSettings = serde_json::from_str("{}").unwrap();
        assert_eq!(settings.talk_max_iterations, None);

        let settings: AppSettings =
            serde_json::from_str(r#"{"talkMaxIterations":60}"#).unwrap();
        assert_eq!(settings.talk_max_iterations, Some(60));
        let json = serde_json::to_string(&settings).unwrap();
        assert!(json.contains(r#""talkMaxIterations":60"#), "{json}");
    }

    #[test]
    fn talk_engine_defaults_to_legacy_and_reads_v2() {
        let read = |json: &str| serde_json::from_str::<AppSettings>(json).unwrap().talk_engine;
        assert_eq!(read("{}"), TalkEngine::Legacy);
        assert_eq!(read(r#"{"talkEngine":"v2"}"#), TalkEngine::V2);
        assert_eq!(read(r#"{"talkEngine":"v3"}"#), TalkEngine::Legacy, "unknown reads as the default");
        let v2: AppSettings = serde_json::from_str(r#"{"talkEngine":"v2"}"#).unwrap();
        assert!(serde_json::to_string(&v2).unwrap().contains(r#""talkEngine":"v2""#));
        assert!(!serde_json::to_string(&AppSettings::default()).unwrap().contains("talkEngine"));
    }

    #[test]
    fn model_tiers_round_trip_and_default_empty() {
        let settings: AppSettings = serde_json::from_str("{}").unwrap();
        assert!(settings.model_tiers.is_empty());
        let settings: AppSettings =
            serde_json::from_str(r#"{"modelTiers":{"fast":"gpt-4o-mini","strong":"claude-opus-5"}}"#).unwrap();
        assert_eq!(settings.model_tiers.get("fast").map(String::as_str), Some("gpt-4o-mini"));
        let json = serde_json::to_string(&settings).unwrap();
        assert!(json.contains(r#""modelTiers":{"#), "{json}");
    }

    #[test]
    fn legacy_key_does_not_overwrite_new_key() {
        // If both old and new fields are present, the new providerKeys value wins.
        let json = r#"{"anthropicApiKey":"sk-ant-old","providerKeys":{"anthropic":"sk-ant-new"}}"#;
        let mut settings: AppSettings = serde_json::from_str(json).unwrap();

        if let Some(k) = settings.legacy_anthropic_api_key.take() {
            if !k.is_empty() && !settings.provider_keys.contains_key("anthropic") {
                settings.provider_keys.insert("anthropic".into(), k);
            }
        }

        assert_eq!(
            settings.provider_keys.get("anthropic").map(String::as_str),
            Some("sk-ant-new")
        );
    }
}
