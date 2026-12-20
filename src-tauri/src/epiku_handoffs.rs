//! Hand-offs through Epiku (#1698).
//!
//! An assistant that isn't on this Mac can't reach Octopush, which opens no
//! port. It can hand a mission to Epiku instead, addressed to one person
//! (`hand_off_story`, `POST /api/handoffs`), and the person's Octopush picks
//! it up: for each project whose tracker is Epiku **and** whose "Receive
//! hand-offs from Epiku" switch is on ([`routes`]), a background reader
//! ([`spawn_reader`]) asks Epiku for the hand-offs addressed to the token's
//! person, every [`READ_EVERY`] while the app runs, backing off after errors
//! ([`delay_after`], up to [`BACKOFF_MAX`]) and at once when the window gets
//! focus ([`poke`]). The request carries the token and the project id,
//! nothing else, to the saved base URL only (`EpikuClient::list_handoffs`).
//!
//! Once a hand-off is kept to wait, Octopush tells Epiku it was picked up
//! (#1784, [`tell_epiku`]): one `POST /api/handoffs/{id}/received` with the
//! same token and project id and `{"client":"Octopush"}` as its whole body
//! (`EpikuClient::mark_handoff_received`), to the same base URL, behind the
//! same switch. It is owed from the moment the hand-off is stored
//! (`epiku_handoffs.ack = 'due'`) and sent once: an unreachable Epiku, a
//! 5xx or a 429 is tried again with the reader's backoff ([`delay_after`]);
//! any other answer settles it. A round sends at most [`ACKS_PER_ROUND`]
//! per source, so other sources' reads go on between rounds. A token that
//! can only read (Epiku's own 403, `sin_permiso_escritura`) is not the
//! user's problem: hand-offs keep arriving, that token isn't used for a
//! pick-up again in this launch (`READ_ONLY`), and the project's Issue
//! tracking says so in one line ([`ReadStatus::ack_read_only`]) until a new
//! token is saved ([`token_saved`]). A 401 settles every owed pick-up at
//! once. A hand-off kept out, and every one kept before #1784, owes
//! nothing. Nothing else is ever written to Epiku: not that a hand-off was
//! opened or dismissed.
//!
//! Each hand-off is checked and kept once ([`ingest`]): keyed by the base
//! URL, the Epiku project and its id, so the same one never lands twice,
//! whatever became of it. Its brief goes through the same rules as a local
//! hand-off's ([`crate::handoff::clean_brief`]): one that Talk would run as a
//! shell command, that holds a hidden character or that is over the cap is
//! kept out, its key kept so it isn't read again, and the project's Issue
//! tracking says so in a quiet line ([`status_for`]). Arrival creates nothing
//! in git: the hand-off waits in Mission Control ([`waiting`]) and the
//! watcher announces it (`handoff::Nudge`). Opening it ([`open`]) creates the
//! workspace the way `create_workspace` with a brief does, and the brief
//! waits in Talk, unsent. Nothing here sends, starts or approves anything.
//!
//! What a hand-off can't do: choose a branch, a crew, a model, a posture,
//! tools or a path. Its title names the workspace and derives the branch,
//! its intent (`build` or `fix`) pairs the mission, and its story, when it
//! names one, is linked.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant};

use chrono::Utc;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::issue_tracker::epiku::{self, EpikuClient, EpikuConfig, Received, RemoteHandoff};
use crate::mcp::secrets::SecretStore;

/// How often the reader asks each Epiku project while the app runs.
pub const READ_EVERY: Duration = Duration::from_secs(60);
/// The longest wait after failed reads: the delay doubles from
/// [`READ_EVERY`] after each one, up to this.
pub const BACKOFF_MAX: Duration = Duration::from_secs(300);
/// Window focus reads at once, but a source is read at most once in this
/// long that way, so focus going back and forth is no retry storm.
pub const FOCUS_GAP: Duration = Duration::from_secs(15);
/// The most hand-offs one read takes in (Epiku's own cap per person and
/// project is 50).
pub const MAX_PER_READ: usize = 50;
/// The most hand-offs from one Epiku project that wait on this Mac at once;
/// past it, new ones stay in Epiku until some are opened or dismissed.
pub const MAX_WAITING: usize = 100;
/// The longest title kept, in characters (Epiku's own limit is 200).
pub const TITLE_MAX_CHARS: usize = 200;
/// The longest client or agent label kept, in characters (Epiku's is 80).
pub const LABEL_MAX_CHARS: usize = 80;
/// The longest story id linked.
pub const STORY_MAX_CHARS: usize = 64;
/// The longest hand-off id kept.
pub const ID_MAX_CHARS: usize = 64;

/// Which hand-off: the connection's base URL, the Epiku project, its id.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
#[serde(rename_all = "camelCase")]
pub struct HandoffKey {
    pub base_url: String,
    pub epiku_project: String,
    pub handoff_id: String,
}

impl HandoffKey {
    /// `epiku:<base url>|<project>|<id>`: its key among the hand-offs
    /// (`Handoffs::keys`), as the frontend makes it (`src/lib/handoffs.ts`).
    pub fn notification_key(&self) -> String {
        format!("epiku:{}|{}|{}", self.base_url, self.epiku_project, self.handoff_id)
    }

    /// The Epiku project it came from, in key form ([`key_base_url`]), so a
    /// key kept before the host's casing changed still finds its route.
    fn source(&self) -> Source {
        Source { base_url: key_base_url(&self.base_url), project: self.epiku_project.clone() }
    }
}

/// A base URL as hand-off keys hold it: its scheme and host lower-cased,
/// the rest (port, path) as it is. Requests and the Keychain keep the URL
/// as saved; only the de-dup key folds the casing, so re-saving the URL
/// with another host casing doesn't land every hand-off again
/// (`Db::canonicalize_epiku_handoff_keys` folds keys kept before).
pub fn key_base_url(base_url: &str) -> String {
    match base_url.split_once("://") {
        Some((scheme, rest)) => {
            let (host, path) = rest.find('/').map_or((rest, ""), |i| rest.split_at(i));
            format!("{}://{}{}", scheme.to_ascii_lowercase(), host.to_ascii_lowercase(), path)
        }
        None => base_url.to_string(),
    }
}

/// One Epiku project the reader asks: the connection's base URL (normalized)
/// and the project id.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Source {
    pub base_url: String,
    pub project: String,
}

impl Source {
    /// The same project with its base URL in key form ([`key_base_url`]).
    fn keyed(&self) -> Source {
        Source { base_url: key_base_url(&self.base_url), project: self.project.clone() }
    }
}

/// A project as the reader routes by: its tracker choice, Epiku project and
/// switch (`Db::list_project_trackers`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProjectTracker {
    pub id: String,
    pub name: String,
    pub path: String,
    /// `jira`, `epiku`, `none`, or `None` for the default.
    pub choice: Option<String>,
    /// The Epiku project it reads; `None` = the one in Settings.
    pub epiku_project: Option<String>,
    /// "Receive hand-offs from Epiku".
    pub receive_handoffs: bool,
}

/// A project a hand-off can be opened in.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HandoffProject {
    pub project_id: String,
    pub project_name: String,
    pub project_path: String,
}

/// What the reader needs from settings.json: the Epiku connection (when it
/// is complete) and whether Jira is configured (the default tracker).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ReaderSettings {
    pub epiku: Option<EpikuConfig>,
    pub jira_configured: bool,
}

impl ReaderSettings {
    /// No connection: nothing is routed. Tests' default.
    pub fn none() -> Self {
        Self::default()
    }

    /// From settings.json; an unreadable file routes nothing.
    pub fn load() -> Self {
        match crate::settings::load_settings() {
            Ok(s) => {
                let (jira, epiku) = crate::issue_tracker::configured(&s);
                Self { epiku: s.epiku.filter(|_| epiku), jira_configured: jira }
            }
            Err(_) => Self::default(),
        }
    }
}

/// The Epiku project a project receives hand-offs from, or `None`: only
/// when its tracker resolves to Epiku **and** its switch is on.
pub fn route_of(project: &ProjectTracker, settings: &ReaderSettings) -> Option<Source> {
    use crate::issue_tracker::{resolve_tracker, TrackerKind};
    if !project.receive_handoffs {
        return None;
    }
    let cfg = settings.epiku.as_ref()?;
    if resolve_tracker(project.choice.as_deref(), settings.jira_configured, true) != Some(TrackerKind::Epiku) {
        return None;
    }
    let base_url = epiku::normalized_base_url(&cfg.base_url).ok()?;
    let id = project.epiku_project.as_deref().unwrap_or(cfg.project.as_str()).trim();
    epiku::valid_project_id(id).then(|| Source { base_url, project: id.to_string() })
}

/// Every Epiku project the reader asks, with the projects that receive from
/// it (two projects may read the same one: a hand-off then asks which).
pub fn routes(projects: &[ProjectTracker], settings: &ReaderSettings) -> BTreeMap<Source, Vec<HandoffProject>> {
    let mut out: BTreeMap<Source, Vec<HandoffProject>> = BTreeMap::new();
    for p in projects {
        if let Some(source) = route_of(p, settings) {
            out.entry(source).or_default().push(HandoffProject {
                project_id: p.id.clone(),
                project_name: p.name.clone(),
                project_path: p.path.clone(),
            });
        }
    }
    out
}

/// [`routes`] keyed by [`Source::keyed`], to match stored hand-off keys.
fn keyed_routes(projects: &[ProjectTracker], settings: &ReaderSettings) -> BTreeMap<Source, Vec<HandoffProject>> {
    routes(projects, settings).into_iter().map(|(s, ps)| (s.keyed(), ps)).collect()
}

/// Why a hand-off was kept out. Its code is what the store keeps.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// Talk would run the brief as a shell command (`handoff::runs_as_shell`).
    Shell,
    /// A control, bidirectional or invisible character in the title or brief.
    Hidden,
    /// The brief is over `handoff::BRIEF_MAX_BYTES`.
    TooLong,
    /// No title or no brief.
    Blank,
}

impl Refusal {
    pub fn code(self) -> &'static str {
        match self {
            Refusal::Shell => "shell",
            Refusal::Hidden => "hidden",
            Refusal::TooLong => "too_long",
            Refusal::Blank => "blank",
        }
    }

    pub fn from_code(code: &str) -> Option<Self> {
        [Refusal::Shell, Refusal::Hidden, Refusal::TooLong, Refusal::Blank].into_iter().find(|r| r.code() == code)
    }

    /// Why, as the end of a sentence ("1 hand-off kept out: …").
    pub fn sentence(self) -> &'static str {
        match self {
            Refusal::Shell => "its brief would run as a shell command in Talk",
            Refusal::Hidden => "its text holds control or hidden characters",
            Refusal::TooLong => "its brief is over 32 KB",
            Refusal::Blank => "it has no title or no brief",
        }
    }
}

/// A brief as it is kept, or why not: [`crate::handoff::clean_brief`]'s
/// rules, the very ones a local hand-off's brief meets.
pub fn check_brief(raw: &str) -> Result<String, Refusal> {
    match crate::handoff::clean_brief(raw) {
        Ok(Some(brief)) => Ok(brief),
        Ok(None) => Err(Refusal::Blank),
        // The same order `clean_brief` checks in: size, hidden, shell.
        Err(_) => {
            let text = raw.replace("\r\n", "\n");
            let text = text.trim();
            Err(if text.len() > crate::handoff::BRIEF_MAX_BYTES {
                Refusal::TooLong
            } else if crate::crew::first_hidden(text).is_some() {
                Refusal::Hidden
            } else {
                Refusal::Shell
            })
        }
    }
}

/// `text` on one line (line breaks and tabs become spaces), trimmed, cut at
/// `max` characters with an ellipsis; `None` when blank, `Err` when it holds
/// a hidden character.
fn one_line(text: &str, max: usize) -> Result<Option<String>, Refusal> {
    let line: String = text.chars().map(|c| if matches!(c, '\n' | '\r' | '\t') { ' ' } else { c }).collect();
    let line = line.trim();
    if line.is_empty() {
        return Ok(None);
    }
    if crate::crew::first_hidden(line).is_some() {
        return Err(Refusal::Hidden);
    }
    if line.chars().count() <= max {
        return Ok(Some(line.to_string()));
    }
    let mut cut: String = line.chars().take(max).collect();
    cut.truncate(cut.trim_end().len());
    cut.push('…');
    Ok(Some(cut))
}

/// The title as kept: one line, at most [`TITLE_MAX_CHARS`].
pub fn check_title(raw: &str) -> Result<String, Refusal> {
    one_line(raw, TITLE_MAX_CHARS)?.ok_or(Refusal::Blank)
}

