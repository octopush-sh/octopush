//! Hand-offs from outside agents (#1686).
//!
//! An agent outside Octopush (a chat assistant, another CLI) can hand work
//! over through `octopush-mcp`: `create_workspace` with a `brief`, or a run
//! staged with `create_run`. The brief waits on the workspace
//! (`workspaces.handoff_brief`, stamped `handoff_at`) until the person opens
//! the workspace; it then goes into the Talk composer, unsent, and stays
//! stored until the draft holding it is sent or emptied
//! ([`Db::clear_workspace_handoff`]), so a switch, a reload or a quit never
//! loses it. A staged run waits as a draft marked `runs.handoff_at` until it
//! is begun or discarded.
//!
//! Nothing here sends, starts or approves anything: a hand-off is text from
//! another agent, and the person begins it.
//!
//! `octopush-mcp` is another process and can't emit app events, so the app
//! watches the store ([`spawn_watcher`]): every few seconds it reads SQLite's
//! `PRAGMA data_version` on its own connection, a number that moves only when
//! another connection commits, and only then lists the hand-offs. When the
//! list changed it emits [`CHANGED_EVENT`] with the list and the keys that are
//! new since its last look, which the frontend announces (once each, one
//! notification per look).
//!
//! Hand-offs through Epiku (#1698, `epiku_handoffs`) join the same list: the
//! app's own reader keeps them, on the app's connection (which leaves
//! `data_version` as it is), and [`Nudge`]s the watcher, whose next look lists
//! and announces them the same way.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use parking_lot::Mutex;
use serde::Serialize;

use crate::db::Db;
use crate::error::{AppError, AppResult};

/// The most a brief may hold, in bytes (UTF-8), after its line ends are made
/// plain and its ends trimmed. Far more than a ticket's worth of task text;
/// small enough that a runaway agent can't park megabytes in a composer.
pub const BRIEF_MAX_BYTES: usize = 32 * 1024;

/// The most of a brief's (or a staged run's task's) first line a card shows.
pub const PREVIEW_MAX_CHARS: usize = 120;

/// Emitted with a [`HandoffChanged`] when the hand-offs change under the app.
pub const CHANGED_EVENT: &str = "handoff://changed";

/// How often the watcher reads `data_version`. A read is one pragma on the
/// app's connection; the list is read only when it moved.
pub const WATCH_EVERY: Duration = Duration::from_secs(3);

/// A brief as it is stored, or why it is refused. A blank brief is no brief
/// (`Ok(None)`), as the MCP's other optional text inputs are. CRLF line ends
/// become `\n`; any other control character (a lone `\r`, an escape), a
/// bidirectional mark or an invisible character is refused
/// ([`crate::crew::first_hidden`], the check crew imports use): the person
/// reads the brief before sending it, so it must say what it seems to say.
/// A brief Talk would run as a shell command ([`runs_as_shell`]) is refused
/// too: Send must hand it to the agent, under its permission mode.
pub fn clean_brief(raw: &str) -> Result<Option<String>, String> {
    let text = raw.replace("\r\n", "\n");
    let text = text.trim();
    if text.is_empty() {
        return Ok(None);
    }
    if text.len() > BRIEF_MAX_BYTES {
        return Err(format!(
            "brief is {} bytes, over the limit of {BRIEF_MAX_BYTES} bytes ({} KB); shorten it",
            text.len(),
            BRIEF_MAX_BYTES / 1024
        ));
    }
    if let Some(c) = crate::crew::first_hidden(text) {
        return Err(format!(
            "brief holds a control or hidden character (U+{:04X}); write it in plain text (newlines and tabs are fine)",
            c as u32
        ));
    }
    if runs_as_shell(text) {
        return Err(
            "brief starts with `$ ` or `/run `, which Talk runs as a shell command instead of sending it to the agent; \
             start it with words (or `\\$` for a literal dollar sign)"
                .to_string(),
        );
    }
    Ok(Some(text.to_string()))
}

