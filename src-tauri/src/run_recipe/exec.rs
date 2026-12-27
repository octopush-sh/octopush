//! Running a recipe (#1310): every kind through a path that already exists
//! and already carries its guards. Nothing here starts a process itself.
//!
//! - **static**: the in-process, read-only [`preview`](super::preview)
//!   server, on loopback, on the workspace's ports. It runs no command.
//! - **web-dev**: [`gate`](super::gate) first, then the command's paths
//!   (`talk_guard::Reach`, as an agent's command), then the background
//!   path of #1160, `TalkProcs::start`, in one of the workspace's
//!   conversations: its mode, its sandbox (seatbelt, fail-closed), a
//!   ship-nothing mission's process barrier, the posture read again once
//!   the process exists, the 5-process cap, Stop and the panel all apply.
//! - **cli** and **tests**: the same gate and path check, then the normal
//!   command path, `chat_engine::run_confined`: sandboxed when the mission
//!   or Plan only says so, behind the barrier in a ship-nothing mission,
//!   bounded by a timeout, and stopped by [`stop`].

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};

use parking_lot::Mutex;
use serde::Serialize;

use super::{command_line, folder, gate, preview, recipe_run, risky_scripts, NamedPort, Recipe, RecipeKind, RecipePort};
use crate::db::Db;
use crate::talk_procs::{Posture, PostureSource, StartSpec};
use crate::workspace_ports::PortBlock;

/// How long a CLI recipe may run, in seconds.
const CLI_TIMEOUT_SECS: u64 = 120;
/// How long a test run may take, in seconds.
const TESTS_TIMEOUT_SECS: u64 = 600;
/// How much of a run's output the dialog gets: its end.
const OUTPUT_TAIL: usize = 16 * 1024;

/// How a start came out.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase", tag = "outcome")]
pub enum Outcome {
    /// A static site the preview server serves.
    #[serde(rename_all = "camelCase")]
    Serving { url: String, port: u16 },
    /// A dev server started in the background (#1160), in `thread_id`.
    #[serde(rename_all = "camelCase")]
    Started { thread_id: String, proc_id: String, port: u16, running: bool, exit_code: Option<i32>, output: String },
    /// A CLI or test run that ended (or was stopped), and the end of what it printed.
    #[serde(rename_all = "camelCase")]
    Ran { ok: bool, stopped: bool, output: String },
    /// Not run, and why.
    #[serde(rename_all = "camelCase")]
    Refused { message: String },
}

fn refused(message: impl Into<String>) -> Outcome {
    Outcome::Refused { message: message.into() }
}

/// Where a recipe runs: the workspace, the conversation it runs in, and the
/// posture it runs under.
#[derive(Clone, Debug)]
pub struct Context {
    pub workspace_id: String,
    /// The workspace's folder.
    pub root: PathBuf,
    pub thread_id: String,
    /// The conversation's posture now (`chat_engine::thread_posture`): its
    /// mode in force, the mission's ship-nothing and sandbox.
    pub posture: Posture,
    /// The mission's write roots when it is sandboxed (`Some([])`: read-only).
    pub mission_roots: Option<Vec<String>>,
    pub ports: Option<PortBlock>,
}

impl Context {
    /// The write roots a command runs under: Plan only's read-only
    /// profile, else the mission's (`None`: not sandboxed).
    pub fn exec_roots(&self) -> Option<Vec<String>> {
        crate::permissions::exec_roots(self.posture.mode, self.mission_roots.as_deref())
    }
}

/// The [`Context`] for running in `thread_id`, which must be one of
/// `workspace_id`'s conversations. A mission that can't be read is the
/// strictest: read-only.
pub fn context(db: &Arc<Mutex<Db>>, workspace_id: &str, root: &Path, thread_id: &str) -> Result<Context, String> {
    let owner = db.lock().chat_thread_workspace(thread_id).map_err(|e| e.to_string())?;
    if owner.as_deref() != Some(workspace_id) {
        return Err("Not run: that conversation isn't in this workspace.".to_string());
    }
    let posture = crate::chat_engine::thread_posture(db, thread_id);
    let mission = db.lock().active_mission_for_workspace(workspace_id);
    let mission_roots = match mission {
        Ok(Some(m)) => crate::orchestrator::sandbox::sandbox_write_roots(&m.git_isolation, &m.exec_isolation, &root.to_string_lossy()),
        Ok(None) => None,
        Err(_) => Some(Vec::new()),
    };
    let ports = crate::workspace_ports::ensure(&db.lock(), workspace_id);
    Ok(Context { workspace_id: workspace_id.to_string(), root: root.to_path_buf(), thread_id: thread_id.to_string(), posture, mission_roots, ports })
}