/// A client or agent label as kept, or `None` (absent, blank, or not plain
/// text: a label is a nicety, so a bad one is dropped, not the hand-off).
pub fn check_label(raw: Option<&str>) -> Option<String> {
    one_line(raw?, LABEL_MAX_CHARS).ok().flatten()
}

/// A story id to link, or `None`: 1 to [`STORY_MAX_CHARS`] characters, no
/// whitespace, nothing hidden.
pub fn check_story(raw: Option<&str>) -> Option<String> {
    let s = raw?.trim();
    let ok = (1..=STORY_MAX_CHARS).contains(&s.chars().count())
        && !s.chars().any(char::is_whitespace)
        && crate::crew::first_hidden(s).is_none();
    ok.then(|| s.to_string())
}

/// A hand-off id this store keys by: 1 to [`ID_MAX_CHARS`] ASCII letters,
/// digits, `-`, `_` or `.`.
pub fn valid_handoff_id(id: &str) -> bool {
    (1..=ID_MAX_CHARS).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

/// A hand-off to keep (`Db::insert_epiku_handoff`): checked and cleaned, or
/// refused (`refused` set, no text kept).
#[derive(Clone, Debug, PartialEq)]
pub struct NewHandoff {
    pub key: HandoffKey,
    pub title: Option<String>,
    pub brief: Option<String>,
    /// `build` or `fix`.
    pub intent: String,
    pub story: Option<String>,
    pub client: Option<String>,
    pub agent: Option<String>,
    /// Epiku's stamp, as sent.
    pub created_at: Option<String>,
    /// When this Mac read it.
    pub received_at: String,
    /// [`Refusal::code`] when kept out.
    pub refused: Option<String>,
}

/// A hand-off as the store keeps it.
#[derive(Clone, Debug, PartialEq)]
pub struct StoredHandoff {
    pub key: HandoffKey,
    /// `waiting`, `opened`, `dismissed` or `refused`.
    pub state: String,
    pub title: String,
    pub brief: String,
    pub intent: String,
    pub story: Option<String>,
    pub client: Option<String>,
    pub agent: Option<String>,
    pub received_at: String,
}

/// A hand-off from Epiku waiting in Mission Control.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WaitingHandoff {
    #[serde(flatten)]
    pub key: HandoffKey,
    pub title: String,
    /// The brief's first line (`handoff::preview`).
    pub preview: String,
    pub intent: String,
    pub story: Option<String>,
    /// The client it named, else the agent; self-reported, never verified.
    pub by: Option<String>,
    pub received_at: String,
    /// Where it can be opened: the projects that receive from its Epiku
    /// project now. Two or more, and the card asks which.
    pub projects: Vec<HandoffProject>,
}

/// What one read kept.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Ingested {
    /// The hand-offs that now wait, in Epiku's order.
    pub added: Vec<HandoffKey>,
    /// How many new ones were kept out ([`Refusal`]).
    pub refused: usize,
}

/// Keep what one read of `source` answered: each queued hand-off for
/// Octopush that this Mac has never kept, checked and cleaned, or kept out
/// with its key only. At most [`MAX_PER_READ`] are looked at, and no more
/// than [`MAX_WAITING`] wait at once. Anything the store already holds,
/// in any state (waiting, opened, dismissed, refused), is left as it is:
/// the store keeps each key once (`Db::insert_epiku_handoff`). Each one
/// kept to wait owes Epiku its pick-up ([`ACK_DUE`], sent by
/// [`tell_epiku`]); one kept out owes nothing.
pub fn ingest(db: &Db, source: &Source, items: &[RemoteHandoff], received_at: &str) -> AppResult<Ingested> {
    let mut out = Ingested::default();
    let keyed = source.keyed();
    let mut waiting = db.count_waiting_epiku_handoffs(&keyed.base_url, &keyed.project)?;
    for h in items.iter().take(MAX_PER_READ) {
        let Some(id) = h.id.as_deref().map(str::trim).filter(|id| valid_handoff_id(id)) else {
            continue;
        };
        // Only a queued one, for Octopush (a later target is someone else's).
        if h.state.as_deref() != Some("queued") || h.target.as_deref().unwrap_or("octopush") != "octopush" {
            continue;
        }
        let key = HandoffKey {
            base_url: keyed.base_url.clone(),
            epiku_project: keyed.project.clone(),
            handoff_id: id.to_string(),
        };
        let checked = check_title(h.title.as_deref().unwrap_or(""))
            .and_then(|title| check_brief(h.brief.as_deref().unwrap_or("")).map(|brief| (title, brief)));
        let base = NewHandoff {
            key: key.clone(),
            title: None,
            brief: None,
            intent: if h.intent.as_deref() == Some("fix") { "fix" } else { "build" }.to_string(),
            story: None,
            client: None,
            agent: None,
            created_at: h.created_at.clone().filter(|c| c.len() <= 64),
            received_at: received_at.to_string(),
            refused: None,
        };
        let new = match checked {
            Ok((title, brief)) => {
                if waiting >= MAX_WAITING {
                    continue;
                }
                NewHandoff {
                    title: Some(title),
                    brief: Some(brief),
                    story: check_story(h.story.as_deref()),
                    client: check_label(h.client.as_deref()),
                    agent: check_label(h.agent.as_deref()),
                    ..base
                }
            }
            Err(refusal) => NewHandoff { refused: Some(refusal.code().to_string()), ..base },
        };
        if !db.insert_epiku_handoff(&new)? {
            continue;
        }
        if new.refused.is_some() {
            out.refused += 1;
        } else {
            waiting += 1;
            out.added.push(key);
        }
    }
    Ok(out)
}

/// The hand-offs from Epiku that wait to be opened and that a project
/// receives now, oldest arrival first. One whose Epiku project no project
/// receives any more (its switch turned off) stays stored, out of sight.
pub fn waiting(db: &Db, settings: &ReaderSettings) -> AppResult<Vec<WaitingHandoff>> {
    let routes = keyed_routes(&db.list_project_trackers()?, settings);
    if routes.is_empty() {
        return Ok(Vec::new());
    }
    Ok(db
        .list_waiting_epiku_handoffs()?
        .into_iter()
        .filter_map(|h| {
            let projects = routes.get(&h.key.source())?.clone();
            Some(WaitingHandoff {
                preview: crate::handoff::preview(&h.brief),
                by: h.client.or(h.agent),
                title: h.title,
                intent: h.intent,
                story: h.story,
                received_at: h.received_at,
                key: h.key,
                projects,
            })
        })
        .collect())
}

/// How long to wait after `errors` failed reads in a row: [`READ_EVERY`],
/// doubled after each failure, at most [`BACKOFF_MAX`].
pub fn delay_after(errors: u32) -> Duration {
    let factor = 1u64 << errors.min(16);
    Duration::from_secs(READ_EVERY.as_secs().saturating_mul(factor)).min(BACKOFF_MAX)
}

#[derive(Clone, Copy, Debug)]
struct Slot {
    errors: u32,
    next: Instant,
    last: Option<Instant>,
}

/// When each source is read next.
#[derive(Default, Debug)]
pub struct Schedule {
    slots: HashMap<Source, Slot>,
}

impl Schedule {
    /// The sources to read now: a new one at once; one that is due; and, on
    /// window focus, any not read in the last [`FOCUS_GAP`]. Sources no
    /// longer routed are forgotten.
    pub fn due(&mut self, sources: &[Source], now: Instant, focus: bool) -> Vec<Source> {
        self.slots.retain(|s, _| sources.contains(s));
        sources
            .iter()
            .filter(|s| match self.slots.get(*s) {
                None => true,
                Some(slot) => {
                    now >= slot.next || (focus && slot.last.is_none_or(|last| now.duration_since(last) >= FOCUS_GAP))
                }
            })
            .cloned()
            .collect()
    }

    /// A read of `source` ended: the next one waits [`delay_after`] the
    /// failures in a row (none after a good read).
    pub fn record(&mut self, source: &Source, ok: bool, now: Instant) {
        let slot = self.slots.entry(source.clone()).or_insert(Slot { errors: 0, next: now, last: None });
        slot.errors = if ok { 0 } else { slot.errors.saturating_add(1) };
        slot.last = Some(now);
        slot.next = now + delay_after(slot.errors);
    }

    /// Forget `source`: it is due at once the next time it is listed.
    pub fn forget(&mut self, source: &Source) {
        self.slots.remove(source);
    }

    /// `source` has more to do with no failure: due again from `now`, so the
    /// loop's next pass ([`Self::wait`], at least a second away) takes it.
    pub fn soon(&mut self, source: &Source, now: Instant) {
        self.slots.insert(source.clone(), Slot { errors: 0, next: now, last: Some(now) });
    }

    /// How long until `source` is read again, after a failed read; `None`
    /// while its reads succeed.
    pub fn retry_in(&self, source: &Source, now: Instant) -> Option<Duration> {
        self.slots
            .get(source)
            .filter(|s| s.errors > 0)
            .map(|s| s.next.saturating_duration_since(now))
    }

    /// How long until the next source is due (at least a second, at most
    /// [`READ_EVERY`], which is also how often new routes are noticed).
    pub fn wait(&self, now: Instant) -> Duration {
        self.slots
            .values()
            .map(|s| s.next.saturating_duration_since(now))
            .min()
            .unwrap_or(READ_EVERY)
            .clamp(Duration::from_secs(1), READ_EVERY)
    }
}

/// The last read of one source, for the quiet status line.
#[derive(Clone, Debug, Default)]
struct SourceStatus {
    read_at: Option<String>,
    error: Option<String>,
    retry_at: Option<String>,
}

static STATUS: LazyLock<Mutex<HashMap<Source, SourceStatus>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

/// An error in the words the user reads (no `other:` prefix).
fn plain(e: &AppError) -> String {
    match e {
        AppError::Other(s) => s.clone(),
        e => e.to_string(),
    }
}

fn set_status(source: &Source, result: Result<(), String>, retry_in: Option<Duration>) {
    let mut all = STATUS.lock();
    let status = all.entry(source.clone()).or_default();
    match result {
        Ok(()) => {
            status.read_at = Some(Utc::now().to_rfc3339());
            status.error = None;
            status.retry_at = None;
        }
        Err(e) => {
            status.error = Some(e);
            status.retry_at = retry_in
                .and_then(|d| chrono::Duration::from_std(d).ok())
                .map(|d| (Utc::now() + d).to_rfc3339());
        }
    }
}

/// What a project's Issue tracking says about its hand-offs (#1698): quiet,
/// a line, never a modal.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ReadStatus {
    /// Its tracker is Epiku and its switch is on.
    pub receiving: bool,
    /// When the last read answered.
    pub read_at: Option<String>,
    /// Why the last read failed; `None` after a good one.
    pub error: Option<String>,
    /// When the reader tries again after that failure.
    pub retry_at: Option<String>,
    /// How many hand-offs from its Epiku project were kept out.
    pub refused: usize,
    /// Why the latest one was ([`Refusal::sentence`]).
    pub refused_why: Option<String>,
    /// The latest pick-up told to Epiku was refused because the token can
    /// only read (#1784): Epiku isn't told when one is picked up.
    pub ack_read_only: bool,
}

/// The status line of `project_id`'s hand-offs.
pub fn status_for(db: &Db, settings: &ReaderSettings, project_id: &str) -> AppResult<ReadStatus> {
    let projects = db.list_project_trackers()?;
    let Some(source) = projects.iter().find(|p| p.id == project_id).and_then(|p| route_of(p, settings)) else {
        return Ok(ReadStatus::default());
    };
    let keyed = source.keyed();
    let (refused, last) = db.epiku_refusals(&keyed.base_url, &keyed.project)?;
    let read = STATUS.lock().get(&source).cloned().unwrap_or_default();
    let ack_read_only = db.last_epiku_ack(&keyed.base_url, &keyed.project)?.as_deref() == Some(ACK_READ_ONLY);
    Ok(ReadStatus {
        receiving: true,
        read_at: read.read_at,
        error: read.error,
        retry_at: read.retry_at,
        refused,
        refused_why: last.as_deref().and_then(Refusal::from_code).map(|r| r.sentence().to_string()),
        ack_read_only,
    })
}

/// Read `source` once with the token kept for its base URL in `store`, and
/// keep what it answered ([`ingest`]).
pub async fn read_into(
    db: &Arc<Mutex<Db>>,
    store: &dyn SecretStore,
    source: &Source,
) -> AppResult<Ingested> {
    let cfg = EpikuConfig { base_url: source.base_url.clone(), project: source.project.clone() };
    let client: EpikuClient = epiku::client_from(&cfg, store)?;
    let items = client.list_handoffs().await?;
    let received_at = Utc::now().to_rfc3339();
    let db = Arc::clone(db);
    let source = source.clone();
    tokio::task::spawn_blocking(move || ingest(&db.lock(), &source, &items, &received_at))
        .await
        .map_err(|e| AppError::Other(format!("hand-off read stopped: {e}")))?
}

