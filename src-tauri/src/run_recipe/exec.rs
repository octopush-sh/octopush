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

use super::{command_line, folder, gate, preview, NamedPort, Recipe, RecipeKind, RecipePort};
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

/// The port a recipe gets: its fixed one, else the workspace's. Pure.
pub fn port_for(recipe: &Recipe, ports: Option<PortBlock>) -> Option<u16> {
    match recipe.port {
        Some(RecipePort::Fixed(p)) => Some(p),
        Some(RecipePort::Named(NamedPort::Workspace)) | None => ports.map(|b| b.base),
    }
}

/// The ports a static preview may take, in order: its fixed one, else the
/// workspace's block. Pure.
pub fn preview_ports(recipe: &Recipe, ports: Option<PortBlock>) -> Vec<u16> {
    match (recipe.port, ports) {
        (Some(RecipePort::Fixed(p)), _) => vec![p],
        (_, Some(b)) => (0..b.count).filter_map(|i| b.base.checked_add(i)).collect(),
        (_, None) => Vec::new(),
    }
}

/// What a dev recipe starts as on the background path (#1160): the
/// conversation, its posture as it starts and as it is once the process
/// exists, the sandbox's write roots, its folder, and the workspace's
/// ports, with `PORT` too (Next.js, Create React App and most Node servers
/// read it). Pure.
pub fn background_spec(ctx: &Context, recipe: &Recipe, command: String, port: u16, posture_now: PostureSource) -> StartSpec {
    let mut env = ctx.ports.map(|b| b.env()).unwrap_or_default();
    env.push(("PORT".to_string(), port.to_string()));
    StartSpec {
        thread_id: ctx.thread_id.clone(),
        workspace_id: ctx.workspace_id.clone(),
        workspace_path: ctx.root.to_string_lossy().into_owned(),
        command,
        cwd: folder(&ctx.root, recipe).to_string_lossy().into_owned(),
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

/// Serve a static recipe. Needs no conversation: it runs no command.
pub fn serve_static(db: &Arc<Mutex<Db>>, workspace_id: &str, root: &Path, recipe: &Recipe) -> Outcome {
    if let Err(why) = super::validate(recipe) {
        return refused(why);
    }
    let ports = preview_ports(recipe, crate::workspace_ports::ensure(&db.lock(), workspace_id));
    if ports.is_empty() {
        return refused("Not served: this workspace has no block of ports to serve it on.");
    }
    let entry = recipe.target.as_deref().unwrap_or("index.html");
    match preview::serve(workspace_id, root, &folder(root, recipe), entry, &ports) {
        Ok(s) => Outcome::Serving { url: s.url, port: s.port },
        Err(why) => refused(why),
    }
}

/// Start a dev recipe in the background, in `ctx`'s conversation.
pub async fn start_dev(app: &tauri::AppHandle, state: &crate::state::AppState, ctx: &Context, recipe: &Recipe) -> Outcome {
    let Some(port) = port_for(recipe, ctx.ports) else {
        return refused("Not started: this workspace has no block of ports to give its dev server.");
    };
    let Some(command) = command_line(recipe, Some(port), false) else { return refused("Not started: the recipe has no command.") };
    if let Err(why) = gate(&command, true, &ctx.posture, ctx.mission_roots.as_deref()) {
        return refused(why);
    }
    let cwd = folder(&ctx.root, recipe);
    if let Some(why) = reach_refusal(&state.db, ctx, &command, &cwd).await {
        return refused(why);
    }
    state.chat.wire_procs(app);
    let posture_now: PostureSource = {
        let (db, thread) = (Arc::clone(&state.db), ctx.thread_id.clone());
        Arc::new(move || crate::chat_engine::thread_posture(&db, &thread))
    };
    let spec = background_spec(ctx, recipe, command, port, posture_now);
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
    let port = port_for(recipe, ctx.ports);
    let Some(command) = command_line(recipe, port, true) else { return refused("Not run: the recipe has no command.") };
    if let Err(why) = gate(&command, false, &ctx.posture, ctx.mission_roots.as_deref()) {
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
    let (output, ok) = crate::chat_engine::run_confined(&ctx.root, &input, ctx.exec_roots(), &run.cancel, ctx.posture.ships_nothing).await;
    let stopped = run.cancel.load(Ordering::Relaxed);
    drop(run);
    Outcome::Ran { ok: ok && !stopped, stopped, output: tail(&output) }
}

/// Run `recipe` for the workspace `workspace_id` at `root`, in the
/// conversation `thread_id` (every kind but static needs one).
pub async fn start(app: &tauri::AppHandle, state: &crate::state::AppState, workspace_id: &str, root: &Path, thread_id: Option<&str>, recipe: &Recipe) -> Outcome {
    if let Err(why) = super::validate(recipe) {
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
        let port = port_for(&recipe, c.ports).unwrap();
        assert_eq!(port, 40070);
        let command = command_line(&recipe, Some(port), false).unwrap();
        assert_eq!(command, "npm run dev -- --port 40070");
        // The gate it meets first lets it through in Ask first: the dialog's yes.
        assert_eq!(gate(&command, true, &c.posture, c.mission_roots.as_deref()), Ok(()));
        let spec = background_spec(&c, &recipe, command, port, Arc::new(move || sandboxed));
        assert_eq!((spec.thread_id.as_str(), spec.workspace_id.as_str()), ("t-recipe", "w-1"));
        assert_eq!(spec.posture, sandboxed);
        assert_eq!((spec.posture_now)(), sandboxed);
        // The mission's sandbox, the workspace's ports and PORT.
        assert_eq!(spec.sandbox_roots, Some(roots));
        let env: HashMap<String, String> = spec.env.iter().cloned().collect();
        assert_eq!(env.get("OCTOPUSH_PORT").map(String::as_str), Some("40070"));
        assert_eq!(env.get("PORT").map(String::as_str), Some("40070"));
        assert_eq!(spec.cwd, ws.path().to_string_lossy());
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
        assert_eq!(port_for(&r, block), Some(40020));
        assert_eq!(preview_ports(&r, block), (40020u16..40030).collect::<Vec<u16>>());
        assert!(preview_ports(&r, None).is_empty());
        r.port = Some(RecipePort::Fixed(8080));
        assert_eq!((port_for(&r, block), preview_ports(&r, block)), (Some(8080), vec![8080]));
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
            let port = port_for(&recipe, c.ports).unwrap();
            let command = command_line(&recipe, Some(port), false).unwrap();
            gate(&command, true, &c.posture, None).unwrap();
            let started = procs.start(background_spec(&c, &recipe, command, port, Arc::new(|| EDIT))).unwrap();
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
            let why = procs.start(background_spec(&c, &recipe, command, 40070, Arc::new(move || plan))).err().expect("refused");
            assert!(why.contains("Plan only"), "{why}");
            std::thread::sleep(Duration::from_millis(300));
            assert!(!marker.exists(), "its command never ran");
        }
    }
}