/// The ports of a block, in order. Pure.
fn block_ports(block: PortBlock) -> Vec<u16> {
    (0..block.count).filter_map(|i| block.base.checked_add(i)).collect()
}

/// Why a recipe's fixed port can't be used: it must be one of the
/// workspace's block (#1219), so a recipe never takes another workspace's
/// port or one outside the range. Pure.
fn fixed_port(p: u16, ports: Option<PortBlock>) -> Result<u16, String> {
    match ports {
        Some(b) if block_ports(b).contains(&p) => Ok(p),
        Some(b) => Err(format!(
            "Not run: the recipe asks for port {p}, outside this workspace's ports ({}\u{2013}{}). Use \"workspace\" or one of those ports.",
            b.base,
            b.base.saturating_add(b.count.saturating_sub(1))
        )),
        None => Err(format!("Not run: the recipe asks for port {p}, and this workspace has no ports to check it against.")),
    }
}

/// The port a recipe gets: the workspace's first, or its fixed one when
/// that is in the workspace's block. `Ok(None)` without a block and no
/// fixed port. Pure.
pub fn port_for(recipe: &Recipe, ports: Option<PortBlock>) -> Result<Option<u16>, String> {
    match recipe.port {
        Some(RecipePort::Fixed(p)) => fixed_port(p, ports).map(Some),
        Some(RecipePort::Named(NamedPort::Workspace)) | None => Ok(ports.map(|b| b.base)),
    }
}

/// The ports a static preview may take, in order: its fixed one (in the
/// block), else the workspace's block. Pure.
pub fn preview_ports(recipe: &Recipe, ports: Option<PortBlock>) -> Result<Vec<u16>, String> {
    match (recipe.port, ports) {
        (Some(RecipePort::Fixed(p)), _) => fixed_port(p, ports).map(|p| vec![p]),
        (_, Some(b)) => Ok(block_ports(b)),
        (_, None) => Ok(Vec::new()),
    }
}

/// The recipe's folder, canonical, when it is inside the workspace: a
/// folder that is a link leading out of it (or a name inside one) is
/// refused, so nothing starts outside the workspace.
pub fn confined_folder(root: &Path, recipe: &Recipe) -> Result<PathBuf, String> {
    let root = std::fs::canonicalize(root).map_err(|e| format!("Not run: the workspace folder can't be read ({e})."))?;
    let at = std::fs::canonicalize(folder(&root, recipe)).map_err(|_| format!("Not run: its folder {} isn't there.", recipe.cwd))?;
    if !at.starts_with(&root) || !at.is_dir() {
        return Err(format!("Not run: its folder {} leads outside the workspace (through a link).", recipe.cwd));
    }
    Ok(at)
}

/// What a dev recipe starts as on the background path (#1160): the
/// conversation, its posture as it starts and as it is once the process
/// exists, the sandbox's write roots, its folder, and the workspace's
/// ports, with `PORT` too (Next.js, Create React App and most Node servers
/// read it). Pure.
pub fn background_spec(ctx: &Context, cwd: &Path, command: String, port: u16, posture_now: PostureSource) -> StartSpec {
    let mut env = ctx.ports.map(|b| b.env()).unwrap_or_default();
    env.push(("PORT".to_string(), port.to_string()));
    StartSpec {
        thread_id: ctx.thread_id.clone(),
        workspace_id: ctx.workspace_id.clone(),
        workspace_path: ctx.root.to_string_lossy().into_owned(),
        command,
        cwd: cwd.to_string_lossy().into_owned(),
        env,
        posture: ctx.posture,
        posture_now,
        cancel: None,
        sandbox_roots: ctx.exec_roots(),
    }
}

/// Why the command's paths stop it, as an agent's command would ask: a
/// path outside the workspace, a credentials location, a place that runs
/// code, a link that leads out (`talk_guard::Reach::command_card`). `None`
/// when they don't.
async fn reach_refusal(db: &Arc<Mutex<Db>>, ctx: &Context, command: &str, cwd: &Path) -> Option<String> {
    let main = crate::talk_guard::project_root(db, &ctx.workspace_id);
    let reach = crate::talk_guard::Reach::of_workspace(&ctx.root, main.as_deref());
    let card = reach.checked(|| reach.command_card(None, command, Some(cwd), &[])).await?;
    Some(format!(
        "Not run: the command {}. A run recipe runs only what stays inside the workspace; run it yourself in a terminal if you mean it.",
        card.reason
    ))
}