/// A pick-up owed to Epiku (`epiku_handoffs.ack`, #1784).
pub const ACK_DUE: &str = "due";
/// Epiku marked it received.
pub const ACK_SENT: &str = "sent";
/// Not sent, or refused, because the token can only read.
pub const ACK_READ_ONLY: &str = "read_only";

/// A new token was saved for the Epiku at `base_url`: the project's Issue
/// tracking stops saying the token can only read ([`ReadStatus::ack_read_only`])
/// until a pick-up under the new one says so again.
pub fn token_saved(db: &Db, base_url: &str) -> AppResult<()> {
    db.retire_epiku_read_only_acks(&key_base_url(base_url))?;
    Ok(())
}

/// What `epiku_handoffs.ack` keeps for an answer: [`ACK_SENT`],
/// [`ACK_READ_ONLY`] or `http_<status>` for another final answer; `None`
/// for one to try again (the pick-up stays [`ACK_DUE`]).
pub fn ack_code(answer: &Received) -> Option<String> {
    match answer {
        Received::Marked => Some(ACK_SENT.into()),
        Received::ReadOnly => Some(ACK_READ_ONLY.into()),
        Received::Final(status) => Some(format!("http_{status}")),
        Received::Retry(_) => None,
    }
}

/// The Epiku projects (key form) whose token was found to only read in this
/// launch, with that token's fingerprint (`EpikuClient::token_fingerprint`):
/// their pick-ups are settled as [`ACK_READ_ONLY`] without a request while
/// the same token is kept. Another token, or the next launch, asks again
/// (Epiku may have given the person write access since).
static READ_ONLY: LazyLock<Mutex<HashMap<Source, u64>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

/// The most pick-ups one round sends for one source: the round runs in the
/// reader's loop, so a long queue of owed ones is told over several rounds
/// and other sources' reads go on between them.
pub const ACKS_PER_ROUND: usize = 10;

/// What one round of pick-ups did ([`acknowledge`]).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Acked {
    /// How many Epiku marked received.
    pub sent: usize,
    /// How many were settled, `sent` included.
    pub settled: usize,
    /// Why the round stopped, to try again later (the rest stay owed).
    pub retry: Option<String>,
    /// The round stopped at [`ACKS_PER_ROUND`] with more still owed.
    pub more: bool,
}

/// Run `f` on the store off the async runtime.
async fn on_db<T: Send + 'static>(db: &Arc<Mutex<Db>>, f: impl FnOnce(&Db) -> AppResult<T> + Send + 'static) -> AppResult<T> {
    let db = Arc::clone(db);
    tokio::task::spawn_blocking(move || f(&db.lock()))
        .await
        .map_err(|e| AppError::Other(format!("hand-off store stopped: {e}")))?
}

/// Tell Epiku about each pick-up `source` is owed, oldest first, with the
/// token kept for its base URL in `store`: one request per hand-off
/// (`EpikuClient::mark_handoff_received`), its answer settled on the row so
/// it is never sent again. At most [`ACKS_PER_ROUND`] are sent (`more` says
/// some are left). The round stops at the first answer worth another try
/// (the rest stay owed); at Epiku's 403, which settles every owed one as
/// [`ACK_READ_ONLY`] and keeps that token from asking again in this launch;
/// and at a 401, which settles every owed one as `http_401`: a rejected
/// token would be rejected for each of them.
pub async fn acknowledge(db: &Arc<Mutex<Db>>, store: &dyn SecretStore, source: &Source) -> AppResult<Acked> {
    let keyed = source.keyed();
    let k = keyed.clone();
    let due = on_db(db, move |d| d.due_epiku_acks(&k.base_url, &k.project)).await?;
    let mut out = Acked::default();
    if due.is_empty() {
        return Ok(out);
    }
    let cfg = EpikuConfig { base_url: source.base_url.clone(), project: source.project.clone() };
    let client = epiku::client_from(&cfg, store)?;
    let token = client.token_fingerprint();
    let settle_all = |keyed: Source, code: String| {
        let at = Utc::now().to_rfc3339();
        on_db(db, move |d| d.settle_due_epiku_acks(&keyed.base_url, &keyed.project, &code, &at))
    };
    if READ_ONLY.lock().get(&keyed) == Some(&token) {
        out.settled = settle_all(keyed, ACK_READ_ONLY.into()).await?;
        return Ok(out);
    }
    out.more = due.len() > ACKS_PER_ROUND;
    for id in due.into_iter().take(ACKS_PER_ROUND) {
        let answer = client.mark_handoff_received(&id).await;
        match answer {
            Received::Retry(why) => {
                out.retry = Some(why);
                out.more = false;
                break;
            }
            Received::ReadOnly | Received::Final(401) => {
                if answer == Received::ReadOnly {
                    READ_ONLY.lock().insert(keyed.clone(), token);
                }
                let code = ack_code(&answer).unwrap_or_default();
                out.settled += settle_all(keyed.clone(), code).await?;
                out.more = false;
                break;
            }
            answer => {
                if answer == Received::Marked {
                    READ_ONLY.lock().remove(&keyed);
                    out.sent += 1;
                }
                let code = ack_code(&answer).unwrap_or_default();
                let key = HandoffKey { base_url: keyed.base_url.clone(), epiku_project: keyed.project.clone(), handoff_id: id };
                let at = Utc::now().to_rfc3339();
                if on_db(db, move |d| d.settle_epiku_ack(&key, &code, &at)).await? {
                    out.settled += 1;
                }
            }
        }
    }
    Ok(out)
}

/// One round of telling Epiku what was picked up, for the routed `sources`
/// (each project whose switch is on: nothing is sent for any other) that
/// are owed a pick-up, each when its own backoff allows (`acks`, the
/// reader's [`Schedule`] and [`delay_after`]): an owed source is tried at
/// once; a round that has to try again waits twice as long each time, up
/// to [`BACKOFF_MAX`]; a round that settled everything is forgotten, so the
/// next hand-off is told at once; a round cut at [`ACKS_PER_ROUND`] goes on
/// in the reader's next pass ([`Schedule::soon`]). Returns the sources tried.
pub async fn tell_epiku(
    db: &Arc<Mutex<Db>>,
    store: &dyn SecretStore,
    acks: &mut Schedule,
    sources: &[Source],
    now: Instant,
) -> AppResult<Vec<Source>> {
    let owed: HashSet<Source> = on_db(db, |d| d.epiku_sources_owed_acks())
        .await?
        .into_iter()
        .map(|(base_url, project)| Source { base_url, project })
        .collect();
    let owed: Vec<Source> = sources.iter().filter(|s| owed.contains(&s.keyed())).cloned().collect();
    let tried = acks.due(&owed, now, false);
    for source in &tried {
        match acknowledge(db, store, source).await {
            Ok(Acked { retry: None, more: true, .. }) => acks.soon(source, now),
            Ok(Acked { retry: None, .. }) => acks.forget(source),
            Ok(Acked { retry: Some(why), .. }) => {
                tracing::debug!(error = %why, "epiku hand-offs: pick-up not told yet");
                acks.record(source, false, now);
            }
            Err(e) => {
                tracing::debug!(error = %e, "epiku hand-offs: pick-up not told");
                acks.record(source, false, now);
            }
        }
    }
    Ok(tried)
}

/// What Open made: the workspace whose Talk holds the brief, unsent.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OpenedHandoff {
    pub workspace_id: String,
    pub project_id: String,
    pub project_path: String,
    /// The brief's stamp on the workspace.
    pub handoff_at: String,
}

/// Hand-offs being opened now: a double click opens one workspace.
static OPENING: LazyLock<Mutex<HashSet<HandoffKey>>> = LazyLock::new(|| Mutex::new(HashSet::new()));

struct Opening(HandoffKey);

impl Drop for Opening {
    fn drop(&mut self) {
        OPENING.lock().remove(&self.0);
    }
}

/// Open a waiting hand-off in `project_id`, one of the projects that
/// receive from its Epiku project: the workspace is created the way
/// `create_workspace` with a brief does (`handoff::create_briefed_workspace`):
/// its branch from the title, its mission from the intent, the story linked
/// when it names one, and the brief stored on the workspace, unsent, for
/// Talk. The hand-off is then `opened` and its brief leaves the Epiku
/// record. Nothing is sent, started or approved, and nothing is written to
/// Epiku. Returns what was opened and the workspace (for its hooks).
pub fn open(
    db: &Mutex<Db>,
    settings: &ReaderSettings,
    key: &HandoffKey,
    project_id: &str,
) -> AppResult<(OpenedHandoff, crate::db::WorkspaceRow)> {
    if !OPENING.lock().insert(key.clone()) {
        return Err(AppError::Other("This hand-off is being opened already.".into()));
    }
    let _opening = Opening(key.clone());
    let stored = db
        .lock()
        .get_epiku_handoff(key)?
        .filter(|h| h.state == "waiting")
        .ok_or_else(|| AppError::Other("This hand-off isn't waiting any more.".into()))?;
    let projects = db.lock().list_project_trackers()?;
    let project = keyed_routes(&projects, settings)
        .remove(&key.source())
        .and_then(|ps| ps.into_iter().find(|p| p.project_id == project_id))
        .ok_or_else(|| {
            AppError::Other(
                "That project doesn't receive this hand-off. Open it in a project that reads its Epiku project with hand-offs on."
                    .into(),
            )
        })?;
    let project_path = crate::commands::expand_tilde(&project.project_path);
    let (ws, handoff_at) = crate::handoff::create_briefed_workspace(
        db,
        &crate::handoff::BriefedWorkspace {
            project_id: &project.project_id,
            project_path: &project_path,
            task: &stored.title,
            intent: &stored.intent,
            brief: &stored.brief,
            linked_issue_key: stored.story.as_deref(),
        },
    )?;
    db.lock().mark_epiku_handoff_opened(key, &ws.id, &handoff_at)?;
    Ok((
        OpenedHandoff {
            workspace_id: ws.id.clone(),
            project_id: project.project_id,
            project_path,
            handoff_at,
        },
        ws,
    ))
}

static WAKE: LazyLock<tokio::sync::Notify> = LazyLock::new(tokio::sync::Notify::new);
static FOCUSED: AtomicBool = AtomicBool::new(false);

/// Wake the reader: the window got focus (`focus`), or a project's switch
/// or tracker changed.
pub fn poke(focus: bool) {
    if focus {
        FOCUSED.store(true, Ordering::SeqCst);
    }
    WAKE.notify_one();
}