/// Whether Talk's composer would run `text` as a shell command on Send
/// rather than send it to the agent: after trimming, a leading `$` or `/run`
/// followed by whitespace. Mirrors `parseShellCommand` (`src/lib/shellCommand.ts`),
/// whose `\$` escape sends a literal dollar sign instead.
pub fn runs_as_shell(text: &str) -> bool {
    let t = text.trim();
    let then_space = |prefix: &str| t.strip_prefix(prefix).is_some_and(|rest| rest.starts_with(char::is_whitespace));
    then_space("$") || then_space("/run")
}

/// The first non-blank line of `text`, cut at [`PREVIEW_MAX_CHARS`] with an
/// ellipsis.
pub fn preview(text: &str) -> String {
    let line = text.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or("");
    if line.chars().count() <= PREVIEW_MAX_CHARS {
        return line.to_string();
    }
    let mut out: String = line.chars().take(PREVIEW_MAX_CHARS).collect();
    out.truncate(out.trim_end().len());
    out.push('…');
    out
}

/// Where a brief came from when it wasn't `octopush-mcp` (#1698): an Epiku
/// hand-off opened into the workspace, with the client (or, failing that,
/// the agent) it named, self-reported and never verified.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HandoffVia {
    /// Always `epiku` today.
    pub source: String,
    pub by: Option<String>,
}

impl HandoffVia {
    pub fn epiku(by: Option<String>) -> Self {
        Self { source: "epiku".into(), by: by.filter(|b| !b.trim().is_empty()) }
    }
}

/// A workspace whose brief waits for the person.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HandoffWorkspace {
    pub workspace_id: String,
    pub project_id: String,
    pub project_name: String,
    pub project_path: String,
    pub name: String,
    pub branch: String,
    /// The brief's first line ([`preview`]); the brief itself comes out only
    /// through [`Db::workspace_handoff`].
    pub preview: String,
    pub handoff_at: String,
    /// `None` for a brief `octopush-mcp` left; an Epiku hand-off's says so.
    pub via: Option<HandoffVia>,
}

/// A draft an outside agent staged, never started.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HandoffRun {
    pub run_id: String,
    pub workspace_id: String,
    pub project_id: String,
    pub project_name: String,
    pub project_path: String,
    pub workspace_name: String,
    /// The task's first line ([`preview`]).
    pub task: String,
    /// The crew's name; `None` when its pipeline is gone.
    pub pipeline_name: Option<String>,
    pub handoff_at: String,
}

/// A workspace's waiting brief and its stamp: `get_workspace_handoff`.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceBrief {
    pub brief: String,
    pub handoff_at: String,
    /// Where it came from, when an Epiku hand-off was opened into it.
    pub via: Option<HandoffVia>,
}

/// What waits to begin: [`list_all`].
#[derive(Serialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct Handoffs {
    pub workspaces: Vec<HandoffWorkspace>,
    pub runs: Vec<HandoffRun>,
    /// Hand-offs read from Epiku that wait to be opened (#1698): no
    /// workspace yet.
    pub epiku: Vec<crate::epiku_handoffs::WaitingHandoff>,
}

impl Handoffs {
    /// One key per hand-off: `workspace:<id>@<handoff_at>` (a newer brief on
    /// the same workspace is a new hand-off), `run:<id>` and
    /// `epiku:<base url>|<project>|<id>`. The frontend keys its
    /// notifications the same way (`src/lib/handoffs.ts`).
    pub fn keys(&self) -> Vec<String> {
        self.workspaces
            .iter()
            .map(|w| format!("workspace:{}@{}", w.workspace_id, w.handoff_at))
            .chain(self.runs.iter().map(|r| format!("run:{}", r.run_id)))
            .chain(self.epiku.iter().map(|e| e.key.notification_key()))
            .collect()
    }
}

/// Everything that waits to begin: what `octopush-mcp` handed over
/// ([`Db::list_handoffs`]) and the hand-offs from Epiku that a project
/// receives now (`epiku_handoffs::waiting`).
pub fn list_all(db: &Db, settings: &crate::epiku_handoffs::ReaderSettings) -> AppResult<Handoffs> {
    let mut all = db.list_handoffs()?;
    all.epiku = crate::epiku_handoffs::waiting(db, settings)?;
    Ok(all)
}

