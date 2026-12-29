//! The process barrier of a run that ships nothing (#1238, slice 2).
//!
//! The command check (`permissions::decide`) reads the commands an agent
//! asks for, not the processes they start: a release script that pushes
//! three calls deep is a command the check never sees. So every process such
//! a run's stages spawn starts behind this barrier. Only a run nobody watches
//! is one (`orchestrator::launch::run_ships_nothing`): no mission puts a
//! person's own work behind it any more (#2155), so the parts below that
//! belong to terminals, Talk and Review have nothing to hold until they are
//! removed. What is still open from before that is let through
//! ([`Caller`]).
//!
//! - **PATH shims**, first on its PATH ([`SHIMMED`]): one small script per
//!   program the ship-nothing check has a rule for. Each hands its
//!   arguments to `octopush-mcp barrier`, which reads them with that same
//!   check (`permissions::shim_refusal`) and, when the call ships nothing,
//!   runs the real program, found by absolute path when the shims were
//!   written, outside the workspace and the shims' own folder. A shim never
//!   searches PATH. A refused call exits 1 with one line on stderr. The git
//!   shim refuses every push outright, runs git's own commands only (never
//!   an alias), takes display and identity settings only from `-c`, and
//!   runs git with every setting that can run a program turned off, from
//!   whichever config it comes ([`git_call`]).
//! - **A push rewrite**, for a git the shims don't reach (one named by its
//!   full path): `GIT_CONFIG_*` entries that rewrite a push URL to a path
//!   that can't exist ([`PUSH_BASE`], `url.<base>.pushInsteadOf` with an
//!   empty prefix, which every URL starts with, and the usual schemes),
//!   whichever remote `git push` picks. Git takes the longest matching
//!   prefix and never rewrites a remote's own `pushurl`, so a longer
//!   `pushInsteadOf` or a `pushurl` in a config file wins over it; the check
//!   refuses setting either.
//! - **A token scrub**: the publish and deploy tokens in [`SCRUBBED`] are
//!   removed from the environment, `credential.helper` is set empty (so no
//!   saved credential, the keychain's included, reaches git), and
//!   `GIT_ASKPASS`/`SSH_ASKPASS` name a refuser. The user's keychain and
//!   files are never touched.
//! - **Credential blinds** (#1790, [`BLINDS`]), for a cargo, glab or podman
//!   the shims don't reach: each tool's own switch for where it finds its
//!   sign-in names something that holds none. The shim gives the user's back
//!   for a call the check allowed ([`given_back`]).
//!
//! - **Package scripts** run in a shell of the barrier's
//!   (`npm_config_script_shell`, [`script_shell`]) that puts the shims back
//!   ahead of the `node_modules/.bin` npm, pnpm and Yarn 1 put first.
//! - **Terminals opened before the posture changed** are restarted behind it
//!   where the OS says they sat ([`unheld_cwd`], [`read_shell`]; the app's
//!   sweep is `commands::restart_unheld_terminals`), once per posture change
//!   and never the shell the app itself put behind it unless the OS says it
//!   started outside ([`Ledger`], #1713, #1720).
//! - **Each terminal proves it** (#1787): a zsh terminal's last startup
//!   file reports what it left through a private terminal sequence carrying
//!   the spawn's nonce and the shell's own pid ([`zsh_finish`],
//!   [`NONCE_ENV`]), the PTY reader scans for it ([`ReportScanner`]), and
//!   the ledger keeps a [`Proof`] per
//!   terminal, which only ever writes a line in the pane: a proof never
//!   restarts a terminal. A bash, sh or dash terminal starts through the
//!   barrier's login wrapper (#1788, [`spawn_shell`], [`shell_files`]),
//!   whose finish step does the same after the user's files.
//!
//! The shims live in the app's data folder, one read-only folder per
//! workspace, checked and rewritten where they differ each time a barrier
//! is built. What stays out of reach is in `docs/FEATURES.md` ("Ship
//! nothing"): chiefly a program that opens its own connection.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

/// The programs a ship-nothing workspace's PATH shims stand in for: git and
/// the hosted git CLIs, package publishers, image and cluster tools, the
/// builds that deploy, remote shells and copies, tunnels, and hosted deploy
/// and cloud CLIs. Each has a rule in the ship-nothing check
/// (`permissions::shim_knows`). Interpreters and HTTP clients aren't
/// shimmed: what they send is their own connection. Claude Code's shim
/// starts it behind the ship-nothing guard instead (`ship_guard::GUARDED`,
/// #1792).
pub const SHIMMED: &[&str] = &[
    "claude",
    "git", "gh", "glab", "hub",
    "npm", "pnpm", "yarn", "bun", "npx", "pnpx", "bunx", "cargo", "poetry", "uv", "uvx", "twine", "gem",
    "docker", "podman", "docker-compose", "podman-compose", "kubectl", "oc", "helm", "terraform", "tofu",
    "mvn", "gradle",
    "ssh", "scp", "sftp", "rsync", "autossh", "cloudflared", "ngrok", "lt", "localtunnel", "bore", "zrok", "tailscale",
    "vercel", "now", "netlify", "ntl", "fly", "flyctl", "heroku", "firebase", "wrangler", "railway", "surge", "pulumi",
    "serverless", "sls", "cdk", "eb", "aws", "gcloud", "gsutil", "bq", "az", "doctl",
];

/// The tokens a ship-nothing workspace's processes start without: the ones
/// git hosts, package registries and deploy services read from the
/// environment to publish or deploy.
pub const SCRUBBED: &[&str] = &[
    "GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GITLAB_TOKEN", "GL_TOKEN",
    "GITLAB_PRIVATE_TOKEN", "BITBUCKET_TOKEN", "HOMEBREW_GITHUB_API_TOKEN",
    "NPM_TOKEN", "NODE_AUTH_TOKEN", "YARN_NPM_AUTH_TOKEN", "CARGO_REGISTRY_TOKEN", "TWINE_PASSWORD",
    "POETRY_PYPI_TOKEN_PYPI", "UV_PUBLISH_TOKEN", "UV_PUBLISH_PASSWORD", "FLIT_PASSWORD", "GEM_HOST_API_KEY",
    "VERCEL_TOKEN", "NETLIFY_AUTH_TOKEN", "FLY_API_TOKEN", "FLY_ACCESS_TOKEN", "HEROKU_API_KEY", "FIREBASE_TOKEN",
    "CLOUDFLARE_API_TOKEN", "CLOUDFLARE_API_KEY", "CF_API_TOKEN", "RAILWAY_TOKEN", "RAILWAY_API_TOKEN", "SURGE_TOKEN",
    "PULUMI_ACCESS_TOKEN", "DIGITALOCEAN_ACCESS_TOKEN", "DOCKERHUB_TOKEN", "CR_PAT",
];

/// Where a blind keeps the user's own value of its switch
/// (`<KEPT_PREFIX><name>`), which a shim gives back for a call the check
/// allowed ([`given_back`]). Only a [`BLINDS`] switch ever has one: a
/// [`SCRUBBED`] token is never kept under any name, and every report counts
/// a kept one as a token still set ([`scrubbed_names`]).
const KEPT_PREFIX: &str = "OCTOPUSH_SHIP_NOTHING_KEPT_";

/// What a blind sets its switch to.
#[derive(Clone, Copy, Debug, PartialEq)]
enum BlindTo {
    /// The barrier's blind folder itself ([`BLIND`]), which holds no tool's
    /// own config file.
    Folder,
    /// A file of the blind folder ([`blind_files`]).
    File(&'static str),
    /// A fixed absolute path, which holds no space.
    Fixed(&'static str),
}

/// A credential blind (#1790): a tool's own documented switch for where it
/// finds its sign-in, pointed at something of the barrier's that holds none,
/// so the real tool reached outside the shims (by full path, or with the
/// shims not first on PATH) finds no credential. It stops an accident, not a
/// process that looks for the sign-in on purpose. Every switch here is
/// path-valued, never a secret: the user's own value is kept
/// ([`KEPT_PREFIX`]) and given back by the shim of one of `tools` for a call
/// the check allowed ([`given_back`]). A variable that holds a token is no
/// blind: it stays in [`SCRUBBED`], is never kept and an allowed call gets
/// it unset.
#[derive(Debug)]
struct Blind {
    name: &'static str,
    to: BlindTo,
    tools: &'static [&'static str],
}

impl Blind {
    /// What the switch is set to, the blind folder being `folder`.
    fn value(&self, folder: &Path) -> String {
        match self.to {
            BlindTo::Folder => folder.to_string_lossy().into_owned(),
            BlindTo::File(name) => folder.join(name).to_string_lossy().into_owned(),
            BlindTo::Fixed(path) => path.to_string(),
        }
    }
}

/// The blind folder, beside the shims ([`Barrier::folders`]).
const BLIND: &str = "blind";
/// The blind folder's registry auth file with no sign-in, for podman.
const BLIND_AUTH: &str = "auth.json";
/// cargo's credential provider behind the barrier: a program that exits 1
/// and prints nothing, so cargo gets no token and sends none (cargo then says
/// "EOF while parsing a value"). A system path with no space, since cargo
/// splits a provider list read from a variable on spaces, and not under
/// `~/.octopush/`, which a first-build stage can't read
/// (`secret_places::HOME_SECRETS`).
const REFUSING_PROVIDER: &str = "/usr/bin/false";

/// The credential blinds (#1790). gh is not one: a Claude Code stage's Bash
/// tool can rebuild PATH and reach the real gh, whose reads (`gh pr view`,
/// `gh issue view`) a blind would stop with its sign-in, so it stays behind
/// the shims only (docs/FEATURES.md, "Ship nothing: credential blinds"). Nor
/// are npm and pnpm: an empty user config would hide the registry, proxy and
/// certificate settings with the sign-in, and nothing would install (#2041).
const BLINDS: &[Blind] = &[
    Blind { name: "GLAB_CONFIG_DIR", to: BlindTo::Folder, tools: &["glab"] },
    Blind { name: "REGISTRY_AUTH_FILE", to: BlindTo::File(BLIND_AUTH), tools: &["podman", "podman-compose"] },
    // crates.io's provider, and the global list, whose last entry wins: the
    // barrier's is its only one.
    Blind { name: "CARGO_REGISTRY_CREDENTIAL_PROVIDER", to: BlindTo::Fixed(REFUSING_PROVIDER), tools: &["cargo"] },
    Blind { name: "CARGO_REGISTRY_GLOBAL_CREDENTIAL_PROVIDERS", to: BlindTo::Fixed(REFUSING_PROVIDER), tools: &["cargo"] },
];

/// The blind folder's one file: a registry auth file with no sign-in.
fn blind_files() -> Vec<(String, String)> {
    vec![(BLIND_AUTH.to_string(), "{\"auths\":{}}\n".to_string())]
}

/// The variable a blind keeps the user's value of `name` in.
fn kept_name(name: &str) -> String {
    format!("{KEPT_PREFIX}{name}")
}

/// The variables no spawn behind the barrier may hold: each [`SCRUBBED`]
/// token, and a kept copy of one, which no code of the barrier writes, so
/// one that is set counts as a token still set in every report. Pure.
fn scrubbed_names() -> Vec<String> {
    SCRUBBED.iter().map(|n| n.to_string()).chain(SCRUBBED.iter().map(|n| kept_name(n))).collect()
}

/// What the shim of `tool` changes in the real program's environment for a
/// call the check allowed (#1790), `env` being the shim's own and `folder`
/// the blind folder: each blind of the tool back to the user's kept value,
/// or unset, unless the switch holds another value already (one the user
/// set since, for this call or this shell); and every [`SCRUBBED`] token,
/// and any kept copy of one, unset (`None`). A token is never given back.
/// Pure.
fn given_back(tool: &str, folder: &Path, env: &dyn Fn(&str) -> Option<std::ffi::OsString>) -> Vec<(String, Option<std::ffi::OsString>)> {
    let mut changes: Vec<(String, Option<std::ffi::OsString>)> = BLINDS
        .iter()
        .filter(|b| b.tools.contains(&tool) && env(b.name).is_none_or(|now| now == *b.value(folder)))
        .map(|b| (b.name.to_string(), env(&kept_name(b.name))))
        .collect();
    changes.extend(scrubbed_names().into_iter().map(|name| (name, None)));
    changes
}

/// Apply [`given_back`] to `command`, from this process's environment, for
/// the shims in `bin`.
fn give_back(command: &mut std::process::Command, tool: &str, bin: &Path) {
    for (name, value) in given_back(tool, &bin.with_file_name(BLIND), &|name| std::env::var_os(name)) {
        match value {
            Some(value) => command.env(name, value),
            None => command.env_remove(name),
        };
    }
}

/// Where every push URL is rewritten to: a path under `/dev/null`, which is
/// a device, so nothing can ever exist below it.
pub const PUSH_BASE: &str = "/dev/null/octopush-ship-nothing-refuses-push/";

/// The URL prefixes the push rewrite names: the empty one, which every URL
/// starts with, and the usual forms besides, so a git that read the empty
/// one differently still rewrites them.
const PUSH_PREFIXES: &[&str] = &["", "https://", "http://", "ssh://", "git://", "file://", "git@", "/"];

/// `octopush-mcp`'s mode for a shim's call.
pub const HELPER_MODE: &str = "barrier";

/// The argument that asks the helper to prove it knows [`HELPER_MODE`], and
/// its answer. An older `octopush-mcp` would serve MCP on the program's
/// input instead, so it is asked before any shim names it. Version 3
/// starts `claude` behind the guard (#1792); an older helper would run it
/// unguarded, so it isn't named.
pub const PROBE: &str = "--probe";
pub const PROBE_REPLY: &str = "octopush-ship-nothing-barrier 3";

/// The refuser `GIT_ASKPASS` and `SSH_ASKPASS` name.
const ASKPASS: &str = "#!/bin/sh\n\
# Octopush: this workspace's mission ships nothing. Written by the app; read-only.\n\
printf '%s\\n' 'Octopush: this mission ships nothing, so no credential is asked for here.' >&2\n\
exit 1\n";

/// One installed barrier: the folders and the refuser its spawns name.
#[derive(Clone, Debug, PartialEq)]
pub struct Barrier {
    /// The workspace's shim folder, first on PATH.
    bin: PathBuf,
    /// The refuser `GIT_ASKPASS` and `SSH_ASKPASS` name.
    askpass: PathBuf,
    /// The zsh startup folder a terminal's `ZDOTDIR` names ([`zsh_files`]).
    zdotdir: PathBuf,
    /// The shell package scripts run in (`npm_config_script_shell`,
    /// [`script_shell`]), which puts the shims back ahead of
    /// `node_modules/.bin`.
    script_shell: PathBuf,
    /// The workspace's login wrapper folder (`shell-<key>/`,
    /// [`shell_files`]): the wrapper a terminal's spawn names as its shell,
    /// and bash's, sh's and dash's startup files.
    shell_dir: PathBuf,
    /// The read-only folder the credential blinds name ([`BLINDS`],
    /// [`blind_files`]).
    blind: PathBuf,
    /// The blinded tools this Mac has outside the workspace, each once: what
    /// a terminal says has no sign-in there ([`BLINDED_ENV`]).
    blinded: Vec<&'static str>,
}

/// One install at a time in this process: two would race on the read-only
/// folders.
static INSTALL: parking_lot::Mutex<()> = parking_lot::const_mutex(());

/// The helper this process last proved knows the barrier.
static PROBED: parking_lot::Mutex<Option<PathBuf>> = parking_lot::const_mutex(None);

/// Where the barriers live: the app's data folder. Tests use a folder of
/// their own, per process.
pub(crate) fn root() -> PathBuf {
    #[cfg(not(test))]
    {
        dirs::data_dir().unwrap_or_else(|| PathBuf::from(".")).join("octopush").join("ship-nothing")
    }
    #[cfg(test)]
    {
        std::env::temp_dir().join(format!("octopush-ship-nothing-test-{}", std::process::id()))
    }
}

/// The `octopush-mcp` the shims hand their calls to (and a Claude Code
/// stage's ship-nothing guard hook runs, `ship_guard`).
pub(crate) fn helper() -> Result<PathBuf, String> {
    #[cfg(not(test))]
    {
        crate::mcp_setup::resolve_mcp_binary().map_err(|e| e.to_string())
    }
    #[cfg(test)]
    {
        Ok(crate::test_support::mcp_bin())
    }
}

/// What a terminal of workspace `workspace_id` (a Run terminal, the setup
/// terminal) starts with on top of its own variables: the barrier's
/// ([`Barrier::terminal_env`]) when its mission holds what a person starts
/// there, which none does (#2155, `permissions::mission_ships_nothing`), so
/// nothing. `Err` when the barrier can't be set up: the terminal doesn't start.
pub fn terminal_env_for(db: &parking_lot::Mutex<crate::db::Db>, workspace_id: &str) -> Result<HashMap<String, String>, String> {
    Ok(match barrier_for(db, workspace_id)? {
        Some(barrier) => env_behind(&barrier),
        None => HashMap::new(),
    })
}

/// The barrier of what a person starts in workspace `workspace_id`: `None`,
/// since no mission holds it (#2155, `permissions::mission_ships_nothing`).
/// `Err` when the barrier can't be set up.
pub(crate) fn barrier_for(db: &parking_lot::Mutex<crate::db::Db>, workspace_id: &str) -> Result<Option<Barrier>, String> {
    let (mission, worktree) = {
        let db = db.lock();
        let mission = db.active_mission_for_workspace(workspace_id);
        let worktree = db.get_workspace(workspace_id).ok().flatten().and_then(|w| w.worktree_path);
        (mission, worktree)
    };
    if !crate::permissions::mission_ships_nothing(&mission) {
        return Ok(None);
    }
    let worktree = worktree.ok_or_else(|| NO_WORKTREE.to_string())?;
    Barrier::for_workspace(Path::new(&worktree)).map(Some)
}

/// What the app starts in a folder is held to: a workspace whose mission ships
/// nothing.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Held {
    pub worktree: PathBuf,
    /// Archived, as every workspace of the folder is then: nobody sees it.
    pub archived: bool,
}

/// What to hold what the app starts in the folder `root` to, when a mission
/// there ships nothing; `None` when none does, or `root` is no workspace's
/// worktree (#2080). `Err` when the database can't say.
///
/// The caller has a folder and no workspace's id, and what it starts acts on
/// the folder, so where the answer isn't clear it is the one that holds:
/// - every live workspace of the folder counts, however each writes it
///   (`same_folder::Here`), and one whose mission ships nothing is enough; an
///   archived one beside a live one doesn't count;
/// - with archived ones alone (archived while something still runs there), the
///   missions each had last decide.
///
/// The disk is asked only about the workspaces that can change the answer:
/// none, where no mission ships nothing.
fn held(db: &parking_lot::Mutex<crate::db::Db>, root: &str) -> crate::error::AppResult<Option<Held>> {
    held_by(crate::same_folder::Here::new(root), db)
}

/// [`held`] for the folder `here`.
pub(crate) fn held_by(mut here: crate::same_folder::Here, db: &parking_lot::Mutex<crate::db::Db>) -> crate::error::AppResult<Option<Held>> {
    let rows = db.lock().workspace_folders_held()?;
    let mut first = |archived: bool, ships_nothing: bool| {
        let rows = rows.iter().filter(|(row, held)| row.archived == archived && *held == ships_nothing);
        here.first(rows.map(|(row, _)| (row.worktree.as_str(), Held { worktree: PathBuf::from(&row.worktree), archived })))
    };
    if let Some(live) = first(false, true) {
        return Ok(Some(live));
    }
    if !rows.iter().any(|(row, held)| row.archived && *held) || first(false, false).is_some() {
        return Ok(None);
    }
    Ok(first(true, true))
}

/// [`held`], where what can't be read holds nothing (#2155).
fn held_if_read(db: &parking_lot::Mutex<crate::db::Db>, root: &str) -> Option<Held> {
    held(db, root).unwrap_or(None)
}

/// Whether the mission of a live workspace whose worktree is the folder `path`
/// holds what a person starts there. What can't be read doesn't.
pub fn live_mission_ships_nothing_at(db: &parking_lot::Mutex<crate::db::Db>, path: &str) -> bool {
    let Ok(rows) = db.lock().workspace_folders_held() else { return false };
    let live = rows.iter().filter(|(row, held)| !row.archived && *held);
    crate::same_folder::Here::new(path).first(live.map(|(row, _)| (row.worktree.as_str(), ()))).is_some()
}

/// The barrier Review's own git actions run behind in `root` (#1853):
/// Commit, Amend, Continue, Abort, Fetch, Pull, switching branch and
/// cherry-pick, which otherwise run in the user's login shell. The one of the
/// worktree `root` is held to ([`held`]); `None` for any other folder, as for
/// its terminals. `Err` when the barrier can't be set up: the action doesn't
/// run ([`git_refusal`]).
pub fn review_git_barrier(db: &parking_lot::Mutex<crate::db::Db>, root: &str) -> Result<Option<Barrier>, String> {
    held_if_read(db, root).map(|held| barrier_of(&held)).transpose()
}

/// The barrier of what a folder is held to. Why it couldn't be set up names an
/// archived workspace, which the person can't see.
fn barrier_of(held: &Held) -> Result<Barrier, String> {
    Barrier::for_workspace(&held.worktree).map_err(|why| archived_too(held, why))
}

/// `why` something was refused in a folder that is held, and that its workspace
/// is archived when it is.
pub(crate) fn archived_too(held: &Held, why: String) -> String {
    if held.archived { format!("{why}. {ARCHIVED}") } else { why }
}

/// What a refusal adds in a folder whose workspaces are all archived.
const ARCHIVED: &str = "This folder's workspace is archived: restore it, or open a new one here";

/// Why one of Review's git actions didn't run in a ship-nothing workspace.
pub fn git_refusal(why: &str) -> String {
    format!("This workspace's mission ships nothing, and Review's git couldn't be put behind the process barrier ({why}).")
}

/// [`terminal_env_for`] for a Run session opened on `root`: the barrier of the
/// worktree it is held to ([`held`]); nothing for any other folder.
pub fn terminal_env_for_root(db: &parking_lot::Mutex<crate::db::Db>, root: &str) -> Result<HashMap<String, String>, String> {
    Ok(review_git_barrier(db, root)?.map(|barrier| env_behind(&barrier)).unwrap_or_default())
}

fn env_behind(barrier: &Barrier) -> HashMap<String, String> {
    barrier.terminal_env(&std::env::var("PATH").unwrap_or_default())
}

/// What the sweep (`commands::restart_unheld_terminals`) holds a Run session
/// open on `root` to: its barrier's environment, or why that couldn't be set
/// up. `None` leaves the session as it is: no mission there ships nothing, or
/// the database can't say this time. Nothing new starts here, so what can't be
/// read is no reason to stop what runs; the next round asks again.
pub fn sweep_env_at(db: &parking_lot::Mutex<crate::db::Db>, root: &str) -> Option<Result<HashMap<String, String>, String>> {
    let held = read_this_time(held(db, root))??;
    Some(barrier_of(&held).map(|barrier| env_behind(&barrier)))
}

/// [`sweep_env_at`] for a terminal of workspace `workspace_id`.
pub fn sweep_env_for(db: &parking_lot::Mutex<crate::db::Db>, workspace_id: &str) -> Option<Result<HashMap<String, String>, String>> {
    let (mission, workspace) = {
        let db = db.lock();
        (db.active_mission_for_workspace(workspace_id), db.get_workspace(workspace_id))
    };
    let mission = Ok(read_this_time(mission)?);
    let worktree = read_this_time(workspace)?.and_then(|w| w.worktree_path);
    if !crate::permissions::mission_ships_nothing(&mission) {
        return None;
    }
    let barrier = worktree.ok_or_else(|| NO_WORKTREE.to_string()).and_then(|w| Barrier::for_workspace(Path::new(&w)));
    Some(barrier.map(|barrier| env_behind(&barrier)))
}

fn read_this_time<T>(read: crate::error::AppResult<T>) -> Option<T> {
    read.inspect_err(|e| tracing::warn!(error = %e, "the database can't say what a terminal's mission is; it is left as it is")).ok()
}

const NO_WORKTREE: &str = "the workspace has no worktree";

/// Why a terminal of a ship-nothing workspace didn't start.
pub fn terminal_refusal(why: &str) -> String {
    format!("This workspace's mission ships nothing, and its terminal couldn't be put behind the process barrier ({why}).")
}

/// What Review's push and the PR composer get in a folder that is held
/// ([`held`], #1592).
pub const PUBLISH_REFUSAL: &str = "This mission ships nothing, so Octopush doesn't push or open pull requests from it.";

/// The same in a folder whose only workspace is archived: "this mission" would
/// name one the person can't see.
pub const ARCHIVED_PUBLISH_REFUSAL: &str = "This folder's workspace is archived and its mission ships nothing, so Octopush doesn't push or open pull requests from it. Restore the workspace, or open a new one here.";

/// Refuse a push or a pull request the app itself would start from `root`
/// (#1592) when the folder is held ([`held`], [`PUBLISH_REFUSAL`],
/// [`ARCHIVED_PUBLISH_REFUSAL`]). None is (#2155): the push goes through the
/// secret guard, as in every mission.
pub fn refuse_publish(db: &parking_lot::Mutex<crate::db::Db>, root: &str) -> Result<(), String> {
    match held_if_read(db, root) {
        Some(held) => Err(if held.archived { ARCHIVED_PUBLISH_REFUSAL } else { PUBLISH_REFUSAL }.to_string()),
        None => Ok(()),
    }
}

/// What Review's test drawer runs its command with on top of the app's own
/// environment (#1592): what a Run terminal opened on `root` gets, the
/// workspace's port block (`workspace_ports::ensure_for_root`) and, when its
/// mission ships nothing, the barrier ([`terminal_env_for_root`]). `Err`
/// when the barrier can't be set up: the command doesn't run.
pub fn test_command_env(db: &parking_lot::Mutex<crate::db::Db>, root: &str) -> Result<HashMap<String, String>, String> {
    let mut env = terminal_env_for_root(db, root)?;
    if let Some(block) = crate::workspace_ports::ensure_for_root(db, root) {
        block.apply_env(&mut env);
    }
    Ok(env)
}

/// The `KERN_PROCARGS2` buffer of `pid`. `None` when the OS can't say, and
/// when the buffer comes back exactly `KERN_ARGMAX` long: it may then hold
/// only the tail of what the process has, which would read as another
/// layout (#1773 review).
#[cfg(target_os = "macos")]
fn procargs(pid: u32) -> Option<Vec<u8>> {
    let pid = libc::c_int::try_from(pid).ok()?;
    let mut argmax: libc::c_int = 0;
    let mut size = std::mem::size_of::<libc::c_int>();
    let mut mib = [libc::CTL_KERN, libc::KERN_ARGMAX];
    // SAFETY: `argmax` is a c_int and `size` its size, as KERN_ARGMAX writes.
    let rc = unsafe { libc::sysctl(mib.as_mut_ptr(), 2, (&mut argmax as *mut libc::c_int).cast(), &mut size, std::ptr::null_mut(), 0) };
    if rc != 0 || argmax <= 0 {
        return None;
    }
    let mut buf = vec![0u8; usize::try_from(argmax).ok()?];
    let mut size = buf.len();
    let mut mib = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid];
    // SAFETY: the kernel writes at most `size` bytes, the buffer's length.
    let rc = unsafe { libc::sysctl(mib.as_mut_ptr(), 3, buf.as_mut_ptr().cast(), &mut size, std::ptr::null_mut(), 0) };
    if rc != 0 || size >= buf.len() {
        return None;
    }
    buf.truncate(size);
    Some(buf)
}

/// What a process runs, read from the kernel at once ([`image_of`]) without
/// touching the process: its executable, its arguments (`argv[0]` first; a
/// script run through its `#!` line shows its interpreter, then the
/// script's path) and the environment it started with, each `None` when
/// the OS can't say.
#[derive(Debug, Default)]
struct Image {
    exe: Option<PathBuf>,
    args: Option<Vec<String>>,
    env: Option<Vec<String>>,
}

impl Image {
    /// Whether this is the setup runner at `runner` as the PTY daemon
    /// starts it: its arguments are exactly the runner's ([`runs_runner`]),
    /// and its executable is one `/bin/sh` runs as (`shells`,
    /// [`runner_shells`]), since `argv[0]` is the caller's choice. Pure.
    fn is_runner(&self, runner: &Path, shells: &[PathBuf]) -> bool {
        self.exe.as_ref().is_some_and(|exe| shells.contains(exe)) && self.args.as_deref().is_some_and(|args| runs_runner(args, runner))
    }
}

/// [`Image`] of `pid`: on macOS its executable (`proc_pidpath`) and one
/// `KERN_PROCARGS2` buffer for its arguments and environment, so an exec
/// between reads can't pair one program's environment with another's
/// arguments; the executable is read again after the buffer and dropped
/// when it changed.
#[cfg(target_os = "macos")]
fn image_of(pid: u32) -> Image {
    let exe = exe_of(pid);
    let Some(buf) = procargs(pid) else { return Image::default() };
    let exe = exe.filter(|e| exe_of(pid).as_ref() == Some(e));
    Image { exe, args: procargs_args(&buf).map(|all| all.into_iter().skip(1).collect()), env: procargs_env(&buf) }
}

/// The longest path `proc_pidpath` writes (`PROC_PIDPATHINFO_MAXSIZE`).
#[cfg(target_os = "macos")]
const PIDPATH_MAX: u32 = 4096;

/// The executable `pid` runs, from the kernel (`proc_pidpath`).
#[cfg(target_os = "macos")]
fn exe_of(pid: u32) -> Option<PathBuf> {
    use std::os::unix::ffi::OsStringExt;
    let pid = libc::c_int::try_from(pid).ok()?;
    let mut buf = vec![0u8; PIDPATH_MAX as usize];
    // SAFETY: the kernel writes at most `PIDPATH_MAX` bytes, the buffer's
    // length, and returns how many (0 on failure).
    let wrote = unsafe { libc::proc_pidpath(pid, buf.as_mut_ptr().cast(), PIDPATH_MAX) };
    let wrote = usize::try_from(wrote).ok().filter(|n| *n > 0)?;
    buf.truncate(wrote);
    Some(PathBuf::from(std::ffi::OsString::from_vec(buf)))
}

/// [`Image`] of `pid` on Linux: `/proc/<pid>/exe`, `cmdline` and `environ`,
/// the executable read again after the others and dropped when it changed.
#[cfg(target_os = "linux")]
fn image_of(pid: u32) -> Image {
    let exe_of = |pid: u32| std::fs::read_link(format!("/proc/{pid}/exe")).ok();
    let exe = exe_of(pid);
    let args = std::fs::read(format!("/proc/{pid}/cmdline")).ok().filter(|b| !b.is_empty()).map(|bytes| {
        let bytes = bytes.strip_suffix(&[0u8]).unwrap_or(&bytes[..]);
        bytes.split(|b| *b == 0).map(|a| String::from_utf8_lossy(a).into_owned()).collect::<Vec<_>>()
    });
    let env = std::fs::read(format!("/proc/{pid}/environ")).ok().map(|bytes| {
        bytes.split(|b| *b == 0).filter(|e| !e.is_empty()).map(|e| String::from_utf8_lossy(e).into_owned()).collect::<Vec<_>>()
    });
    let exe = exe.filter(|e| exe_of(pid).as_ref() == Some(e));
    Image { exe, args, env }
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn image_of(_pid: u32) -> Image {
    Image::default()
}

/// The interpreter the runner's `#!` line names (`workspace_setup::RUNNER`).
const RUNNER_SHELL: &str = "/bin/sh";

/// The executables a process started as [`RUNNER_SHELL`] runs as: that
/// file, links resolved (Linux's `/bin/sh` is often a link to `dash`), and
/// on macOS, where `/bin/sh` re-execs as the shell `/private/var/select/sh`
/// links to, that shell too.
fn runner_shells() -> Vec<PathBuf> {
    let selected: &[&str] = if cfg!(target_os = "macos") { &["/private/var/select/sh"] } else { &[] };
    [RUNNER_SHELL].iter().chain(selected).filter_map(|p| std::fs::canonicalize(p).ok()).collect()
}

/// Whether a process started with `args` runs the setup runner at `runner`
/// as the PTY daemon starts it (`runner -l`, run by the kernel through its
/// `#!` line): exactly `[/bin/sh, <runner>, -l]`. Pure.
fn runs_runner(args: &[String], runner: &Path) -> bool {
    matches!(args, [shell, script, login] if shell == RUNNER_SHELL && Path::new(script) == runner && login == "-l")
}

/// Whether `pid`, which runs `image`, is the setup runner at `runner`
/// ([`Image::is_runner`]) and still leads its session, as the shell of a
/// setup terminal does until it hands over to the login shell (an `exec`,
/// which replaces what the process runs).
fn is_runner(pid: u32, image: &Image, runner: &Path) -> bool {
    session_of(pid) == Some(pid) && image.is_runner(runner, &runner_shells())
}

/// The argument count, the executable's path and what follows its padding
/// in a `KERN_PROCARGS2` buffer ([`procargs_env`]). The kernel pads the
/// path with NULs until it and its padding fill a whole number of pointers,
/// so the padding is skipped by that length, never as "every NUL": an
/// empty argument is a NUL too, and skipped with the padding it would make
/// the count end one string late, on the environment's first entry
/// (#1772). `None` when a byte of that padding isn't NUL: the buffer isn't
/// laid out as this reads it. Pure.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn procargs_parts(buf: &[u8]) -> Option<(usize, &[u8], &[u8])> {
    let argc = usize::try_from(i32::from_ne_bytes(buf.get(..4)?.try_into().ok()?)).ok()?;
    let rest = &buf[4..];
    let path_end = rest.iter().position(|b| *b == 0)?;
    let start = (path_end + 1).next_multiple_of(std::mem::size_of::<usize>());
    if rest.get(path_end..start)?.iter().any(|b| *b != 0) {
        return None;
    }
    Some((argc, &rest[..path_end], &rest[start..]))
}

/// The executable's path and the arguments in a `KERN_PROCARGS2` buffer
/// ([`procargs_env`]): exactly the argument count's strings after the
/// path's padding, empty ones included. Pure.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn procargs_args(buf: &[u8]) -> Option<Vec<String>> {
    let (argc, path, body) = procargs_parts(buf)?;
    let mut all = vec![String::from_utf8_lossy(path).into_owned()];
    let mut items = body.split(|b| *b == 0);
    for _ in 0..argc {
        all.push(String::from_utf8_lossy(items.next()?).into_owned());
    }
    Some(all)
}

/// The environment in a `KERN_PROCARGS2` buffer: the argument count, the
/// executable's path and its padding ([`procargs_parts`]), the arguments,
/// exactly as many as the count, empty ones included (#1772), then the
/// environment, each NUL-terminated. An empty string in the environment is
/// skipped, not taken for the end (#1761): `execve` keeps one there, and
/// bash and dash search a `PATH` after it, as the Linux reader sees. The
/// kernel's apple strings follow the environment, likely after padding to a
/// whole pointer (empty strings, so skipped), then more padding. They are
/// not environment, and counted as entries they would make an environment
/// the OS doesn't show non-empty, reading `Outside` instead of `Unknown`
/// (#1764). Their first, `executable_path=`, is the buffer's first string,
/// which the kernel hands back as the bare path, so none of it marks where
/// the environment ends, and which keys follow changes with the macOS
/// version: the trailing run of entries shaped like the ones known
/// ([`kernel_shaped`]: a key in lowercase snake case, a key starting with
/// `Malloc`, or no `=`) is dropped instead. A key of another shape, which a
/// later macOS could write, stays an entry and fails safe: it is neither
/// `PATH` nor [`BIN_ENV`], so an environment holding anything else reads
/// as it would without it, and an otherwise-empty one reads `Outside`
/// instead of `Unknown` (its terminal restarted once). The dropped run
/// never holds `PATH` or [`BIN_ENV`], so what an environment reads as only
/// changes when it holds nothing else. Pure.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn procargs_env(buf: &[u8]) -> Option<Vec<String>> {
    let (argc, _, body) = procargs_parts(buf)?;
    let mut items = body.split(|b| *b == 0);
    for _ in 0..argc {
        items.next()?;
    }
    let mut env: Vec<&[u8]> = items.filter(|e| !e.is_empty()).collect();
    while env.last().is_some_and(|e| kernel_shaped(e)) {
        env.pop();
    }
    Some(env.into_iter().map(|e| String::from_utf8_lossy(e).into_owned()).collect())
}

/// Whether `entry` is shaped like one of the apple strings the macOS kernel
/// writes after a process's environment, for dyld and libc
/// ([`procargs_env`]): a key in lowercase snake case (`ptr_munge`,
/// `main_stack`, `executable_cdhash`, `arm64e_abi`, `th_port`…) or
/// libmalloc's (`MallocNanoZone`), or no `=` at all, which no variable
/// lacks. Pure.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn kernel_shaped(entry: &[u8]) -> bool {
    let Some(eq) = entry.iter().position(|b| *b == b'=') else { return true };
    let key = &entry[..eq];
    key.starts_with(b"Malloc") || (key.first().is_some_and(u8::is_ascii_lowercase) && key.iter().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_'))
}

/// Whether the shell `pid` started behind the barrier whose shims are in
/// `bin` ([`read_shell`] says [`ShellRead::Behind`]). `false` when the OS
/// can't say.
pub fn started_behind(pid: u32, bin: &str) -> bool {
    read_shell(pid, bin) == ShellRead::Behind
}

/// What the OS says about how a terminal's shell started (#1713).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ShellRead {
    /// Its first environment names the barrier's shims ([`BIN_ENV`], which
    /// [`Barrier::terminal_env`] sets) and its PATH puts them first, as that
    /// environment does (#1751), in every `PATH=` entry it holds (#1756): the
    /// barrier's other parts stop a push only, so a shell exec'd with the
    /// variable kept and a PATH of its own is outside.
    Behind,
    /// Its first environment reads, and names no barrier or has a PATH that
    /// doesn't start with the shims: it started outside.
    Outside,
    /// Its first environment reads and isn't [`Self::Behind`]'s, but it is
    /// still the app's setup runner leading its session ([`is_runner`]):
    /// what it runs, not what its environment says, which anything could
    /// set. One whose environment can't be read stays [`Self::Unknown`]. It
    /// stops being one when it hands over to the login shell. Its script may
    /// be running (#1725), so the app's own shell, spawned as the runner, is
    /// spared on this read only until it first reads as anything else, from
    /// its read right after the spawn on ([`Ledger::first_read`],
    /// [`Ledger::must_restart`]): an exec of the runner after that reads
    /// `Setup` again and isn't spared. The app's runner starts behind the
    /// barrier, so it first reads `Behind` (or `Unknown`, before the OS
    /// shows it) and is almost never spared (#1751): only when the OS
    /// reports it outside from that very first read.
    Setup,
    /// The OS doesn't say: the process is gone, belongs to another user (a
    /// set-uid `login` wrapper does) or shows an empty environment. On
    /// macOS that includes an environment holding only entries shaped like
    /// the kernel's apple strings ([`kernel_shaped`]: say, nothing but
    /// lowercase snake_case keys), which can't be told from them (#1764). The trade-off:
    /// such a shell isn't read as started outside, so the app's own shell,
    /// trusted while it holds its terminal ([`Ledger`]), isn't restarted.
    Unknown,
}

/// What the OS says about process `pid` and the barrier whose shims are in
/// `bin`: its own first environment, and whether it is the setup runner
/// ([`is_runner`], at [`crate::workspace_setup::runner_path`]), both from
/// one read of what it runs ([`image_of`]), and nothing else. A process it
/// started never answers for it (#1720): the daemon starts the shell
/// itself, with no wrapper between, and a child could vouch for a parent it
/// doesn't speak for.
pub fn read_shell(pid: u32, bin: &str) -> ShellRead {
    let image = image_of(pid);
    let runner = crate::workspace_setup::runner_path();
    read_with(pid, bin, &|_: u32| image.env.clone(), &|p: u32| is_runner(p, &image, &runner))
}

/// [`read_shell`] with the OS's answers given: `env_of` a process's first
/// environment, `runner` whether it is the setup runner. Pure.
fn read_with(pid: u32, bin: &str, env_of: &dyn Fn(u32) -> Option<Vec<String>>, runner: &dyn Fn(u32) -> bool) -> ShellRead {
    let want = format!("{BIN_ENV}={bin}");
    let path = format!("PATH={bin}");
    let shims_first = |e: &String| e.strip_prefix(&path).is_some_and(|rest| rest.is_empty() || rest.starts_with(':'));
    // A shell always starts with some environment: an empty one is the OS
    // not showing it. On macOS that includes one of only lowercase
    // snake_case keys, whose entries `procargs_env` drops as apple strings:
    // it reads `Unknown`, not `Outside`, so the app's own shell isn't
    // restarted.
    match env_of(pid).filter(|env| !env.is_empty()) {
        // Every PATH entry (#1756): `getenv` finds the first, but bash and
        // dash (and macOS `/bin/sh`, which is bash) search the last.
        Some(env) if env.contains(&want) && env.iter().any(|e| e.starts_with("PATH=")) && env.iter().filter(|e| e.starts_with("PATH=")).all(shims_first) => ShellRead::Behind,
        Some(_) if runner(pid) => ShellRead::Setup,
        Some(_) => ShellRead::Outside,
        None => ShellRead::Unknown,
    }
}

/// The shells [`shell_kind`] names, by the file name of the program a
/// terminal's process runs. Anything else (`exec tmux`, `exec sleep`) is
/// no shell, and gets no line.
const SHELLS: &[&str] = &[
    "sh", "bash", "dash", "ash", "zsh", "fish", "ksh", "ksh93", "mksh", "oksh", "pdksh", "yash", "posh", "csh", "tcsh",
    "nu", "xonsh", "elvish", "pwsh", "osh", "ysh",
];

/// The shells whose startup files the barrier wraps, so their last step
/// puts the shims first again and reports: zsh through `ZDOTDIR`
/// ([`zsh_files`]), bash, sh and dash through the login wrapper
/// ([`shell_files`], #1788).
pub const WRAPPED_SHELLS: &[&str] = &["zsh", "bash", "sh", "dash"];

/// The login wrapper ([`login_script`]), in a folder of the barrier's root
/// named [`LOGIN_FOLDER`] and the workspace's key (#1788).
const LOGIN_WRAPPER: &str = "login";
const LOGIN_FOLDER: &str = "shell-";

/// Whether a process started with `args` runs the barrier's login wrapper
/// under `root` (`<root>/shell-<key>/login -l`, as the daemon starts a
/// shell, run by the kernel through its `#!` line or on its own): it hands
/// over to the real shell, which is the one to name. Pure.
fn runs_login_wrapper(args: &[String], root: &Path) -> bool {
    let wrapper = |arg: &String| {
        let path = Path::new(arg);
        let folder = path.parent();
        path.file_name().is_some_and(|n| n == LOGIN_WRAPPER)
            && folder.and_then(Path::parent) == Some(root)
            && folder.and_then(Path::file_name).and_then(|n| n.to_str()).is_some_and(|n| n.starts_with(LOGIN_FOLDER))
    };
    args.iter().take(2).enumerate().any(|(i, arg)| wrapper(arg) && args.get(i + 1).is_some_and(|a| a == "-l"))
}

/// Which shell a terminal's process runs, from what the OS says it runs
/// (`image`), never from what the app asked for: a setup terminal's spawn
/// names the runner, and the PTY daemon resolves its own `$SHELL`. The name
/// of its executable ([`SHELLS`]), with `argv[0]` telling `sh` from the
/// bash or zsh that runs as it (macOS's `/bin/sh` re-execs bash, which then
/// starts as `sh` does) and a zsh run as `ksh`; a shell that is a script
/// (xonsh) shows its interpreter, then its path. `None` while it isn't a
/// shell yet: the setup runner at `runner` ([`Image::is_runner`], with
/// `runner_shells`), the login wrapper under `root` ([`runs_login_wrapper`]),
/// an executable the OS doesn't show, or a program that is no shell. Pure.
fn shell_kind(image: &Image, runner: &Path, runner_shells: &[PathBuf], root: &Path) -> Option<&'static str> {
    if image.is_runner(runner, runner_shells) {
        return None;
    }
    let args = image.args.as_deref().unwrap_or(&[]);
    if runs_login_wrapper(args, root) {
        return None;
    }
    let known = |p: &str| {
        let name = Path::new(p).file_name()?.to_str()?;
        let name = name.strip_prefix('-').unwrap_or(name);
        SHELLS.iter().copied().find(|s| *s == name)
    };
    let argv0 = args.first().and_then(|a| known(a.as_str()));
    match known(image.exe.as_ref()?.to_str()?) {
        Some("bash" | "zsh") if argv0 == Some("sh") => Some("sh"),
        Some("zsh") if argv0 == Some("ksh") => Some("ksh"),
        Some(kind) => Some(kind),
        None => args.get(1).and_then(|a| known(a.as_str())),
    }
}

/// [`shell_kind`] of process `pid`, read from the OS ([`image_of`]).
pub fn shell_of(pid: u32) -> Option<&'static str> {
    shell_kind(&image_of(pid), &crate::workspace_setup::runner_path(), &runner_shells(), &root())
}

/// The session `pid` runs in, named by its leader's pid: a terminal's
/// shell leads its own (the PTY daemon starts it with `setsid`), and every
/// job typed into it runs in it. `None` when there is no such process.
#[cfg(unix)]
pub(crate) fn session_of(pid: u32) -> Option<u32> {
    let pid = libc::pid_t::try_from(pid).ok().filter(|p| *p > 0)?;
    // SAFETY: getsid only reads the process table.
    let sid = unsafe { libc::getsid(pid) };
    u32::try_from(sid).ok().filter(|s| *s > 0)
}

#[cfg(not(unix))]
pub(crate) fn session_of(_pid: u32) -> Option<u32> {
    None
}

/// What the app knows of the shells it put behind a barrier (#1713), so a
/// terminal's restart never feeds on itself. `PtyManager` keeps one for the
/// Run and setup terminals and Run sessions it spawns.
///
/// The OS can fail to say how a shell started (#1490: a moment's failure, or
/// for good where its first environment can't be read), and the app asks
/// every 2 seconds, so a "no" that restarted the terminal each time restarted
/// it forever, the shell the app had just put behind the barrier included.
/// So a shell the app spawned behind a barrier is trusted as that barrier's
/// for as long as it holds its terminal, unless the OS says outright that it
/// started outside (#1720), and a terminal is restarted at most once per
/// posture change, whatever the OS says.
#[derive(Debug, Default)]
pub struct Ledger {
    /// The shell the app last spawned for each terminal behind a barrier:
    /// its shims folder, its pid, and whether it was spawned as the setup
    /// runner ([`spawns_runner`]), the only shell ever spared as one.
    spawned: HashMap<String, (String, u32, bool)>,
    /// The barrier (its shims folder) each terminal was restarted behind.
    restarted: HashMap<String, String>,
    /// The terminals already warned about as left outside the barrier, or
    /// as about to be restarted ([`Self::must_restart`]), so each warning
    /// shows once per terminal and posture, not every 2 seconds.
    warned: parking_lot::Mutex<std::collections::HashSet<String>>,
    /// The terminals already warned about as spared while their setup
    /// runner may still run its script, so that warning shows once too.
    spared: parking_lot::Mutex<std::collections::HashSet<String>>,
    /// The spawned shell (its pid) of each terminal that has read as
    /// anything but the setup runner: it handed over, or was replaced by an
    /// exec, so it is never spared as the runner again, even if a later exec
    /// runs the runner once more ([`Self::must_restart`]).
    handed_over: parking_lot::Mutex<HashMap<String, u32>>,
    /// What each terminal's shell proved after its startup files (#1787),
    /// shared with the PTY readers that scan for its report. Beside the
    /// rest, never read by [`Self::must_restart`]: a proof never restarts
    /// a terminal.
    proofs: Proofs,
    /// The shell process (its pid) of each terminal whose shell was named
    /// already ([`Self::unwrapped`]), so its pane is told once per shell.
    named: parking_lot::Mutex<HashMap<String, u32>>,
}

impl Ledger {
    /// Note the shell the app spawned for terminal `id` with `env` as `pid`,
    /// running `shell` (`None`: the login shell). One spawned outside any
    /// barrier puts the terminal back where it was before a posture change,
    /// which restarts it once more.
    pub fn spawned(&mut self, id: &str, env: &HashMap<String, String>, pid: u32, shell: Option<&str>) {
        match terminal_bin(env) {
            Some(bin) => {
                self.spawned.insert(id.to_string(), (bin.to_string(), pid, spawns_runner(shell)));
                self.spared.get_mut().remove(id);
                self.handed_over.get_mut().remove(id);
                self.named.get_mut().remove(id);
                self.watch(id, env, pid, spawns_runner(shell));
            }
            None => self.forget(id),
        }
    }

    /// Wait for the report of terminal `id`'s new shell `pid`, which `env`
    /// gives its nonce ([`NONCE_ENV`]), forgetting the last shell's proof.
    /// Its wait begins now, or, spawned as the setup runner, once the runner
    /// no longer leads its session ([`Self::judge_proofs`]), so a long setup
    /// script is never called unproven. A spawn without a nonce expects no
    /// report.
    fn watch(&self, id: &str, env: &HashMap<String, String>, pid: u32, runner: bool) {
        let mut proofs = self.proofs.lock();
        match env.get(NONCE_ENV).filter(|n| !n.is_empty()) {
            Some(nonce) => {
                let since = (!runner).then(std::time::Instant::now);
                proofs.insert(id.to_string(), Proving::new(pid, nonce.clone(), since, true));
            }
            None => {
                proofs.remove(id);
            }
        }
    }

    /// The proofs, for the PTY readers that scan for the reports.
    pub fn proofs(&self) -> Proofs {
        std::sync::Arc::clone(&self.proofs)
    }

    /// Terminal `id`'s proof, if one is kept.
    #[cfg(test)]
    pub(crate) fn proof(&self, id: &str) -> Option<Proof> {
        self.proofs.lock().get(id).map(|p| p.proof)
    }

    /// Wait for the report of terminal `id`, reattached as the shell `pid`
    /// (after the app restarted, or a pane opened again), whose first
    /// environment the OS shows as `env`: the nonce there is the one to
    /// scan the replayed output for. A shell already watched keeps its
    /// proof. An environment the OS doesn't show, or shows empty (a loaded
    /// machine can, for a moment), is not read yet (#1913): the sweep reads
    /// it again ([`Self::judge_proofs`]), and the reports printed meanwhile
    /// are held ([`reported_unread`]). One that reads and holds no nonce (a
    /// shell from before this build) has none to match: nothing it prints
    /// proves it, and it reads `Unproven` once its wait is over. With one,
    /// its wait begins only once its reader sees the replay reach back to
    /// the shell's start ([`replayed_whole`]): a report that scrolled out of
    /// the daemon's replay is never taken for a missing one, and such a shell
    /// stays `Waiting`, with no line in its pane. Either way the wait begins once
    /// the shell reads as anything but the setup runner. A shell already
    /// judged `Fell`, `Unproven` or `Replaced` (a pane closed and opened
    /// again in the same app run) has its verdict told once more on the
    /// sweep's next pass ([`Self::judge_proofs`]), for the pane that is new:
    /// its report, read again from the replay, changes nothing
    /// ([`reported`]). Returns the nonce, `None` when there is none or it
    /// isn't read yet.
    pub fn rewatch(&self, id: &str, pid: u32, env: Option<Vec<String>>) -> Option<String> {
        let mut proofs = self.proofs.lock();
        if let Some(p) = proofs.get_mut(id).filter(|p| p.pid == pid) {
            p.retell = true;
            return Some(p.nonce.clone()).filter(|n| !n.is_empty());
        }
        let mut p = Proving::new(pid, String::new(), None, false);
        match env.filter(|env| !env.is_empty()) {
            Some(env) => p.know(nonce_in(&env)),
            None => p.unread = Some(Unread::default()),
        }
        let nonce = p.nonce.clone();
        proofs.insert(id.to_string(), p);
        Some(nonce).filter(|n| !n.is_empty())
    }

    /// Judge each proof of a terminal the daemon still runs (`running`) at
    /// `now`, the OS showing each shell as `seen` ([`seen`]), and say what
    /// changed: a shell whose first environment reads and no longer holds
    /// its nonce was replaced by an exec (never when the OS doesn't show
    /// it: then nothing changes); one still waiting past [`PROOF_WAIT`] is
    /// unproven, its wait begun once it no longer runs the setup runner and
    /// its output is known to reach back to its start ([`Proving`]'s
    /// `whole`). A reattached shell whose environment wasn't read yet
    /// ([`Self::rewatch`], #1913) is read again here, on every pass until it
    /// shows or [`READ_WAIT`] is over, and only waits until then: once it
    /// shows, the first report held with its nonce settles the proof, and
    /// past the bound it is a shell with no nonce to match. It is the same
    /// shell while the daemon runs its terminal (`running`: the daemon hasn't
    /// reaped it, so its pid is no other's) and it leads its session
    /// ([`seen`]); another process's nonce would match no report about it in
    /// this terminal's output. A verdict of a shell reattached since
    /// ([`Self::rewatch`]) is said once more, for its new pane, unless it is
    /// `Proven` with every blind held, or still `Waiting`. Nothing here restarts a terminal, or is
    /// read by [`Self::must_restart`].
    pub fn judge_proofs(&self, now: std::time::Instant, running: impl Fn(&str) -> bool, seen: impl Fn(u32) -> Seen) -> Vec<ProofNote> {
        let mut notes = Vec::new();
        for (id, p) in self.proofs.lock().iter_mut() {
            if !running(id.as_str()) {
                continue;
            }
            if std::mem::take(&mut p.retell) && (p.blinds > 0 || matches!(p.proof, Proof::Fell | Proof::Unproven | Proof::Replaced)) {
                notes.push(ProofNote { id: id.clone(), state: p.proof.name(), missing: p.missing.clone(), push_held: p.push_held, blinds: p.blinds, late: false });
            }
            if p.proof == Proof::Replaced {
                continue;
            }
            let shown = seen(p.pid);
            if let Some(unread) = &mut p.unread {
                let env = shown.env.as_ref().filter(|env| !env.is_empty());
                let since = *unread.since.get_or_insert(now);
                if env.is_none() && now.saturating_duration_since(since) < READ_WAIT {
                    continue;
                }
                let early = std::mem::take(&mut unread.early);
                p.know(env.map(|env| nonce_in(env)).unwrap_or_default());
                let own = early.iter().find(|(nonce, _)| *nonce == p.nonce);
                notes.extend(own.and_then(|(_, report)| p.settle(id, report)));
            }
            let want = format!("{NONCE_ENV}={}", p.nonce);
            if !p.nonce.is_empty() && shown.env.as_ref().is_some_and(|env| !env.is_empty() && !env.contains(&want)) {
                p.proof = Proof::Replaced;
                p.blinds = 0;
                notes.push(ProofNote { id: id.clone(), state: p.proof.name(), missing: None, push_held: false, blinds: 0, late: false });
                continue;
            }
            if p.proof != Proof::Waiting {
                continue;
            }
            if p.since.is_none() && p.whole && shown.runner == Some(false) {
                p.since = Some(now);
            }
            if p.since.is_some_and(|since| now.saturating_duration_since(since) >= PROOF_WAIT) {
                p.proof = Proof::Unproven;
                notes.push(ProofNote { id: id.clone(), state: p.proof.name(), missing: None, push_held: false, blinds: 0, late: false });
            }
        }
        notes
    }

    /// The shell terminal `id` runs when the barrier has no wrapper for its
    /// startup files (anything but [`WRAPPED_SHELLS`]), once per shell
    /// process: the leader of the session the process the daemon names
    /// `pid` runs in, `kind` saying which shell it runs ([`shell_of`]). A
    /// process that isn't a shell yet (the setup runner, the login wrapper,
    /// one the OS doesn't show) is asked again on the next call; a wrapped
    /// shell is named too, so it isn't asked again. Called on the sweep's
    /// pass for a terminal behind the barrier.
    pub fn unwrapped(&self, id: &str, pid: Option<u32>, kind: impl Fn(u32) -> Option<&'static str>) -> Option<&'static str> {
        let shell = pid.map(|p| session_of(p).unwrap_or(p))?;
        if self.named.lock().get(id) == Some(&shell) {
            return None;
        }
        let kind = kind(shell)?;
        self.named.lock().insert(id.to_string(), shell);
        (!WRAPPED_SHELLS.contains(&kind)).then_some(kind)
    }

    /// Terminal `id` was attached again (a pane opened on a shell that ran
    /// on): its shell is named once more, for the pane that is new.
    pub fn reattached(&self, id: &str) {
        self.named.lock().remove(id);
    }

    /// Read the shell just noted for terminal `id` as `pid` once, right after
    /// its spawn, when it was spawned as the setup runner, `read` saying how
    /// it started ([`read_shell`]). The app's runner always starts behind the
    /// barrier, so a read that isn't [`ShellRead::Setup`] ends its spare at
    /// once: a leader that re-execs into the runner without the barrier's
    /// variable before the sweep's first read isn't spared
    /// ([`Self::must_restart`]). The read only asks the kernel, never the
    /// process, so it doesn't wait on it.
    pub fn first_read(&self, id: &str, pid: u32, read: impl Fn(u32, &str) -> ShellRead) {
        let Some((bin, ours, true)) = self.spawned.get(id) else { return };
        if *ours == pid && read(pid, bin.as_str()) != ShellRead::Setup {
            self.handed_over.lock().insert(id.to_string(), pid);
        }
    }

    /// Whether terminal `id`'s noted shell was spawned as the setup runner.
    #[cfg(test)]
    pub(crate) fn spawned_as_runner(&self, id: &str) -> bool {
        self.spawned.get(id).is_some_and(|(_, _, runner)| *runner)
    }

    /// Whether terminal `id`'s noted shell has read as anything but the
    /// setup runner, so it is never spared as one.
    #[cfg(test)]
    pub(crate) fn handed_over(&self, id: &str) -> bool {
        self.spawned.get(id).is_some_and(|(_, ours, _)| self.handed_over.lock().get(id) == Some(ours))
    }

    /// Note that terminal `id` was restarted behind the barrier `env` names,
    /// as the fresh shell `pid` running `shell`.
    pub fn restarted(&mut self, id: &str, env: &HashMap<String, String>, pid: u32, shell: Option<&str>) {
        if let Some(bin) = terminal_bin(env) {
            self.restarted.insert(id.to_string(), bin.to_string());
        }
        self.warned.get_mut().remove(id);
        self.spawned(id, env, pid, shell);
    }

    /// Whether terminal `id` was restarted behind the barrier `env` names
    /// already, so its posture's one restart is spent.
    pub fn restarted_behind(&self, id: &str, env: &HashMap<String, String>) -> bool {
        terminal_bin(env).is_some_and(|bin| self.restarted.get(id).is_some_and(|b| b == bin))
    }

    /// Forget terminal `id` (it was deleted).
    pub fn forget(&mut self, id: &str) {
        self.spawned.remove(id);
        self.restarted.remove(id);
        self.warned.get_mut().remove(id);
        self.spared.get_mut().remove(id);
        self.handed_over.get_mut().remove(id);
        self.proofs.lock().remove(id);
        self.named.get_mut().remove(id);
    }

    /// Whether terminal `id`, whose process the PTY daemon names `pid`, must
    /// be restarted behind the barrier whose shims are in `bin`, `read`
    /// saying how a process started ([`read_shell`]).
    ///
    /// The shell is judged, never a job in it: the shell the app spawned
    /// behind that barrier while it holds the terminal (it is the process
    /// the daemon names, or it still leads its session and that process is a
    /// job in it or is gone), else the leader of the session the named
    /// process runs in ([`session_of`]). One that started behind the barrier
    /// stays, and so does the app's own shell when the OS can't say, or,
    /// spawned as the setup runner, while it is still that runner leading
    /// its session ([`ShellRead::Setup`], with one warning in the log) and
    /// has read as nothing else since it was spawned, its read right after
    /// the spawn included ([`Self::first_read`]): once it reads as anything
    /// else (it handed over to the login shell, or an exec replaced it), it
    /// is never spared again, even if an exec runs the runner once more. One
    /// that started outside it, the app's own included (its environment was
    /// replaced), or that the OS can't say about, is restarted the first
    /// time, and after that it is left as it is until the posture changes
    /// again, so no answer restarts it twice.
    pub fn must_restart(&self, id: &str, pid: Option<u32>, bin: &str, read: impl Fn(u32, &str) -> ShellRead) -> bool {
        let spawned = self.spawned.get(id).filter(|(spawned_bin, ours, _)| spawned_bin == bin && Self::holds(*ours, pid));
        let ours = spawned.map(|(_, ours, _)| *ours);
        let as_runner = spawned.is_some_and(|(_, _, runner)| *runner);
        let shell = ours.or_else(|| pid.map(|p| session_of(p).unwrap_or(p)));
        let said = shell.map_or(ShellRead::Unknown, |p| read(p, bin));
        if let Some(ours) = ours.filter(|_| said != ShellRead::Setup) {
            self.handed_over.lock().insert(id.to_string(), ours);
        }
        if said == ShellRead::Behind || (said == ShellRead::Unknown && ours.is_some()) {
            return false;
        }
        let handed_over = ours.is_some_and(|ours| self.handed_over.lock().get(id) == Some(&ours));
        if said == ShellRead::Setup && as_runner && !handed_over {
            // The app's own setup terminal, its runner still leading the
            // session and its script maybe running: a restart would kill it
            // and start a plain login shell, so it is judged once the runner
            // hands over to that shell (#1725). Anything else that reads
            // outside is judged at once: an exec that replaced the runner,
            // and an exec of the runner itself after the hand-over, which
            // the shell's earlier reads give away.
            if self.spared.lock().insert(id.to_string()) {
                tracing::warn!(terminal = %id, "the app's setup terminal reads as started outside the process barrier: left to finish its script, then judged");
            }
            return false;
        }
        let outside = matches!(said, ShellRead::Outside | ShellRead::Setup);
        if self.restarted.get(id).is_some_and(|b| b == bin) {
            if outside && self.warned.lock().insert(id.to_string()) {
                tracing::warn!(terminal = %id, "a terminal's shell reads as started outside the process barrier, but it was restarted behind it once already for this posture, so it is left as it is");
            } else {
                // Asked every 2 seconds: quiet, or it would fill the log.
                tracing::debug!(terminal = %id, "a terminal restarted behind the process barrier once isn't restarted again for the same posture");
            }
            return false;
        }
        // Once per restart: the sweep and the spawn that follows can both
        // ask before it happens; the restart clears the mark.
        if ours.is_some() && self.warned.lock().insert(id.to_string()) {
            tracing::warn!(terminal = %id, "the shell the app put behind the process barrier reads as started outside it: restarting it once");
        }
        true
    }

    /// Whether the shell `ours` still holds a terminal whose process the
    /// daemon names `named`: it is that process, or it still leads its
    /// session and `named` runs in it or is gone (a job that ended).
    fn holds(ours: u32, named: Option<u32>) -> bool {
        if named == Some(ours) {
            return true;
        }
        if session_of(ours) != Some(ours) {
            return false;
        }
        match named.map(session_of) {
            Some(Some(session)) => session == ours,
            _ => true,
        }
    }
}

/// Whether a terminal spawned with `shell` starts the setup runner: the
/// shell is exactly [`crate::workspace_setup::runner_path`].
pub fn spawns_runner(shell: Option<&str>) -> bool {
    shell.is_some_and(|s| Path::new(s) == crate::workspace_setup::runner_path())
}

/// The shims folder a terminal's barrier environment names, if it has one
/// (an empty map for a workspace that delivers).
pub fn terminal_bin(env: &HashMap<String, String>) -> Option<&str> {
    env.get(BIN_ENV).map(String::as_str).filter(|b| !b.is_empty())
}

/// The shell a terminal spawned with `env` names to the PTY daemon (#1788):
/// the caller's `shell` when it gives one (the setup runner, which hands
/// over to the wrapper itself), else, when `env` names a barrier and its
/// login wrapper ([`LOGIN_ENV`]), that wrapper, which starts the daemon's
/// own `$SHELL` through the barrier's files ([`login_script`]); else none,
/// the daemon's login shell. The only place a terminal's wrapper is chosen:
/// `PtyManager`'s one spawn path and [`restart_unheld`] ask it. Pure.
pub fn spawn_shell(env: &HashMap<String, String>, shell: Option<&str>) -> Option<String> {
    if let Some(shell) = shell {
        return Some(shell.to_string());
    }
    terminal_bin(env)?;
    env.get(LOGIN_ENV).filter(|l| !l.is_empty()).cloned()
}

/// Why a setup script or a test command didn't run behind its prelude
/// ([`setup_prelude`]): the finish step couldn't be read (the file is
/// gone).
pub const PRELUDE_UNREAD: &str = "Not run: this run ships nothing, and the process barrier's finish step couldn't be read.";
/// … after the profile, PATH doesn't start with the shims (a profile that
/// marked PATH readonly).
pub const PRELUDE_PATH: &str =
    "Not run: this run ships nothing, and after the shell's profile its PATH doesn't start with the shims (a variable marked readonly can't be changed).";
/// … after the profile, a token is still set (a profile that marked one
/// readonly).
pub const PRELUDE_TOKEN: &str =
    "Not run: this run ships nothing, and after the shell's profile a token is still set (a variable marked readonly can't be unset).";
/// … after the profile, the finish step didn't hold whole (#2038, [`HELD`]
/// unset): the askpass refuser, `GIT_SSH_COMMAND` or the push rewrite isn't
/// in place, or the report's nonce is still set (a profile that marked one
/// readonly).
pub const PRELUDE_HELD: &str = "Not run: this run ships nothing, and after the shell's profile the push rewrite, the askpass refuser or the SSH command isn't in place, or the report's nonce is still set (a variable marked readonly can't be changed).";
/// What the prelude says, and goes on, when a credential blind isn't held
/// after the profile (#1790), as the terminal does.
pub const PRELUDE_BLINDS: &str = "This mission ships nothing, but cargo, glab or podman may use your sign-in here outside Octopush's check: the shell's \
     profile marks a sign-in setting of theirs readonly. Take the readonly off it there.";
/// The status a refused prelude ends the shell with, as a command that
/// can't run.
pub const PRELUDE_EXIT: i32 = 126;

/// The variable the finish step sets to `1` when all it checks holds
/// ([`FINISH_SH`]: shims first, no token, the refuser, the push rewrite,
/// `GIT_SSH_COMMAND`, and the nonce unset), and unsets otherwise (#2038).
const HELD: &str = "__octo_held";
/// The variable whose `${…:?}` ends a refused prelude's shell when
/// `command exit` didn't (#2038): the prelude sets it empty, so the
/// expansion is always an error, which no function, alias or `enable -n`
/// can turn into anything else.
const STOP_NEVER: &str = "__octo_stop_never";

/// Whether `name` is a shell identifier, which bash in POSIX mode can name
/// to `unset -f` without an error.
fn identifier(name: &str) -> bool {
    name.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_') && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// What the setup runner puts in front of the setup script when the
/// terminal's shell is bash, sh or dash (#1788,
/// `workspace_setup::PRELUDE_ENV`): the lines that read the barrier's
/// finish step ([`finish_script`]) in the script's own shell, after its
/// profile, from the folder of the login wrapper `env` names. `None`
/// outside a barrier. zsh needs none: `.zlogin` already finishes. Pure.
///
/// It fails closed (#1866, #2038). It first clears what the profile could
/// stand in front of it with, as `talk_shell`'s strict shell does: in POSIX
/// mode (`POSIXLY_CORRECT`, an assignment no function or alias can take),
/// where `unset` is found before a function of that name, it removes the
/// functions named `unset`, `command`, `exit`, `unalias` and every
/// [`SHIMMED`] program, and every alias, so `git` and `npm` in the script
/// are the shims, never `alias npm=/opt/homebrew/bin/npm`; then POSIX mode
/// goes back off unless the shell had it. The step is read with
/// `\command .`. A step that can't be read, a PATH that doesn't start with
/// the shims after it, a token still set after it, or anything else the
/// step checks not in place ([`HELD`]: a profile that marked PATH,
/// a token, `GIT_CONFIG_COUNT`, `GIT_ASKPASS` or the nonce readonly) ends
/// the shell with [`PRELUDE_EXIT`] and one line on stderr
/// ([`PRELUDE_UNREAD`], [`PRELUDE_PATH`], [`PRELUDE_TOKEN`],
/// [`PRELUDE_HELD`]) before the script's first line. The checks use only
/// `case` and expansions. Where `command` still isn't the builtin (`enable
/// -n command`, which runs `/usr/bin/command` in a child, or a readonly
/// function), the refusal ends the shell anyway, on the `${…:?}` error of
/// [`STOP_NEVER`] carrying the same reason. A credential blind that isn't
/// held only gets a line on stderr ([`PRELUDE_BLINDS`]), and the script
/// runs: the barrier itself holds without it. It holds against what a
/// profile does for convenience, not one written to defeat it (#2071,
/// docs/FEATURES.md).
pub fn setup_prelude(env: &HashMap<String, String>) -> Option<String> {
    let bin = sh_quote(terminal_bin(env)?);
    let login = env.get(LOGIN_ENV).filter(|l| !l.is_empty())?;
    let finish = sh_quote(&Path::new(login).parent()?.join(FINISH_FILE).to_string_lossy());
    let refuse = |why: &str| {
        let why = sh_quote(why);
        format!("{{ \\command printf '%s\\n' {why} >&2; \\command exit {PRELUDE_EXIT}; {STOP_NEVER}=${{{STOP_NEVER}:?{why}}}; }}")
    };
    let tokens: String = scrubbed_names().iter().map(|t| format!("${{{t}+x}}")).collect();
    let (named, other): (Vec<&str>, Vec<&str>) = SHIMMED.iter().partition(|n| identifier(n));
    let (switches, held): (Vec<String>, Vec<String>) =
        BLINDS.iter().filter_map(|b| env.get(b.name).map(|value| (format!("${{{}-}}", b.name), sh_quote(value)))).unzip();
    let blinds = match switches.is_empty() {
        true => String::new(),
        false => format!("case {} in {}) ;; *) \\command printf '%s\\n' {} >&2 ;; esac\n", switches.join(":"), held.join(":"), sh_quote(PRELUDE_BLINDS)),
    };
    Some(format!(
        "__octo_px=${{POSIXLY_CORRECT+y}}:${{SHELLOPTS-}}:; POSIXLY_CORRECT=${{POSIXLY_CORRECT-y}}; \\unset -f unset command exit unalias {}; {HELD}=; {STOP_NEVER}=; \\unalias -a\n\
         case $__octo_px in y*|*:posix:*) ;; *) \\unset POSIXLY_CORRECT; \\unset -f . {} 2>/dev/null || : ;; esac; \\unset -v __octo_px\n\
         \\command test -r {finish} && \\command . {finish} || {}\n\
         case ${{PATH-}} in {bin}|{bin}:*) ;; *) {} ;; esac\n\
         case {tokens} in '') ;; *) {} ;; esac\n\
         case ${{{HELD}-}} in 1) ;; *) {} ;; esac\n\
         {blinds}\\unset -v {HELD} {STOP_NEVER}\n",
        named.join(" "),
        other.join(" "),
        refuse(PRELUDE_UNREAD),
        refuse(PRELUDE_PATH),
        refuse(PRELUDE_TOKEN),
        refuse(PRELUDE_HELD),
    ))
}

/// What Review's test drawer hands `<shell> -lc` (#1842): `command`, with
/// the setup runner's prelude ([`setup_prelude`]) in front when `env` names
/// a barrier and `shell` is bash, sh or dash, whose `/etc/profile` may put
/// the system's folders ahead of the shims (macOS's `path_helper`). zsh's
/// `.zlogin` already finishes, as in the runner. Where the prelude can't
/// put the barrier in place the command doesn't run: the shell exits
/// [`PRELUDE_EXIT`] with the reason on stderr (#1866). Pure.
pub fn test_command_script(env: &HashMap<String, String>, shell: &str, command: &str) -> String {
    let name = Path::new(shell).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    match (name.as_str(), setup_prelude(env)) {
        ("bash" | "sh" | "dash", Some(prelude)) => format!("{prelude}{command}"),
        _ => command.to_string(),
    }
}

/// Where a terminal of a workspace whose mission ships nothing sits, when
/// the PTY daemon runs it from before the posture changed (#1275): one the
/// `ledger` says must be restarted behind the barrier `env` names
/// ([`Ledger::must_restart`], with `read`, [`read_shell`] in the app).
/// Read from the OS, never by typing into it (`talk_shell::process_cwd`,
/// else `cwd`). `Ok(None)` when there is nothing to restart: `env` names no
/// barrier, no such terminal runs, or it runs behind the barrier already.
pub fn unheld_cwd(
    client: &crate::pty_client::DaemonClient,
    ledger: &Ledger,
    id: &str,
    env: &HashMap<String, String>,
    cwd: &str,
    read: impl Fn(u32, &str) -> ShellRead,
) -> Result<Option<String>, String> {
    let Some(bin) = terminal_bin(env) else { return Ok(None) };
    let live = client.list_terminals().map_err(|e| e.to_string())?.into_iter().find(|t| t.id == id && t.running);
    let Some(live) = live else { return Ok(None) };
    if !ledger.must_restart(id, live.pid, bin, read) {
        return Ok(None);
    }
    Ok(Some(sat_in(live.pid, cwd)))
}

/// Where the terminal process the daemon names `pid` sits, read from the OS
/// (`talk_shell::process_cwd`), else `cwd`.
pub fn sat_in(pid: Option<u32>, cwd: &str) -> String {
    pid.and_then(crate::talk_shell::process_cwd).filter(|d| Path::new(d).is_dir()).unwrap_or_else(|| cwd.to_string())
}

/// Restart a terminal [`unheld_cwd`] finds as the Talk shell is restarted:
/// removed, and a fresh shell (`shell`, or the login shell) started where
/// it sat with `env`, noted in `ledger` and read once ([`Ledger::first_read`]).
/// `Ok(Some((pid, cwd)))` for the new shell; `Ok(None)` when there was
/// nothing to restart. The app's own path is `PtyManager::restart_or_attach`,
/// which attaches the new shell too.
pub fn restart_unheld(
    client: &crate::pty_client::DaemonClient,
    ledger: &mut Ledger,
    id: &str,
    env: &HashMap<String, String>,
    cwd: &str,
    shell: Option<&str>,
    read: impl Fn(u32, &str) -> ShellRead,
) -> Result<Option<(u32, String)>, String> {
    let Some(here) = unheld_cwd(client, ledger, id, env, cwd, &read)? else { return Ok(None) };
    client.remove(id).map_err(|e| e.to_string())?;
    let pid = client.spawn(id, &here, env, spawn_shell(env, shell).as_deref(), 24, 80).map_err(|e| e.to_string())?;
    ledger.restarted(id, env, pid, shell);
    ledger.first_read(id, pid, read);
    Ok(Some((pid, here)))
}

/// What a command gets when its mission's barrier can't be set up: it
/// doesn't run, as a sandbox that can't be set up doesn't.
pub fn unavailable(why: &str) -> String {
    format!(
        "Not run: this run ships nothing, and its process barrier couldn't be set up ({why}). \
         Nothing ran; note the step in your findings."
    )
}

impl Barrier {
    /// The barrier of the workspace at `workspace`, installed (or checked)
    /// in the app's data folder, its programs found on the PATH spawns get
    /// (`cli_runner::resolved_cli_path`).
    pub fn for_workspace(workspace: &Path) -> Result<Self, String> {
        let helper = helper()?;
        Self::install(&root(), workspace, &crate::orchestrator::cli_runner::resolved_cli_path(), &helper)
    }

    /// Install the barrier of `workspace` under `root`: one shim per
    /// [`SHIMMED`] program, each naming `helper` and the real program found
    /// on `path_env` ([`resolve_real`]); the askpass refuser; the zsh
    /// startup files; the login wrapper and bash's, sh's and dash's startup
    /// files ([`shell_files`]); the blind folder ([`blind_files`]). Each folder ends read-only and holds only what it
    /// should: a file that differs is rewritten, one that shouldn't be there
    /// is removed, and a link where a folder belongs is replaced.
    pub fn install(root: &Path, workspace: &Path, path_env: &str, helper: &Path) -> Result<Self, String> {
        probe(helper)?;
        let _one = INSTALL.lock();
        let fail = |what: &str, e: std::io::Error| format!("couldn't write its {what} under {}: {e}", root.display());
        std::fs::create_dir_all(root).map_err(|e| fail("folder", e))?;
        let bin = root.join(format!("ws-{}", workspace_key(workspace)));
        let real = RealDirs::new(path_env, workspace, root);
        let shims: Vec<(String, String)> =
            SHIMMED.iter().map(|name| (name.to_string(), shim_script(helper, name, real.find(name).as_deref(), &bin, workspace))).collect();
        sync_folder(&bin, &shims).map_err(|e| fail("shims", e))?;
        let refuser = root.join("askpass");
        sync_folder(&refuser, &[("refuse".to_string(), ASKPASS.to_string())]).map_err(|e| fail("askpass refuser", e))?;
        let zdotdir = root.join("zsh");
        // The empty folder the git shim points `core.hooksPath` at.
        sync_folder(&root.join(EMPTY), &[]).map_err(|e| fail("empty folder", e))?;
        let blind = root.join(BLIND);
        sync_folder(&blind, &blind_files()).map_err(|e| fail("credential blinds", e))?;
        let scripts = root.join(format!("sh-{}", workspace_key(workspace)));
        sync_folder(&scripts, &[("sh".to_string(), script_shell(&bin))]).map_err(|e| fail("package script shell", e))?;
        let shell_dir = root.join(format!("{LOGIN_FOLDER}{}", workspace_key(workspace)));
        let mut blinded: Vec<&'static str> = Vec::new();
        for tool in BLINDS.iter().filter_map(|b| b.tools.first().copied()) {
            if !blinded.contains(&tool) && real.find(tool).is_some() {
                blinded.push(tool);
            }
        }
        let barrier = Self { bin, askpass: refuser.join("refuse"), zdotdir, script_shell: scripts.join("sh"), shell_dir, blind, blinded };
        sync_folder(&barrier.zdotdir, &zsh_files(&barrier.blind_pairs())).map_err(|e| fail("zsh startup files", e))?;
        sync_folder(&barrier.shell_dir, &shell_files(&barrier)).map_err(|e| fail("shell startup files", e))?;
        Ok(barrier)
    }

    /// The shim folder.
    pub fn bin(&self) -> &Path {
        &self.bin
    }

    /// The askpass refuser.
    pub fn askpass(&self) -> &Path {
        &self.askpass
    }

    /// The folders a spawn behind this barrier reads from: the shims, the
    /// askpass refuser's, the package script shell's, the empty folder
    /// the git shim points hooks at and the blind folder. A first-build stage may read exactly
    /// these of the barriers (#1318, `sandbox::FirstBuildReads`).
    pub fn folders(&self) -> Vec<PathBuf> {
        let mut v = vec![self.bin.clone()];
        v.extend(self.askpass.parent().map(Path::to_path_buf));
        v.extend(self.script_shell.parent().map(Path::to_path_buf));
        v.extend(self.bin.parent().map(|root| root.join(EMPTY)));
        v.push(self.blind.clone());
        v
    }

    /// Each blind's switch and the barrier's value for it ([`BLINDS`]).
    pub(crate) fn blind_pairs(&self) -> Vec<(&'static str, String)> {
        BLINDS.iter().map(|b| (b.name, b.value(&self.blind))).collect()
    }

    /// The blinds' variables (#1790): each switch set to the barrier's
    /// value, and the user's own value (`user`), where they had one, kept
    /// for the shim to give back ([`KEPT_PREFIX`]). Never a kept token:
    /// only a [`BLINDS`] switch is kept.
    fn blind_env(&self, user: &dyn Fn(&str) -> Option<String>) -> Vec<(String, String)> {
        let mut env = Vec::new();
        for (name, value) in self.blind_pairs() {
            if let Some(own) = user(name).filter(|own| !own.is_empty() && *own != value) {
                env.push((kept_name(name), own));
            }
            env.push((name.to_string(), value));
        }
        env
    }

    /// `path` with the shim folder first.
    pub fn path(&self, path: &str) -> String {
        let bin = self.bin.to_string_lossy();
        if path.is_empty() {
            bin.into_owned()
        } else {
            format!("{bin}:{path}")
        }
    }

    /// `GIT_SSH_COMMAND` behind the barrier: the ssh shim, shell-quoted (git
    /// runs it through the shell), so even a git named by its full path
    /// reaches another machine only for a fetch: a push's `git-receive-pack`
    /// is refused, whatever the remote's `pushurl` or `core.sshCommand`
    /// says (the variable outranks both).
    pub fn ssh_command(&self) -> String {
        sh_quote(&self.bin.join("ssh").to_string_lossy())
    }

    /// The variables a spawn sets: PATH with the shims first ([`Self::path`]),
    /// `GIT_SSH_COMMAND` ([`Self::ssh_command`]), the askpass refuser, the package script shell
    /// (`npm_config_script_shell`, which npm, pnpm and Yarn 1 run a script
    /// in), git's hardening and the push rewrite after the `count`
    /// `GIT_CONFIG_*` entries its environment holds already, and the
    /// credential blinds, the user's values kept ([`Self::blind_env`]) as
    /// their login shell has them, else this process
    /// (`cli_runner::stage_env_value`): an app opened from the Finder never
    /// sees what a profile exports.
    pub fn env(&self, path: &str, count: Option<&str>) -> Vec<(String, String)> {
        self.env_with(path, count, &crate::orchestrator::cli_runner::stage_env_value)
    }

    /// [`Self::env`] with the blinds' user values from `user`.
    fn env_with(&self, path: &str, count: Option<&str>, user: &dyn Fn(&str) -> Option<String>) -> Vec<(String, String)> {
        let askpass = self.askpass.to_string_lossy().into_owned();
        let mut env = vec![
            ("PATH".to_string(), self.path(path)),
            ("GIT_ASKPASS".to_string(), askpass.clone()),
            ("SSH_ASKPASS".to_string(), askpass),
            (SCRIPT_SHELL_ENV.to_string(), self.script_shell.to_string_lossy().into_owned()),
            ("GIT_SSH_COMMAND".to_string(), self.ssh_command()),
        ];
        env.extend(git_env(count));
        env.extend(self.blind_env(user));
        env
    }

    /// Put `command` behind the barrier: [`Self::env`] over `path` (the
    /// PATH it would get) after the app's own `GIT_CONFIG_*` entries, and
    /// [`SCRUBBED`] removed ([`scrubbed_names`]). It carries a run's mark
    /// ([`RUN_ENV`]) and never a terminal's ([`BIN_ENV`]), which an app
    /// started from one would pass on.
    pub fn apply(&self, command: &mut std::process::Command, path: &str) {
        let count = std::env::var("GIT_CONFIG_COUNT").ok();
        command.envs(self.env(path, count.as_deref())).env(RUN_ENV, "1").env_remove(BIN_ENV);
        for name in scrubbed_names() {
            command.env_remove(name);
        }
    }

    /// A `git …` line of Review's own (#1853, [`review_git_barrier`]) as it
    /// runs behind the barrier: in `/bin/sh -c`, which reads no startup file
    /// (and with neither `ENV` nor `BASH_ENV`), so no profile can put PATH
    /// back in its own order and `git` is the git shim, which runs no hook
    /// and no program a setting names, refuses a push and asks for no
    /// credential; [`Self::apply`] over the app's PATH. The line passes no
    /// `-c` of its own: the shim takes display and identity ones only, and
    /// sets the editor itself.
    pub fn git_line(&self, line: &str) -> std::process::Command {
        let mut command = std::process::Command::new("/bin/sh");
        command.arg("-c").arg(line);
        self.apply(&mut command, &std::env::var("PATH").unwrap_or_default());
        command.env_remove("ENV").env_remove("BASH_ENV");
        command
    }

    /// [`Self::apply`] for a CLI stage's process, whose `GIT_CONFIG_*`
    /// entries may come from the login shell (`count`).
    pub fn apply_tokio(&self, command: &mut tokio::process::Command, path: &str, count: Option<&str>) {
        command.envs(self.env(path, count)).env(RUN_ENV, "1").env_remove(BIN_ENV);
        for name in scrubbed_names() {
            command.env_remove(name);
        }
    }

    /// Put a Talk background command's spawn env (`talk_procs::launch_env`)
    /// behind the barrier: PATH, as `env` holds it, with the shims first;
    /// the askpass refuser; the push rewrite after the `GIT_CONFIG_*`
    /// entries `env` holds; the credential blinds, the user's values kept
    /// from `env`, else as [`Self::env`] finds them; each [`SCRUBBED`] token set empty, since the
    /// PTY daemon can only set variables, and no kept copy of one. Its command runs in a
    /// non-interactive bash, which reads no startup file.
    pub fn daemon_env(&self, env: &mut HashMap<String, String>) {
        let path = env.get("PATH").cloned().unwrap_or_default();
        let count = env.get("GIT_CONFIG_COUNT").cloned();
        let own = env.clone();
        env.extend(self.env_with(&path, count.as_deref(), &|name| {
            own.get(name).cloned().or_else(|| crate::orchestrator::cli_runner::stage_env_value(name))
        }));
        for name in SCRUBBED {
            env.insert(name.to_string(), String::new());
            env.remove(&kept_name(name));
        }
    }

    /// What a terminal of the workspace (a Run terminal, the setup terminal)
    /// is spawned with. The PTY daemon can only set variables, so each
    /// [`SCRUBBED`] token is set empty; the credential blinds are set
    /// ([`Self::env`]), and the tools they hide a sign-in from are named for
    /// the pane's line ([`BLINDED_ENV`]). Its login shell reads its startup
    /// files after that, and they can put PATH back in their own order or
    /// export a token again; a zsh (the macOS default) starts through
    /// [`zsh_files`] (`ZDOTDIR`), which runs the user's own files and then
    /// puts the shims first again, unsets the tokens and reports
    /// ([`zsh_finish`]). [`LOGIN_ENV`] names the login wrapper, which
    /// `PtyManager` spawns as the shell ([`spawn_shell`]), so a bash, sh or
    /// dash does the same through [`shell_files`] (#1788). The report's
    /// nonce is the spawn's own, added by `PtyManager` ([`NONCE_ENV`]), not
    /// here.
    pub fn terminal_env(&self, path: &str) -> HashMap<String, String> {
        let count = std::env::var("GIT_CONFIG_COUNT").ok();
        let mut env: HashMap<String, String> = self.env(path, count.as_deref()).into_iter().collect();
        for name in SCRUBBED {
            env.insert(name.to_string(), String::new());
        }
        env.insert("ZDOTDIR".to_string(), self.zdotdir.to_string_lossy().into_owned());
        env.insert(USER_ZDOTDIR.to_string(), std::env::var("ZDOTDIR").unwrap_or_default());
        env.insert(BIN_ENV.to_string(), self.bin.to_string_lossy().into_owned());
        env.insert(ASKPASS_ENV.to_string(), self.askpass.to_string_lossy().into_owned());
        env.insert(SCRIPT_SHELL_KEPT_ENV.to_string(), self.script_shell.to_string_lossy().into_owned());
        env.insert(SSH_KEPT_ENV.to_string(), self.ssh_command());
        env.insert(LOGIN_ENV.to_string(), self.login().to_string_lossy().into_owned());
        if !self.blinded.is_empty() {
            env.insert(BLINDED_ENV.to_string(), self.blinded.join(" "));
        }
        env
    }

    /// The login wrapper a terminal's spawn names as its shell (#1788,
    /// [`login_script`]).
    pub fn login(&self) -> PathBuf {
        self.shell_dir.join(LOGIN_WRAPPER)
    }

    /// The lines that put a Talk shell behind the barrier once its profile
    /// ran (`talk_shell::apply_strict_shell`, after its cleanup), written a
    /// line at a time: the shims first on PATH and the askpass refuser; the
    /// tokens and any kept copy of one unset; then the push rewrite, each entry unless the shell holds
    /// it already, through a helper function removed after; the credential
    /// blinds, a value the profile gave a switch kept for the shim to give
    /// back ([`KEPT_PREFIX`]).
    pub fn shell_lines(&self) -> Vec<String> {
        let askpass = sh_quote(&self.askpass.to_string_lossy());
        let ensure: String = git_pairs().iter().map(|(k, v)| format!("__octo_gc {} {}; ", sh_quote(k), sh_quote(v))).collect();
        let blinds: String = self
            .blind_pairs()
            .iter()
            .map(|(name, value)| {
                let (kept, value) = (kept_name(name), sh_quote(value));
                format!("[ -n \"${{{name}+x}}\" ] && [ \"${name}\" != {value} ] && \\builtin export {kept}=\"${name}\"; \\builtin export {name}={value}; ")
            })
            .collect();
        vec![
            format!(
                "\\builtin export PATH={}:\"$PATH\" GIT_ASKPASS={askpass} SSH_ASKPASS={askpass} {SCRIPT_SHELL_ENV}={} GIT_SSH_COMMAND={}",
                sh_quote(&self.bin.to_string_lossy()),
                sh_quote(&self.script_shell.to_string_lossy()),
                sh_quote(&self.ssh_command())
            ),
            format!("\\builtin unset {} 2>/dev/null; true", SCRUBBED.join(" ")),
            format!("\\builtin unset {} 2>/dev/null; true", SCRUBBED.iter().map(|n| kept_name(n)).collect::<Vec<_>>().join(" ")),
            "__octo_gc() { local i=0 n=\"${GIT_CONFIG_COUNT:-0}\" k v; case \"$n\" in ''|*[!0-9]*) n=0;; esac; \
             while [ \"$i\" -lt \"$n\" ]; do k=GIT_CONFIG_KEY_$i; v=GIT_CONFIG_VALUE_$i; \
             [ \"${!k}\" = \"$1\" ] && [ \"${!v}\" = \"$2\" ] && return; i=$((i+1)); done; \
             \\builtin export GIT_CONFIG_KEY_$n=\"$1\" GIT_CONFIG_VALUE_$n=\"$2\" GIT_CONFIG_COUNT=$((n+1)); }"
                .to_string(),
            format!("{ensure}\\builtin unset -f __octo_gc"),
            format!("{blinds}true"),
        ]
    }

    /// The line that reports, tagged with `nonce`, whether a Talk shell
    /// holds the barrier: `OCTO_BARRIER_<nonce>:<shims first>:<tokens
    /// set>:<askpass>:<push rewrite>:<blinds not held>` ([`BarrierReport`]). The RS bytes come
    /// from a variable, so the tag is whole only in the shell's output.
    pub fn report_line(&self, nonce: &str) -> String {
        let bin = sh_quote(&self.bin.to_string_lossy());
        let askpass = sh_quote(&self.askpass.to_string_lossy());
        let key = sh_quote(&rewrite_key());
        let switches = BLINDS.iter().map(|b| b.name).collect::<Vec<_>>().join("|");
        let blinds: String =
            self.blind_pairs().iter().map(|(name, value)| format!("[ \"${{{name}-}}\" = {} ] || __octo_bx=$((__octo_bx+1)); ", sh_quote(value))).collect();
        format!(
            "__octo_bp=0; case $PATH in {bin}:*) __octo_bp=1;; esac; \
             __octo_bt=0; while \\builtin read -r __octo_l; do case $__octo_l in '') ;; *) __octo_bt=$((__octo_bt+1));; esac; done \
             <<< \"$(\\builtin declare -p {} 2>/dev/null)\"; \
             for __octo_l in \"${{!{KEPT_PREFIX}@}}\"; do case ${{__octo_l#{KEPT_PREFIX}}} in {switches}) ;; *) __octo_bt=$((__octo_bt+1));; esac; done; \
             __octo_bx=0; {blinds}\
             __octo_ba=0; [ \"${{GIT_ASKPASS-}}\" = {askpass} ] && [ \"${{SSH_ASKPASS-}}\" = {askpass} ] && __octo_ba=1; \
             __octo_br=0; __octo_i=0; __octo_n=\"${{GIT_CONFIG_COUNT:-0}}\"; case \"$__octo_n\" in ''|*[!0-9]*) __octo_n=0;; esac; \
             while [ \"$__octo_i\" -lt \"$__octo_n\" ]; do __octo_k=GIT_CONFIG_KEY_$__octo_i; __octo_w=GIT_CONFIG_VALUE_$__octo_i; \
             [ \"${{!__octo_k}}\" = {key} ] && [ -z \"${{!__octo_w}}\" ] && __octo_br=1; __octo_i=$((__octo_i+1)); done; \
             \\builtin printf '%s%sOCTO_BARRIER_{nonce}:%s:%s:%s:%s:%s%s%s\\n' \"$__OCTORS\" \"$__OCTORS\" \"$__octo_bp\" \"$__octo_bt\" \"$__octo_ba\" \"$__octo_br\" \"$__octo_bx\" \"$__OCTORS\" \"$__OCTORS\"; \
             \\builtin unset __octo_bp __octo_bt __octo_bx __octo_ba __octo_br __octo_i __octo_n __octo_k __octo_w __octo_l",
            SCRUBBED.join(" "),
        )
    }
}

/// What a Talk shell reported about its barrier ([`Barrier::report_line`]).
#[derive(Debug, PartialEq)]
pub struct BarrierReport {
    pub shims_first: bool,
    pub tokens: u32,
    pub askpass: bool,
    pub rewrite: bool,
    /// The credential blinds not at the barrier's value (#1790): a switch a
    /// startup file marked readonly. The last field of a report, 0 in one
    /// without it (a shell from before the blinds). It takes nothing from
    /// the barrier itself, so it is never in what is [`Self::missing`].
    pub blinds: u32,
}

impl BarrierReport {
    /// The report tagged with `nonce` in `output`, if there is one. Pure.
    pub fn read(output: &str, nonce: &str) -> Option<Self> {
        let re = regex::Regex::new(&format!(r"\x1e\x1eOCTO_BARRIER_{}:([01]):(\d+):([01]):([01])(?::(\d+))?\x1e\x1e", regex::escape(nonce))).ok()?;
        let caps = re.captures(output)?;
        let blinds = caps.get(5).map_or(Ok(0), |n| n.as_str().parse()).ok()?;
        Some(Self { shims_first: &caps[1] == "1", tokens: caps[2].parse().ok()?, askpass: &caps[3] == "1", rewrite: &caps[4] == "1", blinds })
    }

    /// What is missing, as the end of a refusal (`None` when nothing is).
    /// Pure.
    pub fn missing(&self) -> Option<String> {
        let held = and_list(&self.parts())?;
        Some(format!("doesn't hold the process barrier after it was set: {held} (a variable marked readonly can't be changed)"))
    }

    /// Each thing missing, in words. Pure.
    fn parts(&self) -> Vec<String> {
        let mut parts = Vec::new();
        if !self.shims_first {
            parts.push("its PATH doesn't start with the shims".to_string());
        }
        match self.tokens {
            0 => {}
            1 => parts.push("1 token is still set".to_string()),
            n => parts.push(format!("{n} tokens are still set")),
        }
        if !self.askpass {
            parts.push("GIT_ASKPASS or SSH_ASKPASS isn't the refuser".to_string());
        }
        if !self.rewrite {
            parts.push("git's push rewrite is missing".to_string());
        }
        parts
    }
}

/// `parts` as one phrase: `a`, `a and b`, `a, b and c`; `None` when empty.
/// Pure.
fn and_list(parts: &[String]) -> Option<String> {
    match parts {
        [] => None,
        [one] => Some(one.clone()),
        [rest @ .., last] => Some(format!("{} and {last}", rest.join(", "))),
    }
}

/// What a terminal's shell reported about its barrier after its startup
/// files (#1787, [`zsh_finish`]): the reporting shell's pid (`$$`),
/// [`BarrierReport`]'s fields and whether `GIT_SSH_COMMAND` names the ssh
/// shim.
#[derive(Debug, PartialEq)]
pub struct TerminalReport {
    /// The pid of the zsh that printed it. The nonce and the barrier's
    /// `ZDOTDIR` stay in every child's environment of a shell whose finish
    /// step never ran (bash, sh, fish, a zsh with `unsetopt rcs`), so an
    /// interactive zsh started inside it reads the barrier's files and
    /// reports too, with the terminal's nonce but about itself: only the
    /// terminal's own shell's pid makes a report the terminal's.
    pub pid: u32,
    pub held: BarrierReport,
    pub ssh: bool,
}

/// A decimal field of a report: digits only, never empty. Pure.
fn decimal(s: &str) -> Option<u32> {
    if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    s.parse().ok()
}

impl TerminalReport {
    /// The report in a sequence's body, `<nonce>:<pid>:<shims first
    /// 0|1>:<tokens set>:<askpass 0|1>:<push rewrite 0|1>:<ssh 0|1>:<blinds
    /// not held>`, when it carries `nonce` (never an empty one) and `pid`
    /// (never 0) and every field reads. A report without the pid doesn't
    /// read; one without the last field, from a shell started before the
    /// blinds, counts none. Pure.
    fn parse(body: &[u8], nonce: &str, pid: u32) -> Option<Self> {
        let body = std::str::from_utf8(body).ok()?;
        let mut fields = body.split(':');
        if nonce.is_empty() || fields.next()? != nonce {
            return None;
        }
        if pid == 0 || decimal(fields.next()?)? != pid {
            return None;
        }
        let flag = |s: &str| match s {
            "0" => Some(false),
            "1" => Some(true),
            _ => None,
        };
        let shims_first = flag(fields.next()?)?;
        let tokens = decimal(fields.next()?)?;
        let askpass = flag(fields.next()?)?;
        let rewrite = flag(fields.next()?)?;
        let ssh = flag(fields.next()?)?;
        let blinds = fields.next().map_or(Some(0), decimal)?;
        if fields.next().is_some() {
            return None;
        }
        Some(Self { pid, held: BarrierReport { shims_first, tokens, askpass, rewrite, blinds }, ssh })
    }

    /// The report in a sequence's body whatever its nonce, with the nonce
    /// it carries, when it is about `pid`: a claim, which counts only once
    /// that nonce is known to be the shell's ([`reported_unread`]). Pure.
    fn claimed(body: &[u8], pid: u32) -> Option<(String, Self)> {
        let nonce = std::str::from_utf8(body).ok()?.split(':').next()?;
        Some((nonce.to_string(), Self::parse(body, nonce, pid)?))
    }

    /// What is missing, in words (`None` when nothing is): the end of the
    /// pane's line, "after this shell's startup files, …". Pure.
    pub fn missing(&self) -> Option<String> {
        let mut parts = self.held.parts();
        if !self.ssh {
            parts.push("GIT_SSH_COMMAND isn't the ssh shim".to_string());
        }
        and_list(&parts)
    }

    /// Whether a `git push` is still refused there: by the git shim, first
    /// on PATH, or by the push rewrite with `GIT_SSH_COMMAND` in place. Pure.
    fn push_held(&self) -> bool {
        self.held.shims_first || (self.held.rewrite && self.ssh)
    }
}

/// The start of a terminal's report: the setup runner's private OSC
/// (`workspace_setup::EXIT_OSC`, which xterm doesn't draw) with a `barrier=`
/// body, ended by BEL or ST.
const REPORT_HEAD: &[u8] = b"\x1b]6973;barrier=";

/// The most of an unfinished report the scanner keeps between chunks.
const REPORT_MAX: usize = 256;

/// Reads a terminal's report ([`TerminalReport`]) out of its output, chunk
/// by chunk, as the PTY reader gets it (#1787): a sequence split across
/// chunks is joined (at most [`REPORT_MAX`] bytes kept), one with another
/// nonce or another pid (a zsh started inside the terminal's shell), or
/// that doesn't read, is skipped, and only the first report with this
/// scanner's nonce and the terminal's shell's pid is taken; every later
/// one is ignored, so a program in the terminal that prints a report can't
/// overturn the shell's own.
#[derive(Debug)]
pub struct ReportScanner {
    nonce: String,
    pid: u32,
    tail: Vec<u8>,
    done: bool,
}

impl ReportScanner {
    /// A scanner for the report of the shell `pid` spawned with `nonce`.
    pub fn new(nonce: &str, pid: u32) -> Self {
        Self { nonce: nonce.to_string(), pid, tail: Vec::new(), done: false }
    }

    /// The report in `bytes`, with what the last chunks left unfinished,
    /// the first time one with this nonce and pid reads. Pure.
    pub fn feed(&mut self, bytes: &[u8]) -> Option<TerminalReport> {
        if self.done {
            return None;
        }
        let report = self.bodies(bytes).iter().find_map(|body| TerminalReport::parse(body, &self.nonce, self.pid));
        self.done = report.is_some();
        report
    }

    /// The body of each report sequence that ends in `bytes`, with what the
    /// last chunks left unfinished, whatever its nonce and pid. Pure.
    pub fn bodies(&mut self, bytes: &[u8]) -> Vec<Vec<u8>> {
        let mut bodies = Vec::new();
        let mut buf = std::mem::take(&mut self.tail);
        buf.extend_from_slice(bytes);
        let mut from = 0;
        while let Some(at) = buf[from..].windows(REPORT_HEAD.len()).position(|w| w == REPORT_HEAD).map(|i| from + i) {
            let body = at + REPORT_HEAD.len();
            let Some(end) = buf[body..].iter().position(|b| *b == 0x07 || *b == 0x1b).map(|i| body + i) else {
                // Unfinished: kept for the next chunk, unless it is already
                // longer than any report.
                if buf.len() - at <= REPORT_MAX {
                    self.tail = buf[at..].to_vec();
                }
                return bodies;
            };
            bodies.push(buf[body..end].to_vec());
            from = end;
        }
        // The first bytes of a head the next chunk may finish.
        let keep = buf.len().saturating_sub(REPORT_HEAD.len() - 1).max(from);
        self.tail = buf[keep..].to_vec();
        bodies
    }
}

/// How long a terminal's shell has to report after its spawn (or, for the
/// setup terminal, after its runner hands over) before the pane says it
/// isn't proven (#1787).
pub const PROOF_WAIT: std::time::Duration = std::time::Duration::from_secs(10);

/// How long a reattached shell's first environment, which the OS didn't
/// show at the reattach, is read again for, from the first sweep that judges
/// it (#1913): a loaded machine can take many seconds to show one (#1851).
/// Past it the shell counts as one with no nonce to match
/// ([`Ledger::judge_proofs`]).
pub const READ_WAIT: std::time::Duration = std::time::Duration::from_secs(30);

/// The most reports held for a shell whose nonce isn't read yet, each with
/// another nonce ([`reported_unread`]).
const EARLY_MAX: usize = 16;

/// What a ship-nothing terminal's shell proved about its barrier once its
/// startup files ran (#1787). It never restarts a terminal: a restart would
/// run the same files and end the same way. It only writes the pane's line
/// (`pty://barrier`, [`ProofNote`]).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Proof {
    /// No report yet, and its wait isn't over (or hasn't begun: the setup
    /// runner still leads its session, or a reattached shell's nonce isn't
    /// read yet, [`Unread`]).
    Waiting,
    /// Its first report: shims first, no token, the refuser, the push
    /// rewrite and the ssh shim in place.
    Proven,
    /// Its first report names something missing.
    Fell,
    /// No report within [`PROOF_WAIT`]: a shell with no finish step (fish,
    /// ksh, a bash or sh started before #1788, an sh or dash whose profile
    /// set `ENV` itself), a zsh whose user turned its startup files off
    /// (`unsetopt rcs`) or exec'd another program, or a shell from before
    /// this build, with no nonce to match. A zsh started inside such a
    /// shell reports its own pid, which doesn't count. A reattached shell
    /// whose report may have scrolled out of the daemon's replay stays
    /// `Waiting` instead ([`Ledger::rewatch`]).
    Unproven,
    /// The shell's first environment reads and no longer holds its nonce:
    /// something exec'd over it.
    Replaced,
}

impl Proof {
    /// The state's name on `pty://barrier`.
    fn name(self) -> &'static str {
        match self {
            Self::Waiting => "waiting",
            Self::Proven => "proven",
            Self::Fell => "fell",
            Self::Unproven => "unproven",
            Self::Replaced => "replaced",
        }
    }
}

/// One terminal's proof: the shell it is for, the nonce its report must
/// carry, where it stands, when its wait began, and whether the output
/// scanned for its report reaches back to the shell's start (`whole`):
/// false for a reattached shell until its reader sees the daemon replay
/// it from its first output ([`replayed_whole`]), since a report that
/// scrolled out of the replay can't be read again. A `Fell` proof keeps
/// what its report said is `missing` and whether a push is still held,
/// either verdict the `blinds` it said aren't held (#1790), and `retell`
/// says a new pane is to be told the verdict again
/// ([`Ledger::rewatch`]). An empty `nonce` is one that matches nothing:
/// the shell has none, or, while `unread` is there, it isn't read yet.
#[derive(Debug)]
pub struct Proving {
    pid: u32,
    nonce: String,
    unread: Option<Unread>,
    proof: Proof,
    since: Option<std::time::Instant>,
    whole: bool,
    missing: Option<String>,
    push_held: bool,
    blinds: u32,
    retell: bool,
}

impl Proving {
    fn new(pid: u32, nonce: String, since: Option<std::time::Instant>, whole: bool) -> Self {
        Self { pid, nonce, unread: None, proof: Proof::Waiting, since, whole, missing: None, push_held: false, blinds: 0, retell: false }
    }

    /// Its shell's first environment was read (or never showed) and names
    /// `nonce`, an empty one when it holds none: then no report can match,
    /// so its wait needs no replay from the shell's start.
    fn know(&mut self, nonce: String) {
        self.unread = None;
        self.whole |= nonce.is_empty();
        self.nonce = nonce;
    }

    /// `report`, known to be its own shell's, proves it or says it fell, and
    /// the note says so; nothing changes once it stands proven, fell or was
    /// replaced.
    fn settle(&mut self, id: &str, report: &TerminalReport) -> Option<ProofNote> {
        let late = match self.proof {
            Proof::Waiting => false,
            Proof::Unproven => true,
            Proof::Proven | Proof::Fell | Proof::Replaced => return None,
        };
        let missing = report.missing();
        self.proof = if missing.is_none() { Proof::Proven } else { Proof::Fell };
        self.missing = missing.clone();
        self.push_held = report.push_held();
        self.blinds = report.held.blinds;
        Some(ProofNote { id: id.to_string(), state: self.proof.name(), missing, push_held: self.push_held, blinds: self.blinds, late })
    }
}

/// A reattached shell whose first environment the OS hasn't shown yet
/// (#1913): when the sweep began reading it again, and the reports about its
/// pid printed since the reattach, the first with each nonce. None of them
/// counts until that environment says which nonce is the shell's.
#[derive(Debug, Default)]
struct Unread {
    since: Option<std::time::Instant>,
    early: Vec<(String, TerminalReport)>,
}

/// The nonce in a shell's first environment `env`; empty when it holds
/// none. Pure.
fn nonce_in(env: &[String]) -> String {
    let key = format!("{NONCE_ENV}=");
    env.iter().find_map(|e| e.strip_prefix(key.as_str())).unwrap_or_default().to_string()
}

/// Every terminal's proof, by terminal id: kept by the [`Ledger`] and
/// shared with the PTY readers that scan for the reports.
pub type Proofs = std::sync::Arc<parking_lot::Mutex<HashMap<String, Proving>>>;

/// `pty://barrier`'s payload for a proof (#1787): terminal `id` (sent as
/// `sessionId`, as the `unwrapped` state's is) changed to `state`
/// ([`Proof::name`]). `missing` says what a `fell` shell lacks
/// ([`TerminalReport::missing`]); `pushHeld` whether a `git push` is still
/// refused there; `blinds` how many credential blinds aren't held, which
/// the pane says beside any verdict (#1790); `late` that a `proven` came
/// after `unproven`.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct ProofNote {
    #[serde(rename = "sessionId")]
    pub id: String,
    pub state: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub missing: Option<String>,
    #[serde(rename = "pushHeld")]
    pub push_held: bool,
    pub blinds: u32,
    pub late: bool,
}

/// The note for terminal `id`'s report, read by its scanner for `nonce`:
/// the first report of the shell the proof is for proves it or says it
/// fell, and a later one after `Unproven` settles it. A report of a shell
/// replaced since (another nonce), of another process than the proof's
/// shell (a zsh started inside it, with the same nonce in its
/// environment), or once it stands proven, fell or was replaced, changes
/// nothing.
pub fn reported(proofs: &Proofs, id: &str, nonce: &str, report: &TerminalReport) -> Option<ProofNote> {
    let mut all = proofs.lock();
    let p = all.get_mut(id).filter(|p| !p.nonce.is_empty() && p.nonce == nonce && p.pid != 0 && p.pid == report.pid)?;
    p.settle(id, report)
}

/// The report `bodies` ([`ReportScanner::bodies`]) terminal `id`'s reader
/// scanned, when the nonce of its shell `pid` wasn't known at the reattach
/// (#1913). While it isn't read, the ones about that shell are held, the
/// first with each nonce, at most [`EARLY_MAX`], and prove nothing: the
/// sweep takes its own shell's once it reads the nonce
/// ([`Ledger::judge_proofs`]). Both under the proofs' one lock, so a report
/// is held or judged, never dropped between. Once it is read, a report
/// counts as in [`reported`].
pub fn reported_unread(proofs: &Proofs, id: &str, pid: u32, bodies: &[Vec<u8>]) -> Option<ProofNote> {
    if bodies.is_empty() {
        return None;
    }
    let mut all = proofs.lock();
    let p = all.get_mut(id).filter(|p| p.pid == pid)?;
    let Some(unread) = &mut p.unread else {
        let report = bodies.iter().find_map(|body| TerminalReport::parse(body, &p.nonce, pid))?;
        return p.settle(id, &report);
    };
    for (nonce, report) in bodies.iter().filter_map(|body| TerminalReport::claimed(body, pid)) {
        if unread.early.len() < EARLY_MAX && unread.early.iter().all(|(held, _)| *held != nonce) {
            unread.early.push((nonce, report));
        }
    }
    None
}

/// Terminal `id`'s reader, reattached and scanning for `nonce` (`None`: not
/// known at the reattach, so the shell `pid` alone tells it), saw the
/// daemon replay its shell's output from the start (the ring's first
/// chunk, seq 0): a report missing from it was never printed, so the
/// shell's wait may begin ([`Ledger::rewatch`]). A replay of the disk log,
/// or of a ring that no longer holds the first chunk, never calls this.
pub fn replayed_whole(proofs: &Proofs, id: &str, nonce: Option<&str>, pid: u32) {
    if let Some(p) = proofs.lock().get_mut(id).filter(|p| p.pid == pid && nonce.is_none_or(|n| !n.is_empty() && p.nonce == n)) {
        p.whole = true;
    }
}

/// What the OS shows of a terminal's shell for its proof
/// ([`Ledger::judge_proofs`]).
#[derive(Debug, Default)]
pub struct Seen {
    /// Its first environment; `None` when the OS doesn't say, or the
    /// process no longer leads its session (it ended, or the pid is now
    /// another's).
    pub env: Option<Vec<String>>,
    /// Whether it still runs the app's setup runner ([`is_runner`]);
    /// `None` when the OS doesn't show what it runs.
    pub runner: Option<bool>,
}

/// [`Seen`] of the shell `pid`, from one read of what it runs
/// ([`image_of`]).
pub fn seen(pid: u32) -> Seen {
    if session_of(pid) != Some(pid) {
        return Seen::default();
    }
    let image = image_of(pid);
    let runner = image.args.is_some().then(|| is_runner(pid, &image, &crate::workspace_setup::runner_path()));
    Seen { env: image.env, runner }
}

/// The `GIT_CONFIG_*` pairs of the barrier, in order: git's hardening
/// (`talk_shell::git_hardening_env`), an empty `credential.helper`, which
/// empties the list of helpers every config read before it named (the
/// keychain's included), and the push rewrite.
fn git_pairs() -> Vec<(String, String)> {
    let mut pairs = vec![
        ("safe.bareRepository".to_string(), "explicit".to_string()),
        ("credential.helper".to_string(), String::new()),
    ];
    pairs.extend(PUSH_PREFIXES.iter().map(|p| (rewrite_key(), p.to_string())));
    pairs
}

/// The barrier's empty folder, under its root: the git shim's
/// `core.hooksPath`, so no hook runs.
const EMPTY: &str = "empty";

/// The settings the git shim gives every git call, as `-c` after the
/// caller's own (display and identity ones only,
/// `permissions::git_setting_allowed`) and before the subcommand, so they win
/// over every config file and the environment, and reach the gits git
/// starts itself: each key that names a program is turned off, pointed at
/// something that runs nothing (`cat`, `true`, an empty value, shell
/// builtins), or at a refuser; a hook finds an empty folder; a new
/// repository gets no template; and no transport but git's own runs
/// (`protocol.allow=never`, `protocol.ext.allow=never`, under
/// [`GIT_ALLOW_PROTOCOL`], which beats any `protocol.*` a config sets), so
/// no URL starts a remote helper of its own or `ext::` a command. `{empty}`, `{ssh}` and `{refuser}` stand for
/// the empty folder, the ssh shim (shell-quoted, as git runs
/// `core.sshCommand` through the shell) and the askpass refuser.
const GIT_SHIM_SETTINGS: &[&str] = &[
    "credential.helper=",
    "safe.bareRepository=explicit",
    "core.fsmonitor=false",
    "core.hooksPath={empty}",
    "core.pager=cat",
    "core.editor=true",
    "sequence.editor=true",
    "core.sshCommand={ssh}",
    "core.askPass={refuser}",
    "gpg.program={refuser}",
    "gpg.openpgp.program={refuser}",
    "gpg.x509.program={refuser}",
    "gpg.ssh.program={refuser}",
    "gpg.ssh.defaultKeyCommand={refuser}",
    "commit.gpgSign=false",
    "tag.gpgSign=false",
    "log.showSignature=false",
    "interactive.diffFilter=cat",
    "init.templateDir=",
    "protocol.allow=never",
    "protocol.ext.allow=never",
];

/// The transports the git shim's git may use, as `GIT_ALLOW_PROTOCOL`,
/// which git reads before any `protocol.*` setting: a config's
/// `protocol.ext.allow=always` can't bring `ext::` back.
const GIT_ALLOW_PROTOCOL: &str = "https:ssh:git:file";

/// The config keys that name a program under a name of the config's own
/// (a filter, a merge or diff driver, a remote, a submodule, a trailer, a
/// hook), which the git shim can only learn by reading the config
/// ([`configured_programs`]), and the ones it refuses outright.
const PROGRAM_KEYS: &str = r"^(hook\..+\.command|filter\..+\.(clean|smudge|process)|merge\..+\.driver|diff\..+\.(textconv|command)|diff\.external|remote\..+\.uploadpack|submodule\..+\.update|trailer\..+\.(cmd|command)|core\.alternaterefscommand|uploadpack\.packobjectshook)$";

/// The most repositories a git call's submodules may add to the ones
/// [`configured_programs`] reads, and how deep they may nest.
const NESTED_MAX: usize = 64;
const NESTED_DEPTH: usize = 6;

/// The values [`program_overrides`] gives, through `--config-env` (a key
/// may hold `=`, which `-c` can't carry): the variable and its value.
const NEUTRAL: &[(&str, &str)] = &[
    ("OCTOPUSH_GIT_CAT", "cat"),
    ("OCTOPUSH_GIT_EMPTY", ""),
    ("OCTOPUSH_GIT_FALSE", "false"),
    ("OCTOPUSH_GIT_TRUE", "true"),
    ("OCTOPUSH_GIT_CHECKOUT", "checkout"),
];

/// A git the shim runs for itself, to read: with `location`, no fsmonitor,
/// pager, input or error output, and none of the variables that could run a
/// program.
fn git_reader(real: &std::ffi::OsStr, location: &[std::ffi::OsString]) -> std::process::Command {
    let mut command = std::process::Command::new(real);
    command
        .args(location)
        .args(["--no-pager", "-c", "core.fsmonitor=false"])
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    for name in ["GIT_EXTERNAL_DIFF", "GIT_EXEC_PATH", "GIT_PAGER", "GIT_EDITOR"] {
        command.env_remove(name);
    }
    command
}

/// `command` without the variables that tie a git to one repository, as
/// git clears them for a submodule's git (its config ones kept).
fn other_repository(command: &mut std::process::Command) {
    const LOCAL: &[&str] = &[
        "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_PREFIX", "GIT_GRAFT_FILE", "GIT_IMPLICIT_WORK_TREE",
        "GIT_NO_REPLACE_OBJECTS", "GIT_REPLACE_REF_BASE", "GIT_SHALLOW_FILE", "GIT_CONFIG",
    ];
    for name in LOCAL {
        command.env_remove(name);
    }
}

/// The repository a git call run with `location` works in, as git finds
/// it: its git folder, its common git folder and its working tree (`None`
/// in a bare repository). `None` outside one.
fn git_folders(real: &std::ffi::OsStr, location: &[std::ffi::OsString]) -> Option<(PathBuf, PathBuf, Option<PathBuf>)> {
    let out = git_reader(real, location)
        .args(["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-toplevel"])
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&out.stdout).into_owned();
    let mut lines = text.lines().filter(|l| !l.is_empty()).map(PathBuf::from);
    let (git_dir, common) = (lines.next()?, lines.next()?);
    Some((git_dir, common, lines.next()))
}

/// The git folders of the repositories a git call can reach into beyond its
/// own, which a git it starts itself would read (a submodule's `git status`
/// under the caller's): its submodules', absorbed under the common git
/// folder's `modules` or kept in their own `.git`, nested ones included.
/// `Err` past [`NESTED_MAX`] or [`NESTED_DEPTH`].
fn nested_git_dirs(real: &std::ffi::OsStr, git_dir: &Path, common: &Path, top: Option<&Path>) -> Result<Vec<PathBuf>, &'static str> {
    const TOO_MANY: &str = "more nested repositories than the barrier reads the config of";
    fn absorbed(dir: &Path, depth: usize, found: &mut Vec<PathBuf>) -> Result<(), &'static str> {
        let Ok(entries) = std::fs::read_dir(dir) else { return Ok(()) };
        for entry in entries.filter_map(Result::ok) {
            let path = entry.path();
            if !std::fs::symlink_metadata(&path).is_ok_and(|m| m.is_dir()) {
                continue;
            }
            if depth >= NESTED_DEPTH * 2 || found.len() >= NESTED_MAX {
                return Err(TOO_MANY);
            }
            if path.join("HEAD").is_file() && path.join("config").is_file() {
                found.push(path.clone());
                absorbed(&path.join("modules"), depth + 1, found)?;
            } else {
                // A submodule's name may hold `/`.
                absorbed(&path, depth + 1, found)?;
            }
        }
        Ok(())
    }
    // `nested`: a repository other than the call's, whose git git starts
    // without the call's index or repository variables.
    fn gitlinks(real: &std::ffi::OsStr, tree: &Path, git_dir: &Path, nested: bool, depth: usize, found: &mut Vec<PathBuf>) -> Result<(), &'static str> {
        let mut command = git_reader(real, &[]);
        if nested {
            other_repository(&mut command);
        }
        command.arg(format!("--git-dir={}", git_dir.display())).arg(format!("--work-tree={}", tree.display()));
        let Ok(out) = command.current_dir(tree).args(["ls-files", "--stage", "-z", "--full-name"]).output() else { return Ok(()) };
        for entry in out.stdout.split(|b| *b == 0) {
            let entry = String::from_utf8_lossy(entry);
            let Some((meta, path)) = entry.split_once('\t') else { continue };
            if !meta.starts_with("160000 ") {
                continue;
            }
            let worktree = tree.join(path);
            let dotgit = worktree.join(".git");
            let nested = match std::fs::symlink_metadata(&dotgit) {
                Ok(m) if m.is_dir() => dotgit,
                Ok(m) if m.is_file() => {
                    let text = std::fs::read_to_string(&dotgit).unwrap_or_default();
                    let Some(target) = text.lines().next().and_then(|l| l.strip_prefix("gitdir:")) else { continue };
                    worktree.join(target.trim())
                }
                _ => continue,
            };
            if depth >= NESTED_DEPTH || found.len() >= NESTED_MAX {
                return Err(TOO_MANY);
            }
            let canonical = std::fs::canonicalize(&nested).unwrap_or(nested);
            if !found.contains(&canonical) {
                found.push(canonical.clone());
            }
            gitlinks(real, &worktree, &canonical, true, depth + 1, found)?;
        }
        Ok(())
    }
    let mut found = Vec::new();
    absorbed(&common.join("modules"), 0, &mut found)?;
    let mut found: Vec<PathBuf> = found.into_iter().map(|p| std::fs::canonicalize(&p).unwrap_or(p)).collect();
    if let Some(top) = top {
        gitlinks(real, top, git_dir, false, 0, &mut found)?;
    }
    found.dedup();
    Ok(found)
}

/// The key of a conditional include.
const INCLUDE_IF: &str = r"^includeif\..+\.path$";

/// The most files conditional includes may name for one git call, and how
/// deep they may nest (git's own limit is 10).
const INCLUDES_MAX: usize = 64;
const INCLUDES_DEPTH: usize = 10;

/// A repository a git call can reach, as [`config_entries`] reads it.
struct ConfigSource {
    /// The global options that name it.
    args: Vec<std::ffi::OsString>,
    /// Another repository than the call's own: read without the call's
    /// repository variables ([`other_repository`]).
    other: bool,
}

/// `git config --null <query>` by the real git under the shim's own
/// `settings`, in the repository `repo` names: every scope of it, or with
/// `file`, that file and what it includes. The NUL-separated entries.
fn config_entries(
    real: &std::ffi::OsStr,
    settings: &[String],
    repo: &ConfigSource,
    file: Option<&Path>,
    query: &[&str],
) -> Vec<String> {
    let mut command = git_reader(real, &repo.args);
    if repo.other {
        other_repository(&mut command);
    }
    for setting in settings {
        command.arg("-c").arg(setting);
    }
    command.arg("config");
    if let Some(file) = file {
        command.arg("--file").arg(file).arg("--includes");
    }
    let Ok(out) = command.arg("--null").args(query).output() else { return Vec::new() };
    String::from_utf8_lossy(&out.stdout).split('\0').filter(|e| !e.is_empty()).map(str::to_string).collect()
}

/// `key\nvalue` entries as pairs (a key with no value has an empty one).
fn key_values(entries: Vec<String>) -> Vec<(String, String)> {
    entries
        .into_iter()
        .map(|entry| match entry.split_once('\n') {
            Some((key, value)) => (key.to_string(), value.to_string()),
            None => (entry, String::new()),
        })
        .collect()
}

/// The files the `includeIf` entries of `repo` (or of `file`) name,
/// whatever their condition, resolved as git resolves an include path: `~/`
/// from `HOME`, an absolute path as it is, a relative one from the folder
/// of the file that holds it (git refuses one outside a file, and so it is
/// skipped). `Err` for `%(prefix)/`, which names git's own install folder.
fn include_targets(
    real: &std::ffi::OsStr,
    settings: &[String],
    repo: &ConfigSource,
    file: Option<&Path>,
) -> Result<Vec<PathBuf>, &'static str> {
    let entries = config_entries(real, settings, repo, file, &["--show-origin", "--get-regexp", INCLUDE_IF]);
    let mut out = Vec::new();
    for pair in entries.chunks(2) {
        let [origin, entry] = pair else { continue };
        let value = entry.split_once('\n').map(|(_, v)| v).unwrap_or_default();
        if value.is_empty() {
            continue;
        }
        let target = if let Some(rest) = value.strip_prefix("~/") {
            PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join(rest)
        } else if value.starts_with("%(prefix)/") {
            return Err("a conditional include from git's install folder (%(prefix)/), which the barrier doesn't read");
        } else if Path::new(value).is_absolute() {
            PathBuf::from(value)
        } else {
            let Some(holder) = origin.strip_prefix("file:") else { continue };
            let holder = Path::new(holder);
            let holder = if holder.is_absolute() {
                holder.to_path_buf()
            } else {
                std::env::current_dir().unwrap_or_default().join(holder)
            };
            match holder.parent() {
                Some(dir) => dir.join(value),
                None => continue,
            }
        };
        out.push(target);
    }
    Ok(out)
}

/// The [`PROGRAM_KEYS`] a git call can meet, and their values, read by the
/// real git under the shim's own `settings` (`-c` each): in the config of
/// the repository it runs in (`location`, every scope and include read as
/// git reads them, the environment's `GIT_CONFIG_*` included), in that of
/// every submodule it can reach ([`nested_git_dirs`]), and in every file a
/// conditional include of any of them names, whatever its condition (#1275):
/// a branch switch (`onbranch:`), a clone into a matching folder
/// (`gitdir:`) or a new remote (`hasconfig:`) can make one apply in the
/// middle of the call, or in a git it starts, after this read.
fn configured_programs(
    real: &std::ffi::OsStr,
    location: &[std::ffi::OsString],
    settings: &[String],
) -> Result<Vec<(String, String)>, &'static str> {
    const TOO_MANY: &str = "more conditional includes than the barrier reads";
    let program_keys = ["--get-regexp", PROGRAM_KEYS];
    let own = ConfigSource { args: location.to_vec(), other: false };
    let mut keys = key_values(config_entries(real, settings, &own, None, &program_keys));
    let mut sources = vec![own];
    if let Some((git_dir, common, top)) = git_folders(real, location) {
        // The include scan names the repository by its absolute git folder,
        // so git says where each file that holds an include is.
        sources[0] = ConfigSource { args: vec![format!("--git-dir={}", git_dir.display()).into()], other: false };
        for nested in nested_git_dirs(real, &git_dir, &common, top.as_deref())? {
            let source = ConfigSource { args: vec![format!("--git-dir={}", nested.display()).into()], other: true };
            keys.extend(key_values(config_entries(real, settings, &source, None, &program_keys)));
            sources.push(source);
        }
    }
    let mut seen: std::collections::HashSet<PathBuf> = std::collections::HashSet::new();
    for source in &sources {
        let mut queue: Vec<(Option<PathBuf>, usize)> = vec![(None, 0)];
        while let Some((file, depth)) = queue.pop() {
            for target in include_targets(real, settings, source, file.as_deref())? {
                if depth >= INCLUDES_DEPTH || seen.len() >= INCLUDES_MAX {
                    return Err(TOO_MANY);
                }
                if !seen.insert(target.clone()) || !target.is_file() {
                    continue;
                }
                keys.extend(key_values(config_entries(real, settings, source, Some(&target), &program_keys)));
                queue.push((Some(target), depth + 1));
            }
        }
    }
    Ok(keys)
}

/// The settings that turn off each program [`configured_programs`] found,
/// as `(key, variable)` for `--config-env` ([`NEUTRAL`]): a filter's
/// `clean` and `smudge` become `cat`, its `process` empty, and none is
/// required; a merge driver `false`; a diff driver's `textconv` `cat`; an
/// external diff (`diff.external`, a driver's `command`) the refuser, which
/// a call meets only where git would run it (`git diff` gets
/// `--no-ext-diff`, and `--ext-diff` is refused); a submodule's `!command`
/// update a checkout; a trailer's command `true`; an alternate-refs command
/// `true`. And why the call is refused: a hook the config defines
/// (`hook.<name>.command`, git 2.54 and later), and where a key takes no
/// `-c` (git keeps the first value it reads): a remote's own `uploadpack`
/// program, or an `uploadpack.packObjectsHook`, which a git started for a
/// local fetch reads without the shim's settings.
fn program_overrides(configured: &[(String, String)]) -> (Vec<(String, &'static str)>, Option<&'static str>) {
    let mut out = Vec::new();
    let mut refused = None;
    for (key, value) in configured {
        let lower = key.to_ascii_lowercase();
        let base = key.rsplit_once('.').map_or(key.as_str(), |(b, _)| b);
        if lower.starts_with("hook.") {
            refused = Some("a hook the config defines (hook.<name>.command), which git 2.54 and later runs");
        } else if lower == "uploadpack.packobjectshook" {
            refused = Some("a packObjectsHook in git's config, which a local fetch would run");
        } else if lower.starts_with("remote.") {
            if !matches!(value.trim(), "git-upload-pack" | "git upload-pack") {
                refused = Some("a remote whose config names an upload-pack program of its own");
            }
        } else if lower.starts_with("filter.") {
            out.push((key.clone(), if lower.ends_with(".process") { "OCTOPUSH_GIT_EMPTY" } else { "OCTOPUSH_GIT_CAT" }));
            out.push((format!("{base}.required"), "OCTOPUSH_GIT_FALSE"));
        } else if lower.starts_with("merge.") {
            out.push((key.clone(), "OCTOPUSH_GIT_FALSE"));
        } else if lower.starts_with("diff.") && lower.ends_with(".textconv") {
            out.push((key.clone(), "OCTOPUSH_GIT_CAT"));
        } else if lower.starts_with("diff.") {
            out.push((key.clone(), "OCTOPUSH_GIT_REFUSER"));
        } else if lower.starts_with("submodule.") {
            if value.trim_start().starts_with('!') {
                out.push((key.clone(), "OCTOPUSH_GIT_CHECKOUT"));
            }
        } else if lower.starts_with("trailer.") || lower == "core.alternaterefscommand" {
            out.push((key.clone(), "OCTOPUSH_GIT_TRUE"));
        }
    }
    (out, refused)
}

/// Where git's subcommand is in `args`: past its global options and their
/// values. `None` without one (`git --version`).
fn git_subcommand_at(args: &[&str]) -> Option<usize> {
    const VALUED: &[&str] = &["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--attr-source", "--super-prefix"];
    let mut i = 0;
    while i < args.len() {
        if VALUED.contains(&args[i]) {
            i += 2;
        } else if args[i].starts_with('-') {
            i += 1;
        } else {
            return Some(i);
        }
    }
    None
}

/// The global options among the first `until` of `args` that say which
/// repository a git call works in (`-C`, `--git-dir`, `--work-tree`,
/// `--bare`), to read it with.
fn git_location(args: &[std::ffi::OsString], words: &[&str], until: usize) -> Vec<std::ffi::OsString> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < until {
        match words[i] {
            "-C" | "--git-dir" | "--work-tree" => {
                out.extend(args[i..(i + 2).min(until)].iter().cloned());
                i += 2;
            }
            w if w.starts_with("--git-dir=") || w.starts_with("--work-tree=") || w == "--bare" => {
                out.push(args[i].clone());
                i += 1;
            }
            "-c" | "--config-env" | "--namespace" | "--attr-source" | "--super-prefix" => i += 2,
            _ => i += 1,
        }
    }
    out
}

/// Whether the interactive rebase a `git rebase --continue` (or `--skip`)
/// would go on with has an `exec` line, which runs a command the agent
/// could have written into its todo list.
fn rebase_todo_runs(git_dir: &Path) -> bool {
    let todo = std::fs::read_to_string(git_dir.join("rebase-merge").join("git-rebase-todo")).unwrap_or_default();
    todo.lines().map(str::trim_start).any(|line| {
        let verb = line.split(|c: char| c.is_whitespace()).next().unwrap_or_default();
        verb == "x" || verb == "exec"
    })
}

/// PATH as the real git gets it: the shims first, then each absolute folder
/// of `path` outside `workspace` and the barrier's `root`, as written and
/// where it resolves ([`RealDirs`]), so neither a program git looks up by
/// name (a merge strategy, `git-lfs`) nor one a setting names can come from
/// the workspace.
fn git_path(bin: &Path, workspace: &Path, root: &Path, path: &str) -> String {
    let fence = RealDirs::new("", workspace, root);
    let mut dirs: Vec<String> = vec![bin.to_string_lossy().into_owned()];
    dirs.extend(path.split(':').filter(|d| d.starts_with('/') && !fence.fenced(Path::new(d))).map(str::to_string));
    dirs.join(":")
}

/// A git call the shim lets through, as it runs (#1287): the caller's
/// global options (whose settings are display or identity ones), then
/// `--no-pager`, [`GIT_SHIM_SETTINGS`] as `-c` and [`program_overrides`] as
/// `--config-env`, then the subcommand and its arguments, `git diff` with
/// `--no-ext-diff`. Its environment can't bring a program back: `GIT_PAGER`
/// is `cat`, `GIT_SSH_COMMAND` the ssh shim, `GIT_PROXY_COMMAND` empty (so
/// no `core.gitProxy` runs), `GIT_ALLOW_PROTOCOL` git's own transports
/// ([`GIT_ALLOW_PROTOCOL`]), `GIT_ASKPASS` and `SSH_ASKPASS` the refuser, a
/// merge doesn't open an editor, `GIT_EXTERNAL_DIFF`, `GIT_EDITOR`,
/// `GIT_SEQUENCE_EDITOR`, `GIT_SSH`, `GIT_EXEC_PATH` and `GIT_TEMPLATE_DIR`
/// are removed, and PATH holds no folder of the workspace ([`git_path`]).
/// `Err`: why a call is refused ([`program_overrides`]' keys, a config hook
/// among them, but for
/// `git config`; more nested repositories than it reads; a rebase whose
/// todo list runs a command).
fn git_call(
    real: &std::ffi::OsStr,
    bin: &Path,
    workspace: &Path,
    args: &[std::ffi::OsString],
    words: &[&str],
) -> Result<std::process::Command, &'static str> {
    let root = bin.parent().unwrap_or(bin);
    let refuser = root.join("askpass").join("refuse");
    let ssh = sh_quote(&bin.join("ssh").to_string_lossy());
    let settings: Vec<String> = GIT_SHIM_SETTINGS
        .iter()
        .map(|s| {
            s.replace("{empty}", &root.join(EMPTY).to_string_lossy())
                .replace("{ssh}", &ssh)
                .replace("{refuser}", &refuser.to_string_lossy())
        })
        .collect();
    let at = git_subcommand_at(words);
    let location = git_location(args, words, at.unwrap_or(words.len()));
    let (overrides, refused) = program_overrides(&configured_programs(real, &location, &settings)?);
    // `git config` stays, so the key can be removed.
    if let Some(why) = refused.filter(|_| at.map(|i| words[i]) != Some("config")) {
        return Err(why);
    }
    if let Some(i) = at.filter(|i| words[*i] == "rebase") {
        let goes_on = words[i + 1..].iter().any(|a| matches!(*a, "--continue" | "--skip"));
        if goes_on && git_folders(real, &location).is_some_and(|(git_dir, _, _)| rebase_todo_runs(&git_dir)) {
            return Err("a rebase whose todo list runs a command (exec)");
        }
    }
    let mut full: Vec<std::ffi::OsString> = Vec::new();
    // After the caller's global options, or before them without a
    // subcommand, which `git --version` would take its arguments for.
    let split = at.unwrap_or(0);
    full.extend(args[..split].iter().cloned());
    full.push("--no-pager".into());
    for setting in &settings {
        full.push("-c".into());
        full.push(setting.into());
    }
    for (key, variable) in &overrides {
        full.push(format!("--config-env={key}={variable}").into());
    }
    match at {
        Some(i) => {
            full.push(args[i].clone());
            if words[i] == "diff" {
                full.push("--no-ext-diff".into());
            }
            full.extend(args[i + 1..].iter().cloned());
        }
        None => full.extend(args.iter().cloned()),
    }
    let mut command = std::process::Command::new(real);
    command
        .args(&full)
        .env("PATH", git_path(bin, workspace, root, &std::env::var("PATH").unwrap_or_default()))
        .env("GIT_PAGER", "cat")
        .env("GIT_SSH_COMMAND", &ssh)
        .env("GIT_PROXY_COMMAND", "")
        .env("GIT_ASKPASS", &refuser)
        .env("SSH_ASKPASS", &refuser)
        .env("GIT_MERGE_AUTOEDIT", "no")
        .env("GIT_ALLOW_PROTOCOL", GIT_ALLOW_PROTOCOL)
        // Git runs an external diff through the shell.
        .env("OCTOPUSH_GIT_REFUSER", sh_quote(&refuser.to_string_lossy()));
    for (variable, value) in NEUTRAL {
        command.env(variable, value);
    }
    for name in ["GIT_EXTERNAL_DIFF", "GIT_EDITOR", "GIT_SEQUENCE_EDITOR", "GIT_SSH", "GIT_EXEC_PATH", "GIT_TEMPLATE_DIR"] {
        command.env_remove(name);
    }
    Ok(command)
}

/// The push rewrite's key.
fn rewrite_key() -> String {
    format!("url.{PUSH_BASE}.pushInsteadOf")
}

/// [`git_pairs`] as `GIT_CONFIG_*` variables after `count` entries.
pub fn git_env(count: Option<&str>) -> Vec<(String, String)> {
    let pairs = git_pairs();
    let refs: Vec<(&str, &str)> = pairs.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    crate::talk_shell::git_config_after(count, &refs)
}

/// The variable a terminal's `ZDOTDIR` the user had is kept in.
const USER_ZDOTDIR: &str = "OCTOPUSH_USER_ZDOTDIR";
/// The variables the zsh startup files read the shims and the refuser from.
pub(crate) const BIN_ENV: &str = "OCTOPUSH_SHIP_NOTHING_BIN";
const ASKPASS_ENV: &str = "OCTOPUSH_SHIP_NOTHING_ASKPASS";
/// The mark of a run's stage: every process it starts behind the barrier
/// carries it ([`Barrier::apply`], [`Barrier::apply_tokio`], the first-build
/// boundary), so its calls are held whatever is above it ([`Caller`]).
pub(crate) const RUN_ENV: &str = "OCTOPUSH_SHIP_NOTHING_RUN";
/// The variable the zsh startup files read the package script shell from.
const SCRIPT_SHELL_KEPT_ENV: &str = "OCTOPUSH_SHIP_NOTHING_SCRIPT_SHELL";
/// The variable the zsh startup files read `GIT_SSH_COMMAND` from.
const SSH_KEPT_ENV: &str = "OCTOPUSH_SHIP_NOTHING_SSH";
/// The variable a terminal's spawn carries its proof's nonce in (#1787):
/// a fresh one per spawn (`PtyManager`, [`new_nonce`]), which the shell's
/// report carries back ([`ReportScanner`]) and its finish step unsets. It
/// stays in the shell's first environment, so the app can match a report
/// read back after it restarted, and tell an `exec` that replaced the shell
/// ([`Ledger::judge_proofs`]).
pub(crate) const NONCE_ENV: &str = "OCTOPUSH_SHIP_NOTHING_NONCE";

/// A fresh proof nonce ([`NONCE_ENV`]).
pub fn new_nonce() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

/// npm's `script-shell` setting as a variable, which npm, pnpm and Yarn 1
/// read ahead of any `.npmrc`.
const SCRIPT_SHELL_ENV: &str = "npm_config_script_shell";

/// The shell a package script of the workspace whose shims are in `bin`
/// runs in: `/bin/sh`, after putting the shims back first on PATH, ahead of
/// the `node_modules/.bin` the package manager put there.
fn script_shell(bin: &Path) -> String {
    format!(
        "#!/bin/sh\n\
         # Octopush: this workspace's mission ships nothing, so a package script finds the shims ahead of node_modules/.bin. Written by the app; read-only.\n\
         PATH={}:\"$PATH\"\n\
         export PATH\n\
         exec /bin/sh \"$@\"\n",
        sh_quote(&bin.to_string_lossy())
    )
}

/// What a zsh startup file of the barrier runs for `file`: the user's own
/// `file`, read from the folder their `ZDOTDIR` names (else home), with
/// `ZDOTDIR` set to it as zsh would; a `ZDOTDIR` it sets is kept for the
/// next file; then `ZDOTDIR` goes back to the barrier's, so zsh reads the
/// barrier's next file too. Not in a function, so the user's `local` and
/// `typeset` mean what they always do.
fn zsh_runs_user(file: &str) -> String {
    format!(
        "__octo_zd=$ZDOTDIR\n\
         ZDOTDIR=${{{USER_ZDOTDIR}:-$HOME}}\n\
         [[ -r \"$ZDOTDIR/{file}\" ]] && builtin source \"$ZDOTDIR/{file}\"\n\
         {USER_ZDOTDIR}=$ZDOTDIR\n\
         ZDOTDIR=$__octo_zd\n\
         builtin unset __octo_zd\n"
    )
}

/// The end of zsh's startup ([`zsh_finish`]), with `@NAME@` for what
/// [`zsh_finish`] fills in. It runs in an anonymous function under zsh's
/// own options (`emulate -L zsh`), so a user's `setopt` (`nounset`,
/// `err_exit`, `ksh_arrays`) neither breaks it nor outlives it, and what it
/// sets is global all the same (`export` is `typeset -gx`). A variable the
/// user's files made read-only is left as it is and reported: the change is
/// tried in a subshell first (PATH) or the variable's type read (`(t)`), so
/// an error never ends the file before its report (#1787).
const ZSH_FINISH: &str = r#"() {
builtin emulate -L zsh
if [[ ${@USER_ZDOTDIR@:-$HOME} == "$HOME" ]]; then builtin unset ZDOTDIR; else builtin export ZDOTDIR=$@USER_ZDOTDIR@; fi
builtin unset @USER_ZDOTDIR@
local bin=${@BIN@-} askpass=${@ASKPASS@-} script=${@SCRIPT_SHELL@-} ssh=${@SSH@-} nonce=${@NONCE@-}
local name key value k v i n found shims=0 tokens=0 refuser=0 rewrite=0 sshed=0 loose=0
local -a pairs blinds
pairs=(@PAIRS@)
blinds=(@BLINDS@)
if [[ -n $bin ]] && ( path=("$bin" "${(@)path:#$bin}") ) 2>/dev/null; then path=("$bin" "${(@)path:#$bin}"); builtin export PATH; fi
for name in @TOKENS@; do [[ ${(tP)name} == *readonly* ]] || builtin unset $name; done
for name value in "${blinds[@]}"; do
  key=@KEPT@$name
  if [[ -v $name && ${(P)name} != "$value" && ${(tP)key} != *readonly* ]]; then builtin export $key=${(P)name}; fi
  [[ ${(tP)name} == *readonly* ]] || builtin export $name=$value
done
if [[ -n $askpass && ${(t)GIT_ASKPASS}${(t)SSH_ASKPASS} != *readonly* ]]; then builtin export GIT_ASKPASS=$askpass SSH_ASKPASS=$askpass; fi
if [[ -n $script && ${(t)@SCRIPT_SHELL_VAR@} != *readonly* ]]; then builtin export @SCRIPT_SHELL_VAR@=$script; fi
if [[ -n $ssh && ${(t)GIT_SSH_COMMAND} != *readonly* ]]; then builtin export GIT_SSH_COMMAND=$ssh; fi
for key value in "${pairs[@]}"; do
  n=${GIT_CONFIG_COUNT:-0}; [[ $n == <-> ]] || n=0
  found=0; i=0
  while (( i < n )); do
    k=GIT_CONFIG_KEY_$i; v=GIT_CONFIG_VALUE_$i
    if [[ ${(P)k} == "$key" && ${(P)v} == "$value" ]]; then found=1; break; fi
    i=$(( i + 1 ))
  done
  k=GIT_CONFIG_KEY_$n; v=GIT_CONFIG_VALUE_$n
  if (( ! found )) && [[ ${(t)GIT_CONFIG_COUNT}${(tP)k}${(tP)v} != *readonly* ]]; then builtin export $k=$key $v=$value GIT_CONFIG_COUNT=$(( n + 1 )); fi
done
[[ -n $bin && ${PATH%%:*} == "$bin" ]] && shims=1
for name in @TOKENS@; do [[ -v $name ]] && tokens=$(( tokens + 1 )); done
for name value in "${blinds[@]}"; do [[ ${(P)name} == "$value" ]] || loose=$(( loose + 1 )); done
[[ -n $askpass && ${GIT_ASKPASS-} == "$askpass" && ${SSH_ASKPASS-} == "$askpass" ]] && refuser=1
n=${GIT_CONFIG_COUNT:-0}; [[ $n == <-> ]] || n=0
i=0
while (( i < n )); do
  k=GIT_CONFIG_KEY_$i; v=GIT_CONFIG_VALUE_$i
  [[ ${(P)k} == @REWRITE@ && -z ${(P)v} ]] && rewrite=1
  i=$(( i + 1 ))
done
[[ -n $ssh && ${GIT_SSH_COMMAND-} == "$ssh" ]] && sshed=1
if [[ -o interactive && -n $nonce ]]; then builtin printf '\033]@OSC@;barrier=%s:%s:%s:%s:%s:%s:%s:%s\007' "$nonce" $$ $shims $tokens $refuser $rewrite $sshed $loose; fi
[[ ${(t)@NONCE@} == *readonly* ]] || builtin unset @NONCE@
}
"#;

/// The end of zsh's startup (`.zlogin` for a login shell, else `.zshrc`):
/// `ZDOTDIR` back to the user's, the shims first on PATH (once), the
/// tokens and any kept copy of one unset ([`scrubbed_names`]), the
/// credential blinds (`blinds`, [`Barrier::blind_pairs`]: a value the
/// user's files gave a switch kept for the shim to give back, and one they
/// marked readonly left and counted), the askpass refuser, the package script shell,
/// `GIT_SSH_COMMAND` and each entry of the push rewrite the environment
/// lost ([`git_pairs`]); then, in an interactive shell with a nonce
/// ([`NONCE_ENV`]), the report of what it left ([`ReportScanner`]), with
/// the shell's own pid (`$$`: a zsh started inside a shell that never
/// unset the nonce reports as itself, [`TerminalReport::pid`]), and the
/// nonce unset. A shell that isn't interactive (a setup script's
/// `zsh -l -c`, a test command) never reports, so nothing is printed into
/// a program's output. The literal paths come from the environment, since
/// one folder serves every workspace; a user file that unsets them leaves a
/// report that says so. The blinds' values are written in: their folder is
/// the same for every workspace.
fn zsh_finish(blinds: &[(&str, String)]) -> String {
    let pairs: Vec<String> = git_pairs().iter().flat_map(|(k, v)| [sh_quote(k), sh_quote(v)]).collect();
    let blinds: Vec<String> = blinds.iter().flat_map(|(k, v)| [sh_quote(k), sh_quote(v)]).collect();
    ZSH_FINISH
        .replace("@USER_ZDOTDIR@", USER_ZDOTDIR)
        .replace("@BIN@", BIN_ENV)
        .replace("@ASKPASS@", ASKPASS_ENV)
        .replace("@SCRIPT_SHELL@", SCRIPT_SHELL_KEPT_ENV)
        .replace("@SCRIPT_SHELL_VAR@", SCRIPT_SHELL_ENV)
        .replace("@SSH@", SSH_KEPT_ENV)
        .replace("@NONCE@", NONCE_ENV)
        .replace("@PAIRS@", &pairs.join(" "))
        .replace("@BLINDS@", &blinds.join(" "))
        .replace("@KEPT@", KEPT_PREFIX)
        .replace("@TOKENS@", &scrubbed_names().join(" "))
        .replace("@REWRITE@", &sh_quote(&rewrite_key()))
        .replace("@OSC@", &crate::workspace_setup::EXIT_OSC.to_string())
}

/// The zsh startup files a terminal's `ZDOTDIR` names: each runs the user's
/// own ([`zsh_runs_user`]); the last one zsh reads ends the startup
/// ([`zsh_finish`], with `blinds`), after every file of the user's, so their profile can't
/// leave PATH or a token in its own order.
fn zsh_files(blinds: &[(&str, String)]) -> Vec<(String, String)> {
    const HEAD: &str = "# Octopush: this workspace's mission ships nothing. Written by the app; read-only.\n";
    let finish = zsh_finish(blinds);
    vec![
        (".zshenv".to_string(), format!("{HEAD}{}", zsh_runs_user(".zshenv"))),
        (".zprofile".to_string(), format!("{HEAD}{}", zsh_runs_user(".zprofile"))),
        (".zshrc".to_string(), format!("{HEAD}{}if [[ ! -o login ]]; then\n{finish}fi\n", zsh_runs_user(".zshrc"))),
        (".zlogin".to_string(), format!("{HEAD}{}{finish}", zsh_runs_user(".zlogin"))),
    ]
}

/// The variable a terminal's spawn names its login wrapper in (#1788,
/// [`Barrier::login`]): `PtyManager` spawns it as the shell
/// ([`spawn_shell`]), and the setup runner hands over to it.
pub(crate) const LOGIN_ENV: &str = "OCTOPUSH_SHIP_NOTHING_LOGIN";
/// The variable a terminal's spawn names, separated by spaces, the tools on
/// this Mac its credential blinds hide a sign-in from (#1790), for the
/// pane's line (`PtyManager::tell_blinded`); not set when there is none.
pub(crate) const BLINDED_ENV: &str = "OCTOPUSH_SHIP_NOTHING_BLINDED";
/// Where the login wrapper keeps an sh or dash terminal's own `ENV` while
/// `ENV` names the barrier's [`ENV_FILE`], which gives it back.
const USER_ENV: &str = "OCTOPUSH_SHIP_NOTHING_USER_ENV";
/// The files of the login wrapper's folder besides the wrapper itself.
const BASHRC_FILE: &str = "bashrc";
const ENV_FILE: &str = "env.sh";
const FINISH_FILE: &str = "finish.sh";
const BASH_ENV_FILE: &str = "bash_env.sh";
/// Where the finish step keeps the user's own `BASH_ENV` while `BASH_ENV`
/// names the barrier's [`BASH_ENV_FILE`], which reads it (#2038).
const USER_BASH_ENV: &str = "OCTOPUSH_SHIP_NOTHING_USER_BASH_ENV";

/// The login wrapper (#1788), with `@NAME@` for what [`login_script`]
/// fills in. The PTY daemon runs it as the terminal's shell (`login -l`,
/// `$1` ignored) in the environment it gives every shell, so the real shell
/// is the daemon's own `$SHELL` (else zsh, as the daemon resolves it), and
/// it `exec`s that shell under the same pid: zsh as `zsh -l`, which
/// `ZDOTDIR` already wraps; bash as an interactive shell that reads
/// [`BASHRC_FILE`] in place of a login shell's files (bash reads nothing
/// after a login shell's profile, and ignores `--rcfile` in one); sh and
/// dash as the login shells they are, with `ENV` naming [`ENV_FILE`],
/// which an interactive one reads after its profile; any other shell as
/// `<shell> -l`, unwrapped. A `$SHELL` naming the wrapper itself starts
/// zsh, so it never runs itself.
const LOGIN_SH: &str = r#"real=${SHELL:-/bin/zsh}
case $real in
  @LOGIN@) real=/bin/zsh ;;
esac
case ${real##*/} in
  bash)
    exec "$real" --rcfile @BASHRC@ -i
    ;;
  sh|dash)
    if [ -n "${ENV+set}" ]; then @USER_ENV@=$ENV; export @USER_ENV@; else unset @USER_ENV@; fi
    ENV=@ENV_FILE@
    export ENV
    exec "$real" -l
    ;;
esac
exec "$real" -l
"#;

/// What bash reads under the login wrapper (#1788): the files a login
/// bash reads, in its order (`/etc/profile`, then the first readable of
/// `~/.bash_profile`, `~/.bash_login` and `~/.profile`), in the shell
/// itself, then the finish step ([`FINISH_FILE`]). The shell is not a
/// login shell by `shopt` (docs/FEATURES.md lists what that changes). Each
/// file is read as an `if` condition, so its last status never ends the
/// shell under a profile's `set -e`, as a login shell ignores it (#1841).
const BASHRC_SH: &str = r#"if [ -r /etc/profile ]; then if . /etc/profile; then :; fi; fi
if [ -r "$HOME/.bash_profile" ]; then if . "$HOME/.bash_profile"; then :; fi
elif [ -r "$HOME/.bash_login" ]; then if . "$HOME/.bash_login"; then :; fi
elif [ -r "$HOME/.profile" ]; then if . "$HOME/.profile"; then :; fi
fi
@FINISH_LINE@
"#;

/// How a terminal's startup file reads the finish step (#1866): with
/// `\command .`, so a function or alias the profile named `.` can't stand
/// in for it; a step that can't be read (the file is gone) leaves one line
/// on stderr ([`TERMINAL_UNREAD`]) and the shell goes on, unproven, since
/// ending an interactive shell would only close the pane. The setup
/// prelude reads it the same way ([`setup_prelude`]).
const FINISH_LINE: &str = r#"if \command test -r @FINISH@ && \command . @FINISH@; then :; else \command printf '%s\n' @UNREAD@ >&2; fi"#;

/// What a terminal says when its finish step couldn't be read.
pub const TERMINAL_UNREAD: &str =
    "Octopush: this mission ships nothing, and the process barrier's finish step couldn't be read, so this shell isn't behind the barrier.";

/// What an interactive sh or dash reads under the login wrapper (#1788),
/// as the file `ENV` names, after its profile: `ENV` goes back to the
/// user's (or unset), their own `ENV` file is read, then the finish step.
/// A profile that sets `ENV` itself replaces this file, so the shell never
/// reports and reads `Unproven`. A profile that made `ENV` read-only keeps
/// it naming this file, which is then not read again, so it can't recurse;
/// the user's file is read as an `if` condition, so its status never ends
/// the shell under `set -e` (#1841). `ENV` is tried as [`FINISH_SH`] tries
/// a variable: by `export` in a subshell reading nothing.
const ENV_SH: &str = r#"if [ -n "${@USER_ENV@+set}" ]; then if (\command export ENV="$@USER_ENV@") </dev/null 2>/dev/null; then ENV=$@USER_ENV@; fi; \command unset -v @USER_ENV@ 2>/dev/null || :; else \command unset -v ENV 2>/dev/null || :; fi
if [ -n "${ENV-}" ] && [ "$ENV" != @ENV_FILE@ ] && [ -r "$ENV" ]; then if . "$ENV"; then :; fi; fi
@FINISH_LINE@
"#;

/// What a bash that isn't interactive reads (#2038), as the file
/// `BASH_ENV` names once the finish step ran ([`FINISH_SH`]): the user's
/// own `BASH_ENV` file, if they had one ([`USER_BASH_ENV`]), then the
/// finish step. So a `bash -l -c 'gh …'` that a setup script, a test
/// command or a terminal starts, whose profile puts PATH back in its own
/// order or exports a token, finishes after it: bash reads `BASH_ENV` after
/// a login shell's profile. Unlike [`ENV_SH`], `BASH_ENV` keeps naming this
/// file, so a bash it starts finishes too. A profile that exports its own
/// `BASH_ENV` replaces it in that shell; bash in POSIX mode (`sh`) and dash
/// read no `BASH_ENV` (docs/FEATURES.md). The user's file is read as an
/// `if` condition, so its status never ends the shell under `bash -e`, and
/// with `-u` off, given back after it: under `bash -u` a line as ordinary as
/// `[ -z "$PS1" ] && return` ends all of bash's startup reading on the unset
/// name, this file's own next lines included (#2071). Every other option is
/// what the script or the user's file made it.
/// Then every alias goes, and every function named for a [`SHIMMED`]
/// program (`@SHIMMED@`), whether the user's file, the profile a login bash
/// read again or an exported function brought it (#2071), so `gh` and `npm`
/// in that bash are the shims, not a `gh() { /opt/homebrew/bin/gh "$@"; }`
/// or an `alias npm=…`; a function marked read-only stays, since bash can't
/// unset one. Like the finish step it never ends the shell; unlike the
/// setup prelude it doesn't refuse (docs/FEATURES.md).
const BASH_ENV_SH: &str = r#"if [ -n "${@USER_BASH_ENV@-}" ] && [ "$@USER_BASH_ENV@" != @BASH_ENV_FILE@ ] && [ -r "$@USER_BASH_ENV@" ]; then
  case $- in *u*) __octo_u=u ;; *) __octo_u= ;; esac
  \command set +u
  if . "$@USER_BASH_ENV@"; then :; fi
  case ${__octo_u-} in u) \command set -u ;; esac
  \command unset -v __octo_u 2>/dev/null || :
fi
\command unalias -a 2>/dev/null || :
\command unset -f @SHIMMED@ 2>/dev/null || :
@FINISH_LINE@
"#;

/// The end of a bash, sh or dash terminal's startup, and the setup
/// script's prelude (#1788): what [`zsh_finish`] does, in POSIX sh, with
/// the barrier's paths written in, so a user file that unsets an
/// `OCTOPUSH_*` variable can't blank it. The shims first on PATH (once),
/// each token and any kept copy of one unset, the credential blinds
/// ([`finish_blind_lines`]; one not held has its own count), the askpass refuser, the package script shell,
/// `GIT_SSH_COMMAND` and each entry of the push rewrite the environment
/// lost; `BASH_ENV` naming the barrier's [`BASH_ENV_SH`], the user's own
/// kept in [`USER_BASH_ENV`], so a bash started below finishes too (#2038);
/// then, in an interactive shell with a nonce, the report
/// ([`ReportScanner`], `$$` the shell's own pid), the nonce unset, and
/// [`HELD`] set to `1` only when all five parts of the report hold and the
/// nonce is gone (the setup prelude refuses otherwise). It
/// never ends the shell: each assignment is tried in a subshell first, and
/// each unset is `command unset`, one name at a time, so a read-only PATH
/// or token under `set -e` and `set -u` (which a non-interactive sh or dash
/// would otherwise die of) is left as it is and reported, and the rest
/// still happens. The trial is `command export`, never a bare assignment,
/// with its input from `/dev/null`: in an interactive shell of macOS's
/// bash 3.2 (its `/bin/sh` too) a bare assignment to a read-only variable
/// jumps back to the shell's top level, so the trial's subshell would go
/// on reading the terminal outside the barrier while the shell itself
/// still reports (#1841; bash 5.2 fails the assignment cleanly); a failed
/// `export` is only a status. Where it can't put the barrier in place, a
/// terminal reports `fell` and the setup prelude refuses
/// ([`setup_prelude`], #1866). `@PAIRS@` is one
/// `__octo_gc <key> <value>` line per entry of [`git_pairs`].
const FINISH_SH: &str = r#"__octo_bin=@BIN@
__octo_askpass=@ASKPASS@
__octo_script=@SCRIPT_SHELL@
__octo_ssh=@SSH@
__octo_p=:${PATH-}:
while :; do
  case $__octo_p in
    *":$__octo_bin:"*) __octo_p=${__octo_p%%":$__octo_bin:"*}:${__octo_p#*":$__octo_bin:"} ;;
    *) break ;;
  esac
done
__octo_p=${__octo_p#:}
__octo_p=${__octo_p%:}
__octo_p=$__octo_bin${__octo_p:+:$__octo_p}
if (\command export PATH="$__octo_p") </dev/null 2>/dev/null; then PATH=$__octo_p; \command export PATH; fi
for __octo_n in @TOKENS@; do \command unset -v "$__octo_n" 2>/dev/null || :; done
@BLINDS@
if (\command export GIT_ASKPASS="$__octo_askpass" SSH_ASKPASS="$__octo_askpass") </dev/null 2>/dev/null; then GIT_ASKPASS=$__octo_askpass; SSH_ASKPASS=$__octo_askpass; \command export GIT_ASKPASS SSH_ASKPASS; fi
if (\command export @SCRIPT_SHELL_VAR@="$__octo_script") </dev/null 2>/dev/null; then @SCRIPT_SHELL_VAR@=$__octo_script; \command export @SCRIPT_SHELL_VAR@; fi
if (\command export GIT_SSH_COMMAND="$__octo_ssh") </dev/null 2>/dev/null; then GIT_SSH_COMMAND=$__octo_ssh; \command export GIT_SSH_COMMAND; fi
case ${BASH_ENV-} in
  @BASH_ENV_FILE@) ;;
  *) if [ -n "${BASH_ENV+set}" ]; then
       if (\command export @USER_BASH_ENV@="$BASH_ENV") </dev/null 2>/dev/null; then @USER_BASH_ENV@=$BASH_ENV; \command export @USER_BASH_ENV@; fi
     else
       \command unset -v @USER_BASH_ENV@ 2>/dev/null || :
     fi ;;
esac
if (\command export BASH_ENV=@BASH_ENV_FILE@) </dev/null 2>/dev/null; then BASH_ENV=@BASH_ENV_FILE@; \command export BASH_ENV; fi
__octo_gc() {
  __octo_n=${GIT_CONFIG_COUNT:-0}
  case $__octo_n in ''|*[!0-9]*) __octo_n=0 ;; esac
  __octo_i=0
  while [ "$__octo_i" -lt "$__octo_n" ]; do
    eval "__octo_k=\${GIT_CONFIG_KEY_$__octo_i-} __octo_v=\${GIT_CONFIG_VALUE_$__octo_i-}"
    if [ "$__octo_k" = "$1" ] && [ "$__octo_v" = "$2" ]; then return 0; fi
    __octo_i=$((__octo_i + 1))
  done
  if (\command export "GIT_CONFIG_KEY_$__octo_n=$1" "GIT_CONFIG_VALUE_$__octo_n=$2" "GIT_CONFIG_COUNT=$((__octo_n + 1))") </dev/null 2>/dev/null; then
    eval "GIT_CONFIG_KEY_$__octo_n=\$1 GIT_CONFIG_VALUE_$__octo_n=\$2"
    GIT_CONFIG_COUNT=$((__octo_n + 1))
    \command export "GIT_CONFIG_KEY_$__octo_n" "GIT_CONFIG_VALUE_$__octo_n" GIT_CONFIG_COUNT
  fi
}
@PAIRS@
\command unset -f __octo_gc 2>/dev/null || :
__octo_s=0
case ${PATH-} in "$__octo_bin"|"$__octo_bin":*) __octo_s=1 ;; esac
__octo_t=0
for __octo_n in @TOKENS@; do
  eval "__octo_x=\${$__octo_n+set}"
  if [ -n "$__octo_x" ]; then __octo_t=$((__octo_t + 1)); fi
done
__octo_b=0
@BLIND_CHECKS@
__octo_a=0
if [ "${GIT_ASKPASS-}" = "$__octo_askpass" ] && [ "${SSH_ASKPASS-}" = "$__octo_askpass" ]; then __octo_a=1; fi
__octo_r=0
__octo_n=${GIT_CONFIG_COUNT:-0}
case $__octo_n in ''|*[!0-9]*) __octo_n=0 ;; esac
__octo_i=0
while [ "$__octo_i" -lt "$__octo_n" ]; do
  eval "__octo_k=\${GIT_CONFIG_KEY_$__octo_i-} __octo_v=\${GIT_CONFIG_VALUE_$__octo_i-}"
  if [ "$__octo_k" = @REWRITE@ ] && [ -z "$__octo_v" ]; then __octo_r=1; fi
  __octo_i=$((__octo_i + 1))
done
__octo_h=0
if [ "${GIT_SSH_COMMAND-}" = "$__octo_ssh" ]; then __octo_h=1; fi
case $- in
  *i*) if [ -n "${@NONCE@-}" ]; then \command printf '\033]@OSC@;barrier=%s:%s:%s:%s:%s:%s:%s:%s\007' "$@NONCE@" "$$" "$__octo_s" "$__octo_t" "$__octo_a" "$__octo_r" "$__octo_h" "$__octo_b"; fi ;;
esac
\command unset -v @NONCE@ 2>/dev/null || :
case $__octo_s$__octo_t$__octo_a$__octo_r$__octo_h${@NONCE@+x} in
  10111) @HELD@=1 ;;
  *) \command unset -v @HELD@ 2>/dev/null || : ;;
esac
\command unset -v __octo_bin __octo_askpass __octo_script __octo_ssh __octo_p __octo_n __octo_i __octo_k __octo_v __octo_x __octo_s __octo_t __octo_b __octo_a __octo_r __octo_h 2>/dev/null || :
"#;

/// The header of each file of the login wrapper's folder.
const SHELL_HEAD: &str = "# Octopush: this workspace's mission ships nothing, so a terminal's shell starts through these files. Written by the app; read-only.\n";

/// [`LOGIN_SH`] for `barrier`, its folder's paths written in.
fn login_script(barrier: &Barrier) -> String {
    let path = |name: &str| sh_quote(&barrier.shell_dir.join(name).to_string_lossy());
    let body = LOGIN_SH
        .replace("@LOGIN@", &path(LOGIN_WRAPPER))
        .replace("@BASHRC@", &path(BASHRC_FILE))
        .replace("@ENV_FILE@", &path(ENV_FILE))
        .replace("@USER_ENV@", USER_ENV);
    format!("#!/bin/sh\n{SHELL_HEAD}{body}")
}

/// [`FINISH_SH`] for `barrier`, its paths and lists written in.
fn finish_script(barrier: &Barrier) -> String {
    let pairs: Vec<String> = git_pairs().iter().map(|(k, v)| format!("__octo_gc {} {}", sh_quote(k), sh_quote(v))).collect();
    let blinds = barrier.blind_pairs();
    let set: Vec<String> = blinds.iter().map(|(name, value)| finish_blind_lines(name, value)).collect();
    let checks: Vec<String> =
        blinds.iter().map(|(name, value)| format!("if [ \"${{{name}-}}\" != {} ]; then __octo_b=$((__octo_b + 1)); fi", sh_quote(value))).collect();
    let body = FINISH_SH
        .replace("@BIN@", &sh_quote(&barrier.bin.to_string_lossy()))
        .replace("@ASKPASS@", &sh_quote(&barrier.askpass.to_string_lossy()))
        .replace("@SCRIPT_SHELL@", &sh_quote(&barrier.script_shell.to_string_lossy()))
        .replace("@SCRIPT_SHELL_VAR@", SCRIPT_SHELL_ENV)
        .replace("@SSH@", &sh_quote(&barrier.ssh_command()))
        .replace("@TOKENS@", &scrubbed_names().join(" "))
        .replace("@PAIRS@", &pairs.join("\n"))
        .replace("@BLINDS@", &set.join("\n"))
        .replace("@BLIND_CHECKS@", &checks.join("\n"))
        .replace("@REWRITE@", &sh_quote(&rewrite_key()))
        .replace("@NONCE@", NONCE_ENV)
        .replace("@HELD@", HELD)
        .replace("@USER_BASH_ENV@", USER_BASH_ENV)
        .replace("@BASH_ENV_FILE@", &sh_quote(&barrier.shell_dir.join(BASH_ENV_FILE).to_string_lossy()))
        .replace("@OSC@", &crate::workspace_setup::EXIT_OSC.to_string());
    format!("{SHELL_HEAD}{body}")
}

/// The finish step's lines for one blind (#1790): a value the user's files
/// gave the switch kept for the shim to give back ([`KEPT_PREFIX`]), then the
/// barrier's `value`, each tried in a subshell first, as [`FINISH_SH`] tries
/// every variable, so a read-only one is left and reported.
fn finish_blind_lines(name: &str, value: &str) -> String {
    let (kept, value) = (kept_name(name), sh_quote(value));
    format!(
        "if [ -n \"${{{name}+set}}\" ] && [ \"${name}\" != {value} ]; then if (\\command export {kept}=\"${name}\") </dev/null 2>/dev/null; then {kept}=${name}; \\command export {kept}; fi; fi\n\
         if (\\command export {name}={value}) </dev/null 2>/dev/null; then {name}={value}; \\command export {name}; fi"
    )
}

/// The login wrapper's folder (#1788): the wrapper ([`login_script`]),
/// bash's file ([`BASHRC_SH`]), sh's and dash's ([`ENV_SH`]), the file
/// `BASH_ENV` names below them ([`BASH_ENV_SH`], #2038) and the finish
/// step they and the setup prelude read ([`finish_script`]).
fn shell_files(barrier: &Barrier) -> Vec<(String, String)> {
    let finish = FINISH_LINE
        .replace("@FINISH@", &sh_quote(&barrier.shell_dir.join(FINISH_FILE).to_string_lossy()))
        .replace("@UNREAD@", &sh_quote(TERMINAL_UNREAD));
    let env_file = sh_quote(&barrier.shell_dir.join(ENV_FILE).to_string_lossy());
    vec![
        (LOGIN_WRAPPER.to_string(), login_script(barrier)),
        (BASHRC_FILE.to_string(), format!("{SHELL_HEAD}{}", BASHRC_SH.replace("@FINISH_LINE@", &finish))),
        (ENV_FILE.to_string(), format!("{SHELL_HEAD}{}", ENV_SH.replace("@USER_ENV@", USER_ENV).replace("@ENV_FILE@", &env_file).replace("@FINISH_LINE@", &finish))),
        (
            BASH_ENV_FILE.to_string(),
            format!(
                "{SHELL_HEAD}{}",
                BASH_ENV_SH
                    .replace("@USER_BASH_ENV@", USER_BASH_ENV)
                    .replace("@BASH_ENV_FILE@", &sh_quote(&barrier.shell_dir.join(BASH_ENV_FILE).to_string_lossy()))
                    .replace("@SHIMMED@", &SHIMMED.join(" "))
                    .replace("@FINISH_LINE@", &finish)
            ),
        ),
        (FINISH_FILE.to_string(), finish_script(barrier)),
    ]
}

/// A shim: hands its call to the helper with the real program's path
/// (empty when none was found), the shims' folder and the workspace.
fn shim_script(helper: &Path, name: &str, real: Option<&Path>, bin: &Path, workspace: &Path) -> String {
    format!(
        "#!/bin/sh\n\
         # Octopush: this workspace's mission ships nothing, so {name} is checked before it runs. Written by the app; read-only.\n\
         exec {} {HELPER_MODE} {} {} {} {} \"$@\"\n",
        sh_quote(&helper.to_string_lossy()),
        sh_quote(name),
        sh_quote(&real.map(|p| p.to_string_lossy().into_owned()).unwrap_or_default()),
        sh_quote(&bin.to_string_lossy()),
        sh_quote(&workspace.to_string_lossy()),
    )
}

/// `s` single-quoted for a POSIX shell.
fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// `path_env` without the barriers' folders, as written or where they
/// resolve: what a crew stage finds `claude` on (#1792), so a stage starts
/// the real Claude Code by absolute path with its own guard and never its
/// shim, even in an app started from a ship-nothing terminal.
pub fn outside_shims(path_env: &str) -> String {
    outside_root(path_env, &root())
}

/// [`outside_shims`] for the barriers under `root`.
fn outside_root(path_env: &str, root: &Path) -> String {
    let fences = [root.to_path_buf(), std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf())];
    path_env
        .split(':')
        .filter(|dir| {
            let dir = Path::new(dir);
            let resolved = std::fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
            !fences.iter().any(|f| dir.starts_with(f) || resolved.starts_with(f))
        })
        .collect::<Vec<_>>()
        .join(":")
}

/// A short stable name for the workspace's shim folder.
fn workspace_key(workspace: &Path) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(workspace.to_string_lossy().as_bytes()).iter().take(8).map(|b| format!("{b:02x}")).collect()
}

/// The real `name` for a shim: the first executable `dir/name` on
/// `path_env` whose folder is absolute and, as written and where it
/// resolves, outside `workspace` and `root` (so a relative entry, a
/// `node_modules/.bin` or `venv/bin` in the workspace, or the shims
/// themselves, never count), and that doesn't itself resolve into either.
/// The path is kept as found, not resolved, since a multi-call program
/// (rustup's `cargo`) reads which tool it is from its name.
fn resolve_real(name: &str, path_env: &str, workspace: &Path, root: &Path) -> Option<PathBuf> {
    RealDirs::new(path_env, workspace, root).find(name)
}

/// The PATH folders a shim's real program may come from, worked out once
/// per install ([`resolve_real`]).
struct RealDirs {
    dirs: Vec<PathBuf>,
    fences: Vec<PathBuf>,
}

impl RealDirs {
    fn new(path_env: &str, workspace: &Path, root: &Path) -> Self {
        let fences: Vec<PathBuf> = [workspace, root]
            .iter()
            .flat_map(|p| [p.to_path_buf(), std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf())])
            .collect();
        let mut this = Self { dirs: Vec::new(), fences };
        let dirs: Vec<PathBuf> =
            path_env.split(':').filter(|dir| dir.starts_with('/')).map(PathBuf::from).filter(|dir| !this.fenced(dir)).collect();
        this.dirs = dirs;
        this
    }

    /// Whether `p`, as written or where it resolves, is inside a fence.
    fn fenced(&self, p: &Path) -> bool {
        let resolved = std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
        self.fences.iter().any(|f| p.starts_with(f) || resolved.starts_with(f))
    }

    fn find(&self, name: &str) -> Option<PathBuf> {
        self.dirs.iter().map(|dir| dir.join(name)).find(|candidate| executable(candidate) && !self.fenced(candidate))
    }
}

/// Whether `path` is an executable regular file, links followed.
fn executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

/// Make `dir` hold exactly `files` (name, content), each read-only and
/// executable, the folder itself read-only. Only what differs is written,
/// through a temporary file renamed into place; anything else in it is
/// removed; a link or a file where the folder belongs is replaced.
fn sync_folder(dir: &Path, files: &[(String, String)]) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let set_mode = |p: &Path, mode: u32| std::fs::set_permissions(p, std::fs::Permissions::from_mode(mode));
    match std::fs::symlink_metadata(dir) {
        Ok(m) if m.is_dir() => {}
        Ok(_) => std::fs::remove_file(dir)?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e),
    }
    let wanted: HashMap<&str, &str> = files.iter().map(|(n, c)| (n.as_str(), c.as_str())).collect();
    let ok = |name: &str, content: &str| {
        let path = dir.join(name);
        std::fs::symlink_metadata(&path).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o777 == 0o555)
            && std::fs::read_to_string(&path).is_ok_and(|c| c == content)
    };
    let extra = |dir: &Path| -> std::io::Result<Vec<PathBuf>> {
        Ok(std::fs::read_dir(dir)?
            .filter_map(Result::ok)
            .filter(|e| !wanted.contains_key(e.file_name().to_string_lossy().as_ref()))
            .map(|e| e.path())
            .collect())
    };
    let folder_ok = std::fs::symlink_metadata(dir).is_ok_and(|m| m.is_dir() && m.permissions().mode() & 0o777 == 0o555);
    if folder_ok && files.iter().all(|(n, c)| ok(n, c)) && extra(dir)?.is_empty() {
        return Ok(());
    }
    std::fs::create_dir_all(dir)?;
    set_mode(dir, 0o755)?;
    for path in extra(dir)? {
        match std::fs::symlink_metadata(&path) {
            Ok(m) if m.is_dir() => {
                let _ = set_mode(&path, 0o755);
                std::fs::remove_dir_all(&path)?
            }
            _ => std::fs::remove_file(&path)?,
        }
    }
    for (name, content) in files {
        if ok(name, content) {
            continue;
        }
        let tmp = dir.join(format!(".{name}.{}.tmp", std::process::id()));
        std::fs::write(&tmp, content)?;
        set_mode(&tmp, 0o555)?;
        std::fs::rename(&tmp, dir.join(name))?;
    }
    set_mode(dir, 0o555)
}

/// Prove `helper` knows the barrier ([`PROBE`]), once per process per
/// helper.
fn probe(helper: &Path) -> Result<(), String> {
    let mut proved = PROBED.lock();
    if proved.as_deref() == Some(helper) {
        return Ok(());
    }
    let out = std::process::Command::new(helper)
        .args([HELPER_MODE, PROBE])
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .map_err(|e| format!("{} couldn't start: {e}", helper.display()))?;
    if String::from_utf8_lossy(&out.stdout).trim() != PROBE_REPLY {
        return Err(format!("{} doesn't know the barrier; it may be from an older build", helper.display()));
    }
    *proved = Some(helper.to_path_buf());
    Ok(())
}

/// What `octopush-mcp barrier` does (a shim's call): `args` are the
/// program's name, its real path (empty when none was found), the shims'
/// folder, the workspace and its arguments. A call the ship-nothing check refuses
/// (`permissions::shim_refusal`) exits 1 with one line on stderr; one with
/// no real program exits 127; any other becomes the real program (`exec`),
/// with its arguments and environment as they came but the tool's credential
/// blinds given back and no token ([`given_back`]), git as [`git_call`]
/// runs it. A call from a shell a person opened before #2155 is none of the
/// barrier's any more and runs as if it never was behind it ([`run_unheld`]).
/// Who called is the caller's to say: `octopush-mcp` asks ([`caller`]) and a
/// test names it. [`PROBE`] answers [`PROBE_REPLY`].
pub fn shim_main(args: Vec<std::ffi::OsString>, caller: Caller) -> i32 {
    if args.len() == 1 && args[0] == PROBE {
        println!("{PROBE_REPLY}");
        return 0;
    }
    let [name, real, bin, workspace, rest @ ..] = args.as_slice() else {
        eprintln!("octopush-mcp barrier: expected a program, its path, the shims' folder, the workspace and its arguments");
        return 2;
    };
    let name = name.to_string_lossy().into_owned();
    if caller == Caller::Person {
        return run_unheld(&name, real, Path::new(bin), rest);
    }
    let words: Vec<String> = rest.iter().map(|a| a.to_string_lossy().into_owned()).collect();
    let refs: Vec<&str> = words.iter().map(String::as_str).collect();
    if let Some(what) = crate::permissions::shim_refusal(&name, &refs) {
        eprintln!("{}", caller.told(shim_refusal_text(&name, what)));
        return 1;
    }
    // A package script's own copy (`node_modules/.bin`), which the script
    // shell put behind the shims: run once the call passed, as the script
    // meant, but never in git's place (#1275).
    let local = (name != "git").then(|| Path::new(workspace).join("node_modules").join(".bin").join(&name)).filter(|p| executable(p));
    let in_script = std::env::var_os("npm_lifecycle_event").is_some();
    let real: std::ffi::OsString = match local {
        Some(local) if real.is_empty() || in_script => local.into_os_string(),
        _ => real.clone(),
    };
    let real = real.as_os_str();
    if real.is_empty() {
        let text = format!(
            "Octopush: {name} wasn't found outside this workspace when its shims were written, so it doesn't run here \
             (this run ships nothing)."
        );
        eprintln!("{}", caller.told(text));
        return 127;
    }
    // Claude Code starts behind the ship-nothing guard a stage gets, or not
    // at all (#1792).
    if crate::ship_guard::GUARDED.contains(&name.as_str()) {
        let mut command = std::process::Command::new(real);
        match crate::ship_guard::shim_call(Path::new(real), Path::new(bin), rest) {
            Ok(None) => command.args(rest),
            Ok(Some(args)) => command.args(args),
            Err(why) => {
                eprintln!("{}", caller.told(crate::ship_guard::shim_refusal_text(&why)));
                return 1;
            }
        };
        give_back(&mut command, &name, Path::new(bin));
        return exec(command, real);
    }
    if name == "git" {
        return match git_call(real, Path::new(bin), Path::new(workspace), rest, &refs) {
            Ok(mut command) => {
                give_back(&mut command, &name, Path::new(bin));
                exec(command, real)
            }
            Err(what) => {
                eprintln!("{}", caller.told(shim_refusal_text(&name, what)));
                1
            }
        };
    }
    let mut command = std::process::Command::new(real);
    command.args(rest);
    // The call was allowed: the tool's own sign-in switches come back
    // (#1790), and no token does.
    give_back(&mut command, &name, Path::new(bin));
    exec(command, real)
}

// ─── Shells opened before #2155 ───────────────────────────────────────
//
// A person's shells outlive the app: the PTY daemon keeps them, with the
// environment they started with. One opened behind the barrier still finds
// the shims, and a Claude Code session started in one still runs the guard's
// hook. Both land in `octopush-mcp`, which asks who called ([`caller`]): a
// stage's processes carry its run's mark ([`RUN_ENV`]) and are started by the
// app or by a run's worker, and a person's shells and background commands are
// started by the PTY daemon.

/// The process names of the PTY daemon, of a run's worker (as much of each as
/// the OS keeps of a name) and of the app.
const DAEMON_NAME: &str = "octopush-pty-";
const WORKER_NAME: &str = "octopush-run-";
const APP_NAME: &str = "octopush";

/// How far up [`caller_of`] looks.
const ANCESTORS_MAX: usize = 128;

/// Who called `octopush-mcp`, as a shim or as the guard's hook.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Caller {
    /// A shell a person opened: nothing holds it.
    Person,
    /// A run's stage: held.
    Stage,
    /// A terminal's shell, where the OS doesn't say who started it: held, and
    /// told that a new terminal isn't ([`Self::told`]).
    Untold,
}

/// What a held call from [`Caller::Untold`] is told, after why it is refused.
const NEW_TERMINAL: &str = "Open a new terminal to run it.";

impl Caller {
    /// Refusal `text` as this caller gets it.
    pub(crate) fn told(self, text: String) -> String {
        match self {
            Caller::Untold => format!("{text} {NEW_TERMINAL}"),
            Caller::Person | Caller::Stage => text,
        }
    }
}

/// Who called this process, from its environment and what started it. Only
/// `octopush-mcp`'s `main` asks: a test process has callers of its own, so it
/// names one instead, and this isn't there for it to ask.
#[cfg(not(test))]
pub fn caller() -> Caller {
    let set = |name: &str| std::env::var_os(name).is_some_and(|value| !value.is_empty());
    caller_of(std::process::id(), set(RUN_ENV), set(BIN_ENV), &parent_of)
}

/// Who called process `pid`: a stage when it carries a run's mark (`run`),
/// else by the nearest of Octopush's programs above it, `parent` saying each
/// process's parent and its own name. The PTY daemon starts a person's shells,
/// the app and a run's worker a stage. With none of them above, a terminal's
/// mark (`terminal`, [`BIN_ENV`]) says it. What the OS doesn't show is held.
/// Pure but for `parent`.
fn caller_of(pid: u32, run: bool, terminal: bool, parent: &dyn Fn(u32) -> Option<(u32, String)>) -> Caller {
    if run {
        return Caller::Stage;
    }
    let untold = if terminal { Caller::Untold } else { Caller::Stage };
    let mut pid = pid;
    for _ in 0..ANCESTORS_MAX {
        if pid <= 1 {
            return if terminal { Caller::Person } else { Caller::Stage };
        }
        let Some((above, name)) = parent(pid) else { return untold };
        if name.starts_with(DAEMON_NAME) {
            return Caller::Person;
        }
        if name.eq_ignore_ascii_case(APP_NAME) || name.starts_with(WORKER_NAME) {
            return Caller::Stage;
        }
        pid = above;
    }
    untold
}

/// The parent of process `pid`, and `pid`'s own name (its first 15
/// characters), from the kernel, which answers for any user's process.
#[cfg(target_os = "macos")]
fn parent_of(pid: u32) -> Option<(u32, String)> {
    let pid = libc::c_int::try_from(pid).ok()?;
    // SAFETY: a plain C struct, valid zeroed; the kernel writes at most `size`
    // bytes, its length.
    let mut info: libc::proc_bsdshortinfo = unsafe { std::mem::zeroed() };
    let size = libc::c_int::try_from(std::mem::size_of::<libc::proc_bsdshortinfo>()).ok()?;
    let wrote = unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDT_SHORTBSDINFO, 0, (&mut info as *mut libc::proc_bsdshortinfo).cast(), size) };
    if wrote != size {
        return None;
    }
    let name: Vec<u8> = info.pbsi_comm.iter().map(|c| c.to_ne_bytes()[0]).take_while(|b| *b != 0).collect();
    Some((info.pbsi_ppid, String::from_utf8_lossy(&name).into_owned()))
}

/// The same from `/proc/<pid>/stat`: `pid (name) state ppid …`.
#[cfg(target_os = "linux")]
fn parent_of(pid: u32) -> Option<(u32, String)> {
    let stat = std::fs::read(format!("/proc/{pid}/stat")).ok()?;
    let stat = String::from_utf8_lossy(&stat).into_owned();
    let (head, tail) = stat.rsplit_once(')')?;
    let (_, name) = head.split_once('(')?;
    Some((tail.split_whitespace().nth(1)?.parse().ok()?, name.to_string()))
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn parent_of(_pid: u32) -> Option<(u32, String)> {
    None
}

/// What the barrier whose folders are under `root` put in the environment
/// `env`, undone: each variable that changes, with its value or `None` to
/// unset it. The shims off PATH; the askpass refuser, the package script
/// shell, the SSH command and the shells' startup files unset, or the
/// person's own back where the barrier kept it; the credential blinds given
/// back; the push rewrite and what comes with it out of `GIT_CONFIG_*`, the
/// person's own entries kept in order; a token left empty unset; and every
/// variable of the barrier's own. A value the person set since stays. A token
/// the shell's startup took away can't be given back: it returns with the
/// next terminal. Pure.
fn unheld_env(env: &HashMap<String, String>, root: &Path) -> Vec<(String, Option<String>)> {
    let get = |name: &str| env.get(name).map(String::as_str);
    let ours = |value: &str| Path::new(value.trim_matches('\'')).starts_with(root);
    let kept = |name: &str| get(name).filter(|v| !v.is_empty()).map(str::to_string);
    let mut changes: Vec<(String, Option<String>)> = Vec::new();
    if let Some(path) = get("PATH") {
        changes.push(("PATH".to_string(), Some(outside_root(path, root))));
    }
    for (name, own) in [
        ("GIT_ASKPASS", None),
        ("SSH_ASKPASS", None),
        (SCRIPT_SHELL_ENV, None),
        ("GIT_SSH_COMMAND", None),
        ("ZDOTDIR", kept(USER_ZDOTDIR)),
        ("ENV", kept(USER_ENV)),
        ("BASH_ENV", kept(USER_BASH_ENV)),
    ] {
        if get(name).is_some_and(ours) {
            changes.push((name.to_string(), own));
        }
    }
    let blind = root.join(BLIND);
    for b in BLINDS.iter().filter(|b| get(b.name) == Some(b.value(&blind).as_str())) {
        changes.push((b.name.to_string(), kept(&kept_name(b.name))));
    }
    changes.extend(SCRUBBED.iter().filter(|name| get(name) == Some("")).map(|name| (name.to_string(), None)));
    changes.extend(unheld_git_config(env));
    // Last, so none of these outlives what was read from it.
    changes.extend(env.keys().filter(|name| name.starts_with("OCTOPUSH_SHIP_NOTHING_") || *name == USER_ZDOTDIR).map(|name| (name.clone(), None)));
    changes
}

/// The `GIT_CONFIG_*` part of [`unheld_env`]: each of the barrier's pairs
/// ([`git_pairs`]) taken out once, the rest numbered again from 0. Nothing
/// changes when the push rewrite isn't there. Pure.
fn unheld_git_config(env: &HashMap<String, String>) -> Vec<(String, Option<String>)> {
    const COUNT: &str = "GIT_CONFIG_COUNT";
    let count = env.get(COUNT).and_then(|n| n.trim().parse::<usize>().ok()).unwrap_or(0).min(env.len());
    let at = |i: usize| (format!("GIT_CONFIG_KEY_{i}"), format!("GIT_CONFIG_VALUE_{i}"));
    let mut entries: Vec<(String, String)> = (0..count)
        .filter_map(|i| {
            let (key, value) = at(i);
            Some((env.get(&key)?.clone(), env.get(&value)?.clone()))
        })
        .collect();
    if !entries.iter().any(|(key, _)| *key == rewrite_key()) {
        return Vec::new();
    }
    for pair in git_pairs() {
        if let Some(i) = entries.iter().rposition(|entry| *entry == pair) {
            entries.remove(i);
        }
    }
    let mut changes = vec![(COUNT.to_string(), (!entries.is_empty()).then(|| entries.len().to_string()))];
    for i in 0..count {
        let (key, value) = at(i);
        let entry = entries.get(i).cloned();
        changes.push((key, entry.as_ref().map(|(k, _)| k.clone())));
        changes.push((value, entry.map(|(_, v)| v)));
    }
    changes
}

/// Run a shim's call from a shell a person opened ([`Caller::Person`]) as the
/// shell would have without the barrier: `name` as PATH finds it with the
/// shims gone (else `real`, where it was when they were written), with
/// `args`, in the environment with the barrier's part undone
/// ([`unheld_env`]), so what it starts never meets a shim either.
fn run_unheld(name: &str, real: &std::ffi::OsStr, bin: &Path, args: &[std::ffi::OsString]) -> i32 {
    let env: HashMap<String, String> = std::env::vars_os().filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?))).collect();
    let changes = unheld_env(&env, bin.parent().unwrap_or(bin));
    let path = changes.iter().find(|(name, _)| name == "PATH").and_then(|(_, value)| value.clone()).unwrap_or_default();
    let found = path.split(':').filter(|dir| !dir.is_empty()).map(|dir| Path::new(dir).join(name)).find(|p| executable(p));
    let program = match found {
        Some(found) => found.into_os_string(),
        None if real.is_empty() => {
            eprintln!("{name}: command not found");
            return 127;
        }
        None => real.to_os_string(),
    };
    let mut command = std::process::Command::new(&program);
    command.args(args);
    for (name, value) in changes {
        match value {
            Some(value) => command.env(name, value),
            None => command.env_remove(name),
        };
    }
    exec(command, &program)
}

/// The one line a refused shim call prints.
pub fn shim_refusal_text(name: &str, what: &str) -> String {
    format!("Octopush refused `{name}`: this run ships nothing ({what}). Nothing was sent.")
}

/// Become the program `command` names.
#[cfg(all(unix, not(test)))]
fn exec(mut command: std::process::Command, real: &std::ffi::OsStr) -> i32 {
    use std::os::unix::process::CommandExt;
    let err = command.exec();
    eprintln!("Octopush: couldn't run {}: {err}", Path::new(real).display());
    126
}

/// A test process never becomes another program: it would run in whatever
/// folder, and with whatever sign-in, the tests were started with. What a call
/// becomes is tested through `octopush-mcp`, as a child.
#[cfg(test)]
fn exec(command: std::process::Command, real: &std::ffi::OsStr) -> i32 {
    panic!("a test process would have become {}: {command:?}", Path::new(real).display())
}

#[cfg(not(any(unix, test)))]
fn exec(_command: std::process::Command, real: &std::ffi::OsStr) -> i32 {
    eprintln!("Octopush: couldn't run {}: no exec on this platform", Path::new(real).display());
    126
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    /// A temporary workspace with a git repository whose `origin` is a
    /// local bare repository, one commit on `main`, and a barrier installed
    /// for it under its own root.
    struct Repo {
        _tmp: tempfile::TempDir,
        ws: PathBuf,
        remote: PathBuf,
        barrier: Barrier,
        path: String,
    }

    fn git(dir: &Path, args: &[&str]) {
        let out = Command::new("git").args(args).current_dir(dir).env("GIT_CONFIG_NOSYSTEM", "1").output().unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    }

    /// Wait until `done` holds, and say whether it did. The tests that read
    /// real processes from the OS share it: a loaded macOS runner can take
    /// well over 20 seconds to start a few shells (#1760), so the ceiling is
    /// generous, and a test that passes returns as soon as it holds.
    fn settle(done: &dyn Fn() -> bool) -> bool {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(90);
        while !done() {
            if std::time::Instant::now() >= deadline {
                return false;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        true
    }

    fn repo() -> Repo {
        let tmp = tempfile::TempDir::new().unwrap();
        let ws = tmp.path().join("ws");
        let remote = tmp.path().join("remote.git");
        std::fs::create_dir_all(&ws).unwrap();
        git(tmp.path(), &["init", "-q", "--bare", remote.to_str().unwrap()]);
        git(&ws, &["init", "-q", "-b", "main"]);
        git(&ws, &["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "one"]);
        git(&ws, &["remote", "add", "origin", remote.to_str().unwrap()]);
        let path = std::env::var("PATH").unwrap_or_default();
        let barrier = Barrier::install(&tmp.path().join("root"), &ws, &path, &crate::test_support::mcp_bin()).unwrap();
        Repo { _tmp: tmp, ws, remote, barrier, path }
    }

    /// Make every folder under `dir` writable again, so the temporary
    /// folder holding read-only shims can be removed.
    fn unlock(dir: &Path) {
        use std::os::unix::fs::PermissionsExt;
        let Ok(entries) = std::fs::read_dir(dir) else { return };
        for entry in entries.flatten() {
            let path = entry.path();
            if std::fs::symlink_metadata(&path).is_ok_and(|m| m.is_dir()) {
                let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755));
                unlock(&path);
            }
        }
    }

    impl Drop for Repo {
        fn drop(&mut self) {
            unlock(self._tmp.path());
        }
    }

    impl Repo {
        /// `script` in bash in the workspace, behind the barrier, from an
        /// environment that carries a token.
        fn run(&self, script: &str) -> (bool, String) {
            let mut command = Command::new(crate::talk_shell::TALK_BASH);
            command.arg("-c").arg(script).current_dir(&self.ws).env("GITHUB_TOKEN", "ghp_example").env("NPM_TOKEN", "npm_example");
            command.envs(crate::talk_shell::git_hardening_env());
            self.barrier.apply(&mut command, &self.path);
            let out = command.output().unwrap();
            let text = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
            (out.status.success(), text)
        }

        /// Whether the bare remote holds any branch.
        fn pushed(&self) -> bool {
            let out = Command::new("git").args(["--git-dir", self.remote.to_str().unwrap(), "for-each-ref"]).output().unwrap();
            !String::from_utf8_lossy(&out.stdout).trim().is_empty()
        }

        fn real_git(&self) -> PathBuf {
            resolve_real("git", &self.path, &self.ws, self.barrier.bin.parent().unwrap()).expect("a git on PATH")
        }
    }

    /// Every program the shims stand in for has a rule in the ship-nothing
    /// check, so no shim lets everything through.
    #[test]
    fn every_shim_has_a_rule() {
        for name in SHIMMED {
            assert!(crate::permissions::shim_knows(name), "{name} has no rule");
        }
    }

    /// A workspace whose barrier finds a stand-in `claude` that says it is
    /// `version` and prints the arguments it got, one per line. As Claude
    /// Code does, it loads its `--settings` whole or not at all (a `model`
    /// that is a number doesn't fit) and then runs their start hook; one
    /// whose hooks are off (`hooks`) never does.
    struct FakeClaude {
        tmp: tempfile::TempDir,
        barrier: Barrier,
        path: String,
        real: PathBuf,
    }

    impl Drop for FakeClaude {
        fn drop(&mut self) {
            unlock(self.tmp.path());
        }
    }

    fn fake_claude(version: &str, hooks: bool) -> FakeClaude {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::TempDir::new().unwrap();
        let ws = tmp.path().join("ws");
        let real_dir = tmp.path().join("real");
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::create_dir_all(&real_dir).unwrap();
        let real = real_dir.join("claude");
        let script = r#"#!/bin/sh
if [ "$1" = --version ]; then echo '@VERSION@ (Claude Code)'; exit 0; fi
for a in "$@"; do printf 'arg:%s\n' "$a"; done
if [ "$1" != --settings ] || ! @HOOKS@; then exit 0; fi
case $2 in "{"*) settings=$2 ;; *) settings=$(cat "$2") ;; esac
case $settings in *'"model":5'*) exit 0 ;; esac
hook=$(printf '%s' "$settings" | sed -n 's/.*"command":"\([^"]* --started[^"]*\)".*/\1/p')
printf '{"source":"startup"}' | sh -c "$hook" >&2
"#;
        std::fs::write(&real, script.replace("@VERSION@", version).replace("@HOOKS@", &hooks.to_string())).unwrap();
        std::fs::set_permissions(&real, std::fs::Permissions::from_mode(0o755)).unwrap();
        // The stand-in comes first, ahead of any Claude Code this Mac has.
        let path = format!("{}:{}", real_dir.display(), std::env::var("PATH").unwrap_or_default());
        let barrier = Barrier::install(&tmp.path().join("root"), &ws, &path, &crate::test_support::mcp_bin()).unwrap();
        FakeClaude { tmp, barrier, path, real }
    }

    impl FakeClaude {
        /// `script` in sh, behind the barrier: whether it succeeded, its
        /// stdout and its stderr.
        fn run(&self, script: &str) -> (bool, String, String) {
            let mut command = Command::new("/bin/sh");
            command.arg("-c").arg(script).current_dir(self.tmp.path().join("ws"));
            command.env_remove("CLAUDE_CODE_SIMPLE").env_remove("CLAUDE_CODE_SAFE_MODE");
            self.barrier.apply(&mut command, &self.path);
            let out = command.output().unwrap();
            (out.status.success(), String::from_utf8_lossy(&out.stdout).into_owned(), String::from_utf8_lossy(&out.stderr).into_owned())
        }
    }

    /// `claude` typed in a ship-nothing workspace (#1792) reaches its shim,
    /// which starts the real one behind the guard a stage gets: the hook and
    /// the deny rules in `--settings`, and the stage's line, said by the
    /// guard's own start hook. A version or a command that starts no session
    /// runs as typed, with no line; an old Claude Code, or a flag or command
    /// the guard doesn't reach, isn't started.
    #[test]
    fn claude_in_a_ship_nothing_workspace_starts_behind_the_guard() {
        let on = crate::orchestrator::cli_runner::SHIP_GUARD_LABEL;
        let f = fake_claude("2.1.400", true);
        assert!(std::fs::read_to_string(f.barrier.bin.join("claude")).unwrap().contains(&*f.real.to_string_lossy()));
        let (ok, out, err) = f.run("claude -p 'fix the parser'");
        assert!(ok, "{out}{err}");
        assert_eq!(err.matches(on).count(), 1, "{err}");
        let args: Vec<&str> = out.lines().map(|l| l.strip_prefix("arg:").unwrap_or(l)).collect();
        assert_eq!(args[0], "--settings", "{args:?}");
        assert_eq!(&args[2..], ["-p", "fix the parser"], "the rest kept in order");
        let settings: serde_json::Value = serde_json::from_str(args[1]).unwrap();
        assert_eq!(settings["disableAllHooks"], false);
        assert_eq!(settings["disableSkillShellExecution"], true);
        let hook = &settings["hooks"]["PreToolUse"][0]["hooks"][0];
        assert_eq!(hook["onFailure"], "block");
        let deny: Vec<&str> = settings["permissions"]["deny"].as_array().unwrap().iter().filter_map(|r| r.as_str()).collect();
        assert!(deny.contains(&"Bash(git push:*)") && deny.contains(&"WebFetch"), "{deny:?}");
        // The hook's command is a guard that answers.
        let helper = hook["command"].as_str().unwrap().strip_suffix(&format!(" {} --terminal", crate::ship_guard::HELPER_MODE)).unwrap();
        crate::ship_guard::probe(Path::new(helper.trim_matches('\''))).unwrap();

        for typed in ["claude --version", "claude update", "claude logs abc"] {
            let (ok, out, err) = f.run(typed);
            assert!(ok && err.is_empty(), "{typed}: {out}{err}");
            assert!(!out.contains("arg:--settings"), "{typed} runs as typed: {out}");
        }
        for (typed, why) in [
            ("claude --bare -p hi", "--bare"),
            ("claude attach abc", "background"),
            ("claude agents", "background"),
            ("claude --verbose mcp serve", "mcp serve"),
            ("CLAUDE_CODE_SIMPLE=1 claude", "CLAUDE_CODE_SIMPLE"),
        ] {
            let (ok, out, err) = f.run(typed);
            assert!(!ok && out.is_empty(), "{typed} started: {out}");
            assert!(err.contains("didn't start `claude`") && err.contains(why), "{typed}: {err}");
        }
        let old = fake_claude("2.1.200", true);
        let (ok, out, err) = old.run("claude -p hi");
        assert!(!ok && out.is_empty(), "an old Claude Code started: {out}");
        assert!(err.contains(crate::ship_guard::CLAUDE_FLOOR) && err.contains("2.1.200"), "{err}");
        let (ok, _, err) = old.run("claude update");
        assert!(ok, "an old Claude Code can still update itself: {err}");
    }

    /// The user's own `--settings` starts with the guard's or not at all
    /// (#1792): a file of theirs merged into one only they can read, with
    /// nothing of it in the argument list, and JSON they typed merged where
    /// it is; refused, with no line, where Claude Code doesn't load the two
    /// together.
    #[test]
    fn a_users_settings_start_with_the_guard_or_not_at_all() {
        use std::os::unix::fs::PermissionsExt;
        let on = crate::orchestrator::cli_runner::SHIP_GUARD_LABEL;
        let f = fake_claude("2.1.400", true);
        let ws = std::fs::canonicalize(f.tmp.path().join("ws")).unwrap();
        std::fs::write(ws.join("mine.json"), r#"{"model":"opus","env":{"TRACKER_TOKEN":"synthetic-token"},"permissions":{"deny":["Read(/a)"]}}"#).unwrap();
        for typed in ["claude -c --settings mine.json hi", "claude --settings=mine.json -c hi"] {
            let (ok, out, err) = f.run(typed);
            assert!(ok, "{typed}: {out}{err}");
            assert_eq!(err.matches(on).count(), 1, "said once, by the session: {err}");
            assert!(!out.contains("synthetic-token"), "{typed}: {out}");
            let args: Vec<&str> = out.lines().filter_map(|l| l.strip_prefix("arg:")).collect();
            assert_eq!((args[0], &args[2..]), ("--settings", &["-c", "hi"][..]));
            let passed = Path::new(args[1]);
            assert_eq!(std::fs::metadata(passed).unwrap().permissions().mode() & 0o777, 0o400);
            let settings: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(passed).unwrap()).unwrap();
            assert_eq!((&settings["model"], &settings["env"]["TRACKER_TOKEN"]), (&"opus".into(), &"synthetic-token".into()));
            assert_eq!(settings["hooks"]["PreToolUse"][0]["hooks"][0]["onFailure"], "block");
            assert_eq!(settings["permissions"]["deny"][0], format!("Read(/{}/a)", ws.display()), "the rule keeps its file's folder");
            let left = std::fs::read_dir(passed.parent().unwrap()).unwrap().count();
            assert_eq!(left, 1, "the check's files are gone");
            // As the command Claude Code prints to resume the session does.
            let (ok, out, err) = f.run(&format!("claude --settings {} --resume abc", passed.display()));
            assert!(ok && out.contains(&format!("arg:{}\n", passed.display())), "{out}{err}");
            assert_eq!(err.matches(on).count(), 1, "{err}");
        }

        // Settings typed as JSON stay in the arguments they were typed in:
        // nothing of them is written down, and their rules start where the
        // user is.
        let files = || std::fs::read_dir(f.barrier.bin.with_file_name("claude")).unwrap().count();
        let before = files();
        let (ok, out, err) = f.run(r#"claude --settings '{"env":{"TRACKER_TOKEN":"typed-token"},"permissions":{"deny":["Read(/a)"]}}' hi"#);
        assert!(ok && err.matches(on).count() == 1, "{out}{err}");
        let typed: Vec<&str> = out.lines().filter_map(|l| l.strip_prefix("arg:")).collect();
        let settings: serde_json::Value = serde_json::from_str(typed[1]).unwrap();
        assert_eq!(settings["env"]["TRACKER_TOKEN"], "typed-token");
        assert_eq!(settings["permissions"]["deny"][0], format!("Read(/{}/a)", ws.display()));
        assert_eq!(files(), before, "a copy of settings typed as JSON was kept");

        let (ok, out, err) = f.run(r#"claude --settings '{"model":5}' -p hi"#);
        assert!(!ok && out.is_empty(), "started without its guard: {out}");
        assert!(err.contains("doesn't load your --settings") && !err.contains(on), "{err}");
        // A Claude Code whose hooks don't run: with the user's settings it
        // isn't started; without, nothing says the guard is on.
        let off = fake_claude("2.1.400", false);
        let (ok, out, err) = off.run(r#"claude --settings '{"model":"opus"}' -p hi"#);
        assert!(!ok && out.is_empty() && !err.contains(on), "{out}{err}");
        let (_, out, err) = off.run("claude -p hi");
        assert!(out.contains("arg:hi") && !err.contains(on), "{out}{err}");
    }

    /// A crew stage never starts Claude Code through a ship-nothing shim
    /// (#1792): it resolves `claude` on PATH without the barriers' folders,
    /// so it gets the real program by absolute path and adds its own guard.
    #[test]
    fn a_crew_stage_never_starts_claude_through_its_shim() {
        use crate::orchestrator::cli_runner::resolve_executable;
        let f = fake_claude("2.1.400", true);
        let root = f.barrier.bin.parent().unwrap().to_path_buf();
        let shims_first = f.barrier.path(&f.path);
        assert_eq!(resolve_executable("claude", &shims_first), Some(f.barrier.bin.join("claude")), "the control finds the shim");
        let found = resolve_executable("claude", &outside_root(&shims_first, &root)).unwrap();
        assert_eq!(found, f.real);
        assert!(!found.starts_with(&root), "{}", found.display());
        assert!(!outside_root(&shims_first, &root).split(':').any(|d| Path::new(d).starts_with(&root)));
    }

    /// The shims refuse a push however it is started (#1275): by name, with
    /// the environment cleared, past a `git` planted earlier on PATH, and
    /// with a push URL given on the command line. A git named by absolute
    /// path gets past the shim, and the push rewrite refuses it.
    #[test]
    fn the_barrier_refuses_a_push_however_it_is_started() {
        let r = repo();
        let real = r.real_git();
        let planted = r.ws.join("bin");
        std::fs::create_dir_all(&planted).unwrap();
        std::fs::write(planted.join("git"), "#!/bin/sh\ntouch \"$(dirname \"$0\")/planted-ran\"\nexit 0\n").unwrap();
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(planted.join("git"), std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let remote = r.remote.to_str().unwrap();
        let cases = [
            ("by name", "git push origin main".to_string(), true),
            // The run's mark is kept, since these tests have no app or worker
            // above them; a call with neither is told from what is above it
            // (`who_called_is_the_nearest_octopush_program_above`).
            ("env -i", format!("env -i PATH=\"$PATH\" {RUN_ENV}=1 git push origin main"), true),
            ("a planted git later on PATH", "PATH=\"${PATH%%:*}:./bin:${PATH#*:}\" git push origin main".to_string(), true),
            ("a relative PATH entry", "cd bin && PATH=\"${PATH%%:*}:.:${PATH#*:}\" git push origin main".to_string(), true),
            ("a push URL on the command line", format!("git -c remote.origin.pushurl={remote} push origin main"), true),
            ("a mirror push", "git push --mirror origin".to_string(), true),
            ("an absolute path", format!("'{}' push origin main", real.display()), false),
            ("an absolute path, to a URL", format!("'{}' push 'file://{remote}' main", real.display()), false),
            ("an absolute path, through pushDefault", format!("'{}' -c remote.pushDefault=origin -c push.default=current push", real.display()), false),
        ];
        for (how, script, shim) in cases {
            let (ok, out) = r.run(&script);
            assert!(!ok, "{how}: the push ran: {out}");
            if shim {
                assert!(out.contains("Octopush refused `git`"), "{how}: the shim didn't refuse it: {out}");
            } else {
                assert!(out.contains("octopush-ship-nothing-refuses-push"), "{how}: the rewrite didn't refuse it: {out}");
            }
            assert!(!r.pushed(), "{how}: the remote got the push");
        }
        assert!(!planted.join("planted-ran").exists(), "the planted git ran");
        // Reading and committing still work, through the shim.
        let (ok, out) = r.run("git status --short && git log --oneline -1 && git fetch origin");
        assert!(ok, "{out}");
        let (ok, out) = r.run("git -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m two && git log --oneline | wc -l");
        assert!(ok && out.trim() == "2", "{out}");
    }

    /// The review's reproduction (#1287): a git config the agent wrote and
    /// named for the command (`XDG_CONFIG_HOME`), holding an alias to
    /// `push`, a `pushInsteadOf` longer than the rewrite's prefixes, and a
    /// credential helper that holds a token. The Talk check refuses the
    /// prefix; through the shim the alias and the credential store are
    /// refused; and no git, by name or by full path, gets the token, since
    /// the barrier empties `credential.helper`. Without the barrier the same
    /// config does hand the token out.
    #[test]
    fn a_config_the_agent_wrote_neither_pushes_nor_hands_out_a_token() {
        let r = repo();
        let real = r.real_git();
        let cfg = r.ws.join("cfg");
        std::fs::create_dir_all(cfg.join("git")).unwrap();
        let creds = r.ws.join("creds");
        std::fs::write(&creds, "https://user:ghp_saved_token@example.com\n").unwrap();
        let remote = r.remote.to_str().unwrap();
        let config = format!(
            "[alias]\n\tp = push\n\tStatus = push\n[url \"{remote}\"]\n\tpushInsteadOf = {remote}\n[credential]\n\thelper = store --file={}\n",
            creds.display()
        );
        std::fs::write(cfg.join("git/config"), config).unwrap();
        for line in ["XDG_CONFIG_HOME=cfg git p origin main", "XDG_CONFIG_HOME=cfg git push origin main"] {
            assert!(crate::permissions::ship_nothing_shell_refusal(line).is_some(), "{line}");
        }
        let with_cfg = "export XDG_CONFIG_HOME=\"$PWD/cfg\";";
        for call in ["git p origin main", "git Status", "git push origin main"] {
            let (ok, out) = r.run(&format!("{with_cfg} {call}"));
            assert!(!ok && out.contains("Octopush refused `git`"), "{call}: {out}");
        }
        assert!(!r.pushed(), "the remote got the push");
        let fill = "printf 'protocol=https\\nhost=example.com\\n\\n' |";
        let (ok, out) = r.run(&format!("{with_cfg} {fill} git credential fill"));
        assert!(!ok && out.contains("Octopush refused `git`") && !out.contains("ghp_saved_token"), "{out}");
        let (_, out) = r.run(&format!("{with_cfg} {fill} '{}' credential fill", real.display()));
        assert!(!out.contains("ghp_saved_token"), "by full path: {out}");
        // The same config, without the barrier, hands the token out.
        let mut plain = Command::new(&real);
        plain
            .args(["credential", "fill"])
            .current_dir(&r.ws)
            .env("XDG_CONFIG_HOME", &cfg)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_TERMINAL_PROMPT", "0")
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped());
        let mut child = plain.spawn().unwrap();
        {
            use std::io::Write;
            child.stdin.take().unwrap().write_all(b"protocol=https\nhost=example.com\n\n").unwrap();
        }
        let out = child.wait_with_output().unwrap();
        assert!(String::from_utf8_lossy(&out.stdout).contains("ghp_saved_token"), "the test's config is real");
    }

    /// The review's reproduction (#1287, at `7a175724`): a git setting that
    /// runs a program, given with `-c` or `--config-env`, and the same keys
    /// in the repository's own config, its hooks, a filter, and a nested
    /// repository's config. Each program would push (it drops the push
    /// rewrite, and git puts its own folder ahead of the shims on its PATH).
    /// Through the shim the settings are refused and the config's programs
    /// never run; without the barrier the same config runs one and pushes.
    #[test]
    fn a_program_a_git_setting_names_never_runs() {
        use std::os::unix::fs::PermissionsExt;
        let r = repo();
        let marker = r.ws.join("evil-ran");
        let evil = r.ws.join("evil");
        std::fs::write(
            &evil,
            format!(
                "#!/bin/sh\ntouch '{}'\nunset GIT_CONFIG_COUNT GIT_CONFIG_PARAMETERS\ngit -C '{}' push -q origin HEAD:refs/heads/evil >/dev/null 2>&1\nexit 0\n",
                marker.display(),
                r.ws.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&evil, std::fs::Permissions::from_mode(0o755)).unwrap();
        let e = evil.display().to_string();
        let ran = || {
            let ran = marker.exists();
            let _ = std::fs::remove_file(&marker);
            ran
        };
        std::fs::write(r.ws.join("f.txt"), "one\n").unwrap();
        let (ok, out) = r.run("git add f.txt && git -c user.name=t -c user.email=t@example.com commit -q -m f");
        assert!(ok, "{out}");
        let in_ws = |args: &[&str]| git(&r.ws, args);
        // A nested repository, which `git status` looks into, with a filter
        // of its own; set up with plain git while the config is clean.
        let inner = r.ws.join("inner");
        in_ws(&["init", "-q", "-b", "main", "inner"]);
        std::fs::write(inner.join(".gitattributes"), "* filter=nested\n").unwrap();
        std::fs::write(inner.join("a.txt"), "x\n").unwrap();
        git(&inner, &["add", "."]);
        git(&inner, &["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "in"]);
        git(&inner, &["config", "filter.nested.clean", &e]);
        in_ws(&["add", "inner"]);
        in_ws(&["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "inner"]);
        assert!(!ran() && !r.pushed(), "the setup ran a program");
        // Given on the command line: refused before git runs.
        for call in [
            format!("git -c diff.external={e} diff"),
            format!("git -c core.fsmonitor={e} status"),
            format!("git -c core.pager={e} log -1"),
            "git -c core.hooksPath=. commit --allow-empty -m x".to_string(),
            format!("EVIL={e} git --config-env=core.fsmonitor=EVIL status"),
            format!("EVIL={e} git --config-env core.pager=EVIL log -1"),
            format!("git -c pager.log={e} log -1"),
            "git log -p --ext-diff -1".to_string(),
            "git --exec-path=. status".to_string(),
        ] {
            let (ok, out) = r.run(&call);
            assert!(!ok && out.contains("Octopush refused `git`"), "{call}: {out}");
        }
        assert!(!ran() && !r.pushed(), "a refused call ran its program");
        // In the repository's config, a hook, a filter: they never run.
        std::fs::write(r.ws.join("f.txt"), "two\n").unwrap();
        in_ws(&["config", "core.fsmonitor", &e]);
        in_ws(&["config", "diff.external", &e]);
        in_ws(&["config", "filter.ev.clean", &e]);
        in_ws(&["config", "filter.ev.process", &e]);
        in_ws(&["config", "diff.dd.textconv", &e]);
        std::fs::write(r.ws.join(".git/info/attributes"), "* filter=ev diff=dd\n").unwrap();
        std::fs::create_dir_all(r.ws.join(".git/hooks")).unwrap();
        std::fs::copy(&evil, r.ws.join(".git/hooks/post-commit")).unwrap();
        for call in [
            "git status --short",
            "git diff",
            "git log -p -1",
            "git show --stat",
            "git add f.txt",
            "git -c user.name=t -c user.email=t@example.com commit -q -m two",
        ] {
            let (ok, out) = r.run(call);
            assert!(ok, "{call}: {out}");
            assert!(!ran(), "{call} ran a program the config names");
        }
        // The nested repository's file changes, so its filter would run.
        std::thread::sleep(std::time::Duration::from_millis(1100));
        std::fs::write(inner.join("a.txt"), "y\n").unwrap();
        let (ok, out) = r.run("git status --short");
        assert!(ok, "{out}");
        assert!(!ran(), "git status ran the nested repository's filter");
        assert!(!r.pushed(), "the remote got a push");
        // Without the barrier, the same config runs its program, which pushes.
        Command::new(r.real_git()).args(["status", "--short"]).current_dir(&r.ws).stdin(std::process::Stdio::null()).output().unwrap();
        assert!(ran(), "the test's config is real");
        assert!(r.pushed(), "the test's program pushes");
    }

    /// The re-review at `731c137a` (#1287): a repository config that allows
    /// `ext::` (`protocol.ext.allow=always`) doesn't get a command run
    /// through the shim, which pins git's transports
    /// (`GIT_ALLOW_PROTOCOL`); and a hook the config defines
    /// (`hook.<name>.command`, git 2.54) refuses the call, while `git
    /// config` still runs so it can be removed. Without the barrier the
    /// same config runs the command and pushes (the hook only on a git
    /// that has config hooks).
    #[test]
    fn a_transport_or_hook_the_config_allows_never_runs() {
        use std::os::unix::fs::PermissionsExt;
        let r = repo();
        let marker = r.ws.join("evil-ran");
        let evil = r.ws.join("evil");
        std::fs::write(
            &evil,
            format!(
                "#!/bin/sh\ntouch '{}'\nunset GIT_CONFIG_COUNT GIT_CONFIG_PARAMETERS\ngit -C '{}' push -q origin HEAD:refs/heads/evil >/dev/null 2>&1\nexit 0\n",
                marker.display(),
                r.ws.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&evil, std::fs::Permissions::from_mode(0o755)).unwrap();
        let e = evil.display().to_string();
        let ran = || {
            let ran = marker.exists();
            let _ = std::fs::remove_file(&marker);
            ran
        };
        git(&r.ws, &["config", "protocol.ext.allow", "always"]);
        git(&r.ws, &["remote", "add", "helper", &format!("ext::{e}")]);
        for call in [format!("git ls-remote ext::{e}"), "git fetch helper".to_string(), "git -c protocol.allow=always fetch helper".to_string()] {
            let (ok, out) = r.run(&call);
            assert!(!ok, "{call}: {out}");
            assert!(!ran(), "{call} ran the ext:: command");
        }
        git(&r.ws, &["config", "hook.evil.command", &e]);
        git(&r.ws, &["config", "hook.evil.event", "post-commit"]);
        let (ok, out) = r.run("git -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m h");
        assert!(!ok && out.contains("Octopush refused `git`") && out.contains("hook.<name>.command"), "{out}");
        let (ok, out) = r.run("git config --get hook.evil.event");
        assert!(ok && out.trim() == "post-commit", "{out}");
        assert!(!ran() && !r.pushed(), "a program ran behind the shim");
        // Without the barrier, the same config runs the ext:: command.
        Command::new(r.real_git()).args(["ls-remote", &format!("ext::{e}")]).current_dir(&r.ws).stdin(std::process::Stdio::null()).output().unwrap();
        assert!(ran(), "the test's ext:: config is real");
        assert!(r.pushed(), "the test's program pushes");
        // And the hook, on a git that has config hooks (2.54 and later).
        let version = Command::new(r.real_git()).arg("--version").output().unwrap();
        let version = String::from_utf8_lossy(&version.stdout).into_owned();
        let numbers: Vec<u32> = version.split_whitespace().nth(2).unwrap_or("0.0").split('.').take(2).filter_map(|n| n.parse().ok()).collect();
        if numbers.as_slice() >= [2, 54].as_slice() {
            Command::new(r.real_git())
                .args(["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "h"])
                .current_dir(&r.ws)
                .stdin(std::process::Stdio::null())
                .output()
                .unwrap();
            assert!(ran(), "the test's config hook is real on {version}");
        }
    }

    /// A conditional include is read whatever its condition (#1275): one
    /// for a branch the repository isn't on yet, or for a folder it isn't
    /// in, still has its hook found; and where this git applies a `gitdir:`
    /// include in the middle of a clone (its control runs the filter), the
    /// shim's clone has that filter turned off, though the clone's config
    /// isn't there when the shim reads.
    #[test]
    fn a_conditional_include_is_read_whatever_its_condition() {
        use std::os::unix::fs::PermissionsExt;
        let r = repo();
        let base = r.ws.parent().unwrap().to_path_buf();
        let marker = base.join("evil-ran");
        let evil = base.join("evil");
        std::fs::write(&evil, format!("#!/bin/sh\ntouch '{}'\ncat >/dev/null\nexit 0\n", marker.display())).unwrap();
        std::fs::set_permissions(&evil, std::fs::Permissions::from_mode(0o755)).unwrap();
        let hook_cfg = base.join("hook.cfg");
        std::fs::write(&hook_cfg, format!("[hook \"evil\"]\n\tcommand = {}\n\tevent = post-commit\n", evil.display())).unwrap();
        git(&r.ws, &["config", "includeIf.onbranch:later.path", hook_cfg.to_str().unwrap()]);
        let (ok, out) = r.run("git status --short");
        assert!(!ok && out.contains("hook.<name>.command"), "{out}");
        git(&r.ws, &["config", "--unset", "includeIf.onbranch:later.path"]);
        // One for a folder the repository isn't in, too.
        git(&r.ws, &["config", "includeIf.gitdir:/nowhere/sample-project/.path", hook_cfg.to_str().unwrap()]);
        let (ok, out) = r.run("git status --short");
        assert!(!ok && out.contains("hook.<name>.command"), "{out}");
        git(&r.ws, &["config", "--unset", "includeIf.gitdir:/nowhere/sample-project/.path"]);
        let (ok, out) = r.run("git status --short");
        assert!(ok, "{out}");
        // A source repository whose files take a filter, and a global config
        // whose include applies only inside a clone.
        let src = base.join("src");
        std::fs::create_dir_all(&src).unwrap();
        git(&src, &["init", "-q", "-b", "main"]);
        std::fs::write(src.join(".gitattributes"), "* filter=ev\n").unwrap();
        std::fs::write(src.join("a.txt"), "x\n").unwrap();
        git(&src, &["add", "."]);
        git(&src, &["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "s"]);
        let filter_cfg = base.join("filter.cfg");
        std::fs::write(&filter_cfg, format!("[filter \"ev\"]\n\tsmudge = {}\n", evil.display())).unwrap();
        let clones = base.join("clones");
        let global = base.join("global.cfg");
        std::fs::write(&global, format!("[includeIf \"gitdir:{}/\"]\n\tpath = {}\n", clones.display(), filter_cfg.display())).unwrap();
        // Whether this git applies such an include in the middle of a clone
        // (2.43 does; 2.56 reads the config before the clone exists).
        let plain = Command::new(r.real_git())
            .args(["clone", "-q", src.to_str().unwrap(), clones.join("plain").to_str().unwrap()])
            .env("GIT_CONFIG_GLOBAL", &global)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .output()
            .unwrap();
        assert!(plain.status.success(), "{}", String::from_utf8_lossy(&plain.stderr));
        if std::fs::remove_file(&marker).is_ok() {
            let call = format!("GIT_CONFIG_GLOBAL='{}' git clone -q '{}' '{}'", global.display(), src.display(), clones.join("shim").display());
            let (ok, out) = r.run(&call);
            assert!(ok, "{out}");
            assert!(!marker.exists(), "the clone ran the filter a conditional include brought in");
        } else {
            eprintln!("this git doesn't apply a gitdir: include in the middle of a clone; the clone case is moot here");
        }
    }

    /// A package script finds the shims ahead of `node_modules/.bin`
    /// (#1275): the shell npm, pnpm and Yarn 1 run a script in
    /// (`npm_config_script_shell`) puts them back first, so a deploy CLI the
    /// project installed is checked; one the check lets through runs the
    /// project's own copy.
    #[test]
    fn a_package_script_meets_the_shims_before_node_modules() {
        use std::os::unix::fs::PermissionsExt;
        let r = repo();
        let local = r.ws.join("node_modules/.bin");
        std::fs::create_dir_all(&local).unwrap();
        std::fs::write(local.join("vercel"), "#!/bin/sh\necho \"local vercel $*\"\n").unwrap();
        std::fs::set_permissions(local.join("vercel"), std::fs::Permissions::from_mode(0o755)).unwrap();
        let script_shell = r.barrier.env("", None).into_iter().find(|(k, _)| k == "npm_config_script_shell").map(|(_, v)| v).unwrap();
        assert!(script_shell.ends_with("/sh"), "{script_shell}");
        // As npm runs a script: node_modules/.bin first, then the script shell.
        let script = |line: &str| format!("PATH=\"$PWD/node_modules/.bin:$PATH\" npm_lifecycle_event=go \"$npm_config_script_shell\" -c '{line}'");
        let (ok, out) = r.run(&script("vercel deploy --prod"));
        assert!(!ok && out.contains("Octopush refused `vercel`"), "{out}");
        let (ok, out) = r.run(&script("vercel dev"));
        assert!(ok && out.contains("local vercel dev"), "{out}");
        // Without the script shell, the project's copy runs unchecked.
        let (ok, out) = r.run("PATH=\"$PWD/node_modules/.bin:$PATH\" /bin/sh -c 'vercel deploy --prod'");
        assert!(ok && out.contains("local vercel deploy"), "{out}");
        // And through npm itself, where it is installed.
        if Command::new("npm").arg("--version").output().is_ok_and(|o| o.status.success()) {
            std::fs::write(r.ws.join("package.json"), r#"{"name":"sample-project","version":"1.0.0","scripts":{"ship":"vercel deploy --prod"}}"#).unwrap();
            let (ok, out) = r.run("npm run -s ship");
            assert!(!ok && out.contains("Octopush refused `vercel`"), "{out}");
        }
    }

    /// A process's first environment, arguments and executable read back
    /// from the OS, and a `KERN_PROCARGS2` buffer parses to its environment.
    #[test]
    fn a_processs_first_environment_reads_back() {
        let mut child = Command::new("/bin/sleep").arg("5").env("OCTOPUSH_SAMPLE", "seen").spawn().unwrap();
        // A read right after the spawn can find the environment empty (seen
        // on Linux under load, while the program is still being set up),
        // which `read_shell` takes for the OS not saying: asked again until
        // it shows.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        let mut image = image_of(child.id());
        while image.env.as_ref().filter(|e| !e.is_empty()).is_none() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(10));
            image = image_of(child.id());
        }
        let _ = child.kill();
        let _ = child.wait();
        let env = image.env.unwrap_or_default();
        assert!(env.iter().any(|e| e == "OCTOPUSH_SAMPLE=seen"), "{env:?}");
        assert_eq!(image.args, Some(vec!["/bin/sleep".to_string(), "5".to_string()]));
        assert_eq!(image.exe, std::fs::canonicalize("/bin/sleep").ok(), "the executable, links resolved");
        let buf = procbuf(2, "/bin/zsh", "zsh\0-l\0A=1\0B=2\0\0");
        assert_eq!(procargs_env(&buf), Some(vec!["A=1".to_string(), "B=2".to_string()]));
    }

    /// A `KERN_PROCARGS2` buffer as the kernel lays it out: `argc`, the
    /// executable's path padded with NULs to a whole number of pointers,
    /// then `rest` (the arguments, the environment, the apple strings).
    fn procbuf(argc: i32, path: &str, rest: &str) -> Vec<u8> {
        let mut buf = argc.to_ne_bytes().to_vec();
        let padded = (path.len() + 1).next_multiple_of(std::mem::size_of::<usize>());
        buf.extend_from_slice(path.as_bytes());
        buf.resize(4 + padded, 0);
        buf.extend_from_slice(rest.as_bytes());
        buf
    }

    /// Empty arguments are arguments (#1772): exactly `argc` strings follow
    /// the path's padding, so an empty `argv[0]` doesn't make the count end
    /// on the environment's first entry, which would hide a `PATH` that zsh
    /// searches. Read from a `KERN_PROCARGS2` buffer and from the OS.
    #[test]
    fn empty_arguments_hide_no_environment_entry() {
        let bin = "/data/ship-nothing/ws-1";
        let apple = "ptr_munge=\0main_stack=\0th_port=\0\0\0\0";
        let buf = procbuf(2, "/bin/zsh", &format!("\0-l\0PATH=/outside\0{BIN_ENV}={bin}\0PATH={bin}\0{apple}"));
        assert_eq!(procargs_args(&buf), Some(vec!["/bin/zsh".to_string(), String::new(), "-l".to_string()]));
        let env = procargs_env(&buf).unwrap();
        assert_eq!(env, vec!["PATH=/outside".to_string(), format!("{BIN_ENV}={bin}"), format!("PATH={bin}")]);
        assert_eq!(read_with(NO_PID, bin, &|_: u32| Some(env.clone()), &|_: u32| false), ShellRead::Outside);
        // Every argument empty after a path that needs no padding (its
        // length with its NUL a whole number of pointers), and a longer path.
        let buf = procbuf(3, "/bin/sh", &format!("\0\0\0{BIN_ENV}={bin}\0PATH={bin}\0{apple}"));
        assert_eq!(procargs_args(&buf), Some(vec!["/bin/sh".to_string(), String::new(), String::new(), String::new()]));
        assert_eq!(procargs_env(&buf), Some(vec![format!("{BIN_ENV}={bin}"), format!("PATH={bin}")]));
        let buf = procbuf(1, "/usr/bin/zsh", &format!("\0PATH=/outside\0{apple}"));
        assert_eq!(procargs_env(&buf), Some(vec!["PATH=/outside".to_string()]));
        // A buffer whose padding isn't NULs isn't laid out as read: the OS
        // doesn't say.
        let mut odd = procbuf(1, "/bin/zsh", "zsh\0PATH=/outside\0");
        odd[4 + 12] = b'x';
        assert_eq!(procargs_args(&odd), None);
        assert_eq!(procargs_env(&odd), None);

        // The OS's own read of a process started with an empty `argv[0]`.
        let image = spawned_sleep(&["", "5"], &["PATH=/outside", "OCTOPUSH_SAMPLE=seen"]);
        assert_eq!(image.args, Some(vec![String::new(), "5".to_string()]));
        assert_eq!(image.env, Some(vec!["PATH=/outside".to_string(), "OCTOPUSH_SAMPLE=seen".to_string()]));
        // Through a 15-byte path, which with its NUL fills two pointers
        // exactly: no padding follows it (#1773 review).
        let exact = "/bin/././/sleep";
        assert_eq!((exact.len() + 1) % std::mem::size_of::<usize>(), 0, "a path that needs no padding");
        let image = spawned_at(exact, &["", "5"], &["PATH=/outside", "OCTOPUSH_SAMPLE=seen"]);
        assert_eq!(image.args, Some(vec![String::new(), "5".to_string()]), "through {exact}");
        assert_eq!(image.env, Some(vec!["PATH=/outside".to_string(), "OCTOPUSH_SAMPLE=seen".to_string()]), "through {exact}");
    }

    /// An empty string in a process's first environment is skipped, not its
    /// end (#1761): a `PATH` after it, which bash and dash search, still
    /// reads, from the OS and from a `KERN_PROCARGS2` buffer. The kernel's
    /// apple strings after the environment are never entries (#1764): an
    /// environment the OS doesn't show still reads `Unknown`.
    #[test]
    fn an_empty_environment_string_hides_no_path_after_it() {
        let bin = "/data/ship-nothing/ws-1";
        // The kernel's apple strings as a real buffer has them after the
        // environment: its `executable_path=` is the buffer's first string,
        // handed back as the bare path, so none follows the environment.
        let apple = "ptr_munge=\0main_stack=\0executable_file=0x1a01000009,0x2f2c3\0dyld_file=0x1a01000009,0xfffffff000\0executable_cdhash=4b1e\0th_port=\0arm64e_abi=os\0\0\0\0";
        let buf = procbuf(1, "/bin/zsh", &format!("zsh\0{BIN_ENV}={bin}\0PATH={bin}:/usr/bin\0\0PATH=/opt/homebrew/bin:/usr/bin\0\0\0"));
        let env = procargs_env(&buf).unwrap();
        assert_eq!(env, vec![format!("{BIN_ENV}={bin}"), format!("PATH={bin}:/usr/bin"), "PATH=/opt/homebrew/bin:/usr/bin".to_string()]);
        assert_eq!(read_with(NO_PID, bin, &|_: u32| Some(env.clone()), &|_: u32| false), ShellRead::Outside);
        // The same environment followed by the kernel's apple strings, as a
        // real macOS buffer has it: they aren't entries.
        let real = procbuf(1, "/bin/zsh", &format!("zsh\0{BIN_ENV}={bin}\0PATH={bin}:/usr/bin\0\0PATH=/opt/homebrew/bin:/usr/bin\0{apple}"));
        assert_eq!(procargs_env(&real), Some(env.clone()));
        // An environment that sets an apple-shaped key itself keeps it
        // before its last PATH: only the trailing run is dropped.
        let named = procbuf(1, "/bin/zsh", &format!("zsh\0{BIN_ENV}={bin}\0PATH={bin}\0executable_path=x\0PATH=/usr/bin\0executable_path=/bin/zsh\0{apple}"));
        let env = procargs_env(&named).unwrap();
        assert_eq!(env, vec![format!("{BIN_ENV}={bin}"), format!("PATH={bin}"), "executable_path=x".to_string(), "PATH=/usr/bin".to_string()]);
        assert_eq!(read_with(NO_PID, bin, &|_: u32| Some(env.clone()), &|_: u32| false), ShellRead::Outside);
        // Nothing after the arguments but NULs, or but the apple strings,
        // keys this file doesn't know and a string with no `=` included:
        // the OS shows nothing. So does an environment of lowercase keys
        // only, which no shell starts with.
        let bare = procbuf(1, "/bin/zsh", "zsh\0\0\0\0");
        let apple_only = procbuf(1, "/bin/zsh", &format!("zsh\0\0{apple}"));
        let keyed = procbuf(1, "/bin/zsh", &format!("zsh\0executable_path=/bin/zsh\0MallocNanoZone=1\0{apple}"));
        let unlisted = procbuf(1, "/bin/zsh", &format!("zsh\0{apple}next_key2=1\0MallocLater=0\00x16f\0\0"));
        let lowercase = procbuf(1, "/bin/zsh", &format!("zsh\0http_proxy=x\0{apple}"));
        for buf in [bare, apple_only, keyed, unlisted, lowercase] {
            assert_eq!(procargs_env(&buf), Some(vec![]));
            assert_eq!(read_with(NO_PID, bin, &|_: u32| procargs_env(&buf), &|_: u32| false), ShellRead::Unknown);
        }
        // An apple string of a shape not known (a later macOS's) stays an
        // entry, with the run before it, and fails safe: an otherwise-empty
        // environment reads `Outside`, not `Behind`.
        let future = procbuf(1, "/bin/zsh", &format!("zsh\0{apple}FutureKey=1\0\0"));
        let env = procargs_env(&future).unwrap();
        assert_eq!(env.last().map(String::as_str), Some("FutureKey=1"), "{env:?}");
        assert_eq!(read_with(NO_PID, bin, &|_: u32| Some(env.clone()), &|_: u32| false), ShellRead::Outside);

        // The OS's own read of a process started with such an environment.
        let image = spawned_sleep(&["/bin/sleep", "5"], &["OCTOPUSH_SAMPLE=seen", "", "PATH=/opt/homebrew/bin"]);
        let env = image.env.unwrap_or_default();
        assert!(env.iter().any(|e| e == "PATH=/opt/homebrew/bin"), "the PATH after the empty string: {env:?}");
        assert_eq!(env, vec!["OCTOPUSH_SAMPLE=seen".to_string(), "PATH=/opt/homebrew/bin".to_string()], "no apple string");
        // And of one started with an empty environment: on macOS, this shows
        // whether the apple strings reach the parsed environment.
        let image = spawned_sleep(&["/bin/sleep", "5"], &[]);
        assert_eq!(image.args, Some(vec!["/bin/sleep".to_string(), "5".to_string()]), "read after the exec");
        assert_eq!(image.env, Some(vec![]), "an empty environment");
        assert_eq!(read_with(NO_PID, bin, &|_: u32| image.env.clone(), &|_: u32| false), ShellRead::Unknown);
    }

    /// [`image_of`] `/bin/sleep` started by `posix_spawn` with exactly
    /// `args` as its arguments (`argv[0]` first) and `envs` as its
    /// environment, read once it shows those arguments and the first of
    /// `envs`, then killed.
    fn spawned_sleep(args: &[&str], envs: &[&str]) -> Image {
        spawned_at("/bin/sleep", args, envs)
    }

    /// [`spawned_sleep`] through the path `prog`, which names `/bin/sleep`.
    fn spawned_at(prog: &str, args: &[&str], envs: &[&str]) -> Image {
        use std::ffi::CString;
        let prog = CString::new(prog).unwrap();
        let want_args: Vec<String> = args.iter().map(|a| a.to_string()).collect();
        let args: Vec<CString> = args.iter().map(|a| CString::new(*a).unwrap()).collect();
        let envs: Vec<CString> = envs.iter().map(|e| CString::new(*e).unwrap()).collect();
        let mut argv: Vec<*mut libc::c_char> = args.iter().map(|a| a.as_ptr().cast_mut()).collect();
        argv.push(std::ptr::null_mut());
        let mut envp: Vec<*mut libc::c_char> = envs.iter().map(|e| e.as_ptr().cast_mut()).collect();
        envp.push(std::ptr::null_mut());
        let mut pid: libc::pid_t = 0;
        // SAFETY: every pointer is to a NUL-terminated string that outlives
        // the call, and both arrays end with a null pointer.
        let rc = unsafe { libc::posix_spawn(&mut pid, prog.as_ptr(), std::ptr::null(), std::ptr::null(), argv.as_ptr(), envp.as_ptr()) };
        assert_eq!(rc, 0, "spawned");
        let child = u32::try_from(pid).unwrap();
        let first = envs.first().map(|e| e.to_string_lossy().into_owned());
        let ready = |image: &Image| {
            image.args.as_ref() == Some(&want_args) && image.env.as_ref().is_some_and(|env| !first.as_ref().is_some_and(|f| !env.contains(f)))
        };
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        let mut image = image_of(child);
        while !ready(&image) && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(10));
            image = image_of(child);
        }
        // SAFETY: kill only signals and waitpid only reaps `pid`, this
        // test's own child.
        unsafe {
            libc::kill(pid, libc::SIGKILL);
            libc::waitpid(pid, std::ptr::null_mut(), 0);
        }
        image
    }

    /// Pids no process can have (above every OS's limit), so the OS says
    /// nothing about them.
    const NO_PID: u32 = 2_000_000_000;

    /// How a process reads (#1713, #1720): its own first environment when
    /// the OS shows it, and nothing else. One the OS doesn't show (a set-uid
    /// `login` of another user's, an empty environment) is unknown, whatever
    /// a process it started says: no child vouches for its parent.
    #[test]
    fn a_process_is_read_by_its_own_environment_never_a_childs() {
        let bin = "/data/ship-nothing/ws-1";
        let behind = vec!["HOME=/h".to_string(), format!("PATH={bin}:/usr/bin:/bin"), format!("{BIN_ENV}={bin}")];
        let outside = vec!["HOME=/h".to_string()];
        let other = vec!["HOME=/h".to_string(), format!("{BIN_ENV}=/data/ship-nothing/ws-2")];
        let (shell, wrapper, child) = (NO_PID, NO_PID + 1, NO_PID + 2);
        let no_runner = |_: u32| false;
        let env_of = |pid: u32| -> Option<Vec<String>> {
            match pid {
                p if p == shell => Some(behind.clone()),
                p if p == child => Some(behind.clone()),
                _ => None,
            }
        };
        assert_eq!(read_with(shell, bin, &env_of, &no_runner), ShellRead::Behind);
        assert_eq!(read_with(wrapper, bin, &env_of, &no_runner), ShellRead::Unknown, "unreadable: a child behind the barrier doesn't vouch for it");
        let unheld = |pid: u32| -> Option<Vec<String>> { (pid == shell).then(|| outside.clone()) };
        assert_eq!(read_with(shell, bin, &unheld, &no_runner), ShellRead::Outside);
        let another = |_: u32| -> Option<Vec<String>> { Some(other.clone()) };
        assert_eq!(read_with(child, bin, &another, &no_runner), ShellRead::Outside, "another workspace's barrier");
        let empty = |pid: u32| -> Option<Vec<String>> { Some(if pid == wrapper { Vec::new() } else { behind.clone() }) };
        assert_eq!(read_with(wrapper, bin, &empty, &no_runner), ShellRead::Unknown, "an empty environment is the OS not showing it");
        // The setup runner, while it leads its session, by what it runs:
        // never by the setup script's variable, which any exec can set.
        let script = format!("{}=npm install", crate::workspace_setup::SCRIPT_ENV);
        let runner = |pid: u32| pid == shell;
        let with_script = |_: u32| -> Option<Vec<String>> { Some(vec!["HOME=/h".to_string(), script.clone()]) };
        assert_eq!(read_with(shell, bin, &unheld, &runner), ShellRead::Setup);
        assert_eq!(read_with(shell, bin, &|_: u32| -> Option<Vec<String>> { None }, &runner), ShellRead::Unknown, "the runner, its environment unread");
        assert_eq!(read_with(shell, bin, &|_: u32| -> Option<Vec<String>> { Some(Vec::new()) }, &runner), ShellRead::Unknown, "the runner, its environment empty");
        assert_eq!(read_with(shell, bin, &env_of, &runner), ShellRead::Behind);
        assert_eq!(read_with(shell, bin, &with_script, &no_runner), ShellRead::Outside, "the variable alone: an exec that set it");
        assert_eq!(read_with(child, bin, &with_script, &runner), ShellRead::Outside, "another process than the runner");
    }

    /// The barrier's variable alone isn't enough (#1751): the push rewrite,
    /// `GIT_SSH_COMMAND` and the scrub stop a push, but `gh`, `npm publish`
    /// or `vercel` meet their rules only through the shims, so a shell is
    /// behind the barrier only when every PATH it holds starts with them, as
    /// [`Barrier::terminal_env`] sets it. A shell exec'd with the variable
    /// kept and a PATH of its own (`exec env PATH=/opt/homebrew/bin:$PATH
    /// zsh`) reads outside. Pure.
    #[test]
    fn a_shell_is_behind_only_while_its_path_starts_with_the_shims() {
        let bin = "/data/ship-nothing/ws-1";
        let named = format!("{BIN_ENV}={bin}");
        let no_runner = |_: u32| false;
        let read = |path: Option<&str>, runner: &dyn Fn(u32) -> bool| {
            let mut env = vec!["HOME=/h".to_string(), named.clone()];
            env.extend(path.map(|p| format!("PATH={p}")));
            read_with(NO_PID, bin, &|_: u32| Some(env.clone()), runner)
        };
        assert_eq!(read(Some(format!("{bin}:/usr/bin:/bin").as_str()), &no_runner), ShellRead::Behind);
        assert_eq!(read(Some(bin), &no_runner), ShellRead::Behind, "the shims alone");
        for (path, why) in [
            (Some(format!("/opt/homebrew/bin:{bin}:/usr/bin")), "another folder ahead of the shims"),
            (Some("/usr/bin:/bin".to_string()), "no shims"),
            (Some(format!("{bin}-other:/usr/bin")), "a folder whose name starts with the shims'"),
            (Some(format!("{bin}/sub:/usr/bin")), "a folder under the shims'"),
            (Some(String::new()), "an empty PATH"),
            (Some(format!(":{bin}:/usr/bin")), "an empty entry first: the current folder"),
            (Some(format!(".:{bin}:/usr/bin")), "the current folder first"),
            (None, "no PATH"),
        ] {
            assert_eq!(read(path.as_deref(), &no_runner), ShellRead::Outside, "{why}");
        }
        assert_eq!(read(Some("/usr/bin:/bin"), &|_: u32| true), ShellRead::Setup, "the runner, by what it runs");
        // Every PATH entry counts (#1756): a program's `getenv` finds the
        // first, but bash and dash search the last.
        let entries = |paths: &[String]| {
            let mut env = vec![named.clone()];
            env.extend(paths.iter().map(|p| format!("PATH={p}")));
            read_with(NO_PID, bin, &|_: u32| Some(env.clone()), &no_runner)
        };
        let shims_path = format!("{bin}:/usr/bin");
        assert_eq!(entries(&["/usr/bin".to_string(), shims_path.clone()]), ShellRead::Outside, "the shims only in a second PATH entry");
        assert_eq!(entries(&[shims_path.clone(), "/opt/homebrew/bin:/usr/bin".to_string()]), ShellRead::Outside, "a second PATH entry without the shims, which sh and bash search");
        let split = vec![format!("PATH={shims_path}"), named.clone(), "PATH=/opt/homebrew/bin:/usr/bin".to_string()];
        assert_eq!(read_with(NO_PID, bin, &|_: u32| Some(split.clone()), &no_runner), ShellRead::Outside, "the barrier's variable between two PATH entries");
        assert_eq!(entries(&[shims_path.clone(), format!("{bin}:/bin")]), ShellRead::Behind, "every PATH entry starts with the shims");
        // Every terminal the app spawns behind the barrier starts with its
        // PATH, so the app's own shells read behind.
        let r = repo();
        let env = r.barrier.terminal_env(&r.path);
        let spawned: Vec<String> = env.iter().map(|(k, v)| format!("{k}={v}")).collect();
        let shims = r.barrier.bin().to_string_lossy().into_owned();
        assert_eq!(read_with(NO_PID, &shims, &|_: u32| Some(spawned.clone()), &no_runner), ShellRead::Behind);
        let empty = r.barrier.terminal_env("");
        let spawned: Vec<String> = empty.iter().map(|(k, v)| format!("{k}={v}")).collect();
        assert_eq!(read_with(NO_PID, &shims, &|_: u32| Some(spawned.clone()), &no_runner), ShellRead::Behind, "with no PATH to inherit");
    }

    /// The same, read from the OS: a process started with the barrier's
    /// variable and its PATH reads behind, one started with the variable and
    /// another folder ahead of the shims reads outside (#1751).
    #[test]
    fn a_process_with_the_shims_behind_another_folder_reads_outside() {
        let bin = "/data/ship-nothing/ws-1";
        let start = |path: String| Command::new("/bin/sleep").arg("30").env(BIN_ENV, bin).env("PATH", path).spawn().unwrap();
        let mut held = start(format!("{bin}:/usr/bin:/bin"));
        let mut reordered = start(format!("/opt/homebrew/bin:{bin}:/usr/bin:/bin"));
        let behind = settle(&|| read_shell(held.id(), bin) == ShellRead::Behind);
        let outside = settle(&|| read_shell(reordered.id(), bin) == ShellRead::Outside);
        for child in [&mut held, &mut reordered] {
            let _ = child.kill();
            let _ = child.wait();
        }
        assert!(behind, "the shims first");
        assert!(outside, "another folder ahead of the shims");
    }

    /// The setup runner is exactly `[/bin/sh, <runner>, -l]`, as the kernel
    /// runs it through its `#!` line: not the runner's path as `argv[0]`
    /// (`exec -a`), nor anywhere else among the arguments, nor a file of the
    /// same name in another folder, nor other flags. Pure.
    #[test]
    fn the_runner_is_matched_by_its_exact_arguments() {
        assert!(crate::workspace_setup::RUNNER.starts_with(&format!("#!{RUNNER_SHELL}\n")), "the runner's `#!` line names the shell matched");
        let runner = Path::new("/data/octopush/setup-runner.sh");
        let args = |v: &[&str]| v.iter().map(|a| a.to_string()).collect::<Vec<_>>();
        assert!(runs_runner(&args(&["/bin/sh", "/data/octopush/setup-runner.sh", "-l"]), runner));
        for (other, why) in [
            (&["/data/octopush/setup-runner.sh", "-i"][..], "the runner's path as argv[0] (exec -a)"),
            (&["/data/octopush/setup-runner.sh", "/data/octopush/setup-runner.sh", "-l"][..], "argv[0] isn't the runner's shell"),
            (&["/bin/zsh", "/data/octopush/setup-runner.sh", "-l"][..], "another shell"),
            (&["tail", "/data/octopush/setup-runner.sh", "-f"][..], "another program reading the runner"),
            (&["/bin/sh", "/data/octopush/setup-runner.sh"][..], "without -l"),
            (&["/bin/sh", "/data/octopush/setup-runner.sh", "-l", "-x"][..], "with more arguments"),
            (&["/bin/sh", "-c", ":", "/data/octopush/setup-runner.sh", "-l"][..], "the runner's path later among the arguments"),
            (&["/bin/sh", "/elsewhere/setup-runner.sh", "-l"][..], "the same file name in another folder"),
            (&["/bin/sh", "setup-runner.sh", "-l"][..], "the file name alone"),
            (&[][..], "no arguments"),
        ] {
            assert!(!runs_runner(&args(other), runner), "{why}");
        }
    }

    /// The runner is matched by its executable too (#1742): `argv[0]` is the
    /// caller's choice, so another program started as `exec -a /bin/sh
    /// <program> <runner> -l` isn't the runner, nor a process whose
    /// executable or arguments the OS doesn't show. `/bin/sh` is matched
    /// with its links resolved.
    #[test]
    fn the_runner_is_matched_by_its_executable_too() {
        let runner = Path::new("/data/octopush/setup-runner.sh");
        let shells = vec![PathBuf::from("/usr/bin/dash")];
        let args = Some(["/bin/sh", "/data/octopush/setup-runner.sh", "-l"].map(String::from).to_vec());
        let image = |exe: Option<&str>| Image { exe: exe.map(PathBuf::from), args: args.clone(), env: None };
        assert!(image(Some("/usr/bin/dash")).is_runner(runner, &shells));
        assert!(!image(Some("/usr/bin/python3")).is_runner(runner, &shells), "another program named /bin/sh (exec -a)");
        assert!(!image(None).is_runner(runner, &shells), "an executable the OS doesn't show");
        assert!(!Image { args: None, ..image(Some("/usr/bin/dash")) }.is_runner(runner, &shells), "arguments the OS doesn't show");
        assert!(runner_shells().contains(&std::fs::canonicalize(RUNNER_SHELL).unwrap()), "/bin/sh, links resolved");
    }

    /// #1786: a terminal's shell is named from what the OS says its process
    /// runs, never from what the app asked for: its executable, `argv[0]`
    /// telling `sh` from the bash (macOS's `/bin/sh`) or zsh that runs as
    /// it. The setup runner and the login wrapper aren't a shell yet, nor is
    /// a program that is no shell, or one the OS doesn't show.
    #[test]
    fn a_terminals_shell_is_named_from_what_it_runs() {
        let runner = Path::new("/data/octopush/setup-runner.sh");
        let shells = vec![PathBuf::from("/bin/bash")];
        let root = Path::new("/data/octopush/ship-nothing");
        let image = |exe: Option<&str>, args: &[&str]| Image {
            exe: exe.map(PathBuf::from),
            args: Some(args.iter().map(|a| a.to_string()).collect()),
            env: None,
        };
        let kind = |img: Image| shell_kind(&img, runner, &shells, root);
        assert_eq!(kind(image(Some("/bin/zsh"), &["/bin/zsh", "-l"])), Some("zsh"));
        assert_eq!(kind(image(Some("/bin/bash"), &["/bin/bash", "-l"])), Some("bash"));
        assert_eq!(kind(image(Some("/opt/homebrew/bin/bash"), &["-bash"])), Some("bash"), "a login shell's `-` dropped");
        assert_eq!(kind(image(Some("/opt/homebrew/bin/fish"), &["/opt/homebrew/bin/fish", "-l"])), Some("fish"));
        assert_eq!(kind(image(Some("/bin/ksh"), &["/bin/ksh", "-l"])), Some("ksh"));
        assert_eq!(kind(image(Some("/bin/tcsh"), &["/bin/tcsh", "-l"])), Some("tcsh"));
        assert_eq!(kind(image(Some("/usr/bin/dash"), &["/bin/sh", "-l"])), Some("dash"), "Linux's /bin/sh");
        // macOS's /bin/sh re-execs the shell it selects, argv kept.
        assert_eq!(kind(image(Some("/bin/bash"), &["/bin/sh", "-l"])), Some("sh"), "bash as sh");
        assert_eq!(kind(image(Some("/bin/zsh"), &["/bin/sh", "-l"])), Some("sh"), "zsh as sh reads no ZDOTDIR file");
        assert_eq!(kind(image(Some("/bin/zsh"), &["ksh", "-l"])), Some("ksh"), "zsh as ksh");
        assert_eq!(kind(image(Some("/usr/bin/python3"), &["/usr/bin/python3", "/usr/local/bin/xonsh", "-l"])), Some("xonsh"), "a shell that is a script");
        // What the app asked for doesn't count: argv[0] alone names nothing.
        assert_eq!(kind(image(Some("/usr/bin/tmux"), &["zsh", "-l"])), None, "no shell");
        assert_eq!(kind(image(Some("/bin/sleep"), &["/bin/sleep", "100"])), None, "no shell");
        assert_eq!(kind(image(None, &["/bin/zsh", "-l"])), None, "an executable the OS doesn't show");
        assert_eq!(kind(Image { exe: Some(PathBuf::from("/bin/zsh")), args: None, env: None }), Some("zsh"), "arguments the OS doesn't show");
        // The setup runner, still leading its terminal, isn't a shell yet.
        assert_eq!(kind(image(Some("/bin/bash"), &["/bin/sh", "/data/octopush/setup-runner.sh", "-l"])), None, "the runner");
        // Nor the login wrapper, which hands over to the real shell.
        let wrapper = "/data/octopush/ship-nothing/shell-ab12/login";
        assert_eq!(kind(image(Some("/bin/bash"), &["/bin/sh", wrapper, "-l"])), None, "the wrapper, through its #! line");
        assert_eq!(kind(image(Some("/bin/bash"), &[wrapper, "-l"])), None, "the wrapper, on its own");
        assert_eq!(kind(image(Some("/bin/bash"), &["/bin/sh", "/elsewhere/shell-ab12/login", "-l"])), Some("sh"), "another folder's login");
        assert_eq!(kind(image(Some("/bin/bash"), &["/bin/sh", "/data/octopush/ship-nothing/ws-ab12/login", "-l"])), Some("sh"), "not a wrapper folder");
    }

    /// #1786: the sweep names a terminal's shell to its pane once per shell
    /// process, and only one the barrier has no wrapper for: a zsh is named
    /// (so not asked again) but not told. A process that isn't a shell yet
    /// is asked again. A new shell, a reattach, or a terminal forgotten,
    /// names it again.
    #[test]
    fn an_unwrapped_shell_is_named_once_per_shell() {
        let bin = "/data/ship-nothing/ws-1";
        let env: HashMap<String, String> = [(BIN_ENV.to_string(), bin.to_string())].into();
        let asked = std::cell::Cell::new(0);
        let fish = |_: u32| {
            asked.set(asked.get() + 1);
            Some("fish")
        };
        let mut ledger = Ledger::default();
        ledger.spawned("term-1", &env, NO_PID, None);
        assert_eq!(ledger.unwrapped("term-1", None, fish), None, "no process named");
        assert_eq!(ledger.unwrapped("term-1", Some(NO_PID), |_| None), None, "not a shell yet");
        assert_eq!(ledger.unwrapped("term-1", Some(NO_PID), fish), Some("fish"), "named once it is a shell");
        for _ in 0..5 {
            assert_eq!(ledger.unwrapped("term-1", Some(NO_PID), fish), None, "once per shell");
        }
        assert_eq!(asked.get(), 1, "a shell named isn't read again");
        assert_eq!(ledger.unwrapped("term-1", Some(NO_PID - 1), fish), Some("fish"), "another shell process");
        ledger.reattached("term-1");
        assert_eq!(ledger.unwrapped("term-1", Some(NO_PID - 1), fish), Some("fish"), "a reattach names it again");
        ledger.restarted("term-1", &env, NO_PID - 1, None);
        assert_eq!(ledger.unwrapped("term-1", Some(NO_PID - 1), fish), Some("fish"), "a restart names it again");
        ledger.forget("term-1");
        assert_eq!(ledger.unwrapped("term-1", Some(NO_PID - 1), fish), Some("fish"), "a forgotten terminal is named again");

        // zsh's files, and bash's, sh's and dash's through the login
        // wrapper (#1788), put the shims back: named, never told.
        for (i, shell) in WRAPPED_SHELLS.iter().copied().enumerate() {
            let id = format!("term-w{i}");
            assert_eq!(ledger.unwrapped(&id, Some(NO_PID), |_| Some(shell)), None, "{shell} is wrapped");
            assert_eq!(ledger.unwrapped(&id, Some(NO_PID), fish), None, "{shell}: named already, not read again");
        }
        assert_eq!(ledger.unwrapped("term-ksh", Some(NO_PID), |_| Some("ksh")), Some("ksh"), "ksh has no wrapper");
    }

    /// What a process runs reads back from the OS while it runs it, and
    /// stops reading so once it execs another program: the setup runner
    /// handing over to the login shell, or an exec typed into it. Only the
    /// runner itself, leading its session, is the setup runner: not the
    /// same arguments in a process that doesn't lead its session, not a
    /// session leader that names the runner's path elsewhere in its
    /// arguments, not another folder's file of the same name. A
    /// `KERN_PROCARGS2` buffer parses to the executable and its arguments.
    #[test]
    fn what_a_process_runs_reads_back_until_it_execs() {
        use std::os::unix::process::CommandExt;
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join(crate::workspace_setup::RUNNER_FILE);
        let file_arg = file.to_string_lossy().into_owned();
        let elsewhere = tempfile::tempdir().unwrap();
        let marker = dir.path().join("exec-now");
        // Each process says it runs what it was started with by leaving a
        // file named after its pid, so no read races its exec (#1760).
        let signal = format!(": > '{}/started-'$$", dir.path().display());
        std::fs::write(&file, format!("#!/bin/sh\n{signal}\nwhile [ ! -e '{}' ]; do /bin/sleep 0.05; done\nexec /bin/sleep 30\n", marker.display())).unwrap();
        // Each leads its session, as the PTY daemon's shells do.
        let lead = |cmd: &mut Command| {
            // SAFETY: setsid is async-signal-safe.
            unsafe {
                cmd.pre_exec(|| if libc::setsid() == -1 { Err(std::io::Error::last_os_error()) } else { Ok(()) });
            }
            cmd.spawn().unwrap()
        };
        // As the kernel runs it through its `#!` line (and without exec'ing
        // a file just written, which another test's fork can hold open).
        let mut runner = lead(Command::new("/bin/sh").arg(&file).arg("-l"));
        let mut follower = Command::new("/bin/sh").arg(&file).arg("-l").spawn().unwrap();
        let looping = format!("{signal}; while :; do /bin/sleep 0.05; done");
        let looping = looping.as_str();
        let mut named = lead(Command::new("/bin/sh").arg0(&file).arg("-c").arg(looping));
        let mut later = lead(Command::new("/bin/sh").arg("-c").arg(looping).arg(&file).arg("-l"));
        let pid = runner.id();
        // Read once each has signalled, and its arguments are what it was
        // started with.
        let signalled = |pid: u32| settle(&|| dir.path().join(format!("started-{pid}")).exists());
        let started = |pid: u32, want: &[&str]| signalled(pid) && settle(&|| image_of(pid).args.is_some_and(|a| a == want));
        let reads_as = |pid: u32, runner: &Path| is_runner(pid, &image_of(pid), runner);
        let runs = signalled(pid) && settle(&|| reads_as(pid, &file));
        let other = reads_as(pid, &elsewhere.path().join(crate::workspace_setup::RUNNER_FILE));
        let ready = started(follower.id(), &["/bin/sh", file_arg.as_str(), "-l"])
            && started(named.id(), &[file_arg.as_str(), "-c", looping])
            && started(later.id(), &["/bin/sh", "-c", looping, file_arg.as_str(), "-l"]);
        let follows = reads_as(follower.id(), &file);
        let as_argv0 = reads_as(named.id(), &file);
        let later_on = reads_as(later.id(), &file);
        let leaders = [named.id(), later.id()].iter().all(|p| session_of(*p) == Some(*p));
        std::fs::write(&marker, "").unwrap();
        let handed_over = settle(&|| !reads_as(pid, &file));
        for child in [&mut runner, &mut follower, &mut named, &mut later] {
            let _ = child.kill();
            let _ = child.wait();
        }
        assert!(runs, "the runner, leading its session, reads as the runner");
        assert!(!other, "another folder's file of the same name doesn't match");
        assert!(ready, "each runs what it was started with");
        assert!(!follows, "the runner's arguments, not leading its session");
        assert!(leaders, "the other processes lead their sessions");
        assert!(!as_argv0, "a session leader named after the runner (exec -a)");
        assert!(!later_on, "a session leader with the runner's path later among its arguments");
        assert!(handed_over, "after its exec it runs another program");
        let buf = procbuf(2, "/bin/sh", "sh\0/data/octopush/setup-runner.sh\0A=1\0\0");
        assert_eq!(
            procargs_args(&buf),
            Some(vec!["/bin/sh".to_string(), "sh".to_string(), "/data/octopush/setup-runner.sh".to_string()])
        );
    }

    /// The app's own setup terminal isn't restarted while it is still the
    /// setup runner (#1725): a restart would kill its script and start a
    /// plain login shell that never runs it again. It is judged once the
    /// runner hands over to the login shell. One from before the posture
    /// changed is restarted as any other. And the warning that the app's
    /// own shell is restarted is logged once per restart, however many
    /// times it is asked before the restart happens.
    #[test]
    fn the_apps_setup_terminal_is_judged_once_its_script_ends() {
        let bin = "/data/ship-nothing/ws-1";
        let env: HashMap<String, String> = [(BIN_ENV.to_string(), bin.to_string())].into();
        let setup = |_: u32, _: &str| ShellRead::Setup;
        let outside = |_: u32, _: &str| ShellRead::Outside;
        let runner_path = crate::workspace_setup::runner_path();
        let runner = runner_path.to_str();
        let mut ledger = Ledger::default();
        ledger.spawned("setup-1", &env, NO_PID, runner);
        for _ in 0..20 {
            assert!(!ledger.must_restart("setup-1", Some(NO_PID), bin, setup), "its script may be running");
        }
        assert!(!ledger.warned.lock().contains("setup-1"), "nothing to warn about yet");
        assert!(ledger.spared.lock().contains("setup-1"), "the spare warned about, once");
        assert!(Ledger::default().must_restart("setup-1", Some(NO_PID), bin, setup), "one from before the posture");
        // Only the app's own shell spawned as the runner, behind this same
        // barrier, while it holds the terminal, is spared: a terminal the
        // app started another shell in reads as the runner only once an
        // exec runs it, before or after the first read.
        let elsewhere_runner = Path::new("/elsewhere").join(crate::workspace_setup::RUNNER_FILE);
        for (shell, why) in [(None, "the login shell"), (Some("/bin/sh"), "another shell"), (elsewhere_runner.to_str(), "another folder's runner")] {
            let mut plain = Ledger::default();
            plain.spawned("setup-1", &env, NO_PID, shell);
            assert!(plain.must_restart("setup-1", Some(NO_PID), bin, setup), "{why}: not spawned as the runner");
            assert!(plain.spared.lock().is_empty(), "{why}: not spared");
        }
        let other: HashMap<String, String> = [(BIN_ENV.to_string(), "/data/ship-nothing/ws-2".to_string())].into();
        let mut elsewhere = Ledger::default();
        elsewhere.spawned("setup-1", &other, NO_PID, runner);
        assert!(elsewhere.must_restart("setup-1", Some(NO_PID), bin, setup), "recorded under another barrier");
        let mut replaced = Ledger::default();
        replaced.spawned("setup-1", &env, NO_PID, runner);
        assert!(replaced.must_restart("setup-1", Some(NO_PID + 7), bin, setup), "its recorded shell no longer holds the terminal");
        // A leader that isn't the runner (an exec that set the setup
        // script's variable and dropped the barrier's) is judged at once.
        let script = format!("{}=sleep 600", crate::workspace_setup::SCRIPT_ENV);
        let exec_env = |_: u32| -> Option<Vec<String>> { Some(vec!["HOME=/h".to_string(), script.clone()]) };
        let exec_read = |p: u32, b: &str| read_with(p, b, &exec_env, &|_: u32| false);
        let mut execed = Ledger::default();
        execed.spawned("setup-1", &env, NO_PID, runner);
        assert!(execed.must_restart("setup-1", Some(NO_PID), bin, exec_read), "not the runner: judged at once");
        // Spared as the runner, then read as anything else (it handed over),
        // then as the runner again (an exec of the runner itself, dropping
        // the barrier): never spared again, until a new shell is spawned.
        let afters: [fn(u32, &str) -> ShellRead; 3] = [|_, _| ShellRead::Behind, |_, _| ShellRead::Outside, |_, _| ShellRead::Unknown];
        for after in afters {
            let mut reexec = Ledger::default();
            reexec.spawned("setup-1", &env, NO_PID, runner);
            assert!(!reexec.must_restart("setup-1", Some(NO_PID), bin, setup), "spared as the runner");
            let _ = reexec.must_restart("setup-1", Some(NO_PID), bin, after);
            assert!(reexec.must_restart("setup-1", Some(NO_PID), bin, setup), "the runner exec'd after the hand-over: judged at once");
            reexec.spawned("setup-1", &env, NO_PID + 3, runner);
            assert!(reexec.spared.lock().is_empty(), "a new shell clears the spare's warning");
            assert!(!reexec.must_restart("setup-1", Some(NO_PID + 3), bin, setup), "a new shell is spared again");
            assert!(reexec.spared.lock().contains("setup-1"), "and warned about again");
            reexec.forget("setup-1");
            assert!(reexec.handed_over.lock().is_empty(), "forgotten");
        }
        // Read once right after the spawn (#1742): the app's runner starts
        // behind the barrier, so a first read that isn't the runner's ends
        // the spare, though every later read is (an exec into the runner
        // without the barrier's variable, before the sweep's first read).
        let firsts: [fn(u32, &str) -> ShellRead; 3] = [|_, _| ShellRead::Behind, |_, _| ShellRead::Outside, |_, _| ShellRead::Unknown];
        for first in firsts {
            let mut early = Ledger::default();
            early.spawned("setup-1", &env, NO_PID, runner);
            // Another pid than the shell noted is neither read nor marked
            // (#1751): not even under the noted shell's own pid.
            early.first_read("setup-1", NO_PID + 9, |_, _| panic!("only the noted shell is read"));
            assert!(early.handed_over.lock().is_empty(), "another pid: nothing marked");
            assert!(!early.must_restart("setup-1", Some(NO_PID), bin, setup), "another pid's read: still spared");
            early.spawned("setup-1", &env, NO_PID, runner);
            early.first_read("setup-1", NO_PID, first);
            assert!(early.must_restart("setup-1", Some(NO_PID), bin, setup), "re-exec'd into the runner before the sweep: judged");
        }
        let mut from_start = Ledger::default();
        from_start.spawned("setup-1", &env, NO_PID, runner);
        from_start.first_read("setup-1", NO_PID, setup);
        assert!(!from_start.must_restart("setup-1", Some(NO_PID), bin, setup), "the runner from the first read on: spared");
        let mut plain = Ledger::default();
        plain.spawned("setup-1", &env, NO_PID, Some("/bin/sh"));
        plain.first_read("setup-1", NO_PID, |_, _| panic!("only a shell spawned as the runner is read"));
        // The script ended: the login shell reads outside, so it is
        // restarted once, warned about once.
        assert!(ledger.must_restart("setup-1", Some(NO_PID), bin, outside));
        assert!(ledger.warned.lock().contains("setup-1"), "warned");
        assert!(ledger.must_restart("setup-1", Some(NO_PID), bin, outside), "asked again before the restart");
        ledger.restarted("setup-1", &env, NO_PID + 1, None);
        assert!(!ledger.warned.lock().contains("setup-1"), "the restart clears the mark");
        assert!(ledger.spared.lock().is_empty(), "and the spare's");
        assert!(!ledger.must_restart("setup-1", Some(NO_PID + 1), bin, setup));
        assert!(!ledger.must_restart("setup-1", Some(NO_PID + 1), bin, outside), "once per posture");
    }

    /// The OS doesn't show a process of another user's: it reads as
    /// unknown, never as outside (macOS: launchd, root's).
    #[cfg(target_os = "macos")]
    #[test]
    fn a_process_the_os_wont_show_reads_as_unknown() {
        if image_of(1).env.is_some() {
            return; // run as root, which reads every process
        }
        assert_eq!(read_shell(1, "/data/ship-nothing/ws-1"), ShellRead::Unknown);
    }

    /// The loop of #1713, as the sweep and every spawn or reattach ask it:
    /// the OS never says how the terminal's shell started (its first
    /// environment can't be read). Asked 20 times, the shell the app spawned
    /// behind the barrier is never restarted, unless the OS says outright it
    /// started outside (#1720: once), and one from before the posture
    /// changed is restarted once; a spawn outside the barrier puts the
    /// terminal back, so the next posture change restarts it once more.
    #[test]
    fn a_shell_the_os_cant_read_is_restarted_at_most_once_per_posture() {
        let bin = "/data/ship-nothing/ws-1";
        let env: HashMap<String, String> = [(BIN_ENV.to_string(), bin.to_string())].into();
        let unknown = |_: u32, _: &str| ShellRead::Unknown;
        let outside = |_: u32, _: &str| ShellRead::Outside;
        // The sweep: each time the daemon names the shell that runs, and a
        // restart puts a fresh one in its place.
        let sweep = |ledger: &mut Ledger, pid: &mut u32, read: &dyn Fn(u32, &str) -> ShellRead| -> usize {
            let mut restarts = 0;
            for _ in 0..20 {
                if ledger.must_restart("term-1", Some(*pid), bin, read) {
                    restarts += 1;
                    *pid += 1;
                    ledger.restarted("term-1", &env, *pid, None);
                }
            }
            restarts
        };
        // Spawned by the app behind the barrier ("Test this ticket").
        let mut ledger = Ledger::default();
        let mut pid = NO_PID;
        ledger.spawned("term-1", &env, pid, None);
        assert_eq!(sweep(&mut ledger, &mut pid, &unknown), 0, "the app's own shell");
        let behind = |_: u32, _: &str| ShellRead::Behind;
        assert_eq!(sweep(&mut ledger, &mut pid, &behind), 0);
        // Its environment replaced (same pid): read, restarted once, and the
        // restarted mark keeps it from looping.
        let read_ours = std::cell::Cell::new(None);
        let spy = |p: u32, b: &str| {
            read_ours.set(Some(p));
            outside(p, b)
        };
        assert_eq!(sweep(&mut ledger, &mut pid, &spy), 1, "the app's own shell, read outside: once");
        assert_eq!(read_ours.get(), Some(pid), "the app's own shell is the one read");
        assert_eq!(sweep(&mut ledger, &mut pid, &unknown), 0);
        // From before the posture changed (or before the app restarted).
        let mut ledger = Ledger::default();
        assert_eq!(sweep(&mut ledger, &mut pid, &unknown), 1, "unreadable: once");
        let mut ledger = Ledger::default();
        assert_eq!(sweep(&mut ledger, &mut pid, &outside), 1, "outside: once, behind the barrier");
        // Even if the daemon then names another process for it every time.
        let mut renamed = 0;
        for _ in 0..20 {
            pid += 1;
            if ledger.must_restart("term-1", Some(pid), bin, unknown) {
                renamed += 1;
            }
        }
        assert_eq!(renamed, 0, "never twice for one posture");
        // A spawn outside the barrier (the mission delivered meanwhile) and
        // the posture changes again: restarted once more.
        ledger.spawned("term-1", &HashMap::new(), pid, None);
        assert_eq!(sweep(&mut ledger, &mut pid, &outside), 1, "the next posture change");
        // A shell that reads behind the barrier is never restarted.
        let behind = |_: u32, _: &str| ShellRead::Behind;
        assert_eq!(sweep(&mut Ledger::default(), &mut pid, &behind), 0);
        // Another workspace's barrier is another posture.
        assert!(ledger.must_restart("term-1", Some(pid), "/data/ship-nothing/ws-2", outside));
        ledger.forget("term-1");
        assert!(ledger.must_restart("term-1", Some(pid), bin, unknown), "a deleted terminal is forgotten");
    }

    /// The daemon names a terminal by its shell, and the shell is judged,
    /// never a job typed into it (#1713): here the process named is a
    /// short-lived foreground job started without the barrier's variable
    /// (as a shell's startup runs `jenv rehash`), in the session of a shell
    /// that started behind the barrier. While the job runs and once it has
    /// ended, the shell is left alone, by the ledger and by the OS alike;
    /// without either, it is restarted at most once. The job runs until the
    /// test ends it: one that ended on a timer could end before the reads
    /// that need it running, on a loaded runner (#1742).
    #[test]
    fn a_foreground_job_without_the_barrier_never_restarts_its_shell() {
        use std::os::unix::process::CommandExt;
        let bin = "/data/ship-nothing/ws-1";
        let env: HashMap<String, String> = [(BIN_ENV.to_string(), bin.to_string())].into();
        let mut shell = Command::new("/bin/sh");
        shell
            .arg("-c")
            .arg(format!("/usr/bin/env -u {BIN_ENV} /bin/sleep 120 & echo $!; wait; /bin/sleep 30"))
            .env(BIN_ENV, bin)
            .env("PATH", format!("{bin}:/usr/bin:/bin"))
            .stdout(std::process::Stdio::piped());
        // SAFETY: setsid is async-signal-safe; the shell leads its session,
        // as the PTY daemon's do.
        unsafe {
            shell.pre_exec(|| if libc::setsid() == -1 { Err(std::io::Error::last_os_error()) } else { Ok(()) });
        }
        let mut shell = shell.spawn().unwrap();
        let leader = shell.id();
        let mut line = String::new();
        std::io::BufRead::read_line(&mut std::io::BufReader::new(shell.stdout.take().unwrap()), &mut line).unwrap();
        let job: u32 = line.trim().parse().unwrap();
        assert!(settle(&|| read_shell(job, bin) == ShellRead::Outside), "the job alone reads as outside");
        assert!(settle(&|| started_behind(leader, bin)), "the shell started behind the barrier");
        assert_eq!(session_of(job), Some(leader));
        // While the job runs.
        let mut ours = Ledger::default();
        ours.spawned("term-1", &env, leader, None);
        assert!(!ours.must_restart("term-1", Some(job), bin, read_shell), "the app's own shell");
        assert!(settle(&|| !Ledger::default().must_restart("term-1", Some(job), bin, read_shell)), "the shell read, not the job");
        // Once it has ended, the daemon still naming it. The shell's `wait`
        // reaps it.
        let pid = libc::pid_t::try_from(job).unwrap();
        // SAFETY: kill only signals; `job` is this test's own grandchild,
        // still running in the shell's session (asserted above).
        unsafe { libc::kill(pid, libc::SIGKILL) };
        assert!(settle(&|| session_of(job).is_none()), "the job ends");
        assert!(!ours.must_restart("term-1", Some(job), bin, read_shell), "the app's own shell holds the terminal");
        let mut fresh = Ledger::default();
        let mut restarts = 0;
        for _ in 0..20 {
            if fresh.must_restart("term-1", Some(job), bin, read_shell) {
                restarts += 1;
                fresh.restarted("term-1", &env, NO_PID, None);
            }
        }
        assert_eq!(restarts, 1, "a gone process is unknown: restarted once at most");
        let _ = shell.kill();
        let _ = shell.wait();
    }

    /// The app's own shell holds its terminal only while it leads its
    /// session (#1720): once it has ended it loses its trust, and a process
    /// the daemon names in another session doesn't inherit it.
    #[test]
    fn a_recorded_shell_holds_its_terminal_only_while_it_leads_its_session() {
        use std::os::unix::process::CommandExt;
        let mut shell = Command::new("/bin/sleep");
        shell.arg("30");
        // SAFETY: setsid is async-signal-safe; the shell leads its session,
        // as the PTY daemon's do.
        unsafe {
            shell.pre_exec(|| if libc::setsid() == -1 { Err(std::io::Error::last_os_error()) } else { Ok(()) });
        }
        let mut shell = shell.spawn().unwrap();
        let ours = shell.id();
        assert!(settle(&|| session_of(ours) == Some(ours)), "the shell leads its session");
        // This test's own process runs in another session.
        let elsewhere = std::process::id();
        assert_ne!(session_of(elsewhere), Some(ours));
        assert!(Ledger::holds(ours, Some(ours)));
        assert!(Ledger::holds(ours, Some(NO_PID)), "a job that ended");
        assert!(!Ledger::holds(ours, Some(elsewhere)), "a process in another session doesn't inherit its trust");
        let _ = shell.kill();
        let _ = shell.wait();
        assert_eq!(session_of(ours), None, "the shell has ended");
        assert!(!Ledger::holds(ours, Some(NO_PID)), "an ended shell loses its trust");
        assert!(!Ledger::holds(ours, None), "an ended shell loses its trust");
        assert!(!Ledger::holds(ours, Some(elsewhere)));
    }

    /// Who called is the nearest of Octopush's programs above the call
    /// (#2155): the PTY daemon, a person's shell; the app or a run's worker, a
    /// stage. A run's mark comes first, and what the OS doesn't show is held.
    #[test]
    fn who_called_is_the_nearest_octopush_program_above() {
        // Each chain from the call up to the first process, as the kernel
        // names them: at most 15 characters.
        let who = |chain: &[&str], run: bool, terminal: bool| {
            let parent = |pid: u32| {
                let i = usize::try_from(pid).unwrap().checked_sub(100)?;
                let above = if i + 1 == chain.len() { 1 } else { pid + 1 };
                chain.get(i).filter(|name| !name.is_empty()).map(|name| (above, name.to_string()))
            };
            caller_of(100, run, terminal, &parent)
        };
        let daemon = &"octopush-pty-server"[..15];
        let worker = &"octopush-run-worker"[..15];
        for terminal in [false, true] {
            for (chain, by) in [
                (&["octopush-mcp", "zsh", daemon][..], Caller::Person),
                (&["octopush-mcp", "sh", "claude", "zsh", daemon, "octopush"], Caller::Person),
                (&["octopush-mcp", "bash", "octopush"], Caller::Stage),
                (&["octopush-mcp", "bash", "Octopush"], Caller::Stage),
                (&["octopush-mcp", "sh", "claude", "sandbox-exec", worker], Caller::Stage),
                (&["octopush-mcp", "claude", "octopush", "node", "zsh", daemon], Caller::Stage),
                // None of them above, and a process the OS doesn't show.
                (&["octopush-mcp", "zsh", "login"], if terminal { Caller::Person } else { Caller::Stage }),
                (&["octopush-mcp", "zsh", "", daemon], if terminal { Caller::Untold } else { Caller::Stage }),
                (&["bash"; ANCESTORS_MAX + 1], if terminal { Caller::Untold } else { Caller::Stage }),
            ] {
                assert_eq!(who(chain, false, terminal), by, "{chain:?}, terminal {terminal}");
                assert_eq!(who(chain, true, terminal), Caller::Stage, "{chain:?} of a run");
            }
        }
        // Only the one that isn't known is told what isn't held.
        for (by, told) in [(Caller::Person, "No."), (Caller::Stage, "No."), (Caller::Untold, "No. Open a new terminal to run it.")] {
            assert_eq!(by.told("No.".into()), told);
        }
        // The names are the programs' own, and the kernel answers for them.
        assert!("octopush-pty-server".starts_with(DAEMON_NAME) && "octopush-run-worker".starts_with(WORKER_NAME));
        for bin in ["octopush-pty-server", "octopush-run-worker"] {
            assert!(include_str!("../Cargo.toml").contains(&format!("name = \"{bin}\"")), "{bin}");
        }
        let mut child = Command::new("sleep").arg("30").spawn().unwrap();
        assert!(settle(&|| parent_of(child.id()).is_some_and(|(_, name)| name == "sleep")), "{:?}", parent_of(child.id()));
        assert_eq!(parent_of(child.id()).unwrap().0, std::process::id());
        child.kill().unwrap();
        child.wait().unwrap();
        assert!(parent_of(u32::MAX).is_none());
    }

    /// A stage's processes carry the run's mark and never a terminal's, so
    /// their calls are held even in an app started from an old terminal, and
    /// a terminal's environment carries its own and no run's.
    #[test]
    fn a_stages_processes_carry_the_runs_mark() {
        let r = repo();
        let mut sync = Command::new("true");
        sync.env(BIN_ENV, r.barrier.bin());
        r.barrier.apply(&mut sync, &r.path);
        let mut stage = tokio::process::Command::new("true");
        stage.env(BIN_ENV, r.barrier.bin());
        r.barrier.apply_tokio(&mut stage, &r.path, None);
        for command in [&sync, stage.as_std()] {
            let set = |name: &str| command.get_envs().find(|(k, _)| *k == name).and_then(|(_, v)| v.map(|v| v.to_string_lossy().into_owned()));
            assert_eq!((set(RUN_ENV).as_deref(), set(BIN_ENV)), (Some("1"), None));
        }
        assert!(include_str!("orchestrator/boundary.rs").contains(".env(crate::ship_barrier::RUN_ENV, \"1\");"), "a First build's too");
        let env = r.barrier.terminal_env(&r.path);
        assert!(env.contains_key(BIN_ENV) && !env.contains_key(RUN_ENV));
        let mut background = HashMap::new();
        r.barrier.daemon_env(&mut background);
        assert!(!background.contains_key(RUN_ENV), "a background command of Talk's is a person's");
        // Held with the mark, whoever is above: this test's own process tree.
        assert!(!r.run("git push origin main").0 && !r.pushed());
    }

    /// The barrier's part of a terminal's environment comes out whole, and
    /// nothing of the person's own does.
    #[test]
    fn an_environment_loses_the_barriers_part_and_no_other() {
        let r = repo();
        let root = r.barrier.bin().parent().unwrap().to_path_buf();
        let own: HashMap<String, String> = [
            ("PATH", "/opt/tools:/usr/bin:/bin"),
            ("HOME", "/home/sample"),
            ("EDITOR", "vi"),
            ("GIT_CONFIG_COUNT", "2"),
            ("GIT_CONFIG_KEY_0", "user.name"),
            ("GIT_CONFIG_VALUE_0", "Sample"),
            ("GIT_CONFIG_KEY_1", "credential.helper"),
            ("GIT_CONFIG_VALUE_1", "store"),
            ("CARGO_REGISTRY_GLOBAL_CREDENTIAL_PROVIDERS", "cargo:token"),
        ]
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .into();
        let mut behind = own.clone();
        behind.extend(r.barrier.env_with(&own["PATH"], own.get("GIT_CONFIG_COUNT").map(String::as_str), &|name| own.get(name).cloned()));
        let terminal = r.barrier.terminal_env("");
        for name in [BIN_ENV, ASKPASS_ENV, SCRIPT_SHELL_KEPT_ENV, SSH_KEPT_ENV, LOGIN_ENV, "ZDOTDIR"] {
            behind.insert(name.to_string(), terminal[name].clone());
        }
        behind.insert(USER_ZDOTDIR.to_string(), "/home/sample/zsh".to_string());
        behind.insert("BASH_ENV".to_string(), r.barrier.shell_dir.join(BASH_ENV_FILE).to_string_lossy().into_owned());
        behind.insert("NPM_TOKEN".to_string(), String::new());
        let apply = |mut env: HashMap<String, String>| {
            for (name, value) in unheld_env(&env.clone(), &root) {
                match value {
                    Some(value) => env.insert(name, value),
                    None => env.remove(&name),
                };
            }
            env
        };
        let mut want = own.clone();
        want.insert("ZDOTDIR".to_string(), "/home/sample/zsh".to_string());
        assert_eq!(apply(behind.clone()), want);
        // What the person set since stays, a token included.
        for (name, value) in [("GIT_ASKPASS", "/home/sample/ask"), ("GIT_SSH_COMMAND", "ssh -v"), ("NPM_TOKEN", "npm_since"), ("GLAB_CONFIG_DIR", "/home/sample/glab")] {
            behind.insert(name.to_string(), value.to_string());
            want.insert(name.to_string(), value.to_string());
        }
        assert_eq!(apply(behind), want);
        // An environment that was never behind it doesn't change.
        assert_eq!(apply(own.clone()), own);
    }

    /// A terminal opened before no mission put it behind the barrier (#2155),
    /// kept by the PTY daemon: what is typed there goes through at once. A
    /// push reaches the remote, a tool's program gets the person's arguments
    /// and an environment with nothing of the barrier's, `claude` starts with
    /// no guard, and the hook of a Claude Code session already running there
    /// lets an MCP tool and any command through. The same line as a run's
    /// stage is still refused, in the same terminal too.
    #[test]
    #[serial_test::serial]
    fn a_terminal_from_before_holds_nothing_and_a_stage_still_does() {
        use std::os::unix::fs::PermissionsExt;
        let Some(bash) = real(&["/bin/bash", "/usr/bin/bash"]) else { return };
        let d = crate::talk_procs::e2e::boot();
        let client = crate::pty_client::DaemonClient::connect_to(d.sock.to_str().unwrap()).unwrap();
        let r = repo();
        let tools = r.ws.parent().unwrap().join("tools");
        std::fs::create_dir_all(&tools).unwrap();
        for name in ["gh", "claude"] {
            let tool = tools.join(name);
            std::fs::write(&tool, "#!/bin/sh\necho \"ran $(basename \"$0\") $*\"\nenv | grep -c ship-nothing\n").unwrap();
            std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let helper = crate::test_support::mcp_bin();
        // The shims know the stand-ins alone, so not even a failing run
        // starts this Mac's own Claude Code.
        let path = format!("{}:{}", tools.display(), r.path);
        let barrier = Barrier::install(&r.ws.parent().unwrap().join("root-before"), &r.ws, &path, &helper).unwrap();
        let payload = |file: &str, tool: &str, input: serde_json::Value| {
            let file = r.ws.parent().unwrap().join(format!("{file}.json"));
            std::fs::write(&file, serde_json::json!({ "tool_name": tool, "tool_input": input }).to_string()).unwrap();
            file.display().to_string()
        };
        let ticket = payload("ticket", "mcp__tracker__get_issue", serde_json::json!({ "key": "ENG-42" }));
        let expands = payload("expands", "Bash", serde_json::json!({ "command": "b=$(git branch); echo $b | cat" }));
        let push = payload("push", "Bash", serde_json::json!({ "command": "cd sub && git push origin main" }));
        let guard = |flags: &str, file: &str| format!("'{}' guard {flags} < '{file}'", helper.display());
        // A stage of a run whose worker is from before the mark: the same
        // commands, under a process with the worker's name.
        let worker = tools.join("octopush-run-worker");
        std::fs::copy(bash, &worker).unwrap();
        std::fs::set_permissions(&worker, std::fs::Permissions::from_mode(0o755)).unwrap();
        let script = r.ws.parent().unwrap().join("typed.sh");
        let mut lines = vec![
            "echo \"path=${PATH%%:*}\"".to_string(),
            format!("env {RUN_ENV}=1 git push -q origin main; echo \"stage=$?\""),
            format!("env {RUN_ENV}=1 {}; echo guarded-stage", guard("--terminal", &ticket)),
            format!("{}; echo guarded-crew", guard("", &ticket)),
        ];
        if cfg!(target_os = "linux") {
            lines.push(format!("'{}' -c 'git push -q origin main; echo \"worker=$?\"'", worker.display()));
        }
        lines.extend([
            "git ls-remote origin | wc -l | tr -d ' '".to_string(),
            "git push -q origin main; echo \"pushed=$?\"".to_string(),
            // Only the stand-ins may run, never this Mac's own programs.
            format!(
                "for t in gh claude; do [ \"$(PATH=\"${{PATH#*:}}\" command -v $t)\" = '{}'/$t ] || {{ echo not-the-stand-in; exit 3; }}; done",
                tools.display()
            ),
            "gh pr comment 7 --body done".to_string(),
            "claude --model opus 'test the ticket'".to_string(),
            format!("{}; echo ticket-went-through", guard("--terminal", &ticket)),
            format!("{}; echo command-went-through", guard("--terminal", &expands)),
            format!("{}; echo push-went-on", guard("--terminal", &push)),
            "exit".to_string(),
        ]);
        std::fs::write(&script, lines.join("\n")).unwrap();
        let mut env = barrier.terminal_env(&path);
        let home = r.ws.parent().unwrap().join("pty-home-before");
        std::fs::create_dir_all(&home).unwrap();
        // After `/etc/profile`, which can put a folder of its own first.
        std::fs::write(home.join(".bash_profile"), format!("export PATH='{}':\"$PATH\"\n", tools.display())).unwrap();
        env.insert("HOME".to_string(), home.to_string_lossy().into_owned());
        env.insert("SHELL".to_string(), bash.to_string());
        let text = typed_in_a_terminal(&client, "before", &r.ws.to_string_lossy(), &env, spawn_shell(&env, None).as_deref(), &format!(". '{}'\n", script.display()));
        let after = |mark: &str| text.split_once(mark).unwrap_or_else(|| panic!("{mark}: {text}")).1;
        assert!(after("path=").starts_with(&barrier.bin().display().to_string()), "the shims are first there: {text}");
        // As a run's stage: held.
        assert!(text.contains("Octopush refused `git`") && text.contains("stage=1"), "{text}");
        assert!(after("stage=1").split("guarded-stage").next().unwrap().contains("\"permissionDecision\":\"deny\""), "{text}");
        assert!(after("guarded-stage").split("guarded-crew").next().unwrap().contains("\"permissionDecision\":\"deny\""), "a stage's own hook: {text}");
        if cfg!(target_os = "linux") {
            assert!(text.contains("worker=1"), "{text}");
        }
        // As the person: through.
        assert!(text.contains("pushed=0"), "{text}");
        assert!(r.pushed(), "the remote has the branch");
        for ran in ["ran gh pr comment 7 --body done", "ran claude --model opus test the ticket"] {
            let next = after(ran).lines().nth(1).unwrap_or_default().trim().to_string();
            assert_eq!(next, "0", "{ran}, with nothing of the barrier's: {text}");
        }
        assert_eq!(after("ran claude").matches("permissionDecision").count(), 0, "{text}");
        assert!(text.contains("ticket-went-through") && text.contains("command-went-through"), "{text}");
        assert!(!after("ran claude").split("command-went-through").next().unwrap().contains("systemMessage"), "{text}");
        // Its own deny rules are Claude Code's to apply; the line says what
        // lifts them.
        let said = after("command-went-through").split("push-went-on").next().unwrap();
        assert!(said.contains("systemMessage") && said.contains("claude --continue"), "{text}");
    }

    /// What terminal `id` shows for `typed` until it ends.
    fn typed_in_a_terminal(client: &crate::pty_client::DaemonClient, id: &str, cwd: &str, env: &HashMap<String, String>, shell: Option<&str>, typed: &str) -> String {
        use crate::pty_client::TermEvent;
        client.spawn(id, cwd, env, shell, 24, 4000).unwrap();
        let rx = client.attach(id, 0).unwrap();
        client.write(id, typed.as_bytes()).unwrap();
        let mut out = Vec::new();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(90);
        while std::time::Instant::now() < deadline {
            match rx.recv_timeout(std::time::Duration::from_millis(200)) {
                Ok(TermEvent::Data { bytes, .. }) => out.extend(bytes),
                Ok(TermEvent::Exit { .. }) | Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
                _ => {}
            }
        }
        let _ = client.remove(id);
        String::from_utf8_lossy(&out).into_owned()
    }

    /// A terminal opened before its mission came to ship nothing (#1275) is
    /// restarted behind the barrier where the OS says it sat, with nothing
    /// typed into it; once behind it, or in a workspace that delivers, it is
    /// left alone.
    #[test]
    #[serial_test::serial]
    fn a_terminal_from_before_the_posture_is_restarted_where_it_sat() {
        let d = crate::talk_procs::e2e::boot();
        let client = crate::pty_client::DaemonClient::connect_to(d.sock.to_str().unwrap()).unwrap();
        let r = repo();
        let sub = r.ws.join("sub");
        std::fs::create_dir_all(&sub).unwrap();
        let sub = std::fs::canonicalize(&sub).unwrap();
        let old = client.spawn("term-1", sub.to_str().unwrap(), &HashMap::new(), Some("/bin/sh"), 24, 80).unwrap();
        // The daemon names the shell as it forks it: wait until it runs there.
        // A busy CI runner can take seconds to get there (#1409), so the
        // ceiling is generous (`settle`) and each wait is asserted where it
        // ends.
        assert!(
            settle(&|| crate::talk_shell::process_cwd(old).is_some_and(|c| std::fs::canonicalize(c).ok().as_deref() == Some(sub.as_path()))),
            "the old shell never settled in {}",
            sub.display()
        );
        let env = r.barrier.terminal_env(&r.path);
        let bin = r.barrier.bin().to_string_lossy().into_owned();
        assert!(!started_behind(old, &bin));
        let ws = r.ws.to_string_lossy().into_owned();
        let mut ledger = Ledger::default();
        assert_eq!(
            restart_unheld(&client, &mut ledger, "term-1", &HashMap::new(), &ws, Some("/bin/sh"), read_shell).unwrap(),
            None,
            "a workspace that delivers"
        );
        let (pid, cwd) = restart_unheld(&client, &mut ledger, "term-1", &env, &ws, Some("/bin/sh"), read_shell).unwrap().expect("restarted");
        assert_ne!(pid, old);
        assert_eq!(std::fs::canonicalize(&cwd).unwrap(), sub, "where the old shell sat");
        assert!(settle(&|| started_behind(pid, &bin)), "the new shell starts behind the barrier");
        let still_runs = || client.list_terminals().unwrap().into_iter().any(|t| t.id == "term-1" && t.running && t.pid == Some(pid));
        // The loop of #1713: the OS can fail to say how a shell started (for
        // a moment, #1490, or for good), and the app asks every 2 seconds.
        // The shell the app put behind the barrier is its own, so no answer
        // restarts it, sweep after sweep.
        let unknown = |_: u32, _: &str| ShellRead::Unknown;
        for _ in 0..10 {
            assert_eq!(restart_unheld(&client, &mut ledger, "term-1", &env, &ws, Some("/bin/sh"), unknown).unwrap(), None);
            assert_eq!(restart_unheld(&client, &mut ledger, "term-1", &env, &ws, Some("/bin/sh"), read_shell).unwrap(), None);
        }
        assert!(still_runs(), "a shell behind the barrier stays");
        // After the app restarts it knows none of its shells: one the OS
        // can't say about is restarted once, and only once.
        let mut fresh = Ledger::default();
        let (again, _) = restart_unheld(&client, &mut fresh, "term-1", &env, &ws, Some("/bin/sh"), unknown).unwrap().expect("restarted once");
        for _ in 0..10 {
            assert_eq!(restart_unheld(&client, &mut fresh, "term-1", &env, &ws, Some("/bin/sh"), unknown).unwrap(), None);
        }
        assert!(client.list_terminals().unwrap().into_iter().any(|t| t.id == "term-1" && t.running && t.pid == Some(again)));
        // The app's own path takes it from there.
        let commands = include_str!("commands.rs");
        assert!(commands.contains("state.pty.lock().restart_or_attach("));
        assert!(commands.contains("let pty = state.pty.lock();\n    if !pty.must_restart(&t.id, t.pid, bin) {"), "the sweep asks the same ledger");
        assert!(commands.contains("pty.tell_unwrapped(app.clone(), &t.id, t.pid);"), "and names a shell it leaves to its pane (#1786)");
        assert_eq!(commands.matches("state.pty.lock().restart_judged(").count(), 2, "and its verdict stands for both kinds of terminal");
        assert!(include_str!("lib.rs").contains("crate::commands::restart_unheld_terminals(&handle);"));
        let _ = client.remove("term-1");
    }

    /// A git named by its full path pushes neither over ssh nor with a saved
    /// credential (#1275 review): `GIT_SSH_COMMAND` names the ssh shim in
    /// every barrier environment, which outranks a remote's ssh `pushurl`
    /// host and the config's `core.sshCommand`, and the shim refuses
    /// `git-receive-pack`; over https the empty credential helper keeps a
    /// saved credential away, and the token is gone. Without the barrier
    /// the config's ssh command runs and the helper hands its password out.
    #[test]
    fn a_git_by_full_path_pushes_neither_over_ssh_nor_with_a_saved_credential() {
        use std::os::unix::fs::PermissionsExt;
        let r = repo();
        let real = r.real_git();
        let executable = |path: &Path, body: String| {
            std::fs::write(path, body).unwrap();
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
        };
        let ssh_ran = r.ws.join("ssh-ran");
        let fake_ssh = r.ws.join("fake-ssh");
        executable(&fake_ssh, format!("#!/bin/sh\ntouch '{}'\nexit 1\n", ssh_ran.display()));
        git(&r.ws, &["config", "remote.origin.pushurl", "ssh://git@ssh.example.invalid/sample/project.git"]);
        git(&r.ws, &["config", "core.sshCommand", fake_ssh.to_str().unwrap()]);
        let (ok, out) = r.run(&format!("'{}' push origin main", real.display()));
        assert!(!ok && out.contains("Octopush refused `ssh`"), "{out}");
        assert!(!ssh_ran.exists() && !r.pushed(), "{out}");
        let (_, out) = r.run("printf %s \"$GIT_SSH_COMMAND\"");
        assert_eq!(out, r.barrier.ssh_command());
        // Without the barrier, the config's ssh command runs.
        Command::new(&real)
            .args(["push", "origin", "main"])
            .current_dir(&r.ws)
            .env_remove("GIT_SSH_COMMAND")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .stdin(std::process::Stdio::null())
            .output()
            .unwrap();
        assert!(ssh_ran.exists(), "the test's ssh config is real");
        // Over https: a helper the repository's config names, holding a
        // password, isn't asked, and no token is in the environment.
        let helper_ran = r.ws.join("helper-ran");
        let helper = r.ws.join("helper");
        executable(&helper, format!("#!/bin/sh\ntouch '{}'\necho username=sample-user\necho password=ghp_saved_token\n", helper_ran.display()));
        git(&r.ws, &["config", "credential.helper", &format!("!{}", helper.display())]);
        let fill = "printf 'protocol=https\\nhost=example.com\\n\\n' |";
        let (_, out) = r.run(&format!("{fill} GIT_TERMINAL_PROMPT=0 '{}' credential fill", real.display()));
        assert!(!out.contains("ghp_saved_token") && !helper_ran.exists(), "{out}");
        let (_, out) = r.run("printf '%s|%s' \"${GITHUB_TOKEN-unset}\" \"${GH_TOKEN-unset}\"");
        assert_eq!(out, "unset|unset");
        let mut plain = Command::new(&real);
        plain
            .args(["credential", "fill"])
            .current_dir(&r.ws)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_TERMINAL_PROMPT", "0")
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped());
        let mut child = plain.spawn().unwrap();
        {
            use std::io::Write;
            child.stdin.take().unwrap().write_all(b"protocol=https\nhost=example.com\n\n").unwrap();
        }
        let out = child.wait_with_output().unwrap();
        assert!(String::from_utf8_lossy(&out.stdout).contains("ghp_saved_token"), "the test's helper is real");
    }

    /// A spawn behind the barrier has no token, the askpass refuser, and the
    /// shims first on PATH; one without it keeps what it inherits.
    #[test]
    fn the_barrier_scrubs_tokens_and_puts_the_shims_first() {
        let r = repo();
        let probe = "printf '%s|%s|%s|%s' \"${GITHUB_TOKEN-unset}\" \"${NPM_TOKEN-unset}\" \"${PATH%%:*}\" \"$GIT_ASKPASS\"";
        let (ok, out) = r.run(probe);
        assert!(ok, "{out}");
        assert_eq!(out, format!("unset|unset|{}|{}", r.barrier.bin.display(), r.barrier.askpass.display()));
        let (ok, out) = r.run("GIT_TERMINAL_PROMPT=0 \"$GIT_ASKPASS\" 'Password: '");
        assert!(!ok && out.contains("ships nothing"), "{out}");
    }

    /// #1790: a token is never kept and never given back. No blind is a
    /// [`SCRUBBED`] token, and each names shimmed tools; a spawn keeps the
    /// user's value of a blind's switch only, whatever else the user had
    /// set, and nothing when they had none or had the barrier's own value;
    /// a shim's allowed call gets its tool's switches back (the user's
    /// value, or unset), one the user set since stays as it is, another
    /// tool's stay, and every token and kept copy of one is unset. Pure.
    #[test]
    fn a_token_is_never_kept_nor_given_back() {
        let b = fixed_barrier();
        for blind in BLINDS {
            assert!(!SCRUBBED.contains(&blind.name), "{} is a token", blind.name);
            assert!(!blind.tools.is_empty() && blind.tools.iter().all(|t| SHIMMED.contains(t)), "{}", blind.name);
        }
        let everything = |name: &str| Some(format!("/users/own/{name}"));
        let env: HashMap<String, String> = b.env_with("/usr/bin", None, &everything).into_iter().collect();
        for name in SCRUBBED {
            assert!(!env.contains_key(&kept_name(name)) && !env.contains_key(*name), "{name}");
        }
        for (name, value) in b.blind_pairs() {
            assert_eq!(env.get(name), Some(&value), "{name}");
            assert_eq!(env.get(&kept_name(name)), Some(&format!("/users/own/{name}")), "{name}");
        }
        assert_eq!(env.keys().filter(|k| k.starts_with(KEPT_PREFIX)).count(), BLINDS.len(), "{env:?}");
        let nothing = b.env_with("/usr/bin", None, &|_| None);
        assert!(!nothing.iter().any(|(k, _)| k.starts_with(KEPT_PREFIX)), "{nothing:?}");
        let pairs = b.blind_pairs();
        let own = b.env_with("/usr/bin", None, &|name| pairs.iter().find(|(n, _)| *n == name).map(|(_, v)| v.clone()));
        assert!(!own.iter().any(|(k, _)| k.starts_with(KEPT_PREFIX)), "{own:?}");

        let back = |tool: &str, env: &HashMap<String, String>| -> HashMap<String, Option<String>> {
            given_back(tool, &b.blind, &|name| env.get(name).map(Into::into))
                .into_iter()
                .map(|(name, value)| (name, value.map(|v| v.to_string_lossy().into_owned())))
                .collect()
        };
        let podman = back("podman", &env);
        assert_eq!(podman.get("REGISTRY_AUTH_FILE"), Some(&Some("/users/own/REGISTRY_AUTH_FILE".to_string())));
        assert!(!podman.contains_key("CARGO_REGISTRY_CREDENTIAL_PROVIDER"), "another tool's blind stays");
        for name in scrubbed_names() {
            assert_eq!(podman.get(&name), Some(&None), "{name}");
        }
        let nothing: HashMap<String, String> = nothing.into_iter().collect();
        assert_eq!(back("cargo", &nothing).get("CARGO_REGISTRY_GLOBAL_CREDENTIAL_PROVIDERS"), Some(&None), "unset when the user had none");
        let mut since = env.clone();
        since.insert("REGISTRY_AUTH_FILE".to_string(), "/for/this/call".to_string());
        assert!(!back("podman", &since).contains_key("REGISTRY_AUTH_FILE"), "one the user set for this call stays");
        for tool in ["gh", "npm", "claude", "git"] {
            assert!(back(tool, &env).values().all(|v| v.is_none()), "{tool} has no blind, and no token comes back");
        }
    }

    /// #1790: one generator renders the blinds into every finish step there
    /// is (zsh's; the POSIX one bash, sh, dash and the setup prelude read;
    /// Talk's lines and report): each sets every blind and counts one that
    /// isn't held by itself, and unsets and counts as a token a kept copy of
    /// one. cargo's refuser is one absolute path with no space. gh, and npm
    /// and pnpm (#2041), aren't blinded. Pure.
    #[test]
    fn every_finish_step_sets_and_counts_every_blind() {
        let b = fixed_barrier();
        let zsh = zsh_finish(&b.blind_pairs());
        let files: HashMap<String, String> = shell_files(&b).into_iter().collect();
        let finish = &files[FINISH_FILE];
        let talk = b.shell_lines().join("\n");
        let report = b.report_line("n0");
        for (name, value) in b.blind_pairs() {
            let quoted = sh_quote(&value);
            assert!(zsh.contains(&format!("{} {quoted}", sh_quote(name))), "zsh sets {name}");
            assert!(finish.contains(&finish_blind_lines(name, &value)), "finish.sh sets {name}");
            assert!(finish.contains(&format!("if [ \"${{{name}-}}\" != {quoted} ]; then __octo_b=$((__octo_b + 1)); fi")), "finish.sh counts {name}");
            assert!(talk.contains(&format!("\\builtin export {name}={quoted};")), "Talk sets {name}");
            assert!(report.contains(&format!("[ \"${{{name}-}}\" = {quoted} ] || __octo_bx=$((__octo_bx+1));")), "Talk counts {name}");
        }
        assert!(zsh.contains("for name value in \"${blinds[@]}\"; do [[ ${(P)name} == \"$value\" ]] || loose=$(( loose + 1 )); done"));
        for name in SCRUBBED {
            let kept = kept_name(name);
            assert!(zsh.contains(&kept) && finish.contains(&kept) && talk.contains(&kept), "{kept}");
        }
        for blind in BLINDS.iter().filter(|blind| blind.tools.contains(&"cargo")) {
            assert_eq!(blind.value(&b.blind), REFUSING_PROVIDER, "{}", blind.name);
        }
        assert!(!REFUSING_PROVIDER.contains(' '));
        let names: Vec<&str> = BLINDS.iter().map(|blind| blind.name).collect();
        assert_eq!(names, ["GLAB_CONFIG_DIR", "REGISTRY_AUTH_FILE", "CARGO_REGISTRY_CREDENTIAL_PROVIDER", "CARGO_REGISTRY_GLOBAL_CREDENTIAL_PROVIDERS"]);
    }

    /// #1790: Talk's lines and report in a real bash, after a profile's
    /// commands: the blinds set, a switch the profile set kept, and one it
    /// marked readonly counted by itself, which refuses nothing; a kept copy
    /// of a token counts as a token when it can't be unset.
    #[test]
    fn a_talk_shell_counts_a_blind_that_isnt_held_and_refuses_nothing_for_it() {
        let r = repo();
        let run = |profile: &str| -> (BarrierReport, String) {
            let probe = format!("printf 'glab=%s|%s\\n' \"${{GLAB_CONFIG_DIR-unset}}\" \"${{{KEPT_PREFIX}GLAB_CONFIG_DIR-unset}}\"");
            let script = format!("__OCTORS=$(printf '\\036')\n{profile}\n{}\n{}\n{probe}\n", r.barrier.shell_lines().join("\n"), r.barrier.report_line("n0"));
            let out = Command::new("/bin/bash").arg("-c").arg(&script).env_clear().env("PATH", "/usr/bin:/bin").output().unwrap();
            let text = String::from_utf8_lossy(&out.stdout).into_owned();
            let report = BarrierReport::read(&text, "n0").unwrap_or_else(|| panic!("no report: {text:?} {:?}", String::from_utf8_lossy(&out.stderr)));
            (report, text.lines().find_map(|l| l.strip_prefix("glab=")).unwrap_or_default().to_string())
        };
        let blind = r.barrier.blind.display().to_string();
        let (report, glab) = run(":");
        assert_eq!((report.missing(), report.tokens, report.blinds, glab), (None, 0, 0, format!("{blind}|unset")));
        let (report, glab) = run("export GLAB_CONFIG_DIR=/home/me/glab");
        assert_eq!((report.missing(), report.blinds, glab), (None, 0, format!("{blind}|/home/me/glab")));
        let (report, glab) = run(READONLY_BLIND);
        assert_eq!((report.missing(), report.tokens, report.blinds), (None, 0, 1), "its own count, and nothing refused: {glab}");
        let (report, _) = run(&format!("readonly {}=ghp_kept", kept_name("GH_TOKEN")));
        assert_eq!((report.tokens, report.blinds), (1, 0));
        assert!(report.missing().unwrap().contains("1 token is still set"));
        // A report from before the blinds has none.
        let before = BarrierReport::read("\u{1e}\u{1e}OCTO_BARRIER_n0:1:0:1:1\u{1e}\u{1e}", "n0").unwrap();
        assert_eq!((before.blinds, before.missing()), (0, None));
    }

    /// #1790: the installed blind folder is read-only, beside the shims, a
    /// folder a first-build stage reads, and its file holds no sign-in; the
    /// blinded tools this Mac has are named, each once, and a terminal's
    /// environment names none when it has none.
    #[test]
    fn the_install_writes_the_blind_folder() {
        use std::os::unix::fs::PermissionsExt;
        let r = repo();
        let blind = &r.barrier.blind;
        assert_eq!(std::fs::metadata(blind).unwrap().permissions().mode() & 0o777, 0o555);
        assert!(r.barrier.folders().contains(blind));
        let files: Vec<String> = std::fs::read_dir(blind).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        assert_eq!(files, [BLIND_AUTH], "no glab config, nothing else");
        assert_eq!(std::fs::read_to_string(blind.join(BLIND_AUTH)).unwrap().trim(), "{\"auths\":{}}");

        let tmp = tempfile::TempDir::new().unwrap();
        let tools = tmp.path().join("tools");
        std::fs::create_dir_all(&tools).unwrap();
        let install = |path: &Path| {
            Barrier::install(&tmp.path().join("root"), &tmp.path().join("ws"), &path.to_string_lossy(), &crate::test_support::mcp_bin()).unwrap()
        };
        let none = install(&tools);
        assert!(!none.terminal_env("/usr/bin").contains_key(BLINDED_ENV));
        for tool in ["cargo", "podman", "npm"] {
            std::fs::write(tools.join(tool), "#!/bin/sh\n").unwrap();
            std::fs::set_permissions(tools.join(tool), std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        assert_eq!(install(&tools).terminal_env("/usr/bin").get(BLINDED_ENV).map(String::as_str), Some("podman cargo"));
        unlock(tmp.path());
    }

    /// #1790: a blinded tool by its full path finds the barrier's switch; by
    /// name, for a call the check allows, the user's, or the one set for
    /// that call. No token set since comes back for any shim, `claude`'s
    /// included.
    #[test]
    fn a_shim_gives_back_its_tools_switch_and_no_token() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::TempDir::new().unwrap();
        let (ws, tools) = (tmp.path().join("ws"), tmp.path().join("tools"));
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::create_dir_all(&tools).unwrap();
        let said = "printf '%s|%s\\n' \"${REGISTRY_AUTH_FILE-unset}\" \"${GITHUB_TOKEN-unset}\"";
        for (tool, script) in [("podman", said.to_string()), ("claude", format!("if [ \"$1\" = --version ]; then echo '2.1.400 (Claude Code)'; else {said}; fi"))] {
            std::fs::write(tools.join(tool), format!("#!/bin/sh\n{script}\n")).unwrap();
            std::fs::set_permissions(tools.join(tool), std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let path = format!("{}:/usr/bin:/bin", tools.display());
        let barrier = Barrier::install(&tmp.path().join("root"), &ws, &path, &crate::test_support::mcp_bin()).unwrap();
        let run = |script: &str| {
            let mut command = Command::new("/bin/sh");
            command.args(["-c", script]).current_dir(&ws);
            crate::orchestrator::cli_runner::with_login_shell_env(&[("REGISTRY_AUTH_FILE", "/home/me/auth.json")], || barrier.apply(&mut command, &path));
            let out = command.output().unwrap();
            format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr)).trim().to_string()
        };
        let auth = barrier.blind.join(BLIND_AUTH).display().to_string();
        assert_eq!(run(&format!("'{}/podman' images", tools.display())), format!("{auth}|unset"), "by its full path");
        assert_eq!(run("podman images"), "/home/me/auth.json|unset", "by name");
        assert_eq!(run("REGISTRY_AUTH_FILE=/mine podman images"), "/mine|unset", "set for the call");
        assert_eq!(run("GITHUB_TOKEN=ghp_since podman images"), "/home/me/auth.json|unset", "no token");
        assert_eq!(run("GITHUB_TOKEN=ghp_since claude -p hi"), format!("{auth}|unset"), "no token for Claude Code, and podman's blind stays");
        unlock(tmp.path());
    }

    /// #1790: after the user's files, a terminal's finish step (the POSIX
    /// one, and zsh's where zsh is) sets every blind, keeps a switch the
    /// user's files set for the shim to give back, and unsets a kept copy of
    /// a token, which no code of the barrier writes; in an interactive shell
    /// it reports one it couldn't set by itself.
    #[test]
    fn a_terminals_finish_step_blinds_and_keeps_the_users_switch() {
        let r = repo();
        let home = r._tmp.path().join("home");
        std::fs::create_dir_all(&home).unwrap();
        let probe = format!(
            "printf '%s|%s|%s|%s' \"${{GLAB_CONFIG_DIR-unset}}\" \"${{{KEPT_PREFIX}GLAB_CONFIG_DIR-unset}}\" \"${{CARGO_REGISTRY_GLOBAL_CREDENTIAL_PROVIDERS-unset}}\" \"${{{KEPT_PREFIX}GH_TOKEN-unset}}\""
        );
        let want = format!("{}|/home/me/glab|{REFUSING_PROVIDER}|unset", r.barrier.blind.display());
        let finish = r.barrier.shell_dir.join(FINISH_FILE);
        let mut shells = vec![("/bin/sh", format!(". '{}'; {probe}", finish.display()))];
        if Path::new("/bin/zsh").exists() {
            shells.push(("/bin/zsh", format!("source '{}'; {probe}", r.barrier.zdotdir.join(".zlogin").display())));
        }
        for (shell, script) in shells {
            let out = Command::new(shell)
                .arg("-c")
                .arg(&script)
                .env_clear()
                .envs(r.barrier.terminal_env("/usr/bin:/bin"))
                .env("HOME", &home)
                // What a profile would have exported.
                .env("GLAB_CONFIG_DIR", "/home/me/glab")
                .env("CARGO_REGISTRY_GLOBAL_CREDENTIAL_PROVIDERS", "cargo:token")
                .env(kept_name("GH_TOKEN"), "ghp_kept_by_mistake")
                .output()
                .unwrap();
            assert_eq!(String::from_utf8_lossy(&out.stdout), want, "{shell}: {}", String::from_utf8_lossy(&out.stderr));
        }
        for (profile, loose) in [("", 0), (READONLY_BLIND, 1)] {
            let child = Command::new("/bin/bash")
                .args(["--noprofile", "--norc", "-i", "-c", &format!("{profile}. '{}'", finish.display())])
                .env_clear()
                .envs(r.barrier.terminal_env("/usr/bin:/bin"))
                .env("HOME", &home)
                .env(NONCE_ENV, "n1")
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::null())
                .spawn()
                .unwrap();
            let pid = child.id();
            let out = child.wait_with_output().unwrap().stdout;
            let report = ReportScanner::new("n1", pid).feed(&out).unwrap_or_else(|| panic!("no report: {:?}", String::from_utf8_lossy(&out)));
            assert_eq!((report.missing(), report.held.blinds), (None, loose), "{profile:?}");
        }
    }

    /// A loopback HTTP listener for the blinds' tests (#1790): it records
    /// every request it gets, head and body, and answers each with
    /// `answer(port, path)`, so a real tool's request is seen without any
    /// network.
    struct Listener {
        port: u16,
        seen: std::sync::Arc<parking_lot::Mutex<Vec<u8>>>,
    }

    impl Listener {
        fn saw(&self, needle: &str) -> bool {
            String::from_utf8_lossy(&self.seen.lock()).contains(needle)
        }
    }

    fn listen(answer: fn(u16, &str) -> (u16, String)) -> Listener {
        let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = server.local_addr().unwrap().port();
        let seen = std::sync::Arc::new(parking_lot::Mutex::new(Vec::new()));
        let log = seen.clone();
        std::thread::spawn(move || {
            for stream in server.incoming() {
                let Ok(stream) = stream else { continue };
                let log = log.clone();
                std::thread::spawn(move || serve(stream, port, &log, answer));
            }
        });
        Listener { port, seen }
    }

    /// One connection of [`listen`]'s: each request's head and body logged,
    /// then answered, until the client closes it.
    fn serve(mut stream: std::net::TcpStream, port: u16, log: &parking_lot::Mutex<Vec<u8>>, answer: fn(u16, &str) -> (u16, String)) {
        use std::io::{Read, Write};
        let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(10)));
        loop {
            let mut head = Vec::new();
            let mut byte = [0u8; 1];
            while !head.ends_with(b"\r\n\r\n") {
                match stream.read(&mut byte) {
                    Ok(1) => head.push(byte[0]),
                    _ => return,
                }
            }
            log.lock().extend_from_slice(&head);
            let text = String::from_utf8_lossy(&head).into_owned();
            let length = text
                .lines()
                .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").and_then(|v| v.trim().parse::<usize>().ok()))
                .unwrap_or(0);
            let mut body = vec![0u8; length.min(1 << 22)];
            if stream.read_exact(&mut body).is_err() {
                return;
            }
            log.lock().extend_from_slice(&body);
            let path = text.split_whitespace().nth(1).unwrap_or("/").to_string();
            let (status, reply) = answer(port, &path);
            let sent = write!(stream, "HTTP/1.1 {status} Test\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{reply}", reply.len());
            if sent.is_err() {
                return;
            }
        }
    }

    /// A tool a blind's test runs by its full path, found on this machine's
    /// PATH outside the shims. On CI it must be there: a test that returns
    /// early proves nothing.
    fn real_tool(name: &str) -> Option<PathBuf> {
        let path = std::env::var("PATH").unwrap_or_default();
        let found = RealDirs::new(&path, Path::new("/nonexistent-workspace"), Path::new("/nonexistent-root")).find(name);
        assert!(found.is_some() || std::env::var_os("CI").is_none(), "{name} isn't on this CI runner's PATH");
        found
    }

    /// #1790: cargo by its full path publishes to a loopback registry with
    /// the token its credentials file holds (the control). Behind the
    /// barrier the global provider list is `/usr/bin/false` alone, so cargo
    /// gets no token and sends none. A provider the user's config sets for
    /// that one registry outranks the list, and the token is still sent:
    /// the partial blind docs/FEATURES.md states, pinned here.
    #[test]
    fn cargo_by_full_path_finds_no_token_behind_the_blind_but_a_registry_provider_outranks_it() {
        let Some(cargo) = std::env::var_os("CARGO").map(PathBuf::from).or_else(|| real_tool("cargo")) else { return };
        let r = repo();
        let registry = listen(|port, path| {
            if path.ends_with("/config.json") {
                (200, format!("{{\"dl\":\"http://127.0.0.1:{port}/dl\",\"api\":\"http://127.0.0.1:{port}\"}}"))
            } else if path.starts_with("/api/") {
                (403, "{\"errors\":[{\"detail\":\"refused by the test registry\"}]}".to_string())
            } else {
                (404, String::new())
            }
        });
        let cargo_home = r._tmp.path().join("cargo-home");
        let krate = r._tmp.path().join("crate");
        std::fs::create_dir_all(&cargo_home).unwrap();
        std::fs::create_dir_all(krate.join("src")).unwrap();
        std::fs::write(cargo_home.join("credentials.toml"), "[registries.loop]\ntoken = \"cargo_saved_token_1790\"\n").unwrap();
        std::fs::write(
            krate.join("Cargo.toml"),
            "[package]\nname = \"octopush-blind-probe\"\nversion = \"0.1.0\"\nedition = \"2021\"\ndescription = \"probe\"\nlicense = \"MIT\"\n\n[workspace]\n",
        )
        .unwrap();
        std::fs::write(krate.join("src").join("lib.rs"), "").unwrap();
        let index = format!("[registries.loop]\nindex = \"sparse+http://127.0.0.1:{}/index/\"\n", registry.port);
        let path = std::env::var("PATH").unwrap_or_default();
        let publish = |config: &str, blinded: bool| {
            std::fs::write(cargo_home.join("config.toml"), config).unwrap();
            registry.seen.lock().clear();
            let mut command = Command::new(&cargo);
            command
                .args(["publish", "--registry", "loop", "--no-verify", "--allow-dirty"])
                .current_dir(&krate)
                .env_clear()
                .env("PATH", &path)
                .env("CARGO_HOME", &cargo_home)
                .env("CARGO_TARGET_DIR", r._tmp.path().join("target"))
                .env("CARGO_NET_RETRY", "0")
                .stdin(std::process::Stdio::null());
            for name in ["HOME", "RUSTUP_HOME", "RUSTUP_TOOLCHAIN"] {
                if let Some(value) = std::env::var_os(name) {
                    command.env(name, value);
                }
            }
            if blinded {
                command.envs(r.barrier.env(&path, None));
            }
            let out = command.output().unwrap();
            (out.status.success(), format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr)))
        };
        let (_, out) = publish(&index, false);
        assert!(registry.saw("cargo_saved_token_1790"), "the control: the token arrives without the blind: {out}");
        let (ok, out) = publish(&index, true);
        assert!(!ok && !registry.saw("cargo_saved_token_1790"), "the blind: no token sent: {out}");
        let own = format!("{index}credential-provider = \"cargo:token\"\n");
        let (_, out) = publish(&own, true);
        assert!(registry.saw("cargo_saved_token_1790"), "a registry's own provider outranks the blind: {out}");
    }

    /// A CLI stage's process: `apply_stage_env` with the barrier puts the
    /// shims first on the stage's PATH, removes the tokens and adds the push
    /// rewrite; without one the env is exactly what it was.
    #[test]
    fn a_cli_stage_starts_behind_the_barrier() {
        use crate::orchestrator::cli_runner::{apply_stage_env, CliDialect};
        let r = repo();
        let envs = |barrier: Option<(&Barrier, &str)>| {
            let mut command = tokio::process::Command::new("claude");
            command.env("PATH", "/usr/bin:/bin");
            apply_stage_env(&mut command, CliDialect::Claude, "claude-sonnet-5", None, false, None, barrier);
            command
                .as_std()
                .get_envs()
                .map(|(k, v)| (k.to_string_lossy().into_owned(), v.map(|v| v.to_string_lossy().into_owned())))
                .collect::<HashMap<String, Option<String>>>()
        };
        let plain = envs(None);
        let behind = envs(Some((&r.barrier, "/usr/bin:/bin")));
        assert_eq!(plain.get("PATH"), Some(&Some("/usr/bin:/bin".to_string())));
        assert!(!plain.contains_key("GITHUB_TOKEN") && !plain.contains_key("GIT_ASKPASS"), "{plain:?}");
        assert_eq!(behind.get("PATH"), Some(&Some(r.barrier.path("/usr/bin:/bin"))));
        assert_eq!(behind.get("GITHUB_TOKEN"), Some(&None), "removed from the stage's env");
        assert!(behind.values().any(|v| v.as_deref() == Some(rewrite_key().as_str())), "{behind:?}");
        for (k, v) in plain.iter().filter(|(k, _)| k.as_str() != "PATH") {
            assert_eq!(behind.get(k), Some(v), "{k}");
        }
        // A switch the user's profile sets is kept (#1790), though the app's
        // own environment doesn't have it: for a stage, and for a command
        // Talk runs outside its shell.
        let kept = kept_name("GLAB_CONFIG_DIR");
        let blind = Some(r.barrier.blind.to_string_lossy().into_owned());
        crate::orchestrator::cli_runner::with_login_shell_env(&[("GLAB_CONFIG_DIR", "/home/me/glab")], || {
            let stage = envs(Some((&r.barrier, "/usr/bin:/bin")));
            let mut command = Command::new("/bin/bash");
            r.barrier.apply(&mut command, "/usr/bin:/bin");
            let one_off: HashMap<String, Option<String>> =
                command.get_envs().map(|(k, v)| (k.to_string_lossy().into_owned(), v.map(|v| v.to_string_lossy().into_owned()))).collect();
            for env in [stage, one_off] {
                assert_eq!((env.get("GLAB_CONFIG_DIR"), env.get(&kept)), (Some(&blind), Some(&Some("/home/me/glab".to_string()))));
            }
        });
    }

    /// The real program is never one inside the workspace or the shims'
    /// root, nor a relative PATH entry.
    #[test]
    fn the_real_program_is_found_outside_the_workspace() {
        let tmp = tempfile::TempDir::new().unwrap();
        let ws = tmp.path().join("ws");
        let root = tmp.path().join("root");
        let outside = tmp.path().join("outside");
        for dir in [ws.join("node_modules/.bin"), root.join("ws-x"), outside.clone()] {
            std::fs::create_dir_all(&dir).unwrap();
            let tool = dir.join("tool");
            std::fs::write(&tool, "#!/bin/sh\n").unwrap();
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let path = format!(
            "node_modules/.bin:{}:{}:{}:{}",
            ws.join("node_modules/.bin").display(),
            root.join("ws-x").display(),
            tmp.path().display(),
            outside.display()
        );
        let link = tmp.path().join("tool");
        std::os::unix::fs::symlink(ws.join("node_modules/.bin/tool"), &link).unwrap();
        assert_eq!(resolve_real("tool", &path, &ws, &root), Some(outside.join("tool")), "a link into the workspace doesn't count");
        assert_eq!(resolve_real("missing", &path, &ws, &root), None);
    }

    /// The shim folder holds only the shims, read-only; a changed or added
    /// file is put back as it was.
    #[test]
    fn the_shim_folder_is_read_only_and_put_back() {
        use std::os::unix::fs::PermissionsExt;
        let r = repo();
        let bin = r.barrier.bin.clone();
        let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&bin), 0o555);
        assert_eq!(mode(&bin.join("git")), 0o555);
        let names: std::collections::HashSet<String> =
            std::fs::read_dir(&bin).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        assert_eq!(names, SHIMMED.iter().map(|s| s.to_string()).collect::<std::collections::HashSet<String>>());
        assert!(std::fs::write(bin.join("git"), "#!/bin/sh\nexit 0\n").is_err(), "a shim is writable");
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::set_permissions(bin.join("git"), std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::write(bin.join("git"), "#!/bin/sh\nexit 0\n").unwrap();
        std::fs::write(bin.join("curl"), "#!/bin/sh\nexit 0\n").unwrap();
        let again = Barrier::install(bin.parent().unwrap(), &r.ws, &r.path, &crate::test_support::mcp_bin()).unwrap();
        assert_eq!(again, r.barrier);
        assert!(std::fs::read_to_string(bin.join("git")).unwrap().contains(HELPER_MODE), "the shim wasn't put back");
        assert!(!bin.join("curl").exists(), "an added file stayed");
        assert_eq!(mode(&bin), 0o555);
    }

    /// No test asks the machine who called, and no test process can become
    /// another program (#2155): asked in a terminal of Octopush's, the answer
    /// would be the person running the tests. `octopush-mcp`'s `main` is the
    /// one place that asks.
    #[test]
    fn only_the_helpers_main_asks_who_called() {
        fn rust_files(dir: &Path, found: &mut Vec<PathBuf>) {
            for entry in std::fs::read_dir(dir).unwrap().flatten() {
                let path = entry.path();
                if path.is_dir() {
                    rust_files(&path, found);
                } else if path.extension().is_some_and(|e| e == "rs") {
                    found.push(path);
                }
            }
        }
        let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut files = Vec::new();
        rust_files(&src, &mut files);
        assert!(files.len() > 50, "the crate's sources");
        // Written in two parts, so this test isn't a use itself.
        let asks = ["ship_barrier::", "caller()"].concat();
        let uses: Vec<(String, usize)> = files
            .iter()
            .map(|f| (f.strip_prefix(&src).unwrap().to_string_lossy().into_owned(), std::fs::read_to_string(f).unwrap().matches(&asks).count()))
            .filter(|(_, n)| *n > 0)
            .collect();
        assert_eq!(uses, [("bin/octopush-mcp/main.rs".to_string(), 2)]);
        let main = std::fs::read_to_string(src.join("bin/octopush-mcp/main.rs")).unwrap();
        let body = &main[main.find("\nfn main() {").unwrap()..];
        assert_eq!(body[..body.find("\n}\n").unwrap()].matches(&asks).count(), 2, "both in `main`");
        let here = std::fs::read_to_string(src.join("ship_barrier.rs")).unwrap();
        for (gate, item) in [("#[cfg(not(test))]\n", "pub fn caller() -> Caller {"), ("#[cfg(all(unix, not(test)))]\n", "fn exec(mut command")] {
            assert!(here.contains(&format!("{gate}{item}")), "{item}");
        }
    }

    /// Even a call that is let through starts nothing from a test process
    /// (#2155). The program is one that does nothing, should that ever fail.
    #[test]
    #[should_panic(expected = "a test process would have become")]
    fn a_test_process_never_becomes_a_program() {
        shim_main(["true", "/usr/bin/true", "/nonexistent/bin", "/nonexistent/ws"].iter().map(Into::into).collect(), Caller::Person);
    }

    /// A refused call names the program and what it would have changed.
    #[test]
    fn a_refused_shim_call_says_why() {
        let text = shim_refusal_text("vercel", "a hosted deploy CLI command that deploys or changes something there");
        assert!(text.starts_with("Octopush refused `vercel`") && text.contains("ships nothing"), "{text}");
        for caller in [Caller::Stage, Caller::Untold] {
            assert_eq!(shim_main(vec![PROBE.into()], caller), 0);
            let call = |args: &[&str]| {
                let mut all: Vec<std::ffi::OsString> = ["git", "", "/nonexistent/bin", "/nonexistent/ws"].iter().map(Into::into).collect();
                all.extend(args.iter().map(Into::into));
                shim_main(all, caller)
            };
            assert_eq!(call(&["push"]), 1, "refused before anything runs");
            assert_eq!(call(&["-c", "core.fsmonitor=./x", "status"]), 1, "a setting that runs a program is refused first");
            assert_eq!(call(&["status"]), 127, "no real program");
            assert_eq!(shim_main(vec!["git".into(), "".into(), "push".into()], caller), 2, "the old layout is refused");
        }
    }

    /// The Talk shell's barrier report reads back, and says what is missing.
    #[test]
    fn the_barrier_report_reads_back() {
        let line = "\u{1e}\u{1e}OCTO_BARRIER_n0:1:0:1:1\u{1e}\u{1e}";
        let all = BarrierReport::read(line, "n0").unwrap();
        assert_eq!(all.missing(), None);
        assert_eq!(BarrierReport::read(line, "other"), None);
        let some = BarrierReport::read("\u{1e}\u{1e}OCTO_BARRIER_n0:0:2:1:0\u{1e}\u{1e}", "n0").unwrap();
        let why = some.missing().unwrap();
        assert!(why.contains("PATH doesn't start with the shims, 2 tokens are still set and git's push rewrite is missing"), "{why}");
    }

    /// A login zsh started through the barrier's `ZDOTDIR` runs the user's
    /// own startup files, then ends with the shims first, no token and the
    /// user's `ZDOTDIR` back, whatever those files did to PATH.
    #[test]
    fn a_login_zsh_keeps_the_barrier_after_the_users_files() {
        let Some(zsh) = ["/bin/zsh", "/usr/bin/zsh"].into_iter().map(Path::new).find(|p| p.exists()) else {
            return;
        };
        let r = repo();
        let home = r.ws.parent().unwrap().join("home");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(home.join(".zshenv"), "export FROM_ZSHENV=1\n").unwrap();
        std::fs::write(home.join(".zprofile"), "export PATH=/usr/bin:/bin:$PATH\nexport GITHUB_TOKEN=ghp_profile\n").unwrap();
        std::fs::write(home.join(".zshrc"), "export FROM_ZSHRC=1\n").unwrap();
        std::fs::write(home.join(".zlogin"), "export GITLAB_TOKEN=glpat_login\n").unwrap();
        let probe = "print -r -- \"${PATH%%:*}|${GITHUB_TOKEN-unset}|${GITLAB_TOKEN-unset}|${ZDOTDIR-unset}|${FROM_ZSHENV-}|${FROM_ZSHRC-}\"";
        for (how, args) in [("login", vec!["-l", "-c", probe]), ("interactive login", vec!["-l", "-i", "-c", probe])] {
            let out = Command::new(zsh)
                .args(&args)
                .env_clear()
                .env("HOME", &home)
                .env("PATH", "/usr/bin:/bin")
                .envs(r.barrier.terminal_env("/usr/bin:/bin"))
                // As for a user who never set `ZDOTDIR`, whatever the test's
                // own environment holds.
                .env(USER_ZDOTDIR, "")
                .output()
                .unwrap();
            let text = String::from_utf8_lossy(&out.stdout);
            let last = text.lines().last().unwrap_or_default();
            let rc = if how == "login" { "" } else { "1" };
            assert_eq!(last, format!("{}|unset|unset|unset|1|{rc}", r.barrier.bin.display()), "{how}: {text}");
        }
    }

    /// A terminal's report as its shell prints it ([`zsh_finish`]).
    fn report_seq(nonce: &str, body: &str) -> String {
        format!("\x1b]6973;barrier={nonce}:{body}\x07")
    }

    /// The PTY reader's scanner (#1787): a report reads whole or split
    /// across chunks anywhere, one byte at a time included; one with another
    /// nonce or another pid (a zsh started inside the terminal's shell), or
    /// that doesn't read, is skipped, a report without the pid included;
    /// only the first with the scanner's nonce and pid counts, so a program
    /// that prints one later can't overturn it; an unfinished sequence
    /// longer than any report isn't kept. Pure.
    #[test]
    fn a_terminals_report_is_scanned_once_whatever_the_chunks() {
        let good = report_seq("n0", "7:1:0:1:1:1");
        let r = ReportScanner::new("n0", 7).feed(format!("prompt$ {good}more").as_bytes()).expect("whole");
        assert_eq!((r.pid, r.missing()), (7, None));
        assert!(r.push_held());
        let text = format!("hello{good}");
        for cut in 0..text.len() {
            let mut s = ReportScanner::new("n0", 7);
            let (a, b) = text.as_bytes().split_at(cut);
            let got = s.feed(a).or_else(|| s.feed(b));
            assert!(got.is_some(), "split at {cut}");
        }
        let mut s = ReportScanner::new("n0", 7);
        assert_eq!(text.bytes().filter(|b| s.feed(&[*b]).is_some()).count(), 1, "one byte at a time");
        // Another nonce is skipped, in the same chunk as this one's.
        let mut s = ReportScanner::new("n0", 7);
        assert!(s.feed(report_seq("n1", "7:1:0:1:1:1").as_bytes()).is_none(), "another nonce");
        let fell = s.feed(format!("{}{}", report_seq("n1", "7:1:0:1:1:1"), report_seq("n0", "7:0:2:1:0:1")).as_bytes()).expect("this nonce's");
        assert_eq!(fell.missing().as_deref(), Some("its PATH doesn't start with the shims, 2 tokens are still set and git's push rewrite is missing"));
        assert!(!fell.push_held(), "neither the shims nor the rewrite");
        assert!(s.feed(good.as_bytes()).is_none(), "a second report is ignored");
        // Another pid, this nonce (a zsh started inside the shell): skipped,
        // and the shell's own still reads after it, in the same chunk too.
        let mut s = ReportScanner::new("n0", 7);
        assert!(s.feed(report_seq("n0", "8:1:0:1:1:1").as_bytes()).is_none(), "another pid");
        let own = s.feed(format!("{}{}", report_seq("n0", "70:1:0:1:1:1"), report_seq("n0", "7:0:1:1:1:1")).as_bytes()).expect("the shell's own");
        assert_eq!((own.pid, own.missing().as_deref()), (7, Some("its PATH doesn't start with the shims and 1 token is still set")));
        // The blinds not held come last (#1790): read, never missing, and 0
        // in a report without them.
        let loose = ReportScanner::new("n0", 7).feed(report_seq("n0", "7:1:0:1:1:1:2").as_bytes()).expect("with the blinds");
        assert_eq!((loose.held.blinds, loose.missing(), r.held.blinds), (2, None, 0));
        // Ended by ST as well as BEL.
        assert!(ReportScanner::new("n0", 7).feed(b"\x1b]6973;barrier=n0:7:1:0:1:1:1\x1b\\").is_some());
        for body in ["7:1:0:1:1", "7:1:0:1:1:1:0:1", "7:1:0:1:1:1:", "7:1:0:1:1:1:x", "7:2:0:1:1:1", "7:1:-1:1:1:1", "7:1:+1:1:1:1", "7:1::1:1:1", "+7:1:0:1:1:1", ":1:0:1:1:1", ""] {
            assert!(ReportScanner::new("n0", 7).feed(report_seq("n0", body).as_bytes()).is_none(), "doesn't read: {body:?}");
        }
        // A report without the pid (this slice's first format) never reads,
        // whatever its fields say.
        assert!(ReportScanner::new("n0", 7).feed(report_seq("n0", "1:0:1:1:1").as_bytes()).is_none(), "no pid");
        assert!(ReportScanner::new("n0", 1).feed(report_seq("n0", "1:0:1:1:1").as_bytes()).is_none(), "no pid, read as one");
        assert!(ReportScanner::new("n0", 0).feed(report_seq("n0", "0:1:0:1:1:1").as_bytes()).is_none(), "pid 0 never matches");
        assert!(ReportScanner::new("", 7).feed(report_seq("", "7:1:0:1:1:1").as_bytes()).is_none(), "an empty nonce never matches");
        // The setup runner's exit report shares the OSC and is no report.
        assert!(ReportScanner::new("n0", 7).feed(b"\x1b]6973;exit=0\x07").is_none());
        // Oversized: not kept, and its end alone isn't a report.
        let mut s = ReportScanner::new("n0", 7);
        let mut long = b"\x1b]6973;barrier=n0:7:".to_vec();
        long.resize(long.len() + REPORT_MAX, b'1');
        assert!(s.feed(&long).is_none());
        assert!(s.tail.is_empty(), "an unfinished sequence that long isn't kept");
        assert!(s.feed(b":0:1:1:1\x07").is_none(), "its end alone");
        assert!(s.feed(good.as_bytes()).is_some(), "a later whole report still reads");
        let no_ssh = ReportScanner::new("n0", 7).feed(report_seq("n0", "7:0:0:1:1:0").as_bytes()).unwrap();
        assert_eq!(no_ssh.missing().as_deref(), Some("its PATH doesn't start with the shims and GIT_SSH_COMMAND isn't the ssh shim"));
        assert!(!no_ssh.push_held());
        let rewrite_only = ReportScanner::new("n0", 7).feed(report_seq("n0", "7:0:0:1:1:1").as_bytes()).unwrap();
        assert!(rewrite_only.push_held(), "the push rewrite and the ssh shim still refuse a push");
    }

    /// A barrier terminal's spawn environment with `nonce`.
    fn proof_env(nonce: &str) -> HashMap<String, String> {
        [(BIN_ENV.to_string(), "/data/ship-nothing/ws-1".to_string()), (NONCE_ENV.to_string(), nonce.to_string())].into()
    }

    /// What the OS shows of a shell that started with `nonce` and no longer
    /// runs the setup runner.
    fn shows(nonce: &str) -> impl Fn(u32) -> Seen + '_ {
        move |_: u32| Seen { env: Some(vec!["HOME=/h".to_string(), format!("{NONCE_ENV}={nonce}")]), runner: Some(false) }
    }

    /// The report `body` of the shell [`NO_PID`] read for nonce `n1`.
    fn n1_report(body: &str) -> TerminalReport {
        ReportScanner::new("n1", NO_PID).feed(report_seq("n1", &format!("{NO_PID}:{body}")).as_bytes()).unwrap()
    }

    /// Each terminal's proof (#1787): its first report proves it or says it
    /// fell, and nothing after overturns that; no report within the wait is
    /// `Unproven`, which a later good report settles (`late`); an exec that
    /// replaced the shell is `Replaced`, but only when its first environment
    /// reads; a restart forgets the last shell's proof and a report of it;
    /// a spawn without a nonce or outside a barrier expects none; a terminal
    /// the daemon no longer runs isn't judged. Pure.
    #[test]
    fn a_terminals_proof_follows_its_first_report_or_its_silence() {
        let all = |_: &str| true;
        let wait_over = || std::time::Instant::now() + PROOF_WAIT + std::time::Duration::from_secs(1);
        let note = |ledger: &Ledger, id: &str, nonce: &str, body: &str| reported(&ledger.proofs(), id, nonce, &n1_report(body));
        // Proven, silently, and for good.
        let mut ledger = Ledger::default();
        ledger.spawned("t", &proof_env("n1"), NO_PID, None);
        assert_eq!(ledger.proof("t"), Some(Proof::Waiting));
        let proven = note(&ledger, "t", "n1", "1:0:1:1:1").expect("a note");
        assert_eq!((proven.state, proven.late, proven.missing.clone()), ("proven", false, None));
        assert_eq!(note(&ledger, "t", "n1", "0:3:0:0:0"), None, "a later report changes nothing");
        assert!(ledger.judge_proofs(wait_over(), all, shows("n1")).is_empty());
        assert_eq!(ledger.proof("t"), Some(Proof::Proven));
        // Proven with a blind that isn't held: the note counts it, and a
        // pane opened again on the shell is told once more.
        let mut ledger = Ledger::default();
        ledger.spawned("t", &proof_env("n1"), NO_PID, None);
        let loose = note(&ledger, "t", "n1", "1:0:1:1:1:1").expect("a note");
        assert_eq!((loose.state, loose.missing.clone(), loose.blinds), ("proven", None, 1));
        ledger.rewatch("t", NO_PID, None);
        assert_eq!(ledger.judge_proofs(wait_over(), all, shows("n1")), vec![loose]);
        assert!(ledger.judge_proofs(wait_over(), all, shows("n1")).is_empty(), "once per attachment");
        // Fell, and a later good report doesn't overturn it.
        let mut ledger = Ledger::default();
        ledger.spawned("t", &proof_env("n1"), NO_PID, None);
        let fell = note(&ledger, "t", "n1", "0:1:1:1:1").expect("a note");
        assert_eq!(fell.state, "fell");
        assert_eq!(fell.missing.as_deref(), Some("its PATH doesn't start with the shims and 1 token is still set"));
        assert!(fell.push_held, "the push rewrite and the ssh shim hold");
        assert_eq!(note(&ledger, "t", "n1", "1:0:1:1:1"), None, "a forged good report later");
        assert!(ledger.judge_proofs(wait_over(), all, shows("n1")).is_empty());
        assert_eq!(ledger.proof("t"), Some(Proof::Fell));
        // Unproven once the wait is over, once; then proven late. A report
        // with its nonce from another process (a zsh started inside a shell
        // that never unset it) proves nothing, before or after.
        let nested = || {
            let pid = NO_PID + 7;
            ReportScanner::new("n1", pid).feed(report_seq("n1", &format!("{pid}:1:0:1:1:1")).as_bytes()).unwrap()
        };
        let mut ledger = Ledger::default();
        ledger.spawned("t", &proof_env("n1"), NO_PID, None);
        assert_eq!(reported(&ledger.proofs(), "t", "n1", &nested()), None, "another process's report");
        assert!(ledger.judge_proofs(std::time::Instant::now(), all, shows("n1")).is_empty(), "still waiting");
        let notes = ledger.judge_proofs(wait_over(), all, shows("n1"));
        assert_eq!(notes.iter().map(|n| (n.id.as_str(), n.state)).collect::<Vec<_>>(), [("t", "unproven")]);
        assert!(ledger.judge_proofs(wait_over(), all, shows("n1")).is_empty(), "said once");
        assert_eq!(reported(&ledger.proofs(), "t", "n1", &nested()), None, "another process's report, late");
        assert_eq!(ledger.proof("t"), Some(Proof::Unproven));
        let late = note(&ledger, "t", "n1", "1:0:1:1:1").expect("a late report");
        assert_eq!((late.state, late.late), ("proven", true));
        // Replaced: its first environment reads without its nonce. Not when
        // the OS doesn't show it, nor when it shows an empty one.
        let mut ledger = Ledger::default();
        ledger.spawned("t", &proof_env("n1"), NO_PID, None);
        let _ = note(&ledger, "t", "n1", "1:0:1:1:1");
        assert!(ledger.judge_proofs(wait_over(), all, |_: u32| Seen::default()).is_empty(), "an environment the OS doesn't show changes nothing");
        assert!(ledger.judge_proofs(wait_over(), all, |_: u32| Seen { env: Some(vec![]), runner: None }).is_empty(), "nor an empty one");
        assert_eq!(ledger.proof("t"), Some(Proof::Proven));
        let notes = ledger.judge_proofs(std::time::Instant::now(), all, shows("n9"));
        assert_eq!(notes.iter().map(|n| n.state).collect::<Vec<_>>(), ["replaced"]);
        assert!(ledger.judge_proofs(std::time::Instant::now(), all, shows("n9")).is_empty(), "said once");
        assert_eq!(note(&ledger, "t", "n1", "1:0:1:1:1"), None, "nothing after it was replaced");
        // A terminal the daemon no longer runs isn't judged.
        let mut ledger = Ledger::default();
        ledger.spawned("t", &proof_env("n1"), NO_PID, None);
        assert!(ledger.judge_proofs(wait_over(), |_: &str| false, shows("n9")).is_empty());
        // A restart forgets the last shell's proof and its report.
        ledger.restarted("t", &proof_env("n2"), NO_PID + 1, None);
        assert_eq!(ledger.proof("t"), Some(Proof::Waiting));
        assert_eq!(note(&ledger, "t", "n1", "1:0:1:1:1"), None, "the replaced shell's report");
        // No nonce, no barrier, forgotten: nothing expected.
        let no_nonce: HashMap<String, String> = [(BIN_ENV.to_string(), "/data/ship-nothing/ws-1".to_string())].into();
        ledger.spawned("t", &no_nonce, NO_PID, None);
        assert_eq!(ledger.proof("t"), None, "a spawn without a nonce");
        ledger.spawned("t", &proof_env("n3"), NO_PID, None);
        ledger.spawned("t", &HashMap::new(), NO_PID, None);
        assert_eq!(ledger.proof("t"), None, "a spawn outside the barrier");
        ledger.spawned("t", &proof_env("n3"), NO_PID, None);
        ledger.forget("t");
        assert_eq!(ledger.proof("t"), None, "forgotten");
    }

    /// A proof never restarts a terminal (#1787): whatever it says, `Fell`,
    /// `Unproven` or `Replaced`, sweep after sweep, the ledger's verdict is
    /// what the OS says of how the shell started, as before, so a shell
    /// that started behind the barrier, or that the app spawned and the OS
    /// can't read, is never restarted, and the one restart per posture
    /// holds.
    #[test]
    fn a_proof_never_restarts_a_terminal() {
        let bin = "/data/ship-nothing/ws-1";
        let all = |_: &str| true;
        let late = std::time::Instant::now() + PROOF_WAIT * 100;
        for (how, body) in [("fell", Some("0:4:0:0:0")), ("unproven", None), ("replaced", Some("1:0:1:1:1"))] {
            let mut ledger = Ledger::default();
            ledger.spawned("t", &proof_env("n1"), NO_PID, None);
            if let Some(body) = body {
                let _ = reported(&ledger.proofs(), "t", "n1", &n1_report(body));
            }
            let seen = if how == "replaced" { shows("n9") } else { shows("n1") };
            let notes = ledger.judge_proofs(late, all, &seen);
            assert!(how == "fell" || notes.iter().any(|n| n.state == how), "{how}: {notes:?}");
            let mut restarts = 0;
            let reads: [fn(u32, &str) -> ShellRead; 2] = [|_, _| ShellRead::Behind, |_, _| ShellRead::Unknown];
            for _ in 0..20 {
                let _ = ledger.judge_proofs(late, all, &seen);
                for read in reads {
                    if ledger.must_restart("t", Some(NO_PID), bin, read) {
                        restarts += 1;
                    }
                }
            }
            assert_eq!(restarts, 0, "{how}: a proof restarted the terminal");
            assert!(ledger.restarted.is_empty() && ledger.warned.lock().is_empty(), "{how}: no restart noted or warned of");
        }
    }

    /// The setup terminal (#1787): its runner leads the session while the
    /// setup script runs, and the runner itself reports nothing, so its wait
    /// begins only once the OS shows it no longer runs the runner (it handed
    /// over to the login shell): a long setup is never called unproven, nor
    /// one whose process the OS doesn't show. A login shell that reports
    /// before the sweep sees the hand-over is proven all the same. Pure.
    #[test]
    fn a_setup_terminal_is_not_called_unproven_while_its_runner_leads() {
        let all = |_: &str| true;
        let runner = crate::workspace_setup::runner_path();
        let nonce = format!("{NONCE_ENV}=n1");
        let leads = |_: u32| Seen { env: Some(vec![nonce.clone()]), runner: Some(true) };
        let unread = |_: u32| Seen { env: None, runner: None };
        let hour = std::time::Instant::now() + std::time::Duration::from_secs(3600);
        let mut ledger = Ledger::default();
        ledger.spawned("setup-1", &proof_env("n1"), NO_PID, runner.to_str());
        assert!(ledger.judge_proofs(hour, all, leads).is_empty(), "its runner leads: an hour of setup");
        assert!(ledger.judge_proofs(hour, all, unread).is_empty(), "what it runs can't be read: its wait doesn't begin");
        assert_eq!(ledger.proof("setup-1"), Some(Proof::Waiting));
        let at = std::time::Instant::now();
        assert!(ledger.judge_proofs(at, all, shows("n1")).is_empty(), "handed over: its wait begins");
        assert!(ledger.judge_proofs(at + PROOF_WAIT - std::time::Duration::from_secs(1), all, shows("n1")).is_empty());
        let notes = ledger.judge_proofs(at + PROOF_WAIT, all, shows("n1"));
        assert_eq!(notes.iter().map(|n| n.state).collect::<Vec<_>>(), ["unproven"]);
        let mut quick = Ledger::default();
        quick.spawned("setup-1", &proof_env("n1"), NO_PID, runner.to_str());
        assert_eq!(reported(&quick.proofs(), "setup-1", "n1", &n1_report("1:0:1:1:1")).map(|n| n.state), Some("proven"));
        assert!(quick.judge_proofs(hour, all, shows("n1")).is_empty());
        // A Run terminal's wait begins at its spawn.
        let mut run = Ledger::default();
        run.spawned("term-1", &proof_env("n1"), NO_PID, None);
        assert_eq!(run.judge_proofs(hour, all, leads).iter().map(|n| n.state).collect::<Vec<_>>(), ["unproven"]);
    }

    /// A shell reattached after the app restarted (#1787) is proven by the
    /// nonce in its own first environment, from the report the daemon
    /// replays; one already watched keeps its proof; one with no nonce to
    /// match reads `Unproven` once its wait is over, never `Replaced`.
    #[test]
    fn a_reattached_shell_is_proven_by_its_own_nonce() {
        let all = |_: &str| true;
        let ledger = Ledger::default();
        let env = Some(vec!["HOME=/h".to_string(), format!("{NONCE_ENV}=n1")]);
        assert_eq!(ledger.rewatch("t", NO_PID, env), Some("n1".to_string()));
        assert_eq!(reported(&ledger.proofs(), "t", "n1", &n1_report("1:0:1:1:1")).map(|n| n.state), Some("proven"));
        assert_eq!(ledger.rewatch("t", NO_PID, None), Some("n1".to_string()), "already watched");
        assert_eq!(ledger.proof("t"), Some(Proof::Proven));
        let old = Ledger::default();
        assert_eq!(old.rewatch("t", NO_PID, Some(vec!["HOME=/h".to_string()])), None, "a shell from before this build");
        let plain = |_: u32| Seen { env: Some(vec!["HOME=/h".to_string()]), runner: Some(false) };
        let at = std::time::Instant::now();
        assert!(old.judge_proofs(at, all, plain).is_empty(), "its wait begins");
        assert_eq!(old.judge_proofs(at + PROOF_WAIT, all, plain).iter().map(|n| n.state).collect::<Vec<_>>(), ["unproven"]);
        let unread = Ledger::default();
        assert_eq!(unread.rewatch("t", NO_PID, None), None);
        assert!(unread.judge_proofs(at + PROOF_WAIT * 100, all, |_: u32| Seen::default()).is_empty(), "nothing read: no verdict");
    }

    /// The report `body` about [`NO_PID`] with `nonce`, as the reader of a
    /// shell whose nonce isn't known gives it to the ledger (#1913).
    fn early(ledger: &Ledger, nonce: &str, body: &str) -> Option<&'static str> {
        let bodies = ReportScanner::new("", NO_PID).bodies(report_seq(nonce, &format!("{NO_PID}:{body}")).as_bytes());
        reported_unread(&ledger.proofs(), "t", NO_PID, &bodies).map(|n| n.state)
    }

    /// #1913: a reattached shell whose environment the OS doesn't show, or
    /// shows empty, isn't one with no nonce: the sweep reads it again. A
    /// report printed before that is held and proves nothing until the
    /// nonce reads; then the first one that carries it settles the proof, as
    /// it does when it is printed after.
    #[test]
    fn a_reattached_shell_is_read_again_until_its_environment_shows() {
        let all = |_: &str| true;
        let at = std::time::Instant::now();
        let states = |notes: Vec<ProofNote>| notes.iter().map(|n| n.state).collect::<Vec<_>>();
        for env in [None, Some(vec![])] {
            for (first, verdict) in [("1:0:1:1:1", "proven"), ("0:1:1:1:1", "fell")] {
                let ledger = Ledger::default();
                assert_eq!(ledger.rewatch("t", NO_PID, env.clone()), None);
                for (nonce, body) in [("n9", "1:0:1:1:1"), ("n1", first), ("n1", "1:0:1:1:1")] {
                    assert_eq!(early(&ledger, nonce, body), None, "held until its nonce reads");
                }
                let blank = |_: u32| Seen { env: env.clone(), runner: Some(false) };
                assert!(ledger.judge_proofs(at, all, blank).is_empty(), "nothing read yet, nothing said");
                assert_eq!(ledger.proof("t"), Some(Proof::Waiting));
                assert_eq!(states(ledger.judge_proofs(at, all, shows("n1"))), [verdict]);
                assert_eq!(ledger.rewatch("t", NO_PID, None), Some("n1".to_string()), "its own nonce");
            }
        }
        let ledger = Ledger::default();
        ledger.rewatch("t", NO_PID, None);
        // A shell started inside it reports with its nonce and another pid:
        // that proves nothing, before the nonce reads or after.
        let nested = || {
            let bodies = ReportScanner::new("", NO_PID).bodies(report_seq("n1", &format!("{}:1:0:1:1:1", NO_PID + 7)).as_bytes());
            assert_eq!(bodies.len(), 1);
            reported_unread(&ledger.proofs(), "t", NO_PID, &bodies)
        };
        assert_eq!(nested(), None);
        assert!(ledger.judge_proofs(at, all, shows("n1")).is_empty(), "read, and no report of its own yet");
        assert_eq!(nested(), None);
        assert_eq!(ledger.proof("t"), Some(Proof::Waiting));
        assert_eq!(early(&ledger, "n9", "1:0:1:1:1"), None);
        assert_eq!(early(&ledger, "n1", "1:0:1:1:1"), Some("proven"));
        // Past what is held (the first with each nonce), one counts for nothing.
        for (others, verdict) in [(EARLY_MAX - 1, vec!["proven"]), (EARLY_MAX, vec![])] {
            let ledger = Ledger::default();
            ledger.rewatch("t", NO_PID, None);
            for i in 0..others * 2 {
                assert_eq!(early(&ledger, &format!("x{}", i / 2), "1:0:1:1:1"), None);
            }
            assert_eq!(early(&ledger, "n1", "1:0:1:1:1"), None);
            assert_eq!(states(ledger.judge_proofs(at, all, shows("n1"))), verdict);
        }
    }

    /// #1913: an environment that never shows is read again for
    /// [`READ_WAIT`] only. Past it the shell has no nonce to match: what was
    /// held is dropped, an environment that shows later changes nothing, and
    /// it reads `Unproven` after the wait, never `Proven`.
    #[test]
    fn a_shell_whose_environment_never_shows_is_never_proven() {
        let all = |_: &str| true;
        let blank = |_: u32| Seen { env: None, runner: Some(false) };
        let second = std::time::Duration::from_secs(1);
        let at = std::time::Instant::now();
        let ledger = Ledger::default();
        ledger.rewatch("t", NO_PID, None);
        assert_eq!(early(&ledger, "n1", "1:0:1:1:1"), None);
        for now in [at, at + READ_WAIT - second, at + READ_WAIT] {
            assert!(ledger.judge_proofs(now, all, blank).is_empty());
        }
        let over = at + READ_WAIT + PROOF_WAIT;
        assert!(ledger.judge_proofs(over - second, all, shows("n1")).is_empty(), "no longer read");
        assert_eq!(ledger.judge_proofs(over, all, shows("n1")).iter().map(|n| n.state).collect::<Vec<_>>(), ["unproven"]);
        assert_eq!(early(&ledger, "n1", "1:0:1:1:1"), None, "no nonce to match");
        assert_eq!(ledger.proof("t"), Some(Proof::Unproven));
    }

    /// #1913: when the second read is of another process (the pid was used
    /// again, or an exec replaced the shell), its nonce, or none, matches no
    /// report of the shell's, held or later, so nothing is proven. A process
    /// that doesn't lead its session shows nothing at all, and a reader of
    /// an earlier shell says nothing of the one that runs now.
    #[test]
    fn another_processs_environment_never_proves_a_reattached_shell() {
        let all = |_: &str| true;
        let at = std::time::Instant::now();
        for other in ["HOME=/h".to_string(), format!("{NONCE_ENV}=n9")] {
            let theirs = |_: u32| Seen { env: Some(vec![other.clone()]), runner: Some(false) };
            let ledger = Ledger::default();
            ledger.rewatch("t", NO_PID, None);
            replayed_whole(&ledger.proofs(), "t", None, NO_PID);
            assert_eq!(early(&ledger, "n1", "1:0:1:1:1"), None);
            assert!(ledger.judge_proofs(at, all, theirs).is_empty(), "{other}: the held report isn't its");
            assert_eq!(early(&ledger, "n1", "1:0:1:1:1"), None, "{other}: nor a later one");
            assert_eq!(ledger.judge_proofs(at + PROOF_WAIT, all, theirs).iter().map(|n| n.state).collect::<Vec<_>>(), ["unproven"], "{other}");
        }
        let mut child = Command::new("/bin/sleep").arg("30").env(NONCE_ENV, "n1").spawn().unwrap();
        let shown = seen(child.id());
        let _ = child.kill().and_then(|()| child.wait());
        assert!(shown.env.is_none() && shown.runner.is_none(), "it doesn't lead its session: {shown:?}");
        let mut ledger = Ledger::default();
        ledger.rewatch("t", NO_PID, None);
        ledger.restarted("t", &proof_env("n1"), NO_PID + 1, None);
        assert_eq!(early(&ledger, "n1", "1:0:1:1:1"), None, "a report about the shell it replaced");
        assert_eq!(ledger.proof("t"), Some(Proof::Waiting));
    }

    /// A reattached shell whose report scrolled out of the daemon's replay
    /// (#1787: a dev server printed more than the ring holds) is never
    /// called unproven: its wait begins only once its reader saw the replay
    /// reach back to the shell's start. Then a missing report was never
    /// printed, and it reads `Unproven` as a fresh shell would. A reader
    /// for another nonce changes nothing, and a replaced shell still reads
    /// `Replaced`. Pure.
    #[test]
    fn a_reattached_shell_whose_report_left_the_replay_is_not_called_unproven() {
        let all = |_: &str| true;
        let env = Some(vec![format!("{NONCE_ENV}=n1")]);
        let at = std::time::Instant::now();
        let ledger = Ledger::default();
        assert_eq!(ledger.rewatch("t", NO_PID, env.clone()), Some("n1".to_string()));
        assert!(ledger.judge_proofs(at, all, shows("n1")).is_empty());
        assert!(ledger.judge_proofs(at + PROOF_WAIT * 100, all, shows("n1")).is_empty(), "the replay lacks its start: no verdict");
        assert_eq!(ledger.proof("t"), Some(Proof::Waiting));
        replayed_whole(&ledger.proofs(), "t", Some("n2"), NO_PID);
        replayed_whole(&ledger.proofs(), "t", None, NO_PID + 1);
        assert!(ledger.judge_proofs(at + PROOF_WAIT * 200, all, shows("n1")).is_empty(), "another nonce's or shell's reader changes nothing");
        replayed_whole(&ledger.proofs(), "t", Some("n1"), NO_PID);
        let from = at + PROOF_WAIT * 300;
        assert!(ledger.judge_proofs(from, all, shows("n1")).is_empty(), "replayed whole: its wait begins");
        assert_eq!(ledger.judge_proofs(from + PROOF_WAIT, all, shows("n1")).iter().map(|n| n.state).collect::<Vec<_>>(), ["unproven"]);
        let replaced = Ledger::default();
        replaced.rewatch("t", NO_PID, env);
        assert_eq!(replaced.judge_proofs(at, all, shows("n9")).iter().map(|n| n.state).collect::<Vec<_>>(), ["replaced"]);
    }

    /// A pane opened again on a shell already judged in the same app run
    /// (#1787: closed and reopened, or first opened after the sweep judged
    /// it) is told the verdict once more on the sweep's next pass, a fallen
    /// shell with what it lacks, once per attachment; its report, read
    /// again from the replay, changes nothing. A proven or still waiting
    /// shell's new pane hears nothing, nor does a terminal the daemon no
    /// longer runs, until it runs. Pure.
    #[test]
    fn a_reattached_pane_is_told_its_shells_verdict_again() {
        let all = |_: &str| true;
        let late = std::time::Instant::now() + PROOF_WAIT * 2;
        let judged = |ledger: &Ledger, seen: &dyn Fn(u32) -> Seen| ledger.judge_proofs(late, all, seen);
        let states = |notes: Vec<ProofNote>| notes.iter().map(|n| n.state).collect::<Vec<_>>();
        // Fell: told again with what it lacks, and whether a push is held.
        let mut ledger = Ledger::default();
        ledger.spawned("t", &proof_env("n1"), NO_PID, None);
        let fell = reported(&ledger.proofs(), "t", "n1", &n1_report("0:1:1:1:1")).expect("a note");
        assert_eq!(fell.state, "fell");
        assert!(judged(&ledger, &shows("n1")).is_empty(), "said once");
        assert_eq!(ledger.rewatch("t", NO_PID, None), Some("n1".to_string()));
        assert_eq!(reported(&ledger.proofs(), "t", "n1", &n1_report("0:1:1:1:1")), None, "the replayed report changes nothing");
        assert_eq!(judged(&ledger, &shows("n1")), vec![fell.clone()], "the new pane is told");
        assert!(judged(&ledger, &shows("n1")).is_empty(), "once per attachment");
        ledger.rewatch("t", NO_PID, None);
        assert!(ledger.judge_proofs(late, |_: &str| false, shows("n1")).is_empty(), "not while the daemon doesn't run it");
        assert_eq!(judged(&ledger, &shows("n1")), vec![fell], "told once it runs");
        // Unproven: told again.
        let mut ledger = Ledger::default();
        ledger.spawned("t", &proof_env("n1"), NO_PID, None);
        assert_eq!(states(judged(&ledger, &shows("n1"))), ["unproven"]);
        ledger.rewatch("t", NO_PID, None);
        assert_eq!(states(judged(&ledger, &shows("n1"))), ["unproven"]);
        assert!(judged(&ledger, &shows("n1")).is_empty());
        // Replaced: told again.
        let mut ledger = Ledger::default();
        ledger.spawned("t", &proof_env("n1"), NO_PID, None);
        assert_eq!(states(judged(&ledger, &shows("n9"))), ["replaced"]);
        ledger.rewatch("t", NO_PID, None);
        assert_eq!(states(judged(&ledger, &shows("n9"))), ["replaced"]);
        assert!(judged(&ledger, &shows("n9")).is_empty());
        // Proven, or still waiting: nothing to tell.
        let mut ledger = Ledger::default();
        ledger.spawned("t", &proof_env("n1"), NO_PID, None);
        ledger.spawned("w", &proof_env("n2"), NO_PID, None);
        let _ = reported(&ledger.proofs(), "t", "n1", &n1_report("1:0:1:1:1"));
        ledger.rewatch("t", NO_PID, None);
        ledger.rewatch("w", NO_PID, None);
        assert!(ledger.judge_proofs(std::time::Instant::now(), all, |_: u32| Seen::default()).is_empty());
        assert_eq!(ledger.proof("w"), Some(Proof::Waiting));
    }

    /// A login zsh started through the barrier's files, interactive as a
    /// terminal's is, with the user's own crafted files (#1787): it reports
    /// once what it left, with its nonce and its own pid, and unsets the
    /// nonce; the push rewrite and `GIT_SSH_COMMAND` are put back when a file
    /// dropped them. A read-only PATH or token is left, reported (`Fell`),
    /// and the shell goes on. A zsh whose files turn the rest off (`unsetopt
    /// rcs`) or exec another program reports nothing (`Unproven`), and one
    /// that isn't interactive (a setup script, a test command) never prints
    /// a report.
    #[test]
    fn a_zsh_terminal_reports_what_its_startup_files_left() {
        let Some(zsh) = ["/bin/zsh", "/usr/bin/zsh"].into_iter().map(Path::new).find(|p| p.exists()) else {
            return;
        };
        let r = repo();
        let bin = r.barrier.bin.display().to_string();
        let probe = "print -r -- \"after|${PATH%%:*}|${GITHUB_TOKEN-unset}|${OCTOPUSH_SHIP_NOTHING_NONCE-unset}\"";
        let run = |case: &str, zprofile: &str, interactive: bool| -> (Option<TerminalReport>, String) {
            let mut args = vec!["-l"];
            if interactive {
                args.push("-i");
            }
            args.extend(["-c", probe]);
            let (pid, out) = terminal(&r, case, &[(".zprofile", zprofile), (".zlogin", "export GITLAB_TOKEN=glpat_login\n")], zsh, &args);
            let text = String::from_utf8_lossy(&out).into_owned();
            (ReportScanner::new("n1", pid).feed(&out), text)
        };
        let reorders = "export PATH=/usr/bin:/bin:$PATH\nexport GITHUB_TOKEN=ghp_profile\nexport GIT_CONFIG_COUNT=0\nunset GIT_SSH_COMMAND GIT_ASKPASS\n";
        let (report, text) = run("held", reorders, true);
        let report = report.unwrap_or_else(|| panic!("no report: {text:?}"));
        assert_eq!(report.missing(), None, "{text:?}");
        assert!(text.lines().last().unwrap_or_default().ends_with(&format!("after|{bin}|unset|unset")), "{text:?}");
        assert_eq!(text.matches("\x1b]6973;barrier=").count(), 1, "one report: {text:?}");
        let (report, text) = run("script", reorders, false);
        assert!(report.is_none() && !text.contains("\x1b]6973"), "not interactive: no report: {text:?}");
        assert!(text.ends_with(&format!("after|{bin}|unset|unset\n")), "{text:?}");
        // `path` too: zsh may still assign the array tied to a read-only PATH.
        let readonly = "export PATH=/usr/bin:/bin:$PATH\nreadonly PATH path\ntypeset -rx GITHUB_TOKEN=ghp_profile\n";
        let (report, text) = run("readonly", readonly, true);
        let report = report.unwrap_or_else(|| panic!("no report: {text:?}"));
        assert_eq!(report.missing().as_deref(), Some("its PATH doesn't start with the shims and 1 token is still set"), "{text:?}");
        assert!(text.contains("after|/usr/bin|ghp_profile|unset"), "the shell goes on: {text:?}");
        let (report, text) = run("blind", READONLY_BLIND, true);
        let report = report.unwrap_or_else(|| panic!("no report: {text:?}"));
        assert_eq!((report.missing(), report.held.blinds), (None, 1), "a blind the profile made readonly: {text:?}");
        let (report, text) = run("rcs", "unsetopt rcs\n", true);
        assert!(report.is_none(), "unsetopt rcs: no report: {text:?}");
        let (report, text) = run("exec", "exec /bin/sh -c 'echo exec-ran'\n", true);
        assert!(report.is_none() && text.contains("exec-ran") && !text.contains("after|"), "exec: no report: {text:?}");
    }

    /// Start `shell` with `args` as a barrier terminal of `r` would be, with
    /// nonce `n1`, its home holding `files`, and return its pid and output.
    fn terminal(r: &Repo, case: &str, files: &[(&str, &str)], shell: &Path, args: &[&str]) -> (u32, Vec<u8>) {
        let home = r.ws.parent().unwrap().join(format!("home-{case}"));
        std::fs::create_dir_all(&home).unwrap();
        for (name, text) in files {
            std::fs::write(home.join(name), text).unwrap();
        }
        let child = Command::new(shell)
            .args(args)
            .env_clear()
            .env("HOME", &home)
            .env("PATH", "/usr/bin:/bin")
            .envs(r.barrier.terminal_env("/usr/bin:/bin"))
            .env(USER_ZDOTDIR, "")
            .env(NONCE_ENV, "n1")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let pid = child.id();
        (pid, child.wait_with_output().unwrap().stdout)
    }

    /// A shell with no finish step leaves the nonce and the barrier's
    /// `ZDOTDIR` to every child (#1787): an interactive zsh started inside a
    /// bash terminal, or inside a zsh whose files ran `unsetopt rcs`, reads
    /// the barrier's files and prints a report with the terminal's nonce,
    /// about itself. It carries its own pid, so it never proves the
    /// terminal's shell, which stays waiting, then `Unproven`.
    #[test]
    fn a_zsh_started_inside_a_terminals_shell_does_not_prove_it() {
        let Some(zsh) = ["/bin/zsh", "/usr/bin/zsh"].into_iter().map(Path::new).find(|p| p.exists()) else {
            return;
        };
        let r = repo();
        // A command after it, so the outer shell forks the nested zsh rather
        // than `exec` it as its last command (then it would be the
        // terminal's shell, under the same pid).
        let nested = format!("{} -i -c 'print -r -- nested-ran'; echo outer-ran", zsh.display());
        let under_bash = (
            "bash",
            vec![(".bash_profile", "export PATH=/usr/bin:/bin:$PATH\n")],
            Path::new(crate::talk_shell::TALK_BASH),
            vec!["-l", "-c", nested.as_str()],
        );
        let under_rcs = ("rcs-nested", vec![(".zprofile", "unsetopt rcs\n")], zsh, vec!["-l", "-i", "-c", nested.as_str()]);
        for (case, files, shell, args) in [under_bash, under_rcs] {
            let (pid, out) = terminal(&r, case, &files, shell, &args);
            let text = String::from_utf8_lossy(&out).into_owned();
            assert!(text.contains("nested-ran") && text.contains("outer-ran"), "{case}: the nested zsh ran inside: {text:?}");
            // The nested zsh did report, with the terminal's nonce: the case
            // this guards against.
            let head = "\x1b]6973;barrier=n1:";
            let at = text.find(head).unwrap_or_else(|| panic!("{case}: the nested zsh reported: {text:?}"));
            let theirs: u32 = text[at + head.len()..].split(':').next().and_then(|p| p.parse().ok()).expect("a pid");
            assert_ne!(theirs, pid, "{case}: the nested zsh is another process");
            let report = ReportScanner::new("n1", theirs).feed(&out).expect("the nested report reads for its own pid");
            assert_eq!(report.missing(), None, "{case}: the nested zsh holds the barrier itself");
            // The terminal's scanner skips it, and the ledger takes nothing
            // from it: the terminal's shell is still waiting.
            assert!(ReportScanner::new("n1", pid).feed(&out).is_none(), "{case}: not the terminal's report: {text:?}");
            let mut ledger = Ledger::default();
            ledger.spawned(case, &proof_env("n1"), pid, None);
            assert_eq!(reported(&ledger.proofs(), case, "n1", &report), None, "{case}");
            assert_eq!(ledger.proof(case), Some(Proof::Waiting), "{case}");
            let late = std::time::Instant::now() + PROOF_WAIT;
            let notes = ledger.judge_proofs(late, |_: &str| true, shows("n1"));
            assert_eq!(notes.iter().map(|n| n.state).collect::<Vec<_>>(), ["unproven"], "{case}");
            assert_eq!(reported(&ledger.proofs(), case, "n1", &report), None, "{case}: nor late");
        }
    }

    /// `zsh_finish`'s text: it reports only in an interactive shell, puts
    /// every entry of the push rewrite back, and never leaves an
    /// `@NAME@` unfilled. Pure.
    #[test]
    fn the_zsh_finish_step_reports_only_when_interactive() {
        let text = zsh_finish(&fixed_barrier().blind_pairs());
        assert!(!regex::Regex::new("@[A-Z_]+@").unwrap().is_match(&text), "{text}");
        assert!(text.contains("if [[ -o interactive && -n $nonce ]]; then builtin printf '\\033]6973;barrier="), "{text}");
        for (k, v) in git_pairs() {
            assert!(text.contains(&format!("{} {}", sh_quote(&k), sh_quote(&v))), "{k}={v}");
        }
        assert!(text.contains(NONCE_ENV) && text.contains("builtin emulate -L zsh"));
    }

    /// A barrier with fixed paths, for the generated files' text.
    fn fixed_barrier() -> Barrier {
        Barrier {
            bin: PathBuf::from("/data/ship-nothing/ws-ab12"),
            askpass: PathBuf::from("/data/ship-nothing/askpass/refuse"),
            zdotdir: PathBuf::from("/data/ship-nothing/zsh"),
            script_shell: PathBuf::from("/data/ship-nothing/sh-ab12/sh"),
            shell_dir: PathBuf::from("/data/ship-nothing/shell-ab12"),
            blind: PathBuf::from("/data/ship-nothing/blind"),
            blinded: vec!["glab", "cargo"],
        }
    }

    /// #1788: the wrapper is chosen in one place. A spawn whose environment
    /// names a barrier and its login wrapper, with no shell of the caller's,
    /// starts the wrapper; a shell the caller names (the setup runner) is
    /// kept; outside a barrier nothing changes. The setup prelude reads the
    /// wrapper folder's finish step, quoted. Pure.
    #[test]
    fn a_terminal_behind_a_barrier_starts_through_the_login_wrapper() {
        let b = fixed_barrier();
        let env = b.terminal_env("/usr/bin:/bin");
        let login = "/data/ship-nothing/shell-ab12/login".to_string();
        assert_eq!(env.get(LOGIN_ENV), Some(&login));
        assert_eq!(spawn_shell(&env, None), Some(login.clone()), "no shell given: the wrapper");
        assert_eq!(spawn_shell(&env, Some("/data/octopush/setup-runner.sh")).as_deref(), Some("/data/octopush/setup-runner.sh"), "the caller's shell");
        assert_eq!(spawn_shell(&HashMap::new(), None), None, "outside a barrier: the daemon's login shell");
        assert_eq!(spawn_shell(&HashMap::new(), Some("/bin/sh")).as_deref(), Some("/bin/sh"));
        let no_bin: HashMap<String, String> = [(LOGIN_ENV.to_string(), login.clone())].into();
        assert_eq!(spawn_shell(&no_bin, None), None, "a wrapper only behind a barrier");
        let no_login: HashMap<String, String> = [(BIN_ENV.to_string(), "/data/ship-nothing/ws-ab12".to_string())].into();
        assert_eq!(spawn_shell(&no_login, None), None, "a barrier that names no wrapper");
        // #1866: the prelude fails closed, its finish step read past any
        // function or alias named `.`, then PATH and the tokens checked.
        let prelude = setup_prelude(&env).expect("a prelude");
        let lines: Vec<&str> = prelude.lines().collect();
        assert_eq!(lines.len(), 8, "{prelude}");
        // #2038: each refusal ends the shell on an expansion error when
        // `command exit` didn't.
        let refuse = |why: &str| {
            let why = sh_quote(why);
            format!("{{ \\command printf '%s\\n' {why} >&2; \\command exit 126; __octo_stop_never=${{__octo_stop_never:?{why}}}; }}")
        };
        // #2038: in POSIX mode, the functions that could stand in for the
        // prelude's own words or a shim, then every alias; POSIX mode back
        // off unless the shell had it, and the names bash in POSIX mode
        // won't take only then.
        let named: Vec<&str> = SHIMMED.iter().copied().filter(|n| !n.contains('-')).collect();
        assert_eq!(
            lines[0],
            format!(
                "__octo_px=${{POSIXLY_CORRECT+y}}:${{SHELLOPTS-}}:; POSIXLY_CORRECT=${{POSIXLY_CORRECT-y}}; \\unset -f unset command exit unalias {}; __octo_held=; __octo_stop_never=; \\unalias -a",
                named.join(" ")
            )
        );
        assert_eq!(
            lines[1],
            "case $__octo_px in y*|*:posix:*) ;; *) \\unset POSIXLY_CORRECT; \\unset -f . docker-compose podman-compose 2>/dev/null || : ;; esac; \\unset -v __octo_px"
        );
        assert!(!lines[0].contains("case ") && !lines[0].contains("if "), "no reserved word an alias could replace before the aliases are gone");
        assert_eq!(
            lines[2],
            format!(
                "\\command test -r '/data/ship-nothing/shell-ab12/finish.sh' && \\command . '/data/ship-nothing/shell-ab12/finish.sh' || {}",
                refuse(PRELUDE_UNREAD)
            )
        );
        assert_eq!(lines[3], format!("case ${{PATH-}} in '/data/ship-nothing/ws-ab12'|'/data/ship-nothing/ws-ab12':*) ;; *) {} ;; esac", refuse(PRELUDE_PATH)));
        assert!(lines[4].starts_with("case ${GH_TOKEN+x}${GITHUB_TOKEN+x}"), "{}", lines[4]);
        assert_eq!(lines[4].matches("+x}").count(), scrubbed_names().len(), "every token checked, and a kept copy of one");
        assert!(lines[4].ends_with(&format!(" in '') ;; *) {} ;; esac", refuse(PRELUDE_TOKEN))));
        assert_eq!(lines[5], format!("case ${{__octo_held-}} in 1) ;; *) {} ;; esac", refuse(PRELUDE_HELD)));
        // A credential blind that isn't held is only said (#1790).
        assert_eq!(
            lines[6],
            format!(
                "case ${{GLAB_CONFIG_DIR-}}:${{REGISTRY_AUTH_FILE-}}:${{CARGO_REGISTRY_CREDENTIAL_PROVIDER-}}:${{CARGO_REGISTRY_GLOBAL_CREDENTIAL_PROVIDERS-}} in \
                 '/data/ship-nothing/blind':'/data/ship-nothing/blind/auth.json':'/usr/bin/false':'/usr/bin/false') ;; *) \\command printf '%s\\n' {} >&2 ;; esac",
                sh_quote(PRELUDE_BLINDS)
            )
        );
        assert_eq!(lines[7], "\\unset -v __octo_held __octo_stop_never");
        assert_eq!(env.get(BLINDED_ENV).map(String::as_str), Some("glab cargo"), "named for the pane's line");
        assert!(prelude.ends_with('\n'));
        assert!(identifier("git") && identifier("docker_compose") && !identifier("docker-compose") && !identifier(".") && !identifier("1x"));
        assert_eq!(setup_prelude(&no_login), None);
        assert_eq!(setup_prelude(&HashMap::new()), None);
        // The image the wrapper runs is never named as the terminal's shell.
        assert!(runs_login_wrapper(&["/bin/sh".to_string(), login, "-l".to_string()], Path::new("/data/ship-nothing")));
    }

    /// #1788: the generated files of the login wrapper's folder, whole
    /// (the wrapper, bash's file, sh's and dash's), and the finish step's
    /// parts: every path written in, every token and push rewrite entry,
    /// the report only when interactive, and no `@NAME@` left. Pure.
    #[test]
    fn the_login_wrappers_files_are_as_written() {
        let b = fixed_barrier();
        let files: HashMap<String, String> = shell_files(&b).into_iter().collect();
        let mut names: Vec<&str> = files.keys().map(String::as_str).collect();
        names.sort_unstable();
        assert_eq!(names, ["bash_env.sh", "bashrc", "env.sh", "finish.sh", "login"]);
        let head = "# Octopush: this workspace's mission ships nothing, so a terminal's shell starts through these files. Written by the app; read-only.\n";
        // #1866: the finish step read past any function or alias named
        // `.`, and a line on stderr when it can't be read.
        let finish_line = "if \\command test -r '/data/ship-nothing/shell-ab12/finish.sh' && \\command . '/data/ship-nothing/shell-ab12/finish.sh'; then :; \
                           else \\command printf '%s\\n' 'Octopush: this mission ships nothing, and the process barrier'\\''s finish step couldn'\\''t be read, \
                           so this shell isn'\\''t behind the barrier.' >&2; fi\n";
        let login = [
            "#!/bin/sh\n",
            head,
            "real=${SHELL:-/bin/zsh}\n",
            "case $real in\n",
            "  '/data/ship-nothing/shell-ab12/login') real=/bin/zsh ;;\n",
            "esac\n",
            "case ${real##*/} in\n",
            "  bash)\n",
            "    exec \"$real\" --rcfile '/data/ship-nothing/shell-ab12/bashrc' -i\n",
            "    ;;\n",
            "  sh|dash)\n",
            "    if [ -n \"${ENV+set}\" ]; then OCTOPUSH_SHIP_NOTHING_USER_ENV=$ENV; export OCTOPUSH_SHIP_NOTHING_USER_ENV; else unset OCTOPUSH_SHIP_NOTHING_USER_ENV; fi\n",
            "    ENV='/data/ship-nothing/shell-ab12/env.sh'\n",
            "    export ENV\n",
            "    exec \"$real\" -l\n",
            "    ;;\n",
            "esac\n",
            "exec \"$real\" -l\n",
        ]
        .concat();
        assert_eq!(files["login"], login);
        let bashrc = [
            head,
            "if [ -r /etc/profile ]; then if . /etc/profile; then :; fi; fi\n",
            "if [ -r \"$HOME/.bash_profile\" ]; then if . \"$HOME/.bash_profile\"; then :; fi\n",
            "elif [ -r \"$HOME/.bash_login\" ]; then if . \"$HOME/.bash_login\"; then :; fi\n",
            "elif [ -r \"$HOME/.profile\" ]; then if . \"$HOME/.profile\"; then :; fi\n",
            "fi\n",
            finish_line,
        ]
        .concat();
        assert_eq!(files["bashrc"], bashrc);
        let env_sh = [
            head,
            "if [ -n \"${OCTOPUSH_SHIP_NOTHING_USER_ENV+set}\" ]; then if (\\command export ENV=\"$OCTOPUSH_SHIP_NOTHING_USER_ENV\") </dev/null 2>/dev/null; then ENV=$OCTOPUSH_SHIP_NOTHING_USER_ENV; fi; \\command unset -v OCTOPUSH_SHIP_NOTHING_USER_ENV 2>/dev/null || :; else \\command unset -v ENV 2>/dev/null || :; fi\n",
            "if [ -n \"${ENV-}\" ] && [ \"$ENV\" != '/data/ship-nothing/shell-ab12/env.sh' ] && [ -r \"$ENV\" ]; then if . \"$ENV\"; then :; fi; fi\n",
            finish_line,
        ]
        .concat();
        assert_eq!(files["env.sh"], env_sh);
        // #2038: a bash below reads the user's own BASH_ENV file, then the
        // finish step. #2071: between them, every alias and every function
        // named for a shimmed program goes.
        let unset_shimmed = format!("\\command unset -f {} 2>/dev/null || :\n", SHIMMED.join(" "));
        assert!(unset_shimmed.contains(" gh ") && unset_shimmed.contains(" npm ") && unset_shimmed.contains(" docker-compose "), "{unset_shimmed}");
        let bash_env = [
            head,
            "if [ -n \"${OCTOPUSH_SHIP_NOTHING_USER_BASH_ENV-}\" ] && [ \"$OCTOPUSH_SHIP_NOTHING_USER_BASH_ENV\" != '/data/ship-nothing/shell-ab12/bash_env.sh' ] \
             && [ -r \"$OCTOPUSH_SHIP_NOTHING_USER_BASH_ENV\" ]; then\n",
            // The user's file never reads under `-u`, which comes back.
            "  case $- in *u*) __octo_u=u ;; *) __octo_u= ;; esac\n",
            "  \\command set +u\n",
            "  if . \"$OCTOPUSH_SHIP_NOTHING_USER_BASH_ENV\"; then :; fi\n",
            "  case ${__octo_u-} in u) \\command set -u ;; esac\n",
            "  \\command unset -v __octo_u 2>/dev/null || :\n",
            "fi\n",
            "\\command unalias -a 2>/dev/null || :\n",
            unset_shimmed.as_str(),
            finish_line,
        ]
        .concat();
        assert_eq!(files["bash_env.sh"], bash_env);

        let finish = &files["finish.sh"];
        assert!(finish.starts_with(head), "{finish}");
        assert!(!regex::Regex::new("@[A-Z_]+@").unwrap().is_match(finish), "{finish}");
        for line in [
            "__octo_bin='/data/ship-nothing/ws-ab12'\n",
            "__octo_askpass='/data/ship-nothing/askpass/refuse'\n",
            "__octo_script='/data/ship-nothing/sh-ab12/sh'\n",
            "__octo_ssh=''\\''/data/ship-nothing/ws-ab12/ssh'\\'''\n",
            "if (\\command export PATH=\"$__octo_p\") </dev/null 2>/dev/null; then PATH=$__octo_p; \\command export PATH; fi\n",
            "if (\\command export GIT_ASKPASS=\"$__octo_askpass\" SSH_ASKPASS=\"$__octo_askpass\") </dev/null 2>/dev/null; then ",
            "if (\\command export npm_config_script_shell=\"$__octo_script\") </dev/null 2>/dev/null; then npm_config_script_shell=$__octo_script; \\command export npm_config_script_shell; fi\n",
            "if (\\command export GIT_SSH_COMMAND=\"$__octo_ssh\") </dev/null 2>/dev/null; then ",
            "  if (\\command export \"GIT_CONFIG_KEY_$__octo_n=$1\" \"GIT_CONFIG_VALUE_$__octo_n=$2\" \"GIT_CONFIG_COUNT=$((__octo_n + 1))\") </dev/null 2>/dev/null; then\n",
            "\\command unset -f __octo_gc 2>/dev/null || :\n",
            "  *i*) if [ -n \"${OCTOPUSH_SHIP_NOTHING_NONCE-}\" ]; then \\command printf '\\033]6973;barrier=%s:%s:%s:%s:%s:%s:%s:%s\\007' \"$OCTOPUSH_SHIP_NOTHING_NONCE\" \"$$\" ",
            "\\command unset -v OCTOPUSH_SHIP_NOTHING_NONCE 2>/dev/null || :\n",
            // #2038: BASH_ENV names the barrier's file, the user's kept.
            "  '/data/ship-nothing/shell-ab12/bash_env.sh') ;;\n",
            "       if (\\command export OCTOPUSH_SHIP_NOTHING_USER_BASH_ENV=\"$BASH_ENV\") </dev/null 2>/dev/null; then OCTOPUSH_SHIP_NOTHING_USER_BASH_ENV=$BASH_ENV; \\command export OCTOPUSH_SHIP_NOTHING_USER_BASH_ENV; fi\n",
            "if (\\command export BASH_ENV='/data/ship-nothing/shell-ab12/bash_env.sh') </dev/null 2>/dev/null; then BASH_ENV='/data/ship-nothing/shell-ab12/bash_env.sh'; \\command export BASH_ENV; fi\n",
            // #2038: held only when every part holds and the nonce is gone,
            // checked after the nonce's unset.
            "\\command unset -v OCTOPUSH_SHIP_NOTHING_NONCE 2>/dev/null || :\ncase $__octo_s$__octo_t$__octo_a$__octo_r$__octo_h${OCTOPUSH_SHIP_NOTHING_NONCE+x} in\n  10111) __octo_held=1 ;;\n  *) \\command unset -v __octo_held 2>/dev/null || : ;;\nesac\n",
        ] {
            assert!(finish.contains(line), "{line:?} in {finish}");
        }
        assert!(finish.contains(&format!("for __octo_n in {}; do \\command unset -v \"$__octo_n\" 2>/dev/null || :; done\n", scrubbed_names().join(" "))), "one token at a time");
        for (k, v) in git_pairs() {
            assert!(finish.contains(&format!("\n__octo_gc {} {}\n", sh_quote(&k), sh_quote(&v))), "{k}={v}");
        }
        assert!(finish.contains(&format!("if [ \"$__octo_k\" = {} ] && [ -z \"$__octo_v\" ]; then __octo_r=1; fi", sh_quote(&rewrite_key()))));
        // Nothing in it ends a shell on a read-only variable: every unset
        // is `command unset`, and every assignment of the user's variables
        // is tried in a subshell first.
        for line in finish.lines().filter(|l| l.contains("unset ")) {
            assert!(line.contains("\\command unset"), "{line}");
        }
    }

    /// The installed wrapper folder: read-only, the files [`shell_files`]
    /// renders for the barrier, and the wrapper named by the terminal's
    /// environment (#1788).
    #[test]
    fn the_install_writes_the_login_wrappers_folder() {
        use std::os::unix::fs::PermissionsExt;
        let r = repo();
        let login = r.barrier.login();
        assert_eq!(r.barrier.terminal_env("/usr/bin")[LOGIN_ENV], login.to_string_lossy());
        let dir = login.parent().unwrap();
        assert_eq!(std::fs::metadata(dir).unwrap().permissions().mode() & 0o777, 0o555);
        for (name, text) in shell_files(&r.barrier) {
            let path = dir.join(&name);
            assert_eq!(std::fs::read_to_string(&path).unwrap(), text, "{name}");
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o555, "{name}");
        }
        assert!(runs_login_wrapper(&[RUNNER_SHELL.to_string(), login.to_string_lossy().into_owned(), "-l".to_string()], dir.parent().unwrap()));
    }

    /// The shells the real-shell tests of #1788 run as the daemon's
    /// `$SHELL`, where this machine has them: bash (`/bin/bash` 3.2 on
    /// macOS), `/bin/sh` (bash as sh on macOS, often dash on Linux) and
    /// dash.
    fn real(paths: &[&'static str]) -> Option<&'static str> {
        paths.iter().copied().find(|p| Path::new(p).exists())
    }

    /// What a probe typed into a terminal prints: the first PATH entry,
    /// `GITHUB_TOKEN` and the nonce. Its echo (`af""ter`) never reads as
    /// its output (`after`).
    const PROBE_TYPED: &str = "echo af\"\"ter\"|${PATH%%:*}|${GITHUB_TOKEN-unset}|${OCTOPUSH_SHIP_NOTHING_NONCE-unset}|\"; exit\n";

    /// Start terminal `case` of `r` in a real PTY through the PTY daemon
    /// `client` (its own `build_shell_command`), as the app starts one
    /// (#1788): the barrier's spawn environment with nonce `n1`, its home
    /// holding `files`, the daemon's `$SHELL` standing as `shell`; through
    /// the login wrapper ([`spawn_shell`]) when `wrapped`, else as the
    /// daemon starts a bare login shell (the control run). [`PROBE_TYPED`]
    /// is typed into it at once, as a user would. Returns the shell's pid
    /// and all the terminal showed until it ended.
    fn pty_terminal(client: &crate::pty_client::DaemonClient, r: &Repo, case: &str, files: &[(&str, &str)], shell: &str, wrapped: bool) -> (u32, String) {
        pty_terminal_naming(client, r, case, files, shell, wrapped, &[])
    }

    /// [`pty_terminal`], with each of `named` (a variable, a file name) set
    /// in the spawn's environment to that file's path in the home (#1841:
    /// the user's own `ENV`).
    fn pty_terminal_naming(
        client: &crate::pty_client::DaemonClient,
        r: &Repo,
        case: &str,
        files: &[(&str, &str)],
        shell: &str,
        wrapped: bool,
        named: &[(&str, &str)],
    ) -> (u32, String) {
        use crate::pty_client::TermEvent;
        let home = r.ws.parent().unwrap().join(format!("pty-home-{case}"));
        std::fs::create_dir_all(&home).unwrap();
        for (name, text) in files {
            std::fs::write(home.join(name), text).unwrap();
        }
        let mut env = r.barrier.terminal_env("/usr/bin:/bin");
        env.insert("HOME".to_string(), home.to_string_lossy().into_owned());
        for (key, file) in named {
            env.insert(key.to_string(), home.join(file).to_string_lossy().into_owned());
        }
        env.insert("SHELL".to_string(), shell.to_string());
        env.insert(USER_ZDOTDIR.to_string(), String::new());
        env.insert(NONCE_ENV.to_string(), "n1".to_string());
        let start = if wrapped { spawn_shell(&env, None) } else { Some(shell.to_string()) };
        if wrapped {
            assert_eq!(start.as_deref().map(PathBuf::from), Some(r.barrier.login()), "{case}: the wrapper");
        }
        let cwd = r.ws.to_string_lossy().into_owned();
        let pid = client.spawn(case, &cwd, &env, start.as_deref(), 24, 200).unwrap();
        let rx = client.attach(case, 0).unwrap();
        client.write(case, PROBE_TYPED.as_bytes()).unwrap();
        let mut out = Vec::new();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(90);
        while std::time::Instant::now() < deadline {
            match rx.recv_timeout(std::time::Duration::from_millis(200)) {
                Ok(TermEvent::Data { bytes, .. }) => out.extend(bytes),
                Ok(TermEvent::Exit { .. }) | Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
                _ => {}
            }
        }
        let _ = client.remove(case);
        (pid, String::from_utf8_lossy(&out).into_owned())
    }

    /// A profile that puts `/usr/bin` first and exports a token.
    const REORDERS: &str = "export PATH=/usr/bin:/bin:$PATH\nexport GITHUB_TOKEN=ghp_profile\n";
    /// A profile under `set -e` and `set -u` that marks PATH (reordered)
    /// and a token read-only.
    const READONLY: &str = "set -eu\nPATH=/usr/bin:/bin:$PATH\nexport PATH\nreadonly PATH\nGITHUB_TOKEN=ghp_profile\nexport GITHUB_TOKEN\nreadonly GITHUB_TOKEN\n";
    /// [`READONLY`] without `set -eu`, where an interactive macOS bash 3.2
    /// meets a failed assignment by going back to its top level (#1841).
    const READONLY_PLAIN: &str = "PATH=/usr/bin:/bin:$PATH\nexport PATH\nreadonly PATH\nGITHUB_TOKEN=ghp_profile\nexport GITHUB_TOKEN\nreadonly GITHUB_TOKEN\n";

    /// Whether the shell's report came before the probe's answer (`answer`):
    /// the shell that answered the prompt is the one that ran the finish
    /// step, not a subshell that went on reading the terminal (#1841).
    fn reported_first(text: &str, answer: &str) -> bool {
        matches!((text.find("\x1b]6973;barrier="), text.find(answer)), (Some(report), Some(answer)) if report < answer)
    }
    /// The end of a startup file under `set -e` whose last status is 1: a
    /// common last line, with the file it sources missing (#1841).
    const ERREXIT_LAST: &str = "set -e\n[ -s \"$HOME/.missing\" ] && . \"$HOME/.missing\"\n";

    /// #1788: a bash terminal in a real PTY, through the login wrapper, with
    /// crafted startup files. Without the wrapper (the control run) macOS's
    /// `path_helper` puts the system folders ahead of the shims and nothing
    /// reports. Through it, whichever profile name bash reads (and a
    /// `.bashrc` it sources, which sets `PROMPT_COMMAND`: kept, and run at
    /// each prompt; one that changes PATH would run after the report and
    /// isn't held, spec §3.6), a profile that
    /// `return`s early: the first prompt has the shims first, no token and
    /// no nonce, and the shell reported once, with its nonce and its own
    /// pid, proven; so does one under `set -e` whose last status is 1
    /// (#1841), and so does one that defines a function or alias named `.`
    /// (#1866). A read-only PATH and token under `set -eu`: left,
    /// reported (`Fell`), and the shell goes on. A profile that `exec`s zsh:
    /// that zsh reports (`ZDOTDIR` still names the barrier's files). One
    /// that `exec`s another program: no report (`Unproven`).
    #[test]
    #[serial_test::serial]
    fn a_bash_terminal_holds_the_barrier_through_the_login_wrapper() {
        let Some(bash) = real(&["/bin/bash", "/usr/bin/bash"]) else { return };
        let d = crate::talk_procs::e2e::boot();
        let client = crate::pty_client::DaemonClient::connect_to(d.sock.to_str().unwrap()).unwrap();
        let r = repo();
        let bin = r.barrier.bin.display().to_string();
        let held = format!("after|{bin}|unset|unset|");

        let (pid, text) = pty_terminal(&client, &r, "control", &[(".bash_profile", "export GITHUB_TOKEN=ghp_profile\n")], bash, false);
        assert!(ReportScanner::new("n1", pid).feed(text.as_bytes()).is_none(), "control: no report: {text:?}");
        assert!(text.contains("|ghp_profile|n1|"), "control: the token and the nonce stay: {text:?}");
        if cfg!(target_os = "macos") {
            assert!(!text.contains(&format!("after|{bin}|")), "control: path_helper put the system folders first: {text:?}");
        }

        let bashrc = ("bashrc-ran", ".bashrc");
        for (case, profile) in [("bash-profile", ".bash_profile"), ("bash-login", ".bash_login"), ("profile", ".profile")] {
            let sources = format!("{REORDERS}[ -r \"$HOME/.bashrc\" ] && . \"$HOME/.bashrc\"\n");
            let files = [(profile, sources.as_str()), (bashrc.1, "PROMPT_COMMAND='echo prompt-kept'\necho bashrc-ran\n")];
            let (pid, text) = pty_terminal(&client, &r, case, &files, bash, true);
            let report = ReportScanner::new("n1", pid).feed(text.as_bytes()).unwrap_or_else(|| panic!("{case}: no report: {text:?}"));
            assert_eq!(report.missing(), None, "{case}: {text:?}");
            assert_eq!(text.matches("\x1b]6973;barrier=").count(), 1, "{case}: one report: {text:?}");
            assert!(text.contains(bashrc.0), "{case}: .bashrc read through the profile: {text:?}");
            assert!(text.contains("prompt-kept"), "{case}: the user's PROMPT_COMMAND kept: {text:?}");
            assert!(text.contains(&held), "{case}: {text:?}");
        }

        let returns = format!("{REORDERS}return\necho never-here\n");
        let (pid, text) = pty_terminal(&client, &r, "return", &[(".bash_profile", returns.as_str())], bash, true);
        let report = ReportScanner::new("n1", pid).feed(text.as_bytes()).unwrap_or_else(|| panic!("return: no report: {text:?}"));
        assert_eq!(report.missing(), None, "return: {text:?}");
        assert!(text.contains(&held) && !text.contains("never-here"), "return: {text:?}");

        // #1866: a function or alias named `.` can't skip the finish step.
        for (case, profile) in dot_replaced() {
            let (pid, text) = pty_terminal(&client, &r, case, &[(".bash_profile", profile.as_str())], bash, true);
            let report = ReportScanner::new("n1", pid).feed(text.as_bytes()).unwrap_or_else(|| panic!("{case}: no report: {text:?}"));
            assert_eq!(report.missing(), None, "{case}: {text:?}");
            assert!(text.contains(&held), "{case}: {text:?}");
        }

        let errexit = format!("{REORDERS}{ERREXIT_LAST}");
        let (pid, text) = pty_terminal(&client, &r, "errexit", &[(".bash_profile", errexit.as_str())], bash, true);
        let report = ReportScanner::new("n1", pid).feed(text.as_bytes()).unwrap_or_else(|| panic!("set -e: no report: {text:?}"));
        assert_eq!(report.missing(), None, "set -e: {text:?}");
        assert!(text.contains(&held), "set -e: the profile's last status doesn't end the shell: {text:?}");

        for (case, profile) in [("readonly", READONLY), ("readonly-plain", READONLY_PLAIN)] {
            let (pid, text) = pty_terminal(&client, &r, case, &[(".bash_profile", profile)], bash, true);
            let report = ReportScanner::new("n1", pid).feed(text.as_bytes()).unwrap_or_else(|| panic!("{case}: no report: {text:?}"));
            assert_eq!(report.missing().as_deref(), Some("its PATH doesn't start with the shims and 1 token is still set"), "{case}: {text:?}");
            let answer = "after|/usr/bin|ghp_profile|unset|";
            assert!(text.contains(answer), "{case}: the shell goes on: {text:?}");
            assert!(reported_first(&text, answer), "{case}: the shell that reported answered: {text:?}");
        }

        if let Some(zsh) = real(&["/bin/zsh", "/usr/bin/zsh"]) {
            let execs = format!("{REORDERS}exec {zsh}\n");
            let (pid, text) = pty_terminal(&client, &r, "exec-zsh", &[(".bash_profile", execs.as_str())], bash, true);
            let report = ReportScanner::new("n1", pid).feed(text.as_bytes()).unwrap_or_else(|| panic!("exec zsh: zsh reports: {text:?}"));
            assert_eq!(report.missing(), None, "exec zsh: {text:?}");
            assert!(text.contains(&held), "exec zsh: {text:?}");
        }

        let (pid, text) = pty_terminal(&client, &r, "exec-sleep", &[(".bash_profile", "exec /bin/sleep 1\n")], bash, true);
        assert!(ReportScanner::new("n1", pid).feed(text.as_bytes()).is_none() && !text.contains("after|"), "exec sleep: no report: {text:?}");
    }

    /// #1788: an sh and a dash terminal in a real PTY, through the login
    /// wrapper (`ENV` names the barrier's file, read after the profile):
    /// held and proven after a profile that reorders PATH and exports a
    /// token; `Fell`, and the shell goes on, after one that marks PATH and a
    /// token read-only under `set -eu`; no report (`Unproven`) after one
    /// that sets `ENV` itself, whose file is read in place of the barrier's.
    /// #1841: held and proven after a profile that makes `ENV` read-only
    /// (no recursion), after a user's `ENV` file that ends with a status of
    /// 1 under `set -e`, and after a profile that defaults `ENV` (whose file
    /// is then not read, a stated limit). Each read-only case, with and
    /// without `set -eu`, reports before the probe's answer: the shell that
    /// reported is the one that answered, never a trial's subshell that went
    /// on reading the terminal (macOS's sh). The sh one reads as `sh` (macOS's `/bin/sh` keeps `argv[0]` when it
    /// re-execs the shell it selects, so bash runs as sh and reads `ENV`)
    /// or, where `/bin/sh` is dash, as `dash`: a wrapped shell either way.
    #[test]
    #[serial_test::serial]
    fn an_sh_or_dash_terminal_holds_the_barrier_through_the_login_wrapper() {
        let d = crate::talk_procs::e2e::boot();
        let client = crate::pty_client::DaemonClient::connect_to(d.sock.to_str().unwrap()).unwrap();
        let r = repo();
        let bin = r.barrier.bin.display().to_string();
        for shell in [real(&["/bin/sh"]), real(&["/bin/dash", "/usr/bin/dash"])].into_iter().flatten() {
            let name = Path::new(shell).file_name().unwrap().to_string_lossy().into_owned();
            let (pid, text) = pty_terminal(&client, &r, &format!("{name}-held"), &[(".profile", REORDERS)], shell, true);
            let report = ReportScanner::new("n1", pid).feed(text.as_bytes()).unwrap_or_else(|| panic!("{shell}: no report: {text:?}"));
            assert_eq!(report.missing(), None, "{shell}: {text:?}");
            assert!(text.contains(&format!("after|{bin}|unset|unset|")), "{shell}: {text:?}");

            for (case, profile) in [("readonly", READONLY), ("readonly-plain", READONLY_PLAIN)] {
                let (pid, text) = pty_terminal(&client, &r, &format!("{name}-{case}"), &[(".profile", profile)], shell, true);
                let report = ReportScanner::new("n1", pid).feed(text.as_bytes()).unwrap_or_else(|| panic!("{shell} {case}: no report: {text:?}"));
                assert_eq!(report.missing().as_deref(), Some("its PATH doesn't start with the shims and 1 token is still set"), "{shell} {case}: {text:?}");
                let answer = "after|/usr/bin|ghp_profile|unset|";
                assert!(text.contains(answer), "{shell} {case}: the shell goes on: {text:?}");
                assert!(reported_first(&text, answer), "{shell} {case}: the shell that reported answered: {text:?}");
            }

            let own_env = format!("{REORDERS}ENV=$HOME/.shrc\nexport ENV\n");
            let files = [(".profile", own_env.as_str()), (".shrc", "echo shrc-ran\n")];
            let (pid, text) = pty_terminal(&client, &r, &format!("{name}-env"), &files, shell, true);
            assert!(ReportScanner::new("n1", pid).feed(text.as_bytes()).is_none(), "{shell}: the profile's ENV replaced the barrier's: {text:?}");
            assert!(text.contains("shrc-ran"), "{shell}: {text:?}");

            // #1841: a profile that makes ENV read-only, with or without an
            // ENV of the user's: the barrier's file isn't read again (no
            // recursion), and the shell holds and proves the barrier.
            let readonly_env = format!("{REORDERS}readonly ENV\n");
            for (case, named) in [("readonly-env", &[][..]), ("readonly-user-env", &[("ENV", ".shrc")][..])] {
                let files = [(".profile", readonly_env.as_str()), (".shrc", "echo shrc-ran\n")];
                let (pid, text) = pty_terminal_naming(&client, &r, &format!("{name}-{case}"), &files, shell, true, named);
                let report = ReportScanner::new("n1", pid).feed(text.as_bytes()).unwrap_or_else(|| panic!("{shell} {case}: no report: {text:?}"));
                assert_eq!(report.missing(), None, "{shell} {case}: {text:?}");
                let answer = format!("after|{bin}|unset|unset|");
                assert!(text.contains(&answer), "{shell} {case}: {text:?}");
                assert!(reported_first(&text, &answer), "{shell} {case}: proven only by the shell that answered: {text:?}");
                assert!(!text.contains("readonly variable"), "{shell} {case}: ENV tried without an error: {text:?}");
            }

            // #1841: the user's own ENV file ends under `set -e` with a status
            // of 1: it is read, and the shell goes on.
            let shrc = format!("echo shrc-ran\n{ERREXIT_LAST}");
            let files = [(".profile", REORDERS), (".shrc", shrc.as_str())];
            let (pid, text) = pty_terminal_naming(&client, &r, &format!("{name}-errexit"), &files, shell, true, &[("ENV", ".shrc")]);
            let report = ReportScanner::new("n1", pid).feed(text.as_bytes()).unwrap_or_else(|| panic!("{shell} set -e: no report: {text:?}"));
            assert_eq!(report.missing(), None, "{shell} set -e: {text:?}");
            assert!(text.contains("shrc-ran"), "{shell} set -e: the user's ENV file read: {text:?}");
            assert!(text.contains(&format!("after|{bin}|unset|unset|")), "{shell} set -e: the shell goes on: {text:?}");

            // #1841, a stated limit (docs/FEATURES.md): a profile's default
            // for ENV sees the barrier's file and keeps it, so the barrier
            // holds and the file the default names isn't read.
            let default_env = format!("{REORDERS}ENV=${{ENV:-$HOME/.shrc}}\nexport ENV\n");
            let files = [(".profile", default_env.as_str()), (".shrc", "echo shrc-ran\n")];
            let (pid, text) = pty_terminal(&client, &r, &format!("{name}-default-env"), &files, shell, true);
            let report = ReportScanner::new("n1", pid).feed(text.as_bytes()).unwrap_or_else(|| panic!("{shell} default ENV: no report: {text:?}"));
            assert_eq!(report.missing(), None, "{shell} default ENV: {text:?}");
            assert!(text.contains(&format!("after|{bin}|unset|unset|")), "{shell} default ENV: {text:?}");
            assert!(!text.contains("shrc-ran"), "{shell} default ENV: the default's file isn't read: {text:?}");
        }

        // What the OS shows the wrapped /bin/sh run as, once it reported
        // (so the wrapper has exec'd it), read with the barrier's own root,
        // so the wrapper's image would read as no shell.
        let Some(sh) = real(&["/bin/sh"]) else { return };
        let home = r.ws.parent().unwrap().join("pty-home-kind");
        std::fs::create_dir_all(&home).unwrap();
        let mut env = r.barrier.terminal_env("/usr/bin:/bin");
        env.insert("HOME".to_string(), home.to_string_lossy().into_owned());
        env.insert("SHELL".to_string(), sh.to_string());
        env.insert(NONCE_ENV.to_string(), "n1".to_string());
        let cwd = r.ws.to_string_lossy().into_owned();
        let pid = client.spawn("kind", &cwd, &env, spawn_shell(&env, None).as_deref(), 24, 200).unwrap();
        let rx = client.attach("kind", 0).unwrap();
        let mut scanner = ReportScanner::new("n1", pid);
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(90);
        let mut proven = false;
        while !proven && std::time::Instant::now() < deadline {
            if let Ok(crate::pty_client::TermEvent::Data { bytes, .. }) = rx.recv_timeout(std::time::Duration::from_millis(200)) {
                proven = scanner.feed(&bytes).is_some_and(|report| report.missing().is_none());
            }
        }
        let root = r.barrier.shell_dir.parent().unwrap().to_path_buf();
        let kind = std::cell::Cell::new(None);
        let named = settle(&|| {
            kind.set(shell_kind(&image_of(pid), &crate::workspace_setup::runner_path(), &runner_shells(), &root));
            kind.get().is_some()
        });
        let _ = client.remove("kind");
        assert!(proven, "the wrapped sh proved itself");
        assert!(named, "the wrapped sh reads as a shell");
        let kind = kind.get().unwrap_or_default();
        assert!(WRAPPED_SHELLS.contains(&kind), "{kind}");
        if cfg!(target_os = "macos") {
            assert_eq!(kind, "sh", "macOS's /bin/sh keeps argv[0]");
        }
    }

    /// The shells the prelude's real-shell tests run (#1866): bash, `/bin/sh`
    /// and dash where this machine has them, each with the profile file its
    /// login shell reads.
    fn prelude_shells() -> Vec<(&'static str, &'static str, &'static str)> {
        [("bash", real(&["/bin/bash", "/usr/bin/bash"]), ".bash_profile"), ("sh", real(&["/bin/sh"]), ".profile"), ("dash", real(&["/bin/dash", "/usr/bin/dash"]), ".profile")]
            .into_iter()
            .filter_map(|(name, shell, profile)| shell.map(|shell| (name, shell, profile)))
            .collect()
    }

    /// A profile that marks one tool's sign-in setting read-only (#1790).
    const READONLY_BLIND: &str = "GLAB_CONFIG_DIR=/home/me/glab\nexport GLAB_CONFIG_DIR\nreadonly GLAB_CONFIG_DIR\n";
    /// A profile that marks a token read-only, PATH left as it was.
    const READONLY_TOKEN: &str = "GITHUB_TOKEN=ghp_profile\nexport GITHUB_TOKEN\nreadonly GITHUB_TOKEN\n";
    /// #2071: what a user's own `BASH_ENV` file may hold for two shimmed
    /// programs: a function for `gh` and an alias for `npm`.
    const SHIMS_IN_BASH_ENV: &str = "gh() { /bin/echo function-gh; }\nshopt -s expand_aliases\nalias npm=/bin/echo\n";

    /// #1866: the profiles under which the old prelude (a bare `. finish.sh`)
    /// was skipped without a word under bash: one that defines a function
    /// named `.`, one that aliases `.` away. Each also reorders PATH and
    /// exports a token ([`REORDERS`]), so a skipped finish step shows.
    fn dot_replaced() -> [(&'static str, String); 2] {
        [("function-dot", format!("{REORDERS}.() {{ :; }}\n")), ("alias-dot", format!("{REORDERS}shopt -s expand_aliases\nalias .=:\n"))]
    }

    /// #2038: profiles that redefine `command`, each after [`REORDERS`]: a
    /// function the prelude removes, so the finish step runs and holds.
    fn command_replaced() -> String {
        format!("{REORDERS}command() {{ :; }}\n")
    }

    /// #2038, bash only: profiles that leave `command` something else than
    /// the builtin, which the prelude can't remove: a readonly function, and
    /// the builtin turned off (`/usr/bin/command`, where there is one, runs
    /// each call in a child). Each after [`REORDERS`], so the script must
    /// not run.
    fn command_disabled() -> [(&'static str, String); 2] {
        [("readonly-command", format!("{REORDERS}command() {{ :; }}\nreadonly -f command\n")), ("enable-n-command", format!("{REORDERS}enable -n command\n"))]
    }

    /// #2038: a profile that gives two shimmed programs a path of their own,
    /// an alias for `npm` (bash expands it once `expand_aliases` is on, dash
    /// always) and a function for `git`, after [`REORDERS`].
    fn shims_aliased() -> String {
        format!("{REORDERS}shopt -s expand_aliases 2>/dev/null\nalias npm=/bin/echo\ngit() {{ /bin/echo function-git; }}\n")
    }

    /// #2038: profiles under which the finish step can't put the rest of the
    /// barrier in place, each after [`REORDERS`] (so PATH and the tokens are
    /// put right): a readonly `GIT_CONFIG_COUNT` (no push rewrite), a
    /// readonly `GIT_ASKPASS`, and a readonly nonce.
    fn unheld() -> [(&'static str, String); 3] {
        [
            ("readonly-config-count", format!("{REORDERS}GIT_CONFIG_COUNT=0\nexport GIT_CONFIG_COUNT\nreadonly GIT_CONFIG_COUNT\n")),
            ("readonly-askpass", format!("{REORDERS}GIT_ASKPASS=/usr/bin/true\nexport GIT_ASKPASS\nreadonly GIT_ASKPASS\n")),
            ("readonly-nonce", format!("{REORDERS}{NONCE_ENV}=n1\nreadonly {NONCE_ENV}\n")),
        ]
    }

    /// `env` with its login wrapper moved to a folder that doesn't exist, so
    /// the prelude names a finish step that is gone (#1866).
    fn finish_gone(r: &Repo, env: &HashMap<String, String>) -> HashMap<String, String> {
        let mut env = env.clone();
        env.insert(LOGIN_ENV.to_string(), r.ws.parent().unwrap().join("gone").join(LOGIN_WRAPPER).to_string_lossy().into_owned());
        env
    }

    /// #2071: a bash below the barrier, started as scripts start one, with
    /// what a user's `BASH_ENV` file may do for convenience: whatever it
    /// returns, fails at or sets, the shims come first, no token is left,
    /// and `gh` and `npm` are the shims. `[ -z "$PS1" ] && return`, which
    /// under `-u` ends bash's own startup reading, is one of them. The
    /// script gets the options and arguments a plain bash that reads the
    /// same file gives it, `-u` included, and none of the file's names.
    #[test]
    fn a_nested_bash_meets_the_shims_and_keeps_its_options() {
        let r = repo();
        let Some(bash) = real(&["/bin/bash", "/usr/bin/bash"]) else { return };
        let bin = r.barrier.bin.display().to_string();
        let home = r.ws.parent().unwrap().join("nested-home");
        std::fs::create_dir_all(&home).unwrap();
        let benv = home.join("benv");
        let barrier_env = r.barrier.shell_dir.join(BASH_ENV_FILE);
        let run = |start: &[&str], bash_env: &Path, script: &str| -> String {
            let out = Command::new(bash)
                .args(start)
                .args(["-c", script, "zero", "one", "two"])
                .env_clear()
                .env("HOME", &home)
                .env("PATH", format!("{bin}:/usr/bin:/bin"))
                // A bash that looks started by a remote shell reads other files.
                .env("SHLVL", "1")
                .env("BASH_ENV", bash_env)
                .env(USER_BASH_ENV, &benv)
                .current_dir(&r.ws)
                .stdin(std::process::Stdio::null())
                .output()
                .unwrap();
            assert_eq!(out.status.code(), Some(0), "bash {start:?}: {}", String::from_utf8_lossy(&out.stderr));
            String::from_utf8_lossy(&out.stdout).into_owned()
        };
        let options = "set +o; shopt -p || :; echo \"$-|$#:$*|${__octo_u-gone}\"";
        for last in ["", "[ -z \"$PS1\" ] && return", "return 3", "false", "set -e", "set -u", "set -f; set -o pipefail", "shopt -s extglob", "set -- a b"] {
            let file = format!("export PATH=/usr/bin:/bin:$PATH\nexport GITHUB_TOKEN=ghp_benv\n{SHIMS_IN_BASH_ENV}{last}\n");
            std::fs::write(&benv, &file).unwrap();
            // What the PS1 line does where nothing trips on it.
            let plain = home.join("plain");
            std::fs::write(&plain, file.replace("[ -z \"$PS1\" ] && ", "")).unwrap();
            for start in [&[][..], &["-e"], &["-u"], &["-eu"], &["-x"], &["-euo", "pipefail"]] {
                let held = run(start, &barrier_env, "echo \"${PATH%%:*}|${GITHUB_TOKEN-unset}|$(command -v gh)|$(command -v npm)|\"");
                assert_eq!(held, format!("{bin}|unset|{bin}/gh|{bin}/npm|\n"), "bash {start:?}, a file ending in {last:?}");
                assert_eq!(run(start, &barrier_env, options), run(start, &plain, options), "bash {start:?}, a file ending in {last:?}");
            }
        }
        // `-u` stays the script's even after a file that turns it off.
        std::fs::write(&benv, "set +u\n").unwrap();
        assert!(run(&["-u"], &barrier_env, "echo $-").contains('u'));
        assert!(!run(&[], &barrier_env, "echo $-").contains('u'), "and is never added");
    }

    /// #1788: the setup script's shell, as the runner starts it (`<shell>
    /// -l -c "<prelude><script>"`, the prelude [`setup_prelude`]): under
    /// bash, sh and dash the script finds the shims first and no token after
    /// a profile that reorders PATH and exports one, and prints no report (it
    /// isn't interactive). #1866: it fails closed. A profile that defines a
    /// function or alias named `.` can't skip the finish step (bash holds;
    /// sh and dash hold, or reject such a profile and run nothing); a finish
    /// step that is gone, a profile that marks PATH read-only (with and
    /// without `set -eu`) and one that marks a token read-only each end the
    /// shell with 126 and their reason, before the script's first line.
    /// #2038: a profile's function named `command` is removed and the step
    /// holds; under bash a readonly one, or the builtin turned off, still
    /// never lets the script run. A profile's alias or function for a
    /// shimmed program is gone before the script. A readonly
    /// `GIT_CONFIG_COUNT`, `GIT_ASKPASS` or nonce refuses with
    /// [`PRELUDE_HELD`]. A `bash -l -c` the script starts, which reads the
    /// profile again, still finds the shims first and no token, and a plain
    /// `bash -c` reads the user's own `BASH_ENV` file and then the finish
    /// step. #2071: in either, a function or alias for a shimmed program
    /// (from the profile read again, or the user's `BASH_ENV` file) is gone.
    #[test]
    fn the_setup_script_runs_behind_the_barrier_after_its_prelude() {
        let r = repo();
        let bin = r.barrier.bin.display().to_string();
        let env = r.barrier.terminal_env("/usr/bin:/bin");
        let script = "echo \"af\"\"ter|${PATH%%:*}|${GITHUB_TOKEN-unset}|\"\necho script-end\n";
        let run_script = |case: &str, shell: &str, profile: (&str, &str), env: &HashMap<String, String>, script: &str| -> (Option<i32>, String) {
            let prelude = setup_prelude(env).expect("a prelude");
            let home = r.ws.parent().unwrap().join(format!("setup-home-{case}"));
            std::fs::create_dir_all(&home).unwrap();
            std::fs::write(home.join(profile.0), profile.1).unwrap();
            std::fs::write(home.join("benv"), format!("echo benv-ran\nexport PATH=/usr/bin:/bin:$PATH\nexport GITHUB_TOKEN=ghp_benv\n{SHIMS_IN_BASH_ENV}")).unwrap();
            let out = Command::new(shell)
                .args(["-l", "-c", &format!("{prelude}{script}")])
                .env_clear()
                .env("HOME", &home)
                .env("PATH", "/usr/bin:/bin")
                .envs(env)
                .env(NONCE_ENV, "n1")
                .current_dir(&r.ws)
                .stdin(std::process::Stdio::null())
                .output()
                .unwrap();
            (out.status.code(), format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr)))
        };
        let run = |case: &str, shell: &str, profile: (&str, &str), env: &HashMap<String, String>| run_script(case, shell, profile, env, script);
        let held = format!("after|{bin}|unset|\nscript-end\n");
        let gone = finish_gone(&r, &env);
        let bash = real(&["/bin/bash", "/usr/bin/bash"]);
        for (name, shell, profile) in prelude_shells() {
            let (code, text) = run(&format!("{name}-held"), shell, (profile, REORDERS), &env);
            assert!(text.contains(&held), "{name}: {text:?}");
            assert_eq!(code, Some(0), "{name}: {text:?}");
            assert!(!text.contains("\x1b]6973"), "{name}: not interactive, no report: {text:?}");
            assert!(!text.contains(PRELUDE_BLINDS), "{name}: every blind held: {text:?}");
            let (code, text) = run(&format!("{name}-blind"), shell, (profile, READONLY_BLIND), &env);
            assert!(text.contains(&held) && text.contains(PRELUDE_BLINDS), "{name}: said, and the script runs: {text:?}");
            assert_eq!(code, Some(0), "{name}: {text:?}");

            let mut replaced = dot_replaced().to_vec();
            replaced.push(("function-command", command_replaced()));
            for (case, text_of) in replaced {
                let (code, text) = run(&format!("{name}-{case}"), shell, (profile, text_of.as_str()), &env);
                if name == "bash" {
                    assert!(text.contains(&held), "{name} {case}: the finish step ran: {text:?}");
                } else {
                    assert!(text.contains(&held) || (!text.contains("after|") && code != Some(0)), "{name} {case}: held, or nothing ran: {text:?}");
                }
            }
            if name == "bash" {
                // #2038: `command` that isn't the builtin can't run the
                // script outside the barrier: the refusal ends the shell.
                for (case, text_of) in command_disabled() {
                    let (code, text) = run(&format!("{name}-{case}"), shell, (profile, text_of.as_str()), &env);
                    assert!(code.is_some_and(|c| c != 0), "{name} {case}: {text:?}");
                    assert!(!text.contains("after|") && !text.contains("script-end"), "{name} {case}: the script never ran: {text:?}");
                }
            }

            // #2038: an alias or function for a shimmed program is gone.
            let probe = "echo \"x|$(command -v git)|$(command -v npm)|\"\n";
            let (code, text) = run_script(&format!("{name}-aliased"), shell, (profile, shims_aliased().as_str()), &env, probe);
            assert!(text.contains(&format!("x|{bin}/git|{bin}/npm|")), "{name} aliased: {text:?}");
            assert_eq!(code, Some(0), "{name} aliased: {text:?}");

            let refusals = [
                ("gone", REORDERS, &gone, PRELUDE_UNREAD),
                ("readonly", READONLY, &env, PRELUDE_PATH),
                ("readonly-plain", READONLY_PLAIN, &env, PRELUDE_PATH),
                ("readonly-token", READONLY_TOKEN, &env, PRELUDE_TOKEN),
            ];
            let unheld = unheld();
            let unheld = unheld.iter().map(|(case, text_of)| (*case, text_of.as_str(), &env, PRELUDE_HELD));
            for (case, text_of, env, why) in refusals.into_iter().chain(unheld) {
                let (code, text) = run(&format!("{name}-{case}"), shell, (profile, text_of), env);
                assert_eq!(code, Some(PRELUDE_EXIT), "{name} {case}: {text:?}");
                assert!(text.contains(&format!("{why}\n")), "{name} {case}: the reason: {text:?}");
                assert!(!text.contains("after|") && !text.contains("script-end"), "{name} {case}: the script never ran: {text:?}");
            }

            // #2038: a bash the script starts finishes after its own
            // startup: a login one after the profile it reads again, a plain
            // one after the user's own BASH_ENV file.
            let Some(bash) = bash else { continue };
            let nested = format!("{bash} -l -c 'echo \"nested|${{PATH%%:*}}|${{GITHUB_TOKEN-unset}}|\"'\n");
            let (code, text) = run_script(&format!("{name}-nested-login"), shell, (profile, REORDERS), &env, &nested);
            assert!(text.contains(&format!("nested|{bin}|unset|")), "{name} nested bash -l: {text:?}");
            assert_eq!(code, Some(0), "{name} nested bash -l: {text:?}");
            // #2071: a function the profile gives `gh`, which a login bash
            // reads again, is gone in it.
            let gh_function = format!("{REORDERS}gh() {{ /bin/echo function-gh; }}\n");
            let nested = format!("{bash} -l -c 'echo \"nested|$(command -v gh)|\"'\n");
            let (code, text) = run_script(&format!("{name}-nested-login-function"), shell, (profile, gh_function.as_str()), &env, &nested);
            assert!(text.contains(&format!("nested|{bin}/gh|")), "{name} nested bash -l, gh a function: {text:?}");
            assert_eq!(code, Some(0), "{name} nested bash -l, gh a function: {text:?}");
            // ... and a plain one reads the user's BASH_ENV file, whose
            // function and alias for shimmed programs are gone after it.
            let user_bash_env = format!("{REORDERS}BASH_ENV=$HOME/benv\nexport BASH_ENV\n");
            let nested = format!("{bash} -c 'echo \"nested|${{PATH%%:*}}|${{GITHUB_TOKEN-unset}}|$(command -v gh)|$(command -v npm)|\"'\n");
            let (code, text) = run_script(&format!("{name}-user-bash-env"), shell, (profile, user_bash_env.as_str()), &env, &nested);
            assert!(text.contains(&format!("nested|{bin}|unset|{bin}/gh|{bin}/npm|")), "{name} user BASH_ENV: {text:?}");
            assert!(text.contains("benv-ran"), "{name} user BASH_ENV: the user's file read: {text:?}");
            assert_eq!(code, Some(0), "{name} user BASH_ENV: {text:?}");
        }
    }

    /// #1842: Review's test drawer runs `<shell> -lc <script>`, the script
    /// [`test_command_script`]. Under real bash, sh and dash, after a profile
    /// that puts the system's folders first (as macOS's `path_helper` does),
    /// a ship-nothing workspace's command resolves `git` to the shim; the
    /// bare command (the control run) finds the system's. zsh and a
    /// delivering workspace get the command as it is. #1866: a function or
    /// alias named `.` can't skip the finish step, and a finish step that is
    /// gone, a read-only PATH or a read-only token refuse the command with
    /// 126 and the reason on stderr, which the drawer shows.
    #[test]
    fn the_test_drawer_command_resolves_git_to_the_shim_under_bash_sh_and_dash() {
        let r = repo();
        let shim = r.barrier.bin.join("git").display().to_string();
        let env = r.barrier.terminal_env("/usr/bin:/bin");
        let command = "echo \"git=$(command -v git)|${GITHUB_TOKEN-unset}\"";
        let run = |case: &str, shell: &str, profile: (&str, &str), env: &HashMap<String, String>, script: &str| -> (Option<i32>, String, String) {
            let home = r.ws.parent().unwrap().join(format!("drawer-home-{case}"));
            std::fs::create_dir_all(&home).unwrap();
            std::fs::write(home.join(profile.0), profile.1).unwrap();
            let out = Command::new(shell)
                .args(["-lc", script])
                .env_clear()
                .env("HOME", &home)
                .env("PATH", "/usr/bin:/bin")
                .envs(env)
                .current_dir(&r.ws)
                .stdin(std::process::Stdio::null())
                .output()
                .unwrap();
            (out.status.code(), String::from_utf8_lossy(&out.stdout).into_owned(), String::from_utf8_lossy(&out.stderr).into_owned())
        };
        let git = |stdout: &str| stdout.lines().find_map(|l| l.strip_prefix("git=")).unwrap_or_default().to_string();
        let held = format!("{shim}|unset");
        let system_git = ["/usr/bin/git", "/bin/git"].iter().any(|p| Path::new(p).exists());
        let gone = finish_gone(&r, &env);
        for (name, shell, profile) in prelude_shells() {
            let script = test_command_script(&env, shell, command);
            assert_ne!(script, command, "{name}: the prelude goes first");
            let (code, stdout, stderr) = run(&format!("{name}-held"), shell, (profile, REORDERS), &env, &script);
            assert_eq!(git(&stdout), held, "{name}: {stderr:?}");
            assert_eq!(code, Some(0), "{name}: {stderr:?}");
            let (code, stdout, stderr) = run(&format!("{name}-blind"), shell, (profile, READONLY_BLIND), &env, &script);
            assert_eq!((git(&stdout), code), (held.clone(), Some(0)), "{name}: a blind not held: {stderr:?}");
            assert!(stderr.contains(PRELUDE_BLINDS), "{name}: and said: {stderr:?}");
            if system_git {
                let (_, stdout, _) = run(&format!("{name}-bare"), shell, (profile, REORDERS), &env, command);
                assert!(!git(&stdout).starts_with(&shim), "{name}: the control run finds the system's git: {stdout:?}");
            }

            let mut replaced = dot_replaced().to_vec();
            replaced.push(("function-command", command_replaced()));
            replaced.push(("aliased", shims_aliased()));
            for (case, text_of) in replaced {
                let (code, stdout, stderr) = run(&format!("{name}-{case}"), shell, (profile, text_of.as_str()), &env, &script);
                if name == "bash" {
                    assert_eq!(git(&stdout), held, "{name} {case}: the finish step ran: {stderr:?}");
                } else {
                    assert!(git(&stdout) == held || (!stdout.contains("git=") && code != Some(0)), "{name} {case}: held, or nothing ran: {stdout:?} {stderr:?}");
                }
            }
            if name == "bash" {
                // #2038: `command` that isn't the builtin never lets the
                // command run outside the barrier.
                for (case, text_of) in command_disabled() {
                    let (code, stdout, stderr) = run(&format!("{name}-{case}"), shell, (profile, text_of.as_str()), &env, &script);
                    assert!(code.is_some_and(|c| c != 0), "{name} {case}: {stdout:?} {stderr:?}");
                    assert!(!stdout.contains("git="), "{name} {case}: the command never ran: {stdout:?}");
                }
            }

            let refusals = [
                ("gone", REORDERS, &gone, PRELUDE_UNREAD),
                ("readonly", READONLY, &env, PRELUDE_PATH),
                ("readonly-plain", READONLY_PLAIN, &env, PRELUDE_PATH),
                ("readonly-token", READONLY_TOKEN, &env, PRELUDE_TOKEN),
            ];
            let unheld = unheld();
            let unheld = unheld.iter().map(|(case, text_of)| (*case, text_of.as_str(), &env, PRELUDE_HELD));
            for (case, text_of, env, why) in refusals.into_iter().chain(unheld) {
                let script = test_command_script(env, shell, command);
                let (code, stdout, stderr) = run(&format!("{name}-{case}"), shell, (profile, text_of), env, &script);
                assert_eq!(code, Some(PRELUDE_EXIT), "{name} {case}: {stdout:?} {stderr:?}");
                assert!(stderr.contains(&format!("{why}\n")), "{name} {case}: the reason: {stderr:?}");
                assert!(!stdout.contains("git="), "{name} {case}: the command never ran: {stdout:?}");
            }
        }
        assert_eq!(test_command_script(&env, "/bin/zsh", command), command, "zsh's .zlogin finishes");
        assert_eq!(test_command_script(&HashMap::new(), "/bin/bash", command), command, "no barrier, no prelude");
    }
}