/// The end of `text`, at most [`OUTPUT_TAIL`] bytes, on a character boundary. Pure.
pub fn tail(text: &str) -> String {
    if text.len() <= OUTPUT_TAIL {
        return text.to_string();
    }
    let mut at = text.len() - OUTPUT_TAIL;
    while !text.is_char_boundary(at) {
        at += 1;
    }
    format!("…\n{}", &text[at..])
}

fn running() -> &'static Mutex<HashMap<String, Arc<AtomicBool>>> {
    static RUNNING: OnceLock<Mutex<HashMap<String, Arc<AtomicBool>>>> = OnceLock::new();
    RUNNING.get_or_init(|| Mutex::new(HashMap::new()))
}

/// A workspace's one foreground recipe run, unregistered when it ends.
struct Run {
    workspace_id: String,
    cancel: Arc<AtomicBool>,
}

impl Run {
    /// Register a run for `workspace_id`, unless one runs there already.
    fn begin(workspace_id: &str) -> Option<Run> {
        let mut map = running().lock();
        if map.contains_key(workspace_id) {
            return None;
        }
        let cancel = Arc::new(AtomicBool::new(false));
        map.insert(workspace_id.to_string(), Arc::clone(&cancel));
        Some(Run { workspace_id: workspace_id.to_string(), cancel })
    }
}

impl Drop for Run {
    fn drop(&mut self) {
        let mut map = running().lock();
        if map.get(&self.workspace_id).is_some_and(|c| Arc::ptr_eq(c, &self.cancel)) {
            map.remove(&self.workspace_id);
        }
    }
}

/// Stop `workspace_id`'s CLI or test run: its process group is killed.
/// Whether one was running.
pub fn stop(workspace_id: &str) -> bool {
    match running().lock().get(workspace_id) {
        Some(cancel) => {
            cancel.store(true, Ordering::Relaxed);
            true
        }
        None => false,
    }
}

/// Stop every CLI or test run (the app is quitting).
pub fn stop_all() {
    for cancel in running().lock().values() {
        cancel.store(true, Ordering::Relaxed);
    }
}

/// Serve a static recipe. Needs no conversation: it runs no command.
pub fn serve_static(db: &Arc<Mutex<Db>>, workspace_id: &str, root: &Path, recipe: &Recipe) -> Outcome {
    if let Err(why) = super::validate(recipe) {
        return refused(why);
    }
    let ports = match preview_ports(recipe, crate::workspace_ports::ensure(&db.lock(), workspace_id)) {
        Ok(ports) => ports,
        Err(why) => return refused(why),
    };
    if ports.is_empty() {
        return refused("Not served: this workspace has no block of ports to serve it on.");
    }
    let entry = recipe.target.as_deref().unwrap_or("index.html");
    match preview::serve(workspace_id, root, &folder(root, recipe), entry, &ports) {
        Ok(s) => Outcome::Serving { url: s.url, port: s.port },
        Err(why) => refused(why),
    }
}

/// What a recipe's command meets before its paths are checked: its folder
/// stays inside the workspace ([`confined_folder`]), the package scripts its
/// line runs hold nothing risky (the line alone doesn't show them), and the
/// agent's gate lets it through. The folder, canonical. Pure but for reads.
pub fn preflight(ctx: &Context, recipe: &Recipe, command: &str, background: bool) -> Result<PathBuf, String> {
    let cwd = confined_folder(&ctx.root, recipe)?;
    let run = recipe_run(&ctx.root, recipe);
    if let Some(why) = risky_scripts(&run) {
        return Err(why);
    }
    // A container escapes the sandbox, and may publish only the workspace's ports.
    if let Some(why) = super::containers_refusal(&ctx.root, recipe, &run, ctx.ports, ctx.exec_roots().is_some()) {
        return Err(format!("Not run: {why}. Run it yourself in a terminal if you mean it."));
    }
    gate(command, background, &ctx.posture, ctx.mission_roots.as_deref())?;
    Ok(cwd)
}