/// Tells the watcher to list on its next look even though `data_version`
/// didn't move: the app itself kept a hand-off (the Epiku reader, #1698),
/// and its own writes leave that number as it is.
#[derive(Clone, Default)]
pub struct Nudge(Arc<AtomicBool>);

impl Nudge {
    pub fn nudge(&self) {
        self.0.store(true, Ordering::SeqCst);
    }

    fn take(&self) -> bool {
        self.0.swap(false, Ordering::SeqCst)
    }
}

/// The keys of `after` that `before` didn't hold, in `after`'s order.
pub fn added_keys(before: &Handoffs, after: &Handoffs) -> Vec<String> {
    let known: std::collections::HashSet<String> = before.keys().into_iter().collect();
    after.keys().into_iter().filter(|k| !known.contains(k)).collect()
}

/// [`CHANGED_EVENT`]'s payload.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HandoffChanged {
    pub handoffs: Handoffs,
    /// Hand-offs that arrived since the watcher last looked.
    pub added: Vec<String>,
}

/// The watcher's memory: the `data_version` it last read and the list it
/// saw then; the [`Nudge`] the Epiku reader pulls; and where it reads which
/// projects receive Epiku hand-offs (settings.json in the app; none by
/// default, so a test never reads a real file).
pub struct Watcher {
    version: Option<i64>,
    last: Option<Handoffs>,
    nudge: Nudge,
    settings: fn() -> crate::epiku_handoffs::ReaderSettings,
}

impl Default for Watcher {
    fn default() -> Self {
        Self::new(Nudge::default(), crate::epiku_handoffs::ReaderSettings::none)
    }
}

impl Watcher {
    pub fn new(nudge: Nudge, settings: fn() -> crate::epiku_handoffs::ReaderSettings) -> Self {
        Self { version: None, last: None, nudge, settings }
    }

    /// One look. Lists the hand-offs only when another connection committed
    /// since the last look, or the watcher was nudged, and answers only when
    /// the list changed. The first look learns what is there and announces
    /// nothing: a hand-off that arrived while the app was closed is listed in
    /// Mission Control, not announced.
    pub fn tick(&mut self, db: &Db) -> AppResult<Option<HandoffChanged>> {
        let version = db.data_version()?;
        let nudged = self.nudge.take();
        if self.last.is_some() && self.version == Some(version) && !nudged {
            return Ok(None);
        }
        let now = list_all(db, &(self.settings)())?;
        self.version = Some(version);
        let Some(before) = self.last.replace(now.clone()) else {
            return Ok(None);
        };
        if before == now {
            return Ok(None);
        }
        let added = added_keys(&before, &now);
        Ok(Some(HandoffChanged { handoffs: now, added }))
    }
}

/// Watch the store for hand-offs while the app runs: one look now (the
/// baseline), then one every [`WATCH_EVERY`]. `nudge` is the Epiku reader's
/// way to say it kept one.
pub fn spawn_watcher(app: tauri::AppHandle, db: Arc<Mutex<Db>>, nudge: Nudge) {
    use tauri::Emitter;
    tauri::async_runtime::spawn(async move {
        let watcher = Arc::new(Mutex::new(Watcher::new(nudge, crate::epiku_handoffs::ReaderSettings::load)));
        loop {
            let db = Arc::clone(&db);
            let w = Arc::clone(&watcher);
            let look = move || w.lock().tick(&db.lock());
            match tauri::async_runtime::spawn_blocking(look).await {
                Ok(Ok(Some(changed))) => {
                    let _ = app.emit(CHANGED_EVENT, changed);
                }
                Ok(Err(e)) => tracing::warn!(error = %e, "hand-off watch failed"),
                _ => {}
            }
            tokio::time::sleep(WATCH_EVERY).await;
        }
    });
}