/// Read hand-offs from Epiku while the app runs (see the module docs). A
/// hand-off kept nudges the watcher, which lists and announces it; then
/// Epiku is told what was picked up ([`tell_epiku`]).
pub fn spawn_reader(db: Arc<Mutex<Db>>, nudge: crate::handoff::Nudge) {
    tauri::async_runtime::spawn(async move {
        let mut schedule = Schedule::default();
        let mut acks = Schedule::default();
        loop {
            let focus = FOCUSED.swap(false, Ordering::SeqCst);
            let d = Arc::clone(&db);
            let routed = tauri::async_runtime::spawn_blocking(move || {
                let settings = ReaderSettings::load();
                d.lock().list_project_trackers().map(|p| routes(&p, &settings))
            })
            .await;
            let sources: Vec<Source> = match routed {
                Ok(Ok(r)) => r.into_keys().collect(),
                _ => Vec::new(),
            };
            for source in schedule.due(&sources, Instant::now(), focus) {
                let store = epiku::token_store();
                let result = read_into(&db, &*store, &source).await;
                let now = Instant::now();
                schedule.record(&source, result.is_ok(), now);
                match result {
                    Ok(kept) => {
                        if !kept.added.is_empty() {
                            nudge.nudge();
                        }
                        set_status(&source, Ok(()), None);
                    }
                    Err(e) => {
                        // Quiet: a line in the project's Issue tracking, no
                        // modal, and the next read waits longer.
                        tracing::debug!(error = %e, "epiku hand-offs: read failed");
                        set_status(&source, Err(plain(&e)), schedule.retry_in(&source, now));
                    }
                }
            }
            // Right after storing: tell Epiku what was picked up (#1784).
            let store = epiku::token_store();
            if let Err(e) = tell_epiku(&db, &*store, &mut acks, &sources, Instant::now()).await {
                tracing::debug!(error = %e, "epiku hand-offs: pick-ups not read");
            }
            let now = Instant::now();
            let wait = schedule.wait(now).min(acks.wait(now));
            tokio::select! {
                _ = tokio::time::sleep(wait) => {}
                _ = WAKE.notified() => {}
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::issue_tracker::epiku::tests::{
        serve, serve_with_bodies, HANDOFF_NOT_FOUND, HANDOFF_NOT_QUEUED, RECEIVED, SIN_PERMISO_ESCRITURA,
    };
    use crate::mcp::secrets::MemoryStore;

    const HANDOFFS: &str = include_str!("../tests/fixtures/epiku/handoffs.json");
    const BASE: &str = "https://epiku.example.com";
    const FIRST: &str = "ho-0123456789abcdef0123456789abcdef";
    const SECOND: &str = "ho-fedcba9876543210fedcba9876543210";

    fn settings() -> ReaderSettings {
        ReaderSettings {
            epiku: Some(EpikuConfig { base_url: format!("{BASE}/"), project: "sample-project".into() }),
            jira_configured: true,
        }
    }

    fn source() -> Source {
        Source { base_url: BASE.into(), project: "sample-project".into() }
    }

    fn key(id: &str) -> HandoffKey {
        HandoffKey { base_url: BASE.into(), epiku_project: "sample-project".into(), handoff_id: id.into() }
    }

    /// The recorded fixture, as the adapter reads it.
    fn recorded() -> Vec<RemoteHandoff> {
        let v: serde_json::Value = serde_json::from_str(HANDOFFS).unwrap();
        v["handoffs"]
            .as_array()
            .unwrap()
            .iter()
            .map(|h| {
                let t = |k: &str| h[k].as_str().map(str::to_string);
                RemoteHandoff {
                    id: t("id"),
                    target: t("target"),
                    story: t("story"),
                    title: t("title"),
                    brief: t("brief"),
                    intent: t("intent"),
                    state: t("state"),
                    client: t("client"),
                    agent: t("agent"),
                    created_at: t("created_at"),
                    expires_at: t("expires_at"),
                }
            })
            .collect()
    }

    fn remote(id: &str, title: &str, brief: &str) -> RemoteHandoff {
        RemoteHandoff {
            id: Some(id.into()),
            target: Some("octopush".into()),
            title: Some(title.into()),
            brief: Some(brief.into()),
            intent: Some("build".into()),
            state: Some("queued".into()),
            ..Default::default()
        }
    }

    /// A store with one project that reads Epiku with hand-offs on (`p1`).
    fn db_receiving() -> (tempfile::NamedTempFile, Db) {
        let tmp = tempfile::NamedTempFile::new().unwrap();
        let db = Db::open(tmp.path()).unwrap();
        db.insert_project("p1", "sample-app", "/tmp/sample-app").unwrap();
        db.update_project_issue_tracker("p1", Some("epiku"), None).unwrap();
        db.set_project_epiku_handoffs("p1", true).unwrap();
        (tmp, db)
    }

    fn waiting_ids(db: &Db) -> Vec<String> {
        waiting(db, &settings()).unwrap().into_iter().map(|w| w.key.handoff_id).collect()
    }

    fn project(id: &str, choice: Option<&str>, epiku_project: Option<&str>, on: bool) -> ProjectTracker {
        ProjectTracker {
            id: id.into(),
            name: format!("name-{id}"),
            path: format!("/tmp/{id}"),
            choice: choice.map(str::to_string),
            epiku_project: epiku_project.map(str::to_string),
            receive_handoffs: on,
        }
    }

    /// The release before #1698 had neither the switch nor the table:
    /// opening such a database adds them, every project reads as off, and
    /// nothing waits.
    #[test]
    fn an_old_database_gains_the_switch_and_the_table_and_receives_nothing() {
        let tmp = tempfile::NamedTempFile::new().unwrap();
        {
            let db = Db::open(tmp.path()).unwrap();
            db.insert_project("p1", "sample-app", "/tmp/sample-app").unwrap();
            db.update_project_issue_tracker("p1", Some("epiku"), Some("sample-project")).unwrap();
            db.conn_ref()
                .execute_batch(
                    "DROP INDEX idx_epiku_handoffs_waiting;
                     DROP INDEX idx_epiku_handoffs_opened;
                     DROP TABLE epiku_handoffs;
                     ALTER TABLE projects DROP COLUMN epiku_handoffs;",
                )
                .unwrap();
        }
        let db = Db::open(tmp.path()).unwrap();
        let notnull: i64 = db
            .conn_ref()
            .query_row("SELECT \"notnull\" FROM pragma_table_info('projects') WHERE name = 'epiku_handoffs'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(notnull, 0, "the switch is nullable: an old row reads as off");
        assert!(!db.project_epiku_handoffs("p1").unwrap());
        assert_eq!(db.project_issue_tracker("p1").unwrap(), (Some("epiku".into()), Some("sample-project".into())));
        let trackers = db.list_project_trackers().unwrap();
        assert_eq!(trackers, vec![project_named("p1", "sample-app", Some("epiku"), Some("sample-project"), false)]);
        assert!(routes(&trackers, &settings()).is_empty());
        assert!(db.list_waiting_epiku_handoffs().unwrap().is_empty());
        assert_eq!(db.list_handoffs().unwrap().epiku, vec![]);
        // Opening it again changes nothing; the table takes hand-offs.
        drop(db);
        let db = Db::open(tmp.path()).unwrap();
        db.set_project_epiku_handoffs("p1", true).unwrap();
        let src = Source { base_url: BASE.into(), project: "sample-project".into() };
        assert_eq!(ingest(&db, &src, &recorded(), "2026-12-15T10:00:00Z").unwrap().added.len(), 2);
    }

    fn project_named(id: &str, name: &str, choice: Option<&str>, epiku_project: Option<&str>, on: bool) -> ProjectTracker {
        ProjectTracker { name: name.into(), path: "/tmp/sample-app".into(), ..project(id, choice, epiku_project, on) }
    }

    /// Only a project whose tracker is Epiku and whose switch is on is read
    /// (switch gating). Two projects on one Epiku project are one source.
    #[test]
    fn only_a_project_that_reads_epiku_with_the_switch_on_is_read() {
        let s = settings();
        assert_eq!(route_of(&project("a", Some("epiku"), None, true), &s), Some(source()));
        assert_eq!(route_of(&project("a", Some("epiku"), None, false), &s), None, "the switch is off");
        assert_eq!(route_of(&project("a", Some("jira"), None, true), &s), None, "Jira is its tracker");
        assert_eq!(route_of(&project("a", None, None, true), &s), None, "the default tracker is Jira");
        assert_eq!(route_of(&project("a", Some("none"), None, true), &s), None);
        assert_eq!(route_of(&project("a", Some("epiku"), None, true), &ReaderSettings::none()), None, "no connection");
        assert_eq!(
            route_of(&project("a", Some("epiku"), Some("other-project"), true), &s),
            Some(Source { base_url: BASE.into(), project: "other-project".into() })
        );
        let insecure = ReaderSettings {
            epiku: Some(EpikuConfig { base_url: "http://epiku.example.com".into(), project: "sample-project".into() }),
            jira_configured: false,
        };
        assert_eq!(route_of(&project("a", Some("epiku"), None, true), &insecure), None, "never over plain http");

        let all = routes(
            &[
                project("a", Some("epiku"), None, true),
                project("b", Some("epiku"), Some("sample-project"), true),
                project("c", Some("epiku"), None, false),
                project("d", Some("jira"), None, true),
            ],
            &s,
        );
        assert_eq!(all.len(), 1);
        let ids: Vec<&str> = all[&source()].iter().map(|p| p.project_id.as_str()).collect();
        assert_eq!(ids, ["a", "b"]);
    }

    /// A hand-off id lands once, ever: read again, it is ignored, and so it
    /// is after it was dismissed, opened or kept out.
    #[test]
    fn a_handoff_id_lands_once_ever() {
        let (_tmp, db) = db_receiving();
        let src = source();
        let first = ingest(&db, &src, &recorded(), "2026-12-15T10:00:00Z").unwrap();
        assert_eq!(first.added, vec![key(FIRST), key(SECOND)]);
        assert_eq!(waiting_ids(&db), [FIRST, SECOND]);
        // The next read answers the same list: nothing new.
        assert_eq!(ingest(&db, &src, &recorded(), "2026-12-15T10:01:00Z").unwrap(), Ingested::default());
        assert_eq!(waiting_ids(&db), [FIRST, SECOND]);

        // Dismissed, it is removed from this Mac: its text is gone, its key stays,
        // and Epiku listing it again brings nothing back.
        assert!(db.dismiss_epiku_handoff(&key(FIRST)).unwrap());
        assert!(!db.dismiss_epiku_handoff(&key(FIRST)).unwrap());
        let gone = db.get_epiku_handoff(&key(FIRST)).unwrap().unwrap();
        assert_eq!((gone.state.as_str(), gone.title.as_str(), gone.brief.as_str()), ("dismissed", "", ""));
        assert_eq!((gone.client, gone.agent, gone.story), (None, None, None));
        assert_eq!(ingest(&db, &src, &recorded(), "2026-12-15T10:02:00Z").unwrap(), Ingested::default());
        assert_eq!(waiting_ids(&db), [SECOND]);

        // A replay of the same id with other text is the same hand-off.
        let replay = remote(SECOND, "Another title", "Another brief");
        assert_eq!(ingest(&db, &src, &[replay], "2026-12-15T10:03:00Z").unwrap(), Ingested::default());
        assert_eq!(db.get_epiku_handoff(&key(SECOND)).unwrap().unwrap().title, "Add a sample settings page");

        // The same id from another Epiku project, or another connection, is
        // another hand-off.
        let other = Source { base_url: BASE.into(), project: "other-project".into() };
        assert_eq!(ingest(&db, &other, &recorded(), "2026-12-15T10:04:00Z").unwrap().added.len(), 2);
    }

    /// Dismiss removes the text from the database file itself (#1710): the
    /// write runs under `secure_delete` and the WAL is checkpointed, so the
    /// cleared bytes are left neither in free space nor in the WAL.
    #[test]
    fn dismissing_leaves_no_bytes_of_the_text_in_the_database_files() {
        let (tmp, db) = db_receiving();
        let marker = "zq-dismissed-marker-7f3a";
        let h = remote(FIRST, &format!("Title {marker}"), &format!("Brief {marker}"));
        ingest(&db, &source(), &[h], "2026-12-15T10:00:00Z").unwrap();
        let files = |tmp: &tempfile::NamedTempFile| -> Vec<u8> {
            let mut bytes = std::fs::read(tmp.path()).unwrap_or_default();
            bytes.extend(std::fs::read(format!("{}-wal", tmp.path().display())).unwrap_or_default());
            bytes
        };
        let has = |bytes: &[u8]| bytes.windows(marker.len()).any(|w| w == marker.as_bytes());
        assert!(has(&files(&tmp)), "the waiting hand-off's text is stored");
        assert!(db.dismiss_epiku_handoff(&key(FIRST)).unwrap());
        assert!(!has(&files(&tmp)), "no byte of the dismissed text is left");
        let mode: i64 = db.conn_ref().query_row("PRAGMA secure_delete", [], |r| r.get(0)).unwrap();
        assert_eq!(mode, 0, "secure_delete is only on for that write");
    }

    /// Dismiss's checkpoint never waits on another process's reader (the run
    /// worker, the MCP server): it gives up at once, under the app-wide lock,
    /// and the busy timeout is back afterwards.
    #[test]
    fn dismissing_does_not_wait_for_another_reader() {
        let (tmp, db) = db_receiving();
        ingest(&db, &source(), &recorded(), "2026-12-15T10:00:00Z").unwrap();
        let reader = rusqlite::Connection::open(tmp.path()).unwrap();
        reader.execute_batch("BEGIN").unwrap();
        let _: i64 = reader.query_row("SELECT count(*) FROM epiku_handoffs", [], |r| r.get(0)).unwrap();
        let before: i64 = db.conn_ref().query_row("PRAGMA busy_timeout", [], |r| r.get(0)).unwrap();
        let started = std::time::Instant::now();
        assert!(db.dismiss_epiku_handoff(&key(FIRST)).unwrap());
        assert!(started.elapsed() < std::time::Duration::from_secs(2), "took {:?}", started.elapsed());
        let after: i64 = db.conn_ref().query_row("PRAGMA busy_timeout", [], |r| r.get(0)).unwrap();
        assert_eq!(after, before, "the busy timeout is put back");
        reader.execute_batch("COMMIT").unwrap();
    }

    /// Hand-offs kept in the same read wait in Epiku's `created_at` order,
    /// not by their random ids; one without a stamp comes after (#1710).
    #[test]
    fn one_reads_handoffs_wait_in_epikus_order() {
        let (_tmp, db) = db_receiving();
        let at = |id: &str, created: Option<&str>| RemoteHandoff {
            created_at: created.map(str::to_string),
            ..remote(id, "A title", "A brief")
        };
        let ids = ["ho-c", "ho-a", "ho-b"].map(|s| format!("{s}{}", "0".repeat(32)));
        let read = [
            at(&ids[1], None),
            at(&ids[2], Some("2026-12-15T09:58:00Z")),
            at(&ids[0], Some("2026-12-15T09:59:00Z")),
        ];
        ingest(&db, &source(), &read, "2026-12-15T10:00:00Z").unwrap();
        assert_eq!(waiting_ids(&db), [ids[2].clone(), ids[0].clone(), ids[1].clone()]);
        // A later read still comes after, whatever its stamp.
        let late = format!("ho-0{}", "0".repeat(32));
        ingest(&db, &source(), &[at(&late, Some("2026-12-15T08:00:00Z"))], "2026-12-15T10:01:00Z").unwrap();
        assert_eq!(waiting_ids(&db).last(), Some(&late));
    }

    /// The host's casing is not part of a hand-off's key (#1710): re-saving
    /// the URL with another casing lands nothing again, and the waiting one
    /// still shows and opens where it did.
    #[test]
    fn the_hosts_casing_does_not_land_a_handoff_again() {
        assert_eq!(key_base_url("HTTPS://Epiku.Example.COM/Path/X"), "https://epiku.example.com/Path/X");
        assert_eq!(key_base_url("http://LocalHost:3000"), "http://localhost:3000");
        let (_tmp, db) = db_receiving();
        let shouty = ReaderSettings {
            epiku: Some(EpikuConfig { base_url: "https://Epiku.Example.com".into(), project: "sample-project".into() }),
            jira_configured: true,
        };
        let src = route_of(&project("p1", Some("epiku"), None, true), &shouty).unwrap();
        assert_eq!(src.base_url, "https://Epiku.Example.com", "requests and the Keychain keep the URL as saved");
        assert_eq!(ingest(&db, &src, &recorded(), "2026-12-15T10:00:00Z").unwrap().added, vec![key(FIRST), key(SECOND)]);
        assert_eq!(ingest(&db, &source(), &recorded(), "2026-12-15T10:01:00Z").unwrap(), Ingested::default());
        assert_eq!(waiting_ids(&db), [FIRST, SECOND]);
        let shown: Vec<String> = waiting(&db, &shouty).unwrap().into_iter().map(|w| w.key.handoff_id).collect();
        assert_eq!(shown, [FIRST, SECOND]);
    }

    /// Keys kept before #1710 under another host casing are folded when the
    /// store opens: the hand-off is still known, a twin that landed under
    /// both casings is kept once, and an opened one keeps its record.
    #[test]
    fn keys_kept_under_another_casing_are_folded_on_open() {
        let (tmp, db) = db_receiving();
        let old = Source { base_url: "https://EPIKU.example.com".into(), project: "sample-project".into() };
        // As the release before kept them: the URL as saved, in the key.
        let keep = |db: &Db, base: &str, id: &str, state: &str| {
            db.conn_ref()
                .execute(
                    "INSERT INTO epiku_handoffs (base_url, epiku_project, handoff_id, state, title, brief, received_at)
                     VALUES (?1, 'sample-project', ?2, ?3, 't', 'b', '2026-12-15T10:00:00Z')",
                    rusqlite::params![base, id, state],
                )
                .unwrap();
        };
        keep(&db, &old.base_url, FIRST, "waiting");
        keep(&db, &old.base_url, SECOND, "waiting");
        keep(&db, BASE, SECOND, "waiting");
        keep(&db, &old.base_url, "ho-opened", "opened");
        keep(&db, BASE, "ho-opened", "dismissed");
        // Opened (or dismissed) under the old casing, then landed again once
        // the URL was re-saved: the person's answer stands.
        keep(&db, &old.base_url, "ho-relanded", "opened");
        keep(&db, BASE, "ho-relanded", "waiting");
        keep(&db, &old.base_url, "ho-relanded-2", "dismissed");
        keep(&db, BASE, "ho-relanded-2", "refused");
        drop(db);
        let db = Db::open(tmp.path()).unwrap();
        assert_eq!(waiting_ids(&db), [FIRST, SECOND], "each kept once, under the folded key");
        assert_eq!(db.get_epiku_handoff(&key(FIRST)).unwrap().unwrap().state, "waiting");
        let opened = HandoffKey { base_url: old.base_url.clone(), ..key("ho-opened") };
        assert_eq!(db.get_epiku_handoff(&opened).unwrap().unwrap().state, "opened", "an opened one stays");
        assert_eq!(db.get_epiku_handoff(&key("ho-relanded")).unwrap().unwrap().state, "opened", "not waiting again");
        assert_eq!(db.get_epiku_handoff(&key("ho-relanded-2")).unwrap().unwrap().state, "dismissed");
        let relanded = HandoffKey { base_url: old.base_url.clone(), ..key("ho-relanded") };
        assert!(db.get_epiku_handoff(&relanded).unwrap().is_none(), "kept once, under the folded key");
        assert_eq!(ingest(&db, &old, &recorded(), "2026-12-15T10:05:00Z").unwrap(), Ingested::default());
        assert_eq!(ingest(&db, &source(), &recorded(), "2026-12-15T10:05:00Z").unwrap(), Ingested::default());
    }

    /// The brief meets `clean_brief`'s rules: one that Talk would run as a
    /// shell command is kept out, with its key only, and said in a quiet
    /// line; so is one with a hidden character, or over the cap.
    #[test]
    fn a_shell_like_brief_is_kept_out_with_its_key_only() {
        let (_tmp, db) = db_receiving();
        let src = source();
        let items = [
            remote("ho-shell", "Clean the build", "$ rm -rf build"),
            remote("ho-run", "Deploy", "  /run make deploy"),
            remote("ho-hidden", "Sample", "abc\u{202E}fed"),
            remote("ho-big", "Sample", &"x".repeat(crate::handoff::BRIEF_MAX_BYTES + 1)),
            remote("ho-blank", "   ", "A brief"),
            remote("ho-ok", "Sample", "\\$ 5 is the price; $PATH is fine too"),
        ];
        let kept = ingest(&db, &src, &items, "2026-12-15T10:00:00Z").unwrap();
        assert_eq!(kept.added, vec![key("ho-ok")]);
        assert_eq!(kept.refused, 5);
        assert_eq!(waiting_ids(&db), ["ho-ok"]);
        for (id, code) in [("ho-shell", "shell"), ("ho-run", "shell"), ("ho-hidden", "hidden"), ("ho-big", "too_long"), ("ho-blank", "blank")] {
            let row = db.get_epiku_handoff(&key(id)).unwrap().unwrap();
            assert_eq!((row.state.as_str(), row.title.as_str(), row.brief.as_str()), ("refused", "", ""), "{id}");
            let stored: Option<String> = db
                .conn_ref()
                .query_row("SELECT refused FROM epiku_handoffs WHERE handoff_id = ?1", [id], |r| r.get(0))
                .unwrap();
            assert_eq!(stored.as_deref(), Some(code), "{id}");
        }
        // Read again: kept out once, never re-checked or counted twice.
        assert_eq!(ingest(&db, &src, &items, "2026-12-15T10:01:00Z").unwrap(), Ingested::default());
        assert_eq!(db.epiku_refusals(BASE, "sample-project").unwrap().0, 5);

        let status = status_for(&db, &settings(), "p1").unwrap();
        assert!(status.receiving);
        assert_eq!(status.refused, 5);
        assert!(status.refused_why.is_some());
        assert_eq!(check_brief("$ rm -rf build"), Err(Refusal::Shell));
        assert_eq!(Refusal::Shell.sentence(), "its brief would run as a shell command in Talk");
    }

    #[test]
    fn titles_labels_and_stories_are_cleaned_and_capped() {
        assert_eq!(check_title("  Fix the\nheader\tlayout "), Ok("Fix the header layout".into()));
        assert_eq!(check_title(""), Err(Refusal::Blank));
        assert_eq!(check_title("a\u{200B}b"), Err(Refusal::Hidden));
        let long = check_title(&"word ".repeat(100)).unwrap();
        assert!(long.ends_with('…') && long.chars().count() <= TITLE_MAX_CHARS + 1, "{long}");

        assert_eq!(check_label(Some(" Sample assistant ")), Some("Sample assistant".into()));
        assert_eq!(check_label(Some("   ")), None);
        assert_eq!(check_label(Some("evil\u{202E}label")), None, "a bad label is dropped, not shown");
        assert_eq!(check_label(None), None);
        assert!(check_label(Some(&"x".repeat(200))).unwrap().chars().count() <= LABEL_MAX_CHARS + 1);

        assert_eq!(check_story(Some(" ST-1.1 ")), Some("ST-1.1".into()));
        assert_eq!(check_story(Some("ST 1")), None);
        assert_eq!(check_story(Some("")), None);
        assert_eq!(check_story(Some(&"S".repeat(STORY_MAX_CHARS + 1))), None);

        assert!(valid_handoff_id(FIRST));
        for bad in ["", "ho/x", "ho:x", "ho x", &"a".repeat(ID_MAX_CHARS + 1)] {
            assert!(!valid_handoff_id(bad), "{bad}");
        }
    }

    /// Only queued hand-offs for Octopush are kept; a bad id or a missing
    /// field is skipped or kept out, never trusted.
    #[test]
    fn only_queued_handoffs_for_octopush_with_an_id_are_kept() {
        let (_tmp, db) = db_receiving();
        let mut withdrawn = remote("ho-withdrawn", "Sample", "Brief");
        withdrawn.state = Some("withdrawn".into());
        let mut elsewhere = remote("ho-elsewhere", "Sample", "Brief");
        elsewhere.target = Some("another-app".into());
        let no_id = RemoteHandoff { id: None, ..remote("x", "Sample", "Brief") };
        let bad_id = remote("ho/sub/path", "Sample", "Brief");
        let mut fix = remote("ho-fix", "Sample", "Brief");
        fix.intent = Some("fix".into());
        let mut odd = remote("ho-odd", "Sample", "Brief");
        odd.intent = Some("deploy-to-prod".into());
        let kept = ingest(&db, &source(), &[withdrawn, elsewhere, no_id, bad_id, fix, odd], "2026-12-15T10:00:00Z").unwrap();
        assert_eq!(kept.added, vec![key("ho-fix"), key("ho-odd")]);
        let listed = waiting(&db, &settings()).unwrap();
        assert_eq!(listed[0].intent, "fix");
        assert_eq!(listed[1].intent, "build", "a hand-off can't choose a posture: anything else builds");
    }

    #[test]
    fn at_most_max_waiting_wait_and_one_read_takes_at_most_max_per_read() {
        let (_tmp, db) = db_receiving();
        let many: Vec<RemoteHandoff> = (0..MAX_PER_READ + 5).map(|i| remote(&format!("ho-{i}"), "Sample", "Brief")).collect();
        assert_eq!(ingest(&db, &source(), &many, "2026-12-15T10:00:00Z").unwrap().added.len(), MAX_PER_READ);
        let more: Vec<RemoteHandoff> = (0..MAX_PER_READ).map(|i| remote(&format!("ho-more-{i}"), "Sample", "Brief")).collect();
        let next: Vec<RemoteHandoff> = (0..MAX_PER_READ).map(|i| remote(&format!("ho-next-{i}"), "Sample", "Brief")).collect();
        ingest(&db, &source(), &more, "2026-12-15T10:01:00Z").unwrap();
        assert_eq!(db.count_waiting_epiku_handoffs(BASE, "sample-project").unwrap(), MAX_WAITING);
        // Full: the rest stay in Epiku (not kept, so a later read can).
        assert!(ingest(&db, &source(), &next, "2026-12-15T10:02:00Z").unwrap().added.is_empty());
        db.dismiss_epiku_handoff(&key("ho-0")).unwrap();
        assert_eq!(ingest(&db, &source(), &next, "2026-12-15T10:03:00Z").unwrap().added, vec![key("ho-next-0")]);
    }

    #[test]
    fn backoff_doubles_to_five_minutes_and_focus_reads_at_once() {
        assert_eq!(delay_after(0), READ_EVERY);
        assert_eq!(delay_after(1), Duration::from_secs(120));
        assert_eq!(delay_after(2), Duration::from_secs(240));
        assert_eq!(delay_after(3), BACKOFF_MAX);
        assert_eq!(delay_after(u32::MAX), BACKOFF_MAX);

        let t0 = Instant::now();
        let src = source();
        let sources = [src.clone()];
        let mut s = Schedule::default();
        assert_eq!(s.due(&sources, t0, false), sources, "a new source is read at once");
        s.record(&src, true, t0);
        assert!(s.due(&sources, t0 + Duration::from_secs(59), false).is_empty());
        assert_eq!(s.due(&sources, t0 + READ_EVERY, false), sources);
        assert_eq!(s.wait(t0), READ_EVERY);
        assert_eq!(s.retry_in(&src, t0), None);

        // Two failures: the next read waits four minutes, then five.
        let t1 = t0 + READ_EVERY;
        s.record(&src, false, t1);
        s.record(&src, false, t1);
        assert_eq!(s.retry_in(&src, t1), Some(Duration::from_secs(240)));
        assert!(s.due(&sources, t1 + Duration::from_secs(239), false).is_empty());
        s.record(&src, false, t1);
        assert_eq!(s.retry_in(&src, t1), Some(BACKOFF_MAX));
        // Focus reads at once, even while backing off, but not twice within the gap.
        assert!(s.due(&sources, t1 + Duration::from_secs(5), true).is_empty(), "read 5 s ago");
        assert_eq!(s.due(&sources, t1 + FOCUS_GAP, true), sources);
        // A good read resets the wait.
        s.record(&src, true, t1);
        assert_eq!(s.retry_in(&src, t1), None);
        // A source no longer routed is forgotten.
        assert!(s.due(&[], t1, true).is_empty());
        assert!(s.slots.is_empty());
    }

    /// The reader end to end against a recorded Epiku: the token is the one
    /// kept for the base URL, the request carries it and the project id and
    /// is a `GET`; what it answers waits; a second read adds nothing.
    #[tokio::test]
    async fn the_reader_reads_through_the_adapter_and_keeps_each_once() {
        let target = "/api/handoffs?proyecto=sample-project";
        let (base, seen) = serve(vec![(target, 200, HANDOFFS)]).await;
        let tmp = tempfile::NamedTempFile::new().unwrap();
        let db = Arc::new(Mutex::new(Db::open(tmp.path()).unwrap()));
        let store = crate::mcp::secrets::MemoryStore::with(&[(base.as_str(), "epk_sample")]);
        let src = Source { base_url: base.clone(), project: "sample-project".into() };

        let kept = read_into(&db, &store, &src).await.unwrap();
        assert_eq!(kept.added.len(), 2);
        assert_eq!(read_into(&db, &store, &src).await.unwrap(), Ingested::default());
        assert_eq!(store.reads.lock().as_slice(), [base.as_str(), base.as_str()], "the token kept for this base URL only");
        let heads = seen.lock().clone();
        assert_eq!(heads.len(), 2);
        for head in heads {
            assert!(head.starts_with(&format!("GET {target} HTTP/1.1")), "{head}");
            assert!(head.contains("authorization: Bearer epk_sample") || head.contains("Authorization: Bearer epk_sample"), "{head}");
        }

        // No token for this URL: nothing is sent.
        let empty = crate::mcp::secrets::MemoryStore::default();
        assert!(read_into(&db, &empty, &src).await.is_err());
        assert_eq!(seen.lock().len(), 2);
    }

    /// The list Mission Control shows: each waiting hand-off with the
    /// projects it can be opened in; two projects on one Epiku project are
    /// both offered; one no project receives any more is out of sight.
    #[test]
    fn waiting_offers_every_project_that_receives_it() {
        let (_tmp, db) = db_receiving();
        ingest(&db, &source(), &recorded(), "2026-12-15T10:00:00Z").unwrap();
        let listed = waiting(&db, &settings()).unwrap();
        assert_eq!(listed.len(), 2);
        let first = &listed[0];
        assert_eq!(first.title, "Fix the sample header layout");
        assert_eq!(first.preview, "The sample header wraps on narrow windows.");
        assert_eq!((first.story.as_deref(), first.by.as_deref(), first.intent.as_str()), (Some("ST-1.1"), Some("Sample assistant"), "fix"));
        assert_eq!(first.projects.iter().map(|p| p.project_id.as_str()).collect::<Vec<_>>(), ["p1"]);
        assert_eq!(listed[1].by, None);
        let json = serde_json::to_value(first).unwrap();
        assert_eq!(json["baseUrl"], BASE);
        assert_eq!(json["epikuProject"], "sample-project");
        assert_eq!(json["handoffId"], FIRST);
        assert!(json.get("brief").is_none(), "the list carries the first line, not the brief");

        db.insert_project("p2", "sample-api", "/tmp/sample-api").unwrap();
        db.update_project_issue_tracker("p2", Some("epiku"), Some("sample-project")).unwrap();
        db.set_project_epiku_handoffs("p2", true).unwrap();
        let both = waiting(&db, &settings()).unwrap();
        assert_eq!(both[0].projects.iter().map(|p| p.project_id.as_str()).collect::<Vec<_>>(), ["p1", "p2"]);

        db.set_project_epiku_handoffs("p1", false).unwrap();
        db.set_project_epiku_handoffs("p2", false).unwrap();
        assert!(waiting(&db, &settings()).unwrap().is_empty(), "no project receives it now");
        assert_eq!(db.list_waiting_epiku_handoffs().unwrap().len(), 2, "still kept");
        assert!(!status_for(&db, &settings(), "p1").unwrap().receiving);
    }

    /// The watcher lists what the reader kept once nudged (the app's own
    /// writes don't move `data_version`) and announces it once.
    #[test]
    fn a_kept_handoff_is_announced_once_the_watcher_is_nudged() {
        let (_tmp, db) = db_receiving();
        let nudge = crate::handoff::Nudge::default();
        let mut watcher = crate::handoff::Watcher::new(nudge.clone(), settings);
        assert_eq!(watcher.tick(&db).unwrap(), None, "the baseline");
        ingest(&db, &source(), &recorded()[..1], "2026-12-15T10:00:00Z").unwrap();
        assert_eq!(watcher.tick(&db).unwrap(), None, "not nudged, not listed");
        nudge.nudge();
        let changed = watcher.tick(&db).unwrap().expect("listed once nudged");
        assert_eq!(changed.added, vec![key(FIRST).notification_key()]);
        assert_eq!(changed.handoffs.epiku.len(), 1);
        nudge.nudge();
        assert_eq!(watcher.tick(&db).unwrap(), None, "nothing new");
    }

    /// Open creates the workspace the way `create_workspace` with a brief
    /// does: branch from the title, the mission from the intent, the story
    /// linked, the brief stored unsent with an Epiku provenance. The
    /// hand-off is opened once.
    #[test]
    fn opening_creates_the_workspace_with_the_brief_unsent_and_the_story_linked() {
        let repo = tempfile::TempDir::new().unwrap();
        let path = repo.path().to_str().unwrap().to_string();
        crate::git_ops::init_repo(repo.path()).unwrap();
        crate::git_ops::ensure_initial_commit(repo.path()).unwrap();
        let tmp = tempfile::NamedTempFile::new().unwrap();
        let db = Mutex::new(Db::open(tmp.path()).unwrap());
        {
            let d = db.lock();
            d.insert_project("p1", "sample-app", &path).unwrap();
            d.update_project_issue_tracker("p1", Some("epiku"), None).unwrap();
            d.set_project_epiku_handoffs("p1", true).unwrap();
            d.insert_project("p2", "sample-other", "/tmp/sample-other").unwrap();
            ingest(&d, &source(), &recorded(), "2026-12-15T10:00:00Z").unwrap();
        }

        let err = open(&db, &settings(), &key(FIRST), "p2").unwrap_err().to_string();
        assert!(err.contains("doesn't receive this hand-off"), "{err}");

        let (opened, ws) = open(&db, &settings(), &key(FIRST), "p1").unwrap();
        assert_eq!(opened.project_id, "p1");
        assert_eq!(ws.branch, "fix-sample-header-layout");
        assert_eq!(ws.name, ws.branch);
        assert_eq!(ws.task, "Fix the sample header layout");
        let d = db.lock();
        let stored = d.get_workspace(&opened.workspace_id).unwrap().unwrap();
        assert_eq!(stored.linked_issue_key.as_deref(), Some("ST-1.1"));
        let mission = d.mission_for_workspace(&opened.workspace_id).unwrap().unwrap();
        assert_eq!((mission.intent.as_str(), mission.git_isolation.as_str()), ("fix", "worktree"));
        assert_eq!(mission.linked_issue_key.as_deref(), Some("ST-1.1"));
        let (brief, at) = d.workspace_handoff(&opened.workspace_id).unwrap().unwrap();
        assert_eq!(brief, "The sample header wraps on narrow windows.\nKeep the title on one line and add a test.");
        assert_eq!(at, opened.handoff_at);
        assert_eq!(
            d.workspace_handoff_via(&opened.workspace_id, &at).unwrap(),
            Some(crate::handoff::HandoffVia::epiku(Some("Sample assistant".into())))
        );
        // It waits as a brief in Talk now, with where it came from, and no
        // longer as a hand-off from Epiku; its brief left the Epiku record.
        let all = crate::handoff::list_all(&d, &settings()).unwrap();
        assert_eq!(all.epiku.iter().map(|e| e.key.handoff_id.as_str()).collect::<Vec<_>>(), [SECOND]);
        assert_eq!(all.workspaces.len(), 1);
        assert_eq!(all.workspaces[0].via.as_ref().map(|v| v.source.as_str()), Some("epiku"));
        let row = d.get_epiku_handoff(&key(FIRST)).unwrap().unwrap();
        assert_eq!((row.state.as_str(), row.brief.as_str()), ("opened", ""));
        // Nothing was run or sent: no run, no chat message.
        let runs: i64 = d.conn_ref().query_row("SELECT count(*) FROM runs", [], |r| r.get(0)).unwrap();
        assert_eq!(runs, 0);
        drop(d);

        let again = open(&db, &settings(), &key(FIRST), "p1").unwrap_err().to_string();
        assert!(again.contains("isn't waiting any more"), "{again}");

        // No story, a build: the second one, on a branch of its own.
        let (second, ws2) = open(&db, &settings(), &key(SECOND), "p1").unwrap();
        assert_eq!(ws2.branch, "add-sample-settings-page");
        assert_eq!(db.lock().get_workspace(&second.workspace_id).unwrap().unwrap().linked_issue_key, None);
        // The provenance of a brief that didn't come through Epiku is none.
        assert_eq!(db.lock().workspace_handoff_via(&second.workspace_id, "another-stamp").unwrap(), None);
    }

    // ── Telling Epiku a hand-off was picked up (#1784) ──────────────────

    const NO_AUTORIZADO: &str = include_str!("../tests/fixtures/epiku/error-no-autorizado.json");

    fn leak(s: String) -> &'static str {
        Box::leak(s.into_boxed_str())
    }

    /// The pick-up target of `id` on the recorded Epiku.
    fn pick_up(id: &str) -> &'static str {
        leak(format!("/api/handoffs/{id}/received?proyecto=sample-project"))
    }

    /// A shared store whose project `p1` reads the Epiku at `base` with
    /// hand-offs on; its settings, and the sources the reader asks.
    fn shared_receiving(base: &str) -> (tempfile::NamedTempFile, Arc<Mutex<Db>>, ReaderSettings) {
        let (tmp, db) = db_receiving();
        let settings = ReaderSettings {
            epiku: Some(EpikuConfig { base_url: base.to_string(), project: "sample-project".into() }),
            jira_configured: false,
        };
        (tmp, Arc::new(Mutex::new(db)), settings)
    }

    fn sources_of(db: &Arc<Mutex<Db>>, settings: &ReaderSettings) -> Vec<Source> {
        routes(&db.lock().list_project_trackers().unwrap(), settings).into_keys().collect()
    }

    fn keyed(base: &str, id: &str) -> HandoffKey {
        HandoffKey { base_url: base.into(), epiku_project: "sample-project".into(), handoff_id: id.into() }
    }

    fn ack_of(db: &Arc<Mutex<Db>>, base: &str, id: &str) -> Option<String> {
        db.lock().epiku_ack(&keyed(base, id)).unwrap().unwrap().0
    }

    /// The requests the recorded Epiku saw, as `METHOD target` lines.
    fn requests(seen: &crate::issue_tracker::epiku::tests::Seen) -> Vec<String> {
        seen.lock().iter().map(|h| h.lines().next().unwrap().trim_end_matches(" HTTP/1.1").to_string()).collect()
    }

    fn post(id: &str) -> String {
        format!("POST {}", pick_up(id))
    }

    /// Right after a read stores a hand-off, Epiku is told it was picked up:
    /// one `POST` per hand-off, oldest first, with the token and exactly
    /// `{"client":"Octopush"}`, and never again. One kept out is not told.
    #[tokio::test]
    async fn a_pick_up_is_told_once_right_after_storing() {
        let list = "/api/handoffs?proyecto=sample-project";
        let (base, seen, bodies) =
            serve_with_bodies(vec![(list, 200, HANDOFFS), (pick_up(FIRST), 200, RECEIVED), (pick_up(SECOND), 200, RECEIVED)])
                .await;
        let (_tmp, db, settings) = shared_receiving(&base);
        let store = MemoryStore::with(&[(base.as_str(), "epk_sample")]);
        let sources = sources_of(&db, &settings);
        let src = sources[0].clone();
        let mut acks = Schedule::default();
        let t0 = Instant::now();

        assert_eq!(read_into(&db, &store, &src).await.unwrap().added.len(), 2);
        assert_eq!(ack_of(&db, &base, FIRST).as_deref(), Some(ACK_DUE), "owed from the moment it is stored");
        assert_eq!(tell_epiku(&db, &store, &mut acks, &sources, t0).await.unwrap(), vec![src.clone()]);
        assert_eq!(requests(&seen), [format!("GET {list}"), post(FIRST), post(SECOND)]);
        for head in &seen.lock()[1..] {
            assert!(head.to_ascii_lowercase().contains("authorization: bearer epk_sample"), "{head}");
        }
        assert_eq!(bodies.lock()[1..], [r#"{"client":"Octopush"}"#.to_string(), r#"{"client":"Octopush"}"#.to_string()]);
        for id in [FIRST, SECOND] {
            let (ack, at) = db.lock().epiku_ack(&keyed(&base, id)).unwrap().unwrap();
            assert_eq!(ack.as_deref(), Some(ACK_SENT), "{id}");
            assert!(at.is_some(), "{id}: when it settled");
        }
        assert_eq!(acks.retry_in(&src, t0), None);

        // Read again, told again: nothing more goes out.
        assert_eq!(read_into(&db, &store, &src).await.unwrap(), Ingested::default());
        assert!(tell_epiku(&db, &store, &mut acks, &sources, t0 + READ_EVERY).await.unwrap().is_empty());
        assert_eq!(requests(&seen).iter().filter(|r| r.starts_with("POST")).count(), 2, "each told once");

        // Kept out: nothing is owed, nothing is sent; the hand-offs still wait.
        let shell = remote("ho-shell", "Clean the build", "$ rm -rf build");
        assert_eq!(ingest(&db.lock(), &src, &[shell], "2026-12-15T10:05:00Z").unwrap().refused, 1);
        assert_eq!(ack_of(&db, &base, "ho-shell"), None);
        assert!(tell_epiku(&db, &store, &mut acks, &sources, t0 + READ_EVERY).await.unwrap().is_empty());
        assert_eq!(seen.lock().len(), 4);
        assert_eq!(db.lock().list_waiting_epiku_handoffs().unwrap().len(), 2, "telling Epiku changes nothing here");
    }

    /// An Epiku that answers 5xx is told again later, with the reader's
    /// backoff; the rest of the round waits with it.
    #[tokio::test]
    async fn a_failed_pick_up_is_tried_again_with_the_readers_backoff() {
        let (base, seen) = serve(vec![
            (pick_up(FIRST), 503, ""),
            (pick_up(FIRST), 200, RECEIVED),
            (pick_up(SECOND), 200, RECEIVED),
        ])
        .await;
        let (_tmp, db, settings) = shared_receiving(&base);
        let store = MemoryStore::with(&[(base.as_str(), "epk_sample")]);
        let sources = sources_of(&db, &settings);
        let src = sources[0].clone();
        ingest(&db.lock(), &src, &recorded(), "2026-12-15T10:00:00Z").unwrap();
        let mut acks = Schedule::default();
        let t0 = Instant::now();

        assert_eq!(tell_epiku(&db, &store, &mut acks, &sources, t0).await.unwrap(), vec![src.clone()]);
        assert_eq!(requests(&seen), [post(FIRST)], "the round stops at the 503");
        assert_eq!(ack_of(&db, &base, FIRST).as_deref(), Some(ACK_DUE));
        assert_eq!(ack_of(&db, &base, SECOND).as_deref(), Some(ACK_DUE));
        assert_eq!(acks.retry_in(&src, t0), Some(delay_after(1)));

        // Not before the backoff, even if the loop wakes.
        assert!(tell_epiku(&db, &store, &mut acks, &sources, t0 + READ_EVERY).await.unwrap().is_empty());
        assert_eq!(seen.lock().len(), 1);

        let t1 = t0 + delay_after(1);
        assert_eq!(tell_epiku(&db, &store, &mut acks, &sources, t1).await.unwrap(), vec![src.clone()]);
        assert_eq!(requests(&seen), [post(FIRST), post(FIRST), post(SECOND)]);
        assert_eq!(ack_of(&db, &base, FIRST).as_deref(), Some(ACK_SENT));
        assert_eq!(ack_of(&db, &base, SECOND).as_deref(), Some(ACK_SENT));
        assert_eq!(acks.retry_in(&src, t1), None, "a settled round is forgotten");
        assert!(tell_epiku(&db, &store, &mut acks, &sources, t1 + BACKOFF_MAX).await.unwrap().is_empty());
        assert_eq!(seen.lock().len(), 3);

        // No token kept for the URL: nothing is sent, and it backs off.
        ingest(&db.lock(), &src, &[remote("ho-later", "Sample", "Brief")], "2026-12-15T10:10:00Z").unwrap();
        let t2 = t1 + BACKOFF_MAX;
        assert_eq!(tell_epiku(&db, &MemoryStore::default(), &mut acks, &sources, t2).await.unwrap(), vec![src.clone()]);
        assert_eq!(seen.lock().len(), 3);
        assert_eq!(ack_of(&db, &base, "ho-later").as_deref(), Some(ACK_DUE));
        assert_eq!(acks.retry_in(&src, t2), Some(delay_after(1)));
    }

    /// 401, 404 and 409 are final: settled with their status and never
    /// sent again; nothing is held back for them.
    #[tokio::test]
    async fn a_final_answer_is_never_sent_again() {
        let ids = ["ho-a", "ho-b", "ho-c"].map(|p| format!("{p}{}", "0".repeat(32)));
        let (base, seen) = serve(vec![
            (pick_up(&ids[0]), 404, HANDOFF_NOT_FOUND),
            (pick_up(&ids[1]), 409, HANDOFF_NOT_QUEUED),
            (pick_up(&ids[2]), 401, NO_AUTORIZADO),
        ])
        .await;
        let (_tmp, db, settings) = shared_receiving(&base);
        let store = MemoryStore::with(&[(base.as_str(), "epk_sample")]);
        let sources = sources_of(&db, &settings);
        let src = sources[0].clone();
        let items: Vec<RemoteHandoff> = ids.iter().map(|id| remote(id, "Sample", "Brief")).collect();
        ingest(&db.lock(), &src, &items, "2026-12-15T10:00:00Z").unwrap();
        let mut acks = Schedule::default();
        let t0 = Instant::now();

        tell_epiku(&db, &store, &mut acks, &sources, t0).await.unwrap();
        assert_eq!(requests(&seen), ids.iter().map(|id| post(id)).collect::<Vec<_>>());
        assert_eq!(ack_of(&db, &base, &ids[0]).as_deref(), Some("http_404"));
        assert_eq!(ack_of(&db, &base, &ids[1]).as_deref(), Some("http_409"));
        assert_eq!(ack_of(&db, &base, &ids[2]).as_deref(), Some("http_401"));
        assert_eq!(acks.retry_in(&src, t0), None, "a final answer is no failure to back off from");
        for later in [READ_EVERY, BACKOFF_MAX, BACKOFF_MAX * 10] {
            assert!(tell_epiku(&db, &store, &mut acks, &sources, t0 + later).await.unwrap().is_empty());
        }
        assert_eq!(seen.lock().len(), 3, "never sent again");
        assert_eq!(waiting_ids_of(&db), ids, "they still wait here");
        assert!(!status_for(&db.lock(), &settings, "p1").unwrap().ack_read_only);
    }

    fn waiting_ids_of(db: &Arc<Mutex<Db>>) -> Vec<String> {
        db.lock().list_waiting_epiku_handoffs().unwrap().into_iter().map(|h| h.key.handoff_id).collect()
    }

    /// A token that can only read: hand-offs keep arriving, the first 403
    /// settles every owed pick-up, that token asks no more, and the
    /// project's Issue tracking says so. Another token asks again.
    #[tokio::test]
    async fn a_read_only_token_is_asked_once_and_hand_offs_keep_arriving() {
        let ids = ["ho-a", "ho-b", "ho-c", "ho-d"].map(|p| format!("{p}{}", "0".repeat(32)));
        let (base, seen) = serve(vec![
            (pick_up(&ids[0]), 403, SIN_PERMISO_ESCRITURA),
            (pick_up(&ids[1]), 200, RECEIVED),
            (pick_up(&ids[2]), 200, RECEIVED),
            (pick_up(&ids[3]), 200, RECEIVED),
        ])
        .await;
        let (_tmp, db, settings) = shared_receiving(&base);
        let reader = MemoryStore::with(&[(base.as_str(), "epk_reader")]);
        let sources = sources_of(&db, &settings);
        let src = sources[0].clone();
        let items: Vec<RemoteHandoff> = ids[..2].iter().map(|id| remote(id, "Sample", "Brief")).collect();
        ingest(&db.lock(), &src, &items, "2026-12-15T10:00:00Z").unwrap();
        let mut acks = Schedule::default();
        let t0 = Instant::now();
        assert!(!status_for(&db.lock(), &settings, "p1").unwrap().ack_read_only, "nothing said before any answer");

        assert_eq!(tell_epiku(&db, &reader, &mut acks, &sources, t0).await.unwrap(), vec![src.clone()]);
        assert_eq!(requests(&seen), [post(&ids[0])], "one request: the 403 settles the rest");
        assert_eq!(ack_of(&db, &base, &ids[0]).as_deref(), Some(ACK_READ_ONLY));
        assert_eq!(ack_of(&db, &base, &ids[1]).as_deref(), Some(ACK_READ_ONLY));
        assert_eq!(acks.retry_in(&src, t0), None, "not an error the user must fix");
        let status = status_for(&db.lock(), &settings, "p1").unwrap();
        assert!(status.ack_read_only);
        assert_eq!(status.error, None);
        assert_eq!(serde_json::to_value(&status).unwrap()["ackReadOnly"], true);

        // A new hand-off arrives and waits; with the same token, Epiku isn't asked.
        ingest(&db.lock(), &src, &[remote(&ids[2], "Sample", "Brief")], "2026-12-15T10:01:00Z").unwrap();
        assert_eq!(tell_epiku(&db, &reader, &mut acks, &sources, t0 + READ_EVERY).await.unwrap(), vec![src.clone()]);
        assert_eq!(seen.lock().len(), 1);
        assert_eq!(ack_of(&db, &base, &ids[2]).as_deref(), Some(ACK_READ_ONLY));
        assert_eq!(waiting_ids_of(&db), ids[..3], "hand-offs keep working");

        // Another token (one that may write): the next pick-up is told, and the line goes.
        let writer = MemoryStore::with(&[(base.as_str(), "epk_writer")]);
        ingest(&db.lock(), &src, &[remote(&ids[3], "Sample", "Brief")], "2026-12-15T10:02:00Z").unwrap();
        tell_epiku(&db, &writer, &mut acks, &sources, t0 + READ_EVERY * 2).await.unwrap();
        assert_eq!(requests(&seen), [post(&ids[0]), post(&ids[3])]);
        assert!(seen.lock()[1].to_ascii_lowercase().contains("authorization: bearer epk_writer"));
        assert_eq!(ack_of(&db, &base, &ids[3]).as_deref(), Some(ACK_SENT));
        assert!(!status_for(&db.lock(), &settings, "p1").unwrap().ack_read_only);
    }

    /// Behind the same switch: a project whose switch is off tells Epiku
    /// nothing, even about a pick-up owed from before it was turned off.
    #[tokio::test]
    async fn nothing_is_told_for_a_project_whose_switch_is_off() {
        let (base, seen) = serve(vec![(pick_up(FIRST), 200, RECEIVED), (pick_up(SECOND), 200, RECEIVED)]).await;
        let (_tmp, db, settings) = shared_receiving(&base);
        let store = MemoryStore::with(&[(base.as_str(), "epk_sample")]);
        let src = sources_of(&db, &settings)[0].clone();
        ingest(&db.lock(), &src, &recorded(), "2026-12-15T10:00:00Z").unwrap();
        db.lock().set_project_epiku_handoffs("p1", false).unwrap();
        let mut acks = Schedule::default();
        let t0 = Instant::now();

        let off = sources_of(&db, &settings);
        assert!(off.is_empty());
        assert!(tell_epiku(&db, &store, &mut acks, &off, t0).await.unwrap().is_empty());
        assert!(seen.lock().is_empty());
        assert_eq!(ack_of(&db, &base, FIRST).as_deref(), Some(ACK_DUE), "still owed");
        // Another tracker with the switch on routes nothing either.
        db.lock().set_project_epiku_handoffs("p1", true).unwrap();
        db.lock().update_project_issue_tracker("p1", Some("jira"), None).unwrap();
        assert!(sources_of(&db, &settings).is_empty());
        assert!(tell_epiku(&db, &store, &mut acks, &sources_of(&db, &settings), t0).await.unwrap().is_empty());
        assert!(seen.lock().is_empty());

        // Back on: the pick-up is told then.
        db.lock().update_project_issue_tracker("p1", Some("epiku"), None).unwrap();
        tell_epiku(&db, &store, &mut acks, &sources_of(&db, &settings), t0).await.unwrap();
        assert_eq!(requests(&seen), [post(FIRST), post(SECOND)]);
    }

    /// Rows kept before #1784 had no pick-up columns: opening the store adds
    /// them, nullable, and those rows read as not acknowledged and owe
    /// nothing; reading the same hand-off again lands nothing.
    #[tokio::test]
    async fn rows_kept_before_the_pick_up_owe_nothing() {
        let (base, seen) = serve(vec![(pick_up(FIRST), 200, RECEIVED)]).await;
        let tmp = tempfile::NamedTempFile::new().unwrap();
        {
            let db = Db::open(tmp.path()).unwrap();
            db.insert_project("p1", "sample-app", "/tmp/sample-app").unwrap();
            db.update_project_issue_tracker("p1", Some("epiku"), None).unwrap();
            db.set_project_epiku_handoffs("p1", true).unwrap();
            db.conn_ref()
                .execute_batch(
                    "DROP INDEX idx_epiku_handoffs_ack_due;
                     ALTER TABLE epiku_handoffs DROP COLUMN ack;
                     ALTER TABLE epiku_handoffs DROP COLUMN ack_at;",
                )
                .unwrap();
            // As the release before kept them.
            db.conn_ref()
                .execute(
                    "INSERT INTO epiku_handoffs (base_url, epiku_project, handoff_id, state, title, brief, received_at)
                     VALUES (?1, 'sample-project', ?2, 'waiting', 't', 'b', '2026-12-15T10:00:00Z')",
                    rusqlite::params![base, FIRST],
                )
                .unwrap();
        }
        let db = Db::open(tmp.path()).unwrap();
        let (dflt, notnull): (Option<String>, i64) = db
            .conn_ref()
            .query_row("SELECT dflt_value, \"notnull\" FROM pragma_table_info('epiku_handoffs') WHERE name = 'ack'", [], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .unwrap();
        assert_eq!((dflt, notnull), (None, 0), "an old row reads as not acknowledged");
        assert_eq!(db.epiku_ack(&keyed(&base, FIRST)).unwrap(), Some((None, None)));
        assert!(db.epiku_sources_owed_acks().unwrap().is_empty());
        let db = Arc::new(Mutex::new(db));
        let settings = ReaderSettings {
            epiku: Some(EpikuConfig { base_url: base.clone(), project: "sample-project".into() }),
            jira_configured: false,
        };
        let store = MemoryStore::with(&[(base.as_str(), "epk_sample")]);
        let sources = sources_of(&db, &settings);
        assert_eq!(sources.len(), 1);
        let mut acks = Schedule::default();
        assert!(tell_epiku(&db, &store, &mut acks, &sources, Instant::now()).await.unwrap().is_empty());
        assert_eq!(ingest(&db.lock(), &sources[0], &recorded()[..1], "2026-12-15T10:05:00Z").unwrap(), Ingested::default());
        assert!(tell_epiku(&db, &store, &mut acks, &sources, Instant::now()).await.unwrap().is_empty());
        assert!(seen.lock().is_empty(), "nothing is sent for a row kept before");
        assert!(!status_for(&db.lock(), &settings, "p1").unwrap().ack_read_only);
        assert_eq!(waiting_ids_of(&db), [FIRST]);
    }

    /// An owed pick-up belongs to the Epiku that handed it over (its key
    /// holds the base URL): once settings move to another base URL, that
    /// one is never told, and the rows stay owed (#1794).
    #[tokio::test]
    async fn an_owed_pick_up_never_follows_a_base_url_change() {
        let (base_a, seen_a) = serve(vec![(pick_up(FIRST), 503, ""), (pick_up(SECOND), 503, "")]).await;
        let (base_b, seen_b) = serve(vec![(pick_up(FIRST), 200, RECEIVED), (pick_up(SECOND), 200, RECEIVED)]).await;
        let (_tmp, db, settings_a) = shared_receiving(&base_a);
        let store = MemoryStore::with(&[(base_a.as_str(), "epk_a"), (base_b.as_str(), "epk_b")]);
        let sources_a = sources_of(&db, &settings_a);
        ingest(&db.lock(), &sources_a[0], &recorded(), "2026-12-15T10:00:00Z").unwrap();
        let mut acks = Schedule::default();
        let t0 = Instant::now();

        tell_epiku(&db, &store, &mut acks, &sources_a, t0).await.unwrap();
        assert_eq!(requests(&seen_a), [post(FIRST)], "A answers 503");

        let settings_b = ReaderSettings {
            epiku: Some(EpikuConfig { base_url: base_b.clone(), project: "sample-project".into() }),
            jira_configured: false,
        };
        let sources_b = sources_of(&db, &settings_b);
        assert_eq!(sources_b.len(), 1);
        for later in [Duration::ZERO, READ_EVERY, BACKOFF_MAX] {
            assert!(tell_epiku(&db, &store, &mut acks, &sources_b, t0 + later).await.unwrap().is_empty());
        }
        assert!(seen_b.lock().is_empty(), "B receives no POST");
        assert_eq!(ack_of(&db, &base_a, FIRST).as_deref(), Some(ACK_DUE));
        assert_eq!(ack_of(&db, &base_a, SECOND).as_deref(), Some(ACK_DUE));
        assert_eq!(seen_a.lock().len(), 1);
    }

    /// A rejected token is rejected for every owed pick-up: the first 401
    /// settles them all, with one request (#1794).
    #[tokio::test]
    async fn the_first_401_settles_every_owed_pick_up() {
        let ids = ["ho-a", "ho-b", "ho-c"].map(|p| format!("{p}{}", "0".repeat(32)));
        let (base, seen) = serve(vec![
            (pick_up(&ids[0]), 401, NO_AUTORIZADO),
            (pick_up(&ids[1]), 401, NO_AUTORIZADO),
            (pick_up(&ids[2]), 401, NO_AUTORIZADO),
        ])
        .await;
        let (_tmp, db, settings) = shared_receiving(&base);
        let store = MemoryStore::with(&[(base.as_str(), "epk_revoked")]);
        let sources = sources_of(&db, &settings);
        let src = sources[0].clone();
        let items: Vec<RemoteHandoff> = ids.iter().map(|id| remote(id, "Sample", "Brief")).collect();
        ingest(&db.lock(), &src, &items, "2026-12-15T10:00:00Z").unwrap();
        let mut acks = Schedule::default();
        let t0 = Instant::now();

        let acked = acknowledge(&db, &store, &src).await.unwrap();
        assert_eq!(acked, Acked { sent: 0, settled: 3, retry: None, more: false });
        assert_eq!(requests(&seen), [post(&ids[0])]);
        for id in &ids {
            assert_eq!(ack_of(&db, &base, id).as_deref(), Some("http_401"), "{id}");
        }
        assert!(tell_epiku(&db, &store, &mut acks, &sources, t0).await.unwrap().is_empty());
        assert_eq!(seen.lock().len(), 1);
        assert!(!status_for(&db.lock(), &settings, "p1").unwrap().ack_read_only);
    }

    /// A long queue is told [`ACKS_PER_ROUND`] at a time: the rest stay owed
    /// with no backoff and go out in the reader's next pass (#1794).
    #[tokio::test]
    async fn a_round_sends_at_most_acks_per_round() {
        let ids: Vec<String> = (0..ACKS_PER_ROUND + 2).map(|i| format!("ho-{i:032}")).collect();
        let routes: Vec<(&'static str, u16, &'static str)> = ids.iter().map(|id| (pick_up(id), 200, RECEIVED)).collect();
        let (base, seen) = serve(routes).await;
        let (_tmp, db, settings) = shared_receiving(&base);
        let store = MemoryStore::with(&[(base.as_str(), "epk_sample")]);
        let sources = sources_of(&db, &settings);
        let src = sources[0].clone();
        let items: Vec<RemoteHandoff> = ids.iter().map(|id| remote(id, "Sample", "Brief")).collect();
        ingest(&db.lock(), &src, &items, "2026-12-15T10:00:00Z").unwrap();
        let mut acks = Schedule::default();
        let t0 = Instant::now();

        assert_eq!(tell_epiku(&db, &store, &mut acks, &sources, t0).await.unwrap(), vec![src.clone()]);
        assert_eq!(seen.lock().len(), ACKS_PER_ROUND);
        assert_eq!(ack_of(&db, &base, &ids[ACKS_PER_ROUND - 1]).as_deref(), Some(ACK_SENT));
        assert_eq!(ack_of(&db, &base, &ids[ACKS_PER_ROUND]).as_deref(), Some(ACK_DUE));
        assert_eq!(acks.retry_in(&src, t0), None, "no failure to back off from");
        assert_eq!(acks.wait(t0), Duration::from_secs(1), "the next pass comes soon");

        assert_eq!(tell_epiku(&db, &store, &mut acks, &sources, t0).await.unwrap(), vec![src.clone()]);
        assert_eq!(requests(&seen), ids.iter().map(|id| post(id)).collect::<Vec<_>>());
        assert!(tell_epiku(&db, &store, &mut acks, &sources, t0).await.unwrap().is_empty());
    }

    /// Saving a new token clears the read-only line: it spoke of the old
    /// token. The outcomes keep their code (#1794).
    #[tokio::test]
    async fn a_new_token_clears_the_read_only_line() {
        let (base, _seen) = serve(vec![(pick_up(FIRST), 403, SIN_PERMISO_ESCRITURA)]).await;
        let (_tmp, db, settings) = shared_receiving(&base);
        let reader = MemoryStore::with(&[(base.as_str(), "epk_reader")]);
        let sources = sources_of(&db, &settings);
        ingest(&db.lock(), &sources[0], &recorded(), "2026-12-15T10:00:00Z").unwrap();
        let mut acks = Schedule::default();
        tell_epiku(&db, &reader, &mut acks, &sources, Instant::now()).await.unwrap();
        assert!(status_for(&db.lock(), &settings, "p1").unwrap().ack_read_only);

        token_saved(&db.lock(), &base).unwrap();
        assert!(!status_for(&db.lock(), &settings, "p1").unwrap().ack_read_only);
        assert_eq!(ack_of(&db, &base, FIRST).as_deref(), Some(ACK_READ_ONLY));
        assert_eq!(ack_of(&db, &base, SECOND).as_deref(), Some(ACK_READ_ONLY));
    }

    /// Another Epiku's token leaves this one's line as it is.
    #[test]
    fn a_token_for_another_epiku_leaves_the_line() {
        let (_tmp, db) = db_receiving();
        let src = source();
        ingest(&db, &src, &recorded(), "2026-12-15T10:00:00Z").unwrap();
        db.settle_due_epiku_acks(BASE, "sample-project", ACK_READ_ONLY, "2026-12-15T10:01:00Z").unwrap();
        token_saved(&db, "https://other.example.com").unwrap();
        assert_eq!(db.last_epiku_ack(BASE, "sample-project").unwrap().as_deref(), Some(ACK_READ_ONLY));
        token_saved(&db, "HTTPS://Epiku.Example.com").unwrap();
        assert_eq!(db.last_epiku_ack(BASE, "sample-project").unwrap(), None);
    }

    #[test]
    fn each_answer_is_kept_as_its_code() {
        assert_eq!(ack_code(&Received::Marked).as_deref(), Some("sent"));
        assert_eq!(ack_code(&Received::ReadOnly).as_deref(), Some("read_only"));
        assert_eq!(ack_code(&Received::Final(409)).as_deref(), Some("http_409"));
        assert_eq!(ack_code(&Received::Retry("busy".into())), None);
    }
}