/// Start a dev recipe in the background, in `ctx`'s conversation.
pub async fn start_dev(app: &tauri::AppHandle, state: &crate::state::AppState, ctx: &Context, recipe: &Recipe) -> Outcome {
    let port = match port_for(recipe, ctx.ports) {
        Ok(Some(port)) => port,
        Ok(None) => return refused("Not started: this workspace has no block of ports to give its dev server."),
        Err(why) => return refused(why),
    };
    let Some(command) = command_line(recipe, Some(port), false) else { return refused("Not started: the recipe has no command.") };
    let cwd = match preflight(ctx, recipe, &command, true) {
        Ok(cwd) => cwd,
        Err(why) => return refused(why),
    };
    if let Some(why) = reach_refusal(&state.db, ctx, &command, &cwd).await {
        return refused(why);
    }
    state.chat.wire_procs(app);
    let posture_now: PostureSource = {
        let (db, thread) = (Arc::clone(&state.db), ctx.thread_id.clone());
        Arc::new(move || crate::chat_engine::thread_posture(&db, &thread))
    };
    let mut spec = background_spec(ctx, &cwd, command, port, posture_now);
    // Spring Boot and ASP.NET Core take their port from the environment.
    spec.env.extend(super::port_env(recipe, port));
    let procs = Arc::clone(&state.chat.procs);
    match tokio::task::spawn_blocking(move || procs.start(spec)).await {
        Ok(Ok(started)) => Outcome::Started {
            thread_id: ctx.thread_id.clone(),
            proc_id: started.view.id.clone(),
            port,
            running: started.view.running,
            exit_code: started.view.exit_code,
            output: tail(&started.output),
        },
        Ok(Err(why)) => refused(why),
        Err(e) => refused(format!("Not started: {e}")),
    }
}

/// Run a CLI or test recipe to its end on the normal command path.
pub async fn run_once(state: &crate::state::AppState, ctx: &Context, recipe: &Recipe) -> Outcome {
    let port = match port_for(recipe, ctx.ports) {
        Ok(port) => port,
        Err(why) => return refused(why),
    };
    let Some(command) = command_line(recipe, port, true) else { return refused("Not run: the recipe has no command.") };
    if let Err(why) = preflight(ctx, recipe, &command, false) {
        return refused(why);
    }
    if let Some(why) = reach_refusal(&state.db, ctx, &command, &ctx.root).await {
        return refused(why);
    }
    let Some(run) = Run::begin(&ctx.workspace_id) else {
        return refused("Not run: this workspace is already running a recipe. Stop it first.");
    };
    let timeout = if recipe.kind == RecipeKind::Tests { TESTS_TIMEOUT_SECS } else { CLI_TIMEOUT_SECS };
    let input = serde_json::json!({ "command": command, "timeout_secs": timeout });
    let (output, exit) = crate::chat_engine::run_confined_exit(&ctx.root, &input, ctx.exec_roots(), &run.cancel, ctx.posture.ships_nothing).await;
    let stopped = run.cancel.load(Ordering::Relaxed);
    drop(run);
    came_out(&output, exit, stopped)
}

/// How a run came out: one that was never started didn't fail. Pure.
fn came_out(output: &str, exit: Option<i32>, stopped: bool) -> Outcome {
    if crate::chat_engine::never_started(exit, output) {
        return refused(output);
    }
    Outcome::Ran { ok: exit == Some(0) && !stopped, stopped, output: tail(output) }
}