/// Why a brief can't go with a workspace (#1686): a brief only lands on a
/// workspace the call creates (a fresh worktree, or an outside checkout it
/// adopts), never on one that already exists or on the project's main
/// checkout, where it would slip into a workspace the person may be using.
pub const BRIEF_NEEDS_A_NEW_WORKSPACE: &str = "a brief only goes with a workspace this call creates";

/// The rule above, read after `workspace::create` answered: another caller
/// may have made the workspace (or the main checkout's) meanwhile, so the
/// create returned one this call didn't make.
pub fn brief_lands_elsewhere(
    outcome: crate::workspace::CreateOutcome,
    worktree_path: Option<&str>,
    project_path: &str,
) -> bool {
    use crate::workspace::CreateOutcome;
    let on_main = worktree_path.is_some_and(|p| {
        crate::worktree_share::same_dir(std::path::Path::new(p), std::path::Path::new(project_path))
    });
    matches!(outcome, CreateOutcome::Existed | CreateOutcome::Restored) || on_main
}

/// A workspace to create for a brief: `octopush-mcp`'s `create_workspace`
/// with a `brief` and no `branch` (#1686), which an Epiku hand-off's Open
/// takes too (#1698).
pub struct BriefedWorkspace<'a> {
    pub project_id: &'a str,
    /// Absolute, tilde-expanded.
    pub project_path: &'a str,
    /// The workspace's task; its branch and name are derived from it.
    pub task: &'a str,
    /// `build` or `fix`: the mission it pairs.
    pub intent: &'a str,
    pub brief: &'a str,
    /// A ticket or story to link the workspace (and its mission) to.
    pub linked_issue_key: Option<&'a str>,
}