/// Run `recipe` for the workspace `workspace_id` at `root`, in the
/// conversation `thread_id` (every kind but static needs one).
pub async fn start(app: &tauri::AppHandle, state: &crate::state::AppState, workspace_id: &str, root: &Path, thread_id: Option<&str>, recipe: &Recipe) -> Outcome {
    if let Err(why) = super::validate(recipe) {
        return refused(why);
    }
    // What runs is what the dialog showed: the project unchanged since.
    if let Err(why) = super::check_print(root, recipe) {
        return refused(why);
    }
    if recipe.kind == RecipeKind::Static {
        return serve_static(&state.db, workspace_id, root, recipe);
    }
    let Some(thread_id) = thread_id else { return refused("Not run: a recipe that runs a command runs in one of the workspace's conversations.") };
    let ctx = match context(&state.db, workspace_id, root, thread_id) {
        Ok(ctx) => ctx,
        Err(why) => return refused(why),
    };
    match recipe.kind {
        RecipeKind::WebDev => start_dev(app, state, &ctx, recipe).await,
        RecipeKind::Cli | RecipeKind::Tests => run_once(state, &ctx, recipe).await,
        RecipeKind::Static | RecipeKind::Unknown => refused("There is nothing to run."),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::permissions::Mode;
    use crate::run_recipe::{infer, WORKSPACE_PORT};

    const EDIT: Posture = Posture { mode: Mode::Edit, ships_nothing: false, sandboxed: false };

    fn ctx(root: &Path, posture: Posture, mission_roots: Option<Vec<String>>) -> Context {
        Context {
            workspace_id: "w-1".into(),
            root: root.to_path_buf(),
            thread_id: "t-recipe".into(),
            posture,
            mission_roots,
            ports: Some(PortBlock::new(40070)),
        }
    }

    fn vite(root: &Path) -> Recipe {
        std::fs::write(root.join("package.json"), r#"{"scripts":{"dev":"vite"},"devDependencies":{"vite":"6"}}"#).unwrap();
        std::fs::create_dir_all(root.join("node_modules")).unwrap();
        infer(root).remove(0)
    }

    #[test]
    fn a_dev_recipe_starts_on_the_background_path_with_the_conversations_posture() {
        let ws = tempfile::TempDir::new().unwrap();
        let recipe = vite(ws.path());
        assert_eq!(recipe.kind, RecipeKind::WebDev);
        let sandboxed = Posture { mode: Mode::Ask, ships_nothing: true, sandboxed: true };
        let roots = vec![ws.path().to_string_lossy().into_owned()];
        let c = ctx(ws.path(), sandboxed, Some(roots.clone()));
        let port = port_for(&recipe, c.ports).unwrap().unwrap();
        assert_eq!(port, 40070);
        let command = command_line(&recipe, Some(port), false).unwrap();
        assert_eq!(command, "npm run dev -- --port 40070");
        // The gate it meets first lets it through in Ask first: the dialog's yes.
        assert_eq!(gate(&command, true, &c.posture, c.mission_roots.as_deref()), Ok(()));
        let cwd = preflight(&c, &recipe, &command, true).unwrap();
        let spec = background_spec(&c, &cwd, command, port, Arc::new(move || sandboxed));
        assert_eq!((spec.thread_id.as_str(), spec.workspace_id.as_str()), ("t-recipe", "w-1"));
        assert_eq!(spec.posture, sandboxed);
        assert_eq!((spec.posture_now)(), sandboxed);
        // The mission's sandbox, the workspace's ports and PORT.
        assert_eq!(spec.sandbox_roots, Some(roots));
        let env: HashMap<String, String> = spec.env.iter().cloned().collect();
        assert_eq!(env.get("OCTOPUSH_PORT").map(String::as_str), Some("40070"));
        assert_eq!(env.get("PORT").map(String::as_str), Some("40070"));
        assert_eq!(spec.cwd, ws.path().canonicalize().unwrap().to_string_lossy());
        // Plan only: the read-only profile, and the gate refuses the start.
        let plan = Posture { mode: Mode::Plan, ..EDIT };
        let c = ctx(ws.path(), plan, None);
        assert_eq!(c.exec_roots(), Some(Vec::new()));
        assert!(gate("npm run dev -- --port 40070", true, &c.posture, None).unwrap_err().contains("Plan only"));
    }

    #[test]
    fn ports_come_from_the_recipe_or_the_workspace_block() {
        let mut r = Recipe::new(RecipeKind::Static, "x", ".");
        r.port = Some(WORKSPACE_PORT);
        let block = Some(PortBlock::new(40020));
        assert_eq!(port_for(&r, block), Ok(Some(40020)));
        assert_eq!(preview_ports(&r, block), Ok((40020u16..40030).collect::<Vec<u16>>()));
        assert_eq!(preview_ports(&r, None), Ok(Vec::new()));
        // A fixed port inside the block is kept.
        r.port = Some(RecipePort::Fixed(40025));
        assert_eq!((port_for(&r, block), preview_ports(&r, block)), (Ok(Some(40025)), Ok(vec![40025])));
        // One outside it, another workspace's included, is refused.
        for outside in [8080, 3000, 40030, 40019] {
            r.port = Some(RecipePort::Fixed(outside));
            let why = port_for(&r, block).unwrap_err();
            assert!(why.contains(&format!("port {outside}, outside this workspace's ports (40020\u{2013}40029)")), "{why}");
            assert_eq!(preview_ports(&r, block), Err(why));
        }
        assert!(port_for(&r, None).unwrap_err().contains("no ports to check it against"));
        assert_eq!(tail("short"), "short");
        let long = "é".repeat(OUTPUT_TAIL);
        assert!(tail(&long).len() <= OUTPUT_TAIL + 4 && tail(&long).starts_with('…'));
    }

    #[test]
    fn one_foreground_run_per_workspace_and_stop_reaches_it() {
        let first = Run::begin("w-run").unwrap();
        assert!(Run::begin("w-run").is_none());
        assert!(stop("w-run"));
        assert!(first.cancel.load(Ordering::Relaxed));
        drop(first);
        assert!(!stop("w-run"));
        assert!(Run::begin("w-run").is_some());
        // Quitting stops every run.
        let a = Run::begin("w-quit-a").unwrap();
        let b = Run::begin("w-quit-b").unwrap();
        stop_all();
        assert!(a.cancel.load(Ordering::Relaxed) && b.cancel.load(Ordering::Relaxed));
    }

    /// A test run that was never started is no failed run.
    #[test]
    fn a_run_that_never_started_is_not_one_that_failed() {
        let ran = |ok: bool, stopped: bool, output: &str| Outcome::Ran { ok, stopped, output: output.into() };
        for why in [
            crate::orchestrator::sandbox::not_started("macOS says \u{201c}Error reading string\u{201d}"),
            "Sandbox unavailable \u{2014} refusing to run the command unconfined: x".to_string(),
        ] {
            assert_eq!(came_out(&why, None, false), Outcome::Refused { message: why.clone() });
            // Its own words, from one that ran.
            assert_eq!(came_out(&why, Some(1), false), ran(false, false, &why));
        }
        assert_eq!(came_out("3 passed", Some(0), false), ran(true, false, "3 passed"));
        assert_eq!(came_out("3 failed", Some(1), false), ran(false, false, "3 failed"));
        let timed_out = "Command timed out after 5s and was killed.";
        assert_eq!(came_out(timed_out, None, false), ran(false, false, timed_out));
        let stopped = "Command stopped by the director.";
        assert_eq!(came_out(stopped, None, true), ran(false, true, stopped));
    }

    #[test]
    fn a_recipe_folder_that_links_out_of_the_workspace_runs_nothing() {
        let outside = tempfile::TempDir::new().unwrap();
        std::fs::write(outside.path().join("package.json"), r#"{"scripts":{"dev":"vite"},"devDependencies":{"vite":"6"}}"#).unwrap();
        let ws = tempfile::TempDir::new().unwrap();
        std::fs::create_dir(ws.path().join("site")).unwrap();
        std::os::unix::fs::symlink(outside.path(), ws.path().join("web")).unwrap();
        let mut recipe = Recipe::new(RecipeKind::WebDev, "dev", "web").command("npm run dev");
        recipe.port = Some(WORKSPACE_PORT);
        let why = confined_folder(ws.path(), &recipe).unwrap_err();
        assert!(why.contains("leads outside the workspace"), "{why}");
        let c = ctx(ws.path(), EDIT, None);
        assert_eq!(preflight(&c, &recipe, "npm run dev", true), Err(why));
        // A real folder inside is fine, and comes back canonical.
        recipe.cwd = "site".into();
        assert_eq!(confined_folder(ws.path(), &recipe), Ok(ws.path().canonicalize().unwrap().join("site")));
        recipe.cwd = "missing".into();
        assert!(confined_folder(ws.path(), &recipe).unwrap_err().contains("isn't there"));
    }

    #[test]
    fn archiving_deleting_and_quitting_stop_a_workspaces_recipes() {
        // What runs for a workspace stops with it.
        let ws = tempfile::TempDir::new().unwrap();
        std::fs::write(ws.path().join("index.html"), "<h1>x</h1>").unwrap();
        let port = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap().local_addr().unwrap().port();
        preview::serve("w-archived", ws.path(), ws.path(), "index.html", &[port]).unwrap();
        let run = Run::begin("w-archived").unwrap();
        crate::commands::stop_workspace_recipes("w-archived");
        assert!(preview::serving("w-archived").is_none());
        assert!(run.cancel.load(Ordering::Relaxed));
        // Archive (one or the merged ones), delete and quit all reach it.
        let commands = include_str!("../commands.rs");
        let body = |from: &str| {
            let at = commands.find(from).unwrap_or_else(|| panic!("{from} is gone"));
            &commands[at..at + commands[at..].find("\n}\n").unwrap()]
        };
        assert!(body("async fn close_workspace_procs(").contains("stop_workspace_recipes(workspace_id);"));
        assert!(body("pub async fn archive_workspace(").contains("close_workspace_procs(&state, &workspace_id).await;"));
        assert!(body("pub async fn archive_merged_workspaces(").contains("close_workspace_procs(&state, &id).await;"));
        let delete = body("pub async fn delete_workspace(");
        assert!(delete.contains("stop_workspace_recipes(&workspace_id);"), "{delete}");
        assert!(delete.contains("meta_delete(&crate::run_recipe::confirmed_key(&workspace_id))"), "{delete}");
        let lib = include_str!("../lib.rs");
        let exit = &lib[lib.find("tauri::RunEvent::Exit => {").unwrap()..];
        let exit = &exit[..exit.find("\n        }\n").unwrap()];
        assert!(exit.contains("run_recipe::preview::stop_all();") && exit.contains("run_recipe::exec::stop_all();"), "{exit}");
    }

    #[test]
    fn a_risky_package_script_behind_the_line_stops_the_start() {
        let ws = tempfile::TempDir::new().unwrap();
        std::fs::write(ws.path().join("package.json"), r#"{"scripts":{"predev":"rm -rf ~/x","dev":"vite","nuke":"git push -f"}}"#).unwrap();
        let c = ctx(ws.path(), EDIT, None);
        // A repo's run.json can name `npm run dev` and hide a `predev`, or name any script.
        for line in ["npm run dev", "npm run nuke"] {
            let recipe = Recipe::new(RecipeKind::WebDev, "dev", ".").command(line);
            let why = preflight(&c, &recipe, line, true).unwrap_err();
            assert!(why.contains("Octopush doesn't start a script that does more than serve"), "{why}");
        }
    }

    #[test]
    fn a_compose_recipe_runs_only_unsandboxed_and_on_the_workspaces_ports() {
        let ws = tempfile::TempDir::new().unwrap();
        let compose = |ports: &str| std::fs::write(ws.path().join("compose.yaml"), format!("services:\n  web:\n    image: nginx\n    ports:\n      - \"{ports}\"\n")).unwrap();
        compose("${OCTOPUSH_PORT}:80");
        let recipe = infer(ws.path()).remove(0);
        assert_eq!((recipe.command.as_deref(), recipe.port), (Some("docker compose up"), Some(WORKSPACE_PORT)));
        let c = ctx(ws.path(), EDIT, None);
        assert!(preflight(&c, &recipe, "docker compose up", true).is_ok());
        // A sandboxed mission, or Plan only: a container would escape it.
        let sandboxed = ctx(ws.path(), Posture { sandboxed: true, ..EDIT }, Some(vec![ws.path().to_string_lossy().into_owned()]));
        let why = preflight(&sandboxed, &recipe, "docker compose up", true).unwrap_err();
        assert!(why.contains("Docker runs its containers outside the sandbox"), "{why}");
        // A port outside the workspace's block (40070 to 40079), or no block.
        compose("5432:5432");
        let why = preflight(&c, &recipe, "docker compose up", true).unwrap_err();
        assert!(why.contains("service web publishes port 5432, outside this workspace's ports (40070\u{2013}40079)"), "{why}");
        compose("40075:80");
        assert!(preflight(&c, &recipe, "docker compose up", true).is_ok());
        let blockless = Context { ports: None, ..ctx(ws.path(), EDIT, None) };
        assert!(preflight(&blockless, &recipe, "docker compose up", true).unwrap_err().contains("no ports to check it against"));
        // A file that changed into one Octopush doesn't read stops it too.
        std::fs::write(ws.path().join("compose.yaml"), "services:\n  web:\n    image: nginx\n    privileged: true\n").unwrap();
        assert!(preflight(&c, &recipe, "docker compose up", true).unwrap_err().contains("privileged"));
    }

    #[test]
    fn spring_boot_and_asp_net_get_the_port_in_their_environment() {
        let recipe = |line: &str| Recipe::new(RecipeKind::WebDev, "x", ".").command(line);
        let env = |line: &str| crate::run_recipe::port_env(&recipe(line), 40070);
        // Spring Boot binds every interface unless it is told the address too.
        let spring = [("SERVER_PORT".to_string(), "40070".to_string()), ("SERVER_ADDRESS".to_string(), "127.0.0.1".to_string())];
        assert_eq!(env("./mvnw spring-boot:run"), spring);
        assert_eq!(env("gradle --no-daemon bootRun"), spring);
        assert_eq!(env("dotnet run --no-launch-profile"), [("ASPNETCORE_URLS".to_string(), "http://127.0.0.1:40070".to_string())]);
        assert!(env("npm run dev").is_empty() && env("docker compose up").is_empty());
    }

    #[cfg(unix)]
    mod e2e {
        use super::*;
        use crate::talk_procs::TalkProcs;
        use serial_test::serial;
        use std::time::{Duration, Instant};

        fn procs_on(d: &crate::talk_procs::e2e::Daemon) -> Arc<TalkProcs> {
            let procs = Arc::new(TalkProcs::new());
            procs.set_client(Some(crate::pty_client::DaemonClient::connect_to(d.sock.to_str().unwrap()).unwrap()));
            procs.set_store(Some(d.tmp.path().join("talk-procs")));
            procs
        }

        fn read_until(procs: &Arc<TalkProcs>, thread: &str, id: &str, needle: &str) -> String {
            let deadline = Instant::now() + Duration::from_secs(15);
            loop {
                let out = procs.read(thread, id, None).unwrap();
                if out.contains(needle) {
                    return out;
                }
                assert!(Instant::now() < deadline, "{needle:?} never came: {out}");
                std::thread::sleep(Duration::from_millis(100));
            }
        }

        /// A dev recipe goes through the gate and starts on #1160's
        /// background path: its own terminal in the daemon, in its folder,
        /// with the workspace's port as OCTOPUSH_PORT and PORT, listed for
        /// the conversation and stopped with its group.
        #[test]
        #[serial]
        fn a_dev_recipe_runs_in_the_background_with_the_workspace_port() {
            let d = crate::talk_procs::e2e::boot();
            let procs = procs_on(&d);
            let ws = tempfile::TempDir::new().unwrap();
            let root = ws.path().canonicalize().unwrap();
            std::fs::create_dir_all(root.join("web")).unwrap();
            let mut recipe = Recipe::new(RecipeKind::WebDev, "dev server", "web")
                .command("echo \"serving port=$PORT count=$OCTOPUSH_PORT_COUNT flag=$OCTOPUSH_PORT at=$PWD\"; sleep 300");
            recipe.port = Some(WORKSPACE_PORT);
            let c = ctx(&root, EDIT, None);
            let port = port_for(&recipe, c.ports).unwrap().unwrap();
            let command = command_line(&recipe, Some(port), false).unwrap();
            let cwd = preflight(&c, &recipe, &command, true).unwrap();
            let started = procs.start(background_spec(&c, &cwd, command, port, Arc::new(|| EDIT))).unwrap();
            assert!(started.view.running, "{:?}", started.view);
            let out = read_until(&procs, "t-recipe", &started.view.id, "serving");
            // PORT and OCTOPUSH_PORT_COUNT come from its environment; the
            // placeholder was put in the command's text before the checks.
            assert!(out.contains(&format!("serving port=40070 count=10 flag=40070 at={}", root.join("web").display())), "{out}");
            assert!(procs.list("t-recipe").iter().any(|p| p.id == started.view.id && p.running));
            let stopped = procs.stop("t-recipe", &started.view.id).unwrap();
            assert!(stopped.stopped && !stopped.running, "{stopped:?}");
        }

        /// The background path's own guard holds for a recipe too: a
        /// conversation that turned Plan only while it was starting kills
        /// it before its command runs.
        #[test]
        #[serial]
        fn a_stricter_posture_while_it_starts_stops_a_dev_recipe() {
            let d = crate::talk_procs::e2e::boot();
            let procs = procs_on(&d);
            let ws = tempfile::TempDir::new().unwrap();
            let root = ws.path().canonicalize().unwrap();
            let marker = root.join("ran");
            let mut recipe = Recipe::new(RecipeKind::WebDev, "dev server", ".").command(format!("touch '{}'; sleep 300", marker.display()));
            recipe.port = Some(WORKSPACE_PORT);
            let c = ctx(&root, EDIT, None);
            let command = command_line(&recipe, Some(40070), false).unwrap();
            let plan = Posture { mode: Mode::Plan, ..EDIT };
            let why = procs.start(background_spec(&c, &root, command, 40070, Arc::new(move || plan))).err().expect("refused");
            assert!(why.contains("Plan only"), "{why}");
            std::thread::sleep(Duration::from_millis(300));
            assert!(!marker.exists(), "its command never ran");
        }
    }
}