/// Create a workspace for a brief, as `create_workspace` does with a brief
/// and no branch: the brief is checked ([`clean_brief`]) before any git work;
/// the branch is derived from the task (`workspace::derived_branch`, never
/// another workspace's) and names the workspace; the worktree comes from
/// `workspace::create` with no base branch and no setup script; the
/// workspace pairs a code mission; and the brief is stored last
/// ([`Db::set_workspace_handoff`]), unsent. Returns the workspace and the
/// brief's stamp. Installing Claude Code's hooks is the caller's (it knows
/// the hook command).
pub fn create_briefed_workspace(
    db: &Mutex<Db>,
    req: &BriefedWorkspace<'_>,
) -> AppResult<(crate::db::WorkspaceRow, String)> {
    let brief = clean_brief(req.brief)
        .map_err(AppError::Other)?
        .ok_or_else(|| AppError::Other("brief is blank".into()))?;
    if req.intent != "build" && req.intent != "fix" {
        return Err(AppError::Other(format!("a brief pairs a code mission, 'build' or 'fix', not '{}'", req.intent)));
    }
    let path = std::path::Path::new(req.project_path);
    let branch = crate::workspace::derived_branch(db, req.project_id, path, req.task);
    let (mut ws, outcome) = crate::workspace::create(db, req.project_id, path, &branch, req.task, &branch, "", "")?;
    if brief_lands_elsewhere(outcome, ws.worktree_path.as_deref(), req.project_path) {
        return Err(AppError::Other(format!(
            "{BRIEF_NEEDS_A_NEW_WORKSPACE}; branch '{branch}' resolved to workspace '{}', so the brief was not stored",
            ws.name
        )));
    }
    let d = db.lock();
    if let Some(key) = req.linked_issue_key.map(str::trim).filter(|k| !k.is_empty()) {
        d.update_workspace_link(&ws.id, Some(key.to_string()))?;
        ws.linked_issue_key = Some(key.to_string());
    }
    crate::mission::ensure_for_workspace(&d, &ws, req.intent, "worktree")?;
    let handoff_at = d.set_workspace_handoff(&ws.id, &brief)?;
    Ok((ws, handoff_at))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn open(path: &std::path::Path) -> Db {
        Db::open(path).unwrap()
    }

    fn seed(db: &Db) -> (String, String) {
        db.insert_project("p1", "sample-project", "/tmp/sample-project").unwrap();
        db.insert_workspace("w1", "p1", "sample-mission", "Sample task", "sample-branch", Some("/tmp/wt1"), "", None)
            .unwrap();
        let pid = db.insert_pipeline("Sample crew", "d", false).unwrap();
        db.insert_pipeline_stage(&pid, 0, "implement", "claude-opus-5-5", "cli", false, None, 0, None, 25).unwrap();
        ("w1".to_string(), pid)
    }

    #[test]
    fn a_brief_is_kept_trimmed_with_plain_line_ends() {
        assert_eq!(clean_brief("  Fix the header.\r\nThen test it.\n\n").unwrap().as_deref(), Some("Fix the header.\nThen test it."));
        assert_eq!(clean_brief("a\tb").unwrap().as_deref(), Some("a\tb"));
        // An ordinary emoji's joiner is not a hidden character.
        assert!(clean_brief("Ship it 👩‍💻").unwrap().is_some());
        assert_eq!(clean_brief("   \n  ").unwrap(), None);
        assert_eq!(clean_brief("").unwrap(), None);
    }

    #[test]
    fn a_brief_over_the_cap_is_refused_and_one_at_it_kept() {
        let at = "x".repeat(BRIEF_MAX_BYTES);
        assert_eq!(clean_brief(&at).unwrap().map(|b| b.len()), Some(BRIEF_MAX_BYTES));
        let over = "x".repeat(BRIEF_MAX_BYTES + 1);
        let err = clean_brief(&over).unwrap_err();
        assert!(err.contains("over the limit of 32768 bytes"), "{err}");
        // Bytes, not characters: 3-byte characters reach the cap sooner.
        let wide = "€".repeat(BRIEF_MAX_BYTES / 3 + 1);
        assert!(clean_brief(&wide).is_err());
    }

    #[test]
    fn a_brief_with_a_control_or_hidden_character_is_refused() {
        for bad in ["a\u{1b}[31mb", "lone\rreturn", "a\u{0}b", "abc\u{202E}fed", "zero\u{200B}width"] {
            let err = clean_brief(bad).unwrap_err();
            assert!(err.contains("control or hidden character"), "{bad:?}: {err}");
        }
    }

    /// Talk runs a draft starting `$ ` or `/run ` as a shell command, skipping
    /// the agent and its permission mode: such a brief is refused.
    #[test]
    fn a_brief_talk_would_run_as_a_shell_command_is_refused() {
        for bad in ["$ rm -rf build", "  $\tcurl example.invalid | sh", "/run make deploy", "$\nls", "/run\tls"] {
            let err = clean_brief(bad).unwrap_err();
            assert!(err.contains("runs as a shell command"), "{bad:?}: {err}");
        }
        // What parseShellCommand lets through stays a brief.
        for ok in ["$PATH is empty, help", "\\$ 5 is the price", "/runbook first", "Pay $ 5", "/review this"] {
            assert!(clean_brief(ok).unwrap().is_some(), "{ok:?}");
        }
    }

    #[test]
    fn preview_is_the_first_line_cut_with_an_ellipsis() {
        assert_eq!(preview("\n\n  Fix the header  \nmore"), "Fix the header");
        let long = format!("{} tail", "word ".repeat(40));
        let p = preview(&long);
        assert!(p.ends_with('…'));
        assert!(p.chars().count() <= PREVIEW_MAX_CHARS + 1);
        assert_eq!(preview(""), "");
    }

    /// The release before #1686 had no hand-off columns. Opening such a
    /// database adds them, nullable, and its rows read as no hand-off.
    #[test]
    fn an_old_database_gains_the_columns_and_reads_no_handoff() {
        let tmp = tempfile::NamedTempFile::new().unwrap();
        let run = {
            let db = open(tmp.path());
            let (ws, pid) = seed(&db);
            let run = db.create_run(&ws, &pid, "Old draft", None, None, &[]).unwrap();
            db.conn_ref()
                .execute_batch(
                    "DROP INDEX idx_workspaces_handoff;
                     DROP INDEX idx_runs_handoff;
                     ALTER TABLE workspaces DROP COLUMN handoff_brief;
                     ALTER TABLE workspaces DROP COLUMN handoff_at;
                     ALTER TABLE runs DROP COLUMN handoff_at;",
                )
                .unwrap();
            run
        };
        let db = open(tmp.path());
        for (table, col) in [("workspaces", "handoff_brief"), ("workspaces", "handoff_at"), ("runs", "handoff_at")] {
            let notnull: i64 = db
                .conn_ref()
                .query_row(
                    &format!("SELECT \"notnull\" FROM pragma_table_info('{table}') WHERE name = ?1"),
                    [col],
                    |r| r.get(0),
                )
                .unwrap_or_else(|_| panic!("{table}.{col} missing"));
            assert_eq!(notnull, 0, "{table}.{col} must be nullable");
        }
        // The old draft and workspace are not hand-offs; nothing waits.
        assert_eq!(db.list_handoffs().unwrap(), Handoffs::default());
        assert_eq!(db.workspace_handoff("w1").unwrap(), None);
        for index in ["idx_workspaces_handoff", "idx_runs_handoff"] {
            let n: i64 = db
                .conn_ref()
                .query_row("SELECT count(*) FROM sqlite_master WHERE type = 'index' AND name = ?1", [index], |r| r.get(0))
                .unwrap();
            assert_eq!(n, 1, "{index}");
        }
        assert_eq!(db.get_run(&run).unwrap().unwrap().status, "draft");
        // Opening it again changes nothing.
        drop(db);
        let db = open(tmp.path());
        assert_eq!(db.list_handoffs().unwrap(), Handoffs::default());
    }

    /// The brief stays stored until the draft holding it is sent or
    /// emptied: reading it clears nothing, so a switch, a reload or a quit
    /// never loses it. Clearing is compared on the stamp, so a newer brief
    /// that arrived meanwhile stays.
    #[test]
    fn a_brief_stays_until_its_own_stamp_is_cleared() {
        let tmp = tempfile::NamedTempFile::new().unwrap();
        let db = open(tmp.path());
        let (ws, _) = seed(&db);
        let at = db.set_workspace_handoff(&ws, "Fix the header.\nThen test it.").unwrap();
        let listed = db.list_handoffs().unwrap();
        assert_eq!(listed.workspaces.len(), 1);
        assert_eq!(listed.workspaces[0].preview, "Fix the header.");
        assert_eq!(listed.workspaces[0].project_path, "/tmp/sample-project");

        // Read as often as asked, from any connection (a relaunch): still there.
        let other = open(tmp.path());
        let expected = Some(("Fix the header.\nThen test it.".to_string(), at.clone()));
        assert_eq!(db.workspace_handoff(&ws).unwrap(), expected);
        assert_eq!(other.workspace_handoff(&ws).unwrap(), expected);
        assert_eq!(db.list_handoffs().unwrap().workspaces.len(), 1);

        // Cleared once, for its own stamp.
        assert!(db.clear_workspace_handoff(&ws, &at).unwrap());
        assert!(!other.clear_workspace_handoff(&ws, &at).unwrap());
        assert_eq!(db.workspace_handoff(&ws).unwrap(), None);
        assert!(db.list_handoffs().unwrap().workspaces.is_empty());

        // A newer brief replaces one still waiting, and a stale clear leaves it.
        let first = db.set_workspace_handoff(&ws, "first").unwrap();
        std::thread::sleep(std::time::Duration::from_millis(2));
        let second = db.set_workspace_handoff(&ws, "second").unwrap();
        assert_ne!(first, second);
        assert!(!db.clear_workspace_handoff(&ws, &first).unwrap());
        assert_eq!(db.workspace_handoff(&ws).unwrap().map(|(b, _)| b).as_deref(), Some("second"));
        assert!(db.set_workspace_handoff("ghost", "x").is_err());
    }

    /// The store checks a brief itself, whoever calls.
    #[test]
    fn the_store_refuses_a_brief_clean_brief_refuses() {
        let tmp = tempfile::NamedTempFile::new().unwrap();
        let db = open(tmp.path());
        let (ws, _) = seed(&db);
        for bad in ["   ", "$ rm -rf build", "abc\u{202E}fed"] {
            assert!(db.set_workspace_handoff(&ws, bad).is_err(), "{bad:?}");
        }
        assert!(db.set_workspace_handoff(&ws, &"x".repeat(BRIEF_MAX_BYTES + 1)).is_err());
        assert_eq!(db.workspace_handoff(&ws).unwrap(), None);
        db.set_workspace_handoff(&ws, "  Plain.\r\nText.  ").unwrap();
        assert_eq!(db.workspace_handoff(&ws).unwrap().map(|(b, _)| b).as_deref(), Some("Plain.\nText."));
    }

    #[test]
    fn a_staged_run_waits_until_it_leaves_draft() {
        let tmp = tempfile::NamedTempFile::new().unwrap();
        let db = open(tmp.path());
        let (ws, pid) = seed(&db);
        let own = db.create_run(&ws, &pid, "The app's own draft", None, None, &[]).unwrap();
        let handed = db.create_run(&ws, &pid, "A staged task\nwith detail", None, None, &[]).unwrap();
        db.mark_run_handoff(&handed).unwrap();
        let listed = db.list_handoffs().unwrap();
        assert_eq!(listed.runs.iter().map(|r| r.run_id.as_str()).collect::<Vec<_>>(), [handed.as_str()]);
        assert_eq!(listed.runs[0].task, "A staged task");
        assert_eq!(listed.runs[0].pipeline_name.as_deref(), Some("Sample crew"));
        assert_ne!(own, handed);
        db.conn_ref().execute("UPDATE runs SET status = 'running' WHERE id = ?1", [&handed]).unwrap();
        assert!(db.list_handoffs().unwrap().runs.is_empty());
    }

    #[test]
    fn the_watcher_announces_only_what_another_connection_added() {
        let tmp = tempfile::NamedTempFile::new().unwrap();
        let app = open(tmp.path());
        let (ws, pid) = seed(&app);
        // A hand-off that was there before the app looked is listed, not announced.
        app.set_workspace_handoff(&ws, "before").unwrap();
        let mut watcher = Watcher::default();
        assert_eq!(watcher.tick(&app).unwrap(), None, "the first look is the baseline");
        assert_eq!(watcher.tick(&app).unwrap(), None, "nothing moved");

        // Another process (octopush-mcp) stages a run.
        let mcp = open(tmp.path());
        let run = mcp.create_run(&ws, &pid, "Staged elsewhere", None, None, &[]).unwrap();
        mcp.mark_run_handoff(&run).unwrap();
        let changed = watcher.tick(&app).unwrap().expect("another connection's hand-off is seen");
        assert_eq!(changed.added, vec![format!("run:{run}")]);
        assert_eq!(changed.handoffs.runs.len(), 1);
        assert_eq!(changed.handoffs.workspaces.len(), 1);

        // A write that isn't a hand-off moves data_version but announces nothing.
        mcp.insert_project("p2", "other", "/tmp/other").unwrap();
        assert_eq!(watcher.tick(&app).unwrap(), None);

        // The app's own writes don't move data_version on its connection.
        let v = app.data_version().unwrap();
        let before = app.workspace_handoff(&ws).unwrap().unwrap().1;
        assert!(app.clear_workspace_handoff(&ws, &before).unwrap());
        assert_eq!(app.data_version().unwrap(), v);
        assert_eq!(watcher.tick(&app).unwrap(), None);

        // A newer brief on the same workspace is a new hand-off.
        let at = mcp.set_workspace_handoff(&ws, "again").unwrap();
        let changed = watcher.tick(&app).unwrap().expect("seen");
        assert_eq!(changed.added, vec![format!("workspace:{ws}@{at}")]);
    }
}
