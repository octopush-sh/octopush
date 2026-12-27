//! macOS seatbelt sandboxing for agent CLI execution.
//!
//! When a mission's `exec_isolation = "sandbox"`, the CLI substrate's process is
//! wrapped in `sandbox-exec -p <profile> …` under a generated SBPL profile that
//! **confines writes** to the mission's workspace (plus the temp dirs, CLI
//! session dir and the stage's own build cache a real agent needs) while
//! leaving reads and network intact — the
//! agents need both. The core security property: a sandboxed agent cannot modify
//! files outside its own mission (other worktrees, `~/.ssh`, `~/Documents`,
//! system paths stay read-only). Nor can it touch the repo's git hooks, `info/`,
//! config or `.git` pointers (`git_write_rules`), which would run code on the
//! host outside the sandbox; a linked worktree can still `git add`/`git commit`.
//! Nor can it ask the system to put a dialog in front of the user
//! ([`DIALOG_SERVICES`], #1349).
//!
//! Enforcement lives at exactly one place — the spawn in `cli_runner.rs` — so it
//! covers in-process runs and the detached worker identically. There is **no
//! silent fallback**: if the sandbox can't be set up, the stage fails with a
//! readable error rather than running unconfined.
//!
//! [`Confinement::FirstBuild`] (#1318) is the stricter profile of the
//! first-build boundary (`orchestrator::boundary`): the same write rules for
//! the project, plus confined reads, no network but loopback and no reach
//! into the system services that hold credentials or reach the network.

use crate::error::{AppError, AppResult};
use std::collections::{BTreeMap, BTreeSet};
use std::ffi::{OsStr, OsString};
use std::path::{Component, Path, PathBuf};

/// The system seatbelt driver. Absolute so it resolves regardless of the child's
/// PATH; it is a stable macOS system binary.
const SANDBOX_EXEC: &str = "/usr/bin/sandbox-exec";

/// How many bytes a profile writes in one string. macOS reads up to 1,023,
/// counted once unescaped; one more is "Error reading string", and nothing is
/// started (asked on macOS 15.8.3).
const SBPL_STRING_MAX: usize = 1000;

/// `s` as an SBPL string (`"…"`), joined from several when it is longer than
/// macOS reads in one ([`SBPL_STRING_MAX`]). Backslash and quote are the only
/// characters the SBPL string grammar requires escaping.
fn sbpl_string(s: &str) -> String {
    let quoted = |s: &str| format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""));
    let mut parts = Vec::new();
    let mut rest = s;
    while rest.len() > SBPL_STRING_MAX {
        let (part, more) = rest.split_at(rest.floor_char_boundary(SBPL_STRING_MAX));
        parts.push(quoted(part));
        rest = more;
    }
    parts.push(quoted(rest));
    match parts.as_slice() {
        [one] => one.clone(),
        many => format!("(string-append {})", many.join(" ")),
    }
}

/// The `~/.claude` subdirs a headless `claude -p` stage writes as it runs
/// (#774), from Claude Code's "application data" docs
/// (code.claude.com/docs/en/claude-directory) and a traced `-p` run (on
/// Linux, up to the first API call; the docs cover what comes later):
/// transcripts (`projects/`, which `--resume` needs), running-session records
/// (`sessions/`), per-session env and shell snapshots, checkpoint snapshots,
/// task lists, plans, debug logs, large pastes and `~/.claude.json` backups.
/// `todos/` and `statsig/` are the legacy dirs older CLI versions still write.
/// These are the only `~/.claude` paths a sandboxed stage may write: nothing
/// Claude Code loads as instructions or config lives in them (auto memory,
/// under `projects/<p>/memory`, is denied again by `claude_config_denies`).
/// Each is created by Octopush, outside the sandbox (`ensure_home_roots`),
/// since a stage can't create entries in `~/.claude` itself.
const CLAUDE_STATE_DIRS: &[&str] = &[
    "projects",
    "sessions",
    "session-env",
    "shell-snapshots",
    "file-history",
    "tasks",
    "plans",
    "debug",
    "paste-cache",
    "backups",
    "todos",
    "statsig",
];

/// The `~/.claude` dirs Claude Code loads as instructions, config or code
/// (or that hold credentials or installs), denied by `claude_config_denies`
/// after every allow. None is a write root anyway; the denies keep them shut
/// even if a link or a future grant would cover them.
const CLAUDE_CONFIG_DIRS: &[&str] = &[
    "skills",
    "agents",
    "commands",
    "plugins",
    "hooks",
    "rules",
    "output-styles",
    "workflows",
    "agent-memory",
    "themes",
    "ide",
    "jobs",
    "daemon",
    "local",
    "mods",
    "dev-mods",
];

/// The single `~/.claude` files Claude Code loads as instructions or config,
/// or reads managed settings from, denied the same way. `.credentials.json`
/// is not one: it stays writable when it exists (`CLAUDE_CREDENTIALS_FILE`).
const CLAUDE_CONFIG_FILES: &[&str] = &[
    "settings.json",
    "settings.local.json",
    "CLAUDE.md",
    "AGENTS.md",
    "keybindings.json",
    "remote-settings.json",
    "mcp.json",
    ".config.json",
];

/// The file the CLI keeps its login in where there is no Keychain. Granted
/// as a writable literal only when it already exists and passes
/// `resolve_state_file`, so a stage can refresh an expired token (a refresh
/// that can't be saved can sign the user out) but never create the file.
const CLAUDE_CREDENTIALS_FILE: &str = ".credentials.json";

/// The CLI's config dir: `CLAUDE_CONFIG_DIR` when set (`config`, an absolute
/// path), else `~/.claude`. Pure.
fn claude_dir(home: &str, config: Option<&str>) -> String {
    match config {
        Some(c) => {
            let c = c.trim_end_matches('/');
            if c.is_empty() { "/".to_string() } else { c.to_string() }
        }
        None => format!("{}/.claude", home.trim_end_matches('/')),
    }
}

/// The `CLAUDE_CONFIG_DIR` a sandboxed Claude stage's profile follows, from
/// the raw value the stage sees (`raw`): kept only when it is an absolute
/// path. Returns the kept dir and, for a value that isn't kept, the note for
/// the launch line. An empty value counts as unset. Pure.
pub fn claude_config_dir(raw: Option<&str>) -> (Option<String>, Option<String>) {
    match raw.map(str::trim).filter(|v| !v.is_empty()) {
        None => (None, None),
        Some(v) if Path::new(v).is_absolute() => (Some(v.to_string()), None),
        Some(v) => (None, Some(format!("CLAUDE_CONFIG_DIR {v} is not an absolute path, so ~/.claude was used; set it to one"))),
    }
}

/// The lock files the CLI takes beside its config while it refreshes an
/// expired login (`.oauth_refresh.lock` and its `.oauth_refresh.lock.*`
/// sidecars, such as `.oauth_refresh.lock.owner.tmp.<pid>`), as an SBPL
/// regex for each of `bases` (`claude_dir_bases`). A sidecar name can't hold
/// a `/`, so nothing below a lock path matches. Allowed for `file-write*`
/// only, never `file-link`. Pure.
fn oauth_lock_regexes(bases: &[String]) -> Vec<String> {
    bases
        .iter()
        .map(|b| format!("^{}/\\.oauth_refresh\\.lock(\\.[^/]*)?$", regex_escape(b.trim_end_matches('/'))))
        .collect()
}

/// The writable directory *subtrees* a real CLI process needs regardless of the
/// mission — the temp dir, `/dev`, and the Claude CLI's own state dirs
/// (`CLAUDE_STATE_DIRS`, never `~/.claude` as a whole). Kept deliberately
/// narrow: `~/.ssh`, `~/.aws`, `~/.config` (credentials), the shared
/// `~/.cache` (a sandboxed build's `XDG_CACHE_HOME` points into its own cache
/// root instead, `sandbox_cache_env`), documents, and every other project stay
/// read-only. Pure over its inputs.
///
/// Seatbelt matches the kernel-resolved (realpath) path, so only the `/private`
/// forms are live rules — `/tmp`→`/private/tmp`, `$TMPDIR`→`/private/var/…`. We
/// list the real form here; the exact `$TMPDIR` subtree's canonical form is added
/// by `assemble_write_roots`, so we don't blanket-allow all of `/var/folders`.
fn system_write_roots(home: Option<&str>, tmpdir: Option<&str>, config: Option<&str>) -> Vec<String> {
    let mut v = vec!["/dev".to_string(), "/private/tmp".to_string()];
    if let Some(t) = tmpdir {
        v.push(t.to_string());
    }
    if let Some(h) = home {
        v.extend(claude_state_dirs(&claude_dir(h, config)));
    }
    // NB: we do NOT add the global package-manager dirs (~/.cargo, ~/.gradle, …)
    // to the write roots — several are config/executable dirs, and a sandboxed
    // agent could plant a `~/.cargo/config.toml` rustc-wrapper or a
    // `~/.gradle/init.d/*.gradle` that runs OUTSIDE the sandbox on the user's
    // next build (a full confinement escape). Instead, a sandboxed BUILD is made
    // to write its caches into its own cache root via env
    // redirection — see `sandbox_cache_env` and `mission_cache_root`.
    v
}

/// `<claude>/<dir>` for each of `CLAUDE_STATE_DIRS`, where `claude` is the
/// CLI's config dir (`claude_dir`). Pure.
fn claude_state_dirs(claude: &str) -> Vec<String> {
    let c = claude.trim_end_matches('/');
    CLAUDE_STATE_DIRS.iter().map(|d| format!("{c}/{d}")).collect()
}

/// The CLI's config dir `claude` as given and, when it differs, as its
/// realpath (seatbelt matches realpaths, so a symlinked dir needs both).
fn claude_dir_bases(claude: &str) -> Vec<String> {
    let given = claude.trim_end_matches('/').to_string();
    let real = canonical_string(Path::new(&given));
    if real == given { vec![given] } else { vec![given, real] }
}

/// The bases whose config entries are denied: `~/.claude` and, when set, the
/// `CLAUDE_CONFIG_DIR` (`config`), each as given and as its realpath.
fn claude_deny_bases(home: &str, config: Option<&str>) -> Vec<String> {
    let mut v = claude_dir_bases(&claude_dir(home, None));
    if let Some(c) = config {
        v.extend(claude_dir_bases(&claude_dir(home, Some(c))));
    }
    v.sort();
    v.dedup();
    v
}

/// The write denies that keep Claude Code's own config shut (#774), rendered
/// after every allow like the root denies, for each of `bases`
/// (`claude_dir_bases`): `~/.claude` itself as a path, each of
/// `CLAUDE_CONFIG_DIRS` as a subtree, each of `CLAUDE_CONFIG_FILES`, the
/// cached managed-policy files (`policy-limits.json` and its sidecars), and
/// every project's auto memory (`projects/<p>/memory`, loaded into each later
/// session of that project), also under each of `projects` (the realpaths of
/// `~/.claude/projects`, for one linked elsewhere). The memory folder is
/// matched in any letter case, as the volume compares names: it sits beside
/// the transcripts a stage writes, and may not be there yet. Pure.
fn claude_config_denies(bases: &[String], projects: &[String]) -> WriteRules {
    let mut rules = WriteRules::default();
    let memory = ci_regex("memory");
    for p in projects {
        let p = regex_escape(p.trim_end_matches('/'));
        rules.deny_regexes.push(format!("^{p}/[^/]+/{memory}(/|$)"));
    }
    for b in bases {
        let b = b.trim_end_matches('/');
        rules.deny_literals.push(b.to_string());
        rules.deny_subpaths.extend(CLAUDE_CONFIG_DIRS.iter().map(|d| format!("{b}/{d}")));
        rules.deny_literals.extend(CLAUDE_CONFIG_FILES.iter().map(|f| format!("{b}/{f}")));
        let re = regex_escape(b);
        rules.deny_regexes.push(format!("^{re}/policy-limits\\.json"));
        rules.deny_regexes.push(format!("^{re}/projects/[^/]+/{memory}(/|$)"));
    }
    rules.dedup();
    rules
}

/// The places that decide where `path` leads: each link on the way, by its
/// own place, and the realpath at the end (where it would be, for one not made
/// yet), each by its name at `/` ([`unaliased`]). Reads the filesystem.
fn link_trail(path: &Path) -> Vec<PathBuf> {
    let is_link = |p: &Path| std::fs::symlink_metadata(p).is_ok_and(|m| m.file_type().is_symlink());
    let mut out = Vec::new();
    let mut at = path.to_path_buf();
    // As many links as the kernel follows.
    for _ in 0..32 {
        let Some(link) = at.ancestors().filter(|p| is_link(p)).last().map(Path::to_path_buf) else { break };
        let (Some(dir), Some(name), Ok(target)) = (link.parent(), link.file_name(), std::fs::read_link(&link)) else { break };
        // No link above it, so its folder is a real one.
        out.push(unaliased(&canonical_lenient(dir)).join(name));
        at = dir.join(target).join(at.strip_prefix(&link).unwrap_or(Path::new("")));
    }
    out.extend(crate::talk_guard::resolve(path).map(|end| unaliased(&end)));
    out
}

/// [`link_trail`] of `name` in the folder `dir`, whose own trail is `way`.
/// `name` is as the folder lists it, so when it isn't a link its trail is
/// `way` with that name at the end, and the disk isn't asked again for each
/// folder on the way: there can be thousands of names. Reads the filesystem.
fn link_trail_in(dir: &Path, name: &Path, way: &[PathBuf]) -> Vec<PathBuf> {
    let path = dir.join(name);
    match (std::fs::symlink_metadata(&path), way.split_last()) {
        (Ok(m), Some((end, links))) if !m.file_type().is_symlink() => links.iter().cloned().chain([end.join(name)]).collect(),
        _ => link_trail(&path),
    }
}

/// A path with its names folded once ([`folded_components`]), to compare it
/// with many others.
struct Folded {
    at: PathBuf,
    names: Vec<String>,
}

impl Folded {
    fn new(at: PathBuf) -> Folded {
        Folded { names: folded_components(&at), at }
    }

    /// [`within_folded`]. Pure.
    fn within(&self, base: &Folded) -> bool {
        self.names.starts_with(&base.names)
    }
}

/// What an entry of a Claude Code config dir is to a stage ([`claude_links`]).
#[derive(Debug, Clone, Copy, PartialEq)]
enum ClaudeEntry {
    /// Its config, there or not, and each hook, which runs by itself in every
    /// session: never changed. A skill linked on its own isn't one, so its
    /// project can still be worked on.
    Config,
    /// Whatever else it holds now, such as the scripts `settings.json` runs:
    /// never changed either, unless it is, or holds, the mission's workspace,
    /// as a project of the person's own kept there does.
    Own,
    /// One of `CLAUDE_STATE_DIRS`: written, never replaced.
    State,
}

/// The entries of the Claude Code config dir `dir`, by name under it, but for
/// its sign-in, its state file and their lock files. Reads the filesystem.
fn claude_entries(dir: &Path) -> Vec<(PathBuf, ClaudeEntry)> {
    let list = |sub: &str| {
        let entries = std::fs::read_dir(dir.join(sub)).into_iter().flatten().flatten();
        entries.map(|e| Path::new(sub).join(e.file_name())).collect::<Vec<_>>()
    };
    let own = |rel: &PathBuf| {
        let name = crate::name_fold::fold(&rel.to_string_lossy());
        !CLAUDE_STATE_DIRS.contains(&name.as_str())
            && ![CLAUDE_CREDENTIALS_FILE, ".oauth_refresh.lock", ".claude.json"].iter().any(|open| name.starts_with(open))
    };
    let config = CLAUDE_CONFIG_DIRS.iter().chain(CLAUDE_CONFIG_FILES).chain(&["policy-limits.json"]).map(PathBuf::from);
    let config = config.chain(list("hooks")).map(|n| (n, ClaudeEntry::Config));
    let own = list("").into_iter().filter(own).map(|n| (n, ClaudeEntry::Own));
    config.chain(own).chain(CLAUDE_STATE_DIRS.iter().map(|n| (PathBuf::from(n), ClaudeEntry::State))).collect()
}

/// `path` as a regex for each of its names in any letter case: [`ci_regex`]
/// for an ASCII one. Any other, which that would match with any name, is
/// spelled out: what is ASCII to the volume ([`ascii_ci_regex`]) and each other
/// character in both cases, composed and decomposed; and, where that isn't
/// one of those spellings, as it is and decomposed whole, which orders its
/// marks. The volume takes all of them for one name, so a case that folds to
/// another letter isn't one: the capital of the dotless `ı` is `I`, which is
/// `i`. Pure.
fn ci_path_regex(path: &Path) -> String {
    use unicode_normalization::UnicodeNormalization;
    let spelled = |c: char| {
        let folded = crate::name_fold::fold(&c.to_string());
        let mut cases = vec![c.to_string(), c.to_lowercase().collect(), c.to_uppercase().collect(), folded.clone()];
        cases.retain(|s| crate::name_fold::fold(s) == folded);
        let mut forms: Vec<String> = cases.iter().flat_map(|s| [s.nfc().collect::<String>(), s.nfd().collect()]).map(|s| regex_escape(&s)).collect();
        forms.sort();
        forms.dedup();
        match forms.as_slice() {
            [one] => one.clone(),
            many => format!("({})", many.join("|")),
        }
    };
    let accented = |n: &str| {
        let composed: Vec<char> = n.nfc().collect();
        // A character that is ASCII letters to the volume, as a ligature or the
        // sharp s, is spelled with the letters beside it.
        let plain = |c: &char| Some(crate::name_fold::fold(&c.to_string())).filter(|f| f.is_ascii()).unwrap_or(c.to_string());
        let letters: Vec<char> = composed.iter().flat_map(|c| plain(c).chars().collect::<Vec<_>>()).collect();
        let stretches = letters.chunk_by(|a, b| a.is_ascii() && b.is_ascii()).map(|s| match s {
            [c] if !c.is_ascii() => spelled(*c),
            ascii => ascii_ci_regex(&ascii.iter().collect::<String>()),
        });
        let stretches: String = stretches.collect();
        let each: [String; 2] = [composed.iter().collect(), composed.iter().flat_map(|c| c.to_string().nfd().collect::<Vec<_>>()).collect()];
        let mut whole = vec![n.to_string(), n.nfd().collect()];
        whole.retain(|w| !each.contains(w));
        whole.dedup();
        match whole.is_empty() {
            true => stretches,
            false => format!("({}|{stretches})", whole.iter().map(|w| regex_escape(w)).collect::<Vec<_>>().join("|")),
        }
    };
    let names = path.iter().filter(|n| *n != "/").map(|n| n.to_string_lossy());
    names.map(|n| format!("/{}", if n.is_ascii() { ci_regex(&n) } else { accented(&n) })).collect()
}

/// What a stage's profile adds when a place it may write holds a Claude Code
/// config dir, or what one links to ([`claude_links`]).
#[derive(Debug, Default)]
struct ClaudeLinks {
    denies: WriteRules,
    /// What the person is told, when that place is the mission's workspace.
    note: Option<String>,
    /// The config closed in that workspace, for [`kept_note`].
    closed: Vec<ClosedConfig>,
}

/// One config entry closed in a mission's workspace, wherever it leads there.
#[derive(Debug)]
struct ClosedConfig {
    /// The workspace's real path.
    mission: PathBuf,
    /// Its place in `mission`.
    rel: PathBuf,
    /// Its place in the config dir, as the environment gives that one.
    given: PathBuf,
    /// The name the person knows it by, such as `~/.claude/settings.json`.
    shown: String,
}

impl ClosedConfig {
    /// What finds it, or something in it, in a line of a command's output: by
    /// its place in the workspace, as Git names a file, or by a whole path, in
    /// any letter case; right after a quote or, in a line with none before it,
    /// as a word of its own. `old/claude/settings.json` is another file. Pure.
    fn named(&self) -> Option<regex::Regex> {
        let whole = [&self.mission.join(&self.rel), &self.given].map(|p| ci_path_regex(&unaliased(p))).join("|");
        let rel = ci_path_regex(&self.rel);
        let path = format!(r"(?:{})?(?:{whole})|(?:\./)?{}", ci_path_regex(Path::new(DATA_VOLUME)), rel.strip_prefix('/')?);
        regex::Regex::new(&format!(r#"(?:['"`]|^(?:[^'"`]*[\s:(=])?)(?:{path})(?:$|[/\s'"`:,;)])"#)).ok()
    }
}

/// How many bytes macOS takes for the arguments and the environment of a
/// program together: `ARG_MAX` in its `<sys/syslimits.h>`, which `sysconf`
/// tells too (`a_mac_takes_as_many_arguments_as_the_profile_counts_on`).
const ARGS_MAX: usize = 1024 * 1024;

/// How long the rules of [`claude_links`] may get. They are the only ones that
/// grow with what the person keeps; the rest of a profile, under 128 KB, is
/// made from fixed lists. A profile travels as an argument ([`sandbox_argv`]),
/// so one has half of [`ARGS_MAX`] and what a stage is told and its
/// environment the other half.
const LINKS_MAX: usize = ARGS_MAX / 2 - 128 * 1024;

/// How big those rules may be once compiled ([`KeptPlaces::compiled`]). macOS
/// puts the places of a whole profile together in one object of up to 65,535
/// bytes, however many regexes and rules they are written in, and starts
/// nothing with more ("data object length … exceeds maximum"; asked on macOS
/// 15.8.3). The rest of a profile has 12 KB of it.
const LINKS_COMPILED_MAX: usize = 65_535 - 12 * 1024;

/// How long the names in one regex of [`KeptPlaces::rules`] get. A long regex
/// takes macOS more time than several short ones: 300 names in one of 16 KB
/// start in 0.2 s, in four of 4 KB in 0.06 s (what else it takes: [`spelled`]).
const NAMES_MAX: usize = 4096;

/// The places [`claude_links`] denies, each by its name at `/` and with
/// whether a write root that holds it is granted by the data volume's own, by
/// which it is denied then too.
#[derive(Debug, Default)]
struct KeptPlaces {
    /// The write roots themselves, by each name.
    roots: Vec<PathBuf>,
    /// Denied as paths.
    paths: BTreeMap<PathBuf, bool>,
    /// Closed with all in them.
    trees: BTreeMap<PathBuf, bool>,
    /// Folders of transcripts, whose projects' memory is closed: it is loaded
    /// into every later session of its project.
    projects: BTreeMap<PathBuf, bool>,
}

impl KeptPlaces {
    /// The names closed whole and those denied as paths that need a rule, by
    /// the folder they are in and whether it is by the other name too: one in
    /// a closed tree needs none of its own. Pure.
    fn by_folder(&self) -> [BTreeMap<(&Path, bool), Vec<&Path>>; 2] {
        let closed = |at: Option<&Path>, other: bool| {
            at.is_some_and(|at| at.ancestors().any(|p| self.trees.get(p).is_some_and(|both| *both || !other)))
        };
        let mut out = [BTreeMap::new(), BTreeMap::new()];
        let trees = self.trees.iter().filter(|(p, other)| !closed(p.parent(), **other)).map(|t| (0, t));
        let paths = self.paths.iter().filter(|(p, other)| !closed(Some(p), **other)).map(|p| (1, p));
        for (i, (place, other)) in trees.chain(paths) {
            if let (Some(folder), Some(name)) = (place.parent(), place.file_name()) {
                out[i].entry((folder, *other)).or_insert_with(Vec::new).push(Path::new(name));
            }
        }
        out
    }

    /// How many bytes macOS makes of them at most ([`LINKS_COMPILED_MAX`]). It
    /// folds names itself and keeps them in one tree, so each takes what its
    /// folded name doesn't share with the one before it and 9 to 12 bytes more,
    /// whatever spellings its regex lists; and again by the data volume's
    /// name. Pure.
    fn compiled(&self) -> usize {
        let fold = |p: &Path| crate::name_fold::fold(&p.to_string_lossy());
        let one = |long: usize| long + long / 16 + 12;
        let mut all: usize = self.roots.iter().collect::<BTreeSet<_>>().into_iter().map(|r| one(fold(r).len())).sum();
        for ((folder, other), names) in self.by_folder().into_iter().flatten() {
            let mut names: Vec<String> = names.into_iter().map(fold).collect();
            names.sort();
            let mut some = one(fold(folder).len());
            let mut before = "";
            for name in &names {
                let same = name.bytes().zip(before.bytes()).take_while(|(a, b)| a == b).count();
                some += one(name.len() - same);
                before = name;
            }
            all += if other { 2 * some + one(DATA_VOLUME.len()) } else { some };
        }
        all
    }

    /// Their denies, kept short ([`LINKS_MAX`]): a place in a closed tree needs
    /// none of its own, and those left in one folder share a regex, which
    /// spells the way there once. Pure.
    fn rules(&self) -> WriteRules {
        let by = |other: bool| if other { format!("({})?", ci_path_regex(Path::new(DATA_VOLUME))) } else { String::new() };
        let together = |folders: BTreeMap<(&Path, bool), Vec<&Path>>, end: &str| {
            let mut out = Vec::new();
            for ((folder, other), names) in folders {
                let mut some = String::new();
                let whole = |some: &str| format!("^{}{}({some}){end}", by(other), ci_path_regex(folder));
                for name in names.into_iter().map(ci_path_regex) {
                    if !some.is_empty() && some.len() + name.len() > NAMES_MAX {
                        out.push(whole(&some));
                        some.clear();
                    }
                    if !some.is_empty() {
                        some.push('|');
                    }
                    some.push_str(&name);
                }
                out.push(whole(&some));
            }
            out
        };
        let [trees, paths] = self.by_folder();
        let mut rules = WriteRules { deny_literals: self.roots.iter().map(|r| r.to_string_lossy().into_owned()).collect(), ..WriteRules::default() };
        rules.deny_regexes.extend(together(trees, "(/|$)"));
        rules.deny_regexes.extend(together(paths, "$"));
        rules.deny_regexes.extend(self.projects.iter().map(|(p, other)| format!("^{}{}/[^/]+/{}(/|$)", by(*other), ci_path_regex(p), ci_regex("memory"))));
        rules.dedup();
        rules
    }
}

/// Keep the Claude Code config dirs `dirs` (each as given, and as the person
/// knows it) as they are when a stage may write around them: in a dotfiles
/// repo that is the mission's workspace, say, or in `$TMPDIR`. For each of
/// their entries ([`claude_entries`]), whatever its
/// link trail ([`link_trail`]) passes inside one of `write_roots` is denied as
/// a path, with every folder up to that root and the root itself, so none can
/// be moved or replaced; and where one that isn't a state dir ends is closed
/// with all in it. All of it in any letter case too ([`ci_path_regex`]), as
/// the volume compares names, since what isn't there yet could be made in
/// another. Places are compared by their name at `/` ([`unaliased`]),
/// whichever of its two one came by, and denied by that one and, in a write
/// root granted by the data volume's own, by that too: a folder there that
/// macOS doesn't show at `/` has no other. Nothing for the usual
/// `~/.claude`, which no write root holds. `Err` is why no stage can work in
/// one of `missions`: a config entry holds that whole workspace, or a config
/// dir holds so much that its rules wouldn't fit ([`LINKS_MAX`],
/// [`LINKS_COMPILED_MAX`]). Reads the filesystem.
fn claude_links(dirs: &[(String, &str)], write_roots: &[String], missions: &[String]) -> Result<ClaudeLinks, String> {
    // Each by its name at `/`, with its real path and with whether it is
    // granted by the data volume's own.
    let missions: Vec<(Folded, PathBuf)> = missions.iter().map(|m| canonical_lenient(Path::new(m))).map(|m| (Folded::new(unaliased(&m)), m)).collect();
    let write_roots: Vec<(Folded, bool)> =
        write_roots.iter().map(Path::new).map(|r| (Folded::new(unaliased(r)), within_folded(r, Path::new(DATA_VOLUME)))).collect();
    let around = |place: &Folded| missions.iter().any(|(m, _)| m.within(place));
    let inside = |place: &Folded| missions.iter().any(|(m, _)| place.within(m));
    let mut kept = KeptPlaces::default();
    let mut most = (0, "");
    let mut led: Vec<String> = Vec::new();
    let mut closed: Vec<ClosedConfig> = Vec::new();
    for (dir, shown) in dirs {
        let real = Folded::new(unaliased(&canonical_lenient(Path::new(dir))));
        if missions.iter().any(|(m, _)| m.at == real.at) {
            return Err(cant_edit(&format!("{shown} is this whole workspace"), "it"));
        }
        let led_whole = inside(&real);
        if led_whole {
            led.push(shown.to_string());
        }
        let entries = claude_entries(Path::new(dir));
        most = most.max((entries.iter().filter(|(_, entry)| *entry == ClaudeEntry::Own).count(), *shown));
        // The way to each folder that is listed: the config dir and its hooks.
        let mut ways: BTreeMap<PathBuf, Vec<PathBuf>> = BTreeMap::new();
        for (name, entry) in entries {
            let path = Path::new(dir).join(&name);
            // The person's own and each hook are named as their folder lists them.
            let listed = entry == ClaudeEntry::Own || name.components().count() > 1;
            let trail = match (path.parent(), path.file_name()) {
                (Some(folder), Some(file)) if listed => {
                    let way = ways.entry(folder.to_path_buf()).or_insert_with(|| link_trail(folder));
                    link_trail_in(folder, Path::new(file), way)
                }
                _ => link_trail(&path),
            };
            let trail: Vec<Folded> = trail.into_iter().map(Folded::new).collect();
            let Some(end) = trail.last() else { continue };
            match entry {
                ClaudeEntry::Config if around(end) => {
                    return Err(cant_edit(&format!("{shown}/{} holds this whole workspace", name.display()), "it"));
                }
                ClaudeEntry::Own if around(end) => continue,
                _ => {}
            }
            if let Some((at, mission)) = missions.iter().find(|(m, _)| entry != ClaudeEntry::State && end.within(m)) {
                let shown = format!("{shown}/{}", name.display());
                if !led_whole {
                    led.push(shown.clone());
                }
                let rel = end.at.components().skip(at.names.len()).collect();
                closed.push(ClosedConfig { mission: mission.clone(), rel, given: path, shown });
            }
            for place in &trail {
                for (root, by_data) in write_roots.iter().filter(|(root, _)| place.within(root)) {
                    // It and each folder it is in, up to the root itself.
                    let below = place.names.len() - root.names.len();
                    for up in place.at.ancestors().take(below) {
                        *kept.paths.entry(up.to_path_buf()).or_default() |= by_data;
                    }
                    let top = place.at.ancestors().nth(below).unwrap_or(&place.at);
                    kept.roots.extend([top.to_path_buf()].into_iter().chain(by_data.then(|| on_data_volume(top))));
                    if below == 0 || place.at != end.at {
                        continue;
                    }
                    let closed = match entry {
                        ClaudeEntry::State if name.as_os_str() == "projects" => &mut kept.projects,
                        ClaudeEntry::State => continue,
                        _ => &mut kept.trees,
                    };
                    *closed.entry(end.at.clone()).or_default() |= by_data;
                }
            }
        }
    }
    let denies = kept.rules();
    if render_write_rules(&denies).len() > LINKS_MAX || kept.compiled() > LINKS_COMPILED_MAX {
        let (n, shown) = most;
        return Err(format!(
            "{shown} holds {n} files and folders at its top level, more than the sandbox can close one by one; \
             move the ones Claude Code doesn't use into one folder, or use a mission without the sandbox"
        ));
    }
    led.sort();
    led.dedup();
    let note = match led.len() {
        0 => None,
        1 => Some(cant_edit(&format!("{} leads into this workspace", first_few(&led)), "it")),
        _ => Some(cant_edit(&format!("{} lead into this workspace", first_few(&led)), "them")),
    };
    Ok(ClaudeLinks { denies, note, closed })
}

/// The first [`LED_SHOWN`] of `names`, and whether there are more. Pure.
fn first_few(names: &[String]) -> String {
    let more = if names.len() > LED_SHOWN { " and more" } else { "" };
    format!("{}{more}", names.get(..LED_SHOWN).unwrap_or(names).join(", "))
}

/// The user's `CLAUDE_CONFIG_DIR`, as a stage sees it, when it is absolute.
fn env_config_dir() -> Option<String> {
    claude_config_dir(crate::orchestrator::cli_runner::stage_env_value("CLAUDE_CONFIG_DIR").as_deref()).0
}

/// How many config entries a note names ([`first_few`]).
const LED_SHOWN: usize = 3;

/// What the person is told about Claude Code config a stage would work on:
/// `what` it is there, and what to do. Pure.
fn cant_edit(what: &str, it: &str) -> String {
    format!("{what}, so a sandboxed stage can't edit {it}; use a mission without the sandbox")
}

/// The config dirs [`claude_links`] keeps: `~/.claude` and, when set, the
/// `CLAUDE_CONFIG_DIR` (`config`), by the names the person knows them by. A
/// model reads those too, so never the path of a config dir. Pure.
fn claude_shown_dirs(home: &str, config: Option<&str>) -> Vec<(String, &'static str)> {
    let mut dirs = vec![(claude_dir(home, None), "~/.claude"), (claude_dir(home, config), "$CLAUDE_CONFIG_DIR")];
    dirs.dedup_by(|a, b| a.0 == b.0);
    dirs
}

/// Why the `~/.claude` state dir `root`, granted as `paths` (as given and as
/// its realpath), must be left out: it is, or holds, `~/.claude` itself, or it
/// is, holds or sits inside one of Claude Code's config entries
/// (`CLAUDE_CONFIG_DIRS`, `CLAUDE_CONFIG_FILES`), as given or resolved. A
/// `~/.claude/projects` linked to `~/.claude` would otherwise make the whole
/// dir writable. Both sides are compared as the volume compares names and by
/// their name at `/` ([`unaliased`]), since either can come as the data
/// volume's other name for the same folder. `shut` are dirs closed whole:
/// `~/.claude` to a `$TMPDIR` (#1900). `None` when it overlaps none. Reads
/// the filesystem (realpaths).
fn claude_state_dir_conflict(root: &str, paths: &[String], bases: &[String], shut: &[String]) -> Option<String> {
    let names = |p: &Path| folded_components(&unaliased(p));
    let bases: Vec<(PathBuf, Vec<String>)> = bases.iter().map(|b| (PathBuf::from(b), names(Path::new(b)))).collect();
    let config: Vec<(PathBuf, Vec<String>)> = bases
        .iter()
        .flat_map(|(b, _)| CLAUDE_CONFIG_DIRS.iter().chain(CLAUDE_CONFIG_FILES).map(move |n| b.join(n)))
        .flat_map(|p| [canonical_lenient(&p), p])
        .chain(shut.iter().map(PathBuf::from))
        .map(|p| {
            let n = names(&p);
            (p, n)
        })
        .collect();
    for p in paths.iter().map(|p| names(Path::new(p))) {
        if let Some((b, _)) = bases.iter().find(|(_, b)| b.starts_with(&p)) {
            return Some(format!("{root} resolves to {} or above it", b.display()));
        }
        if let Some((c, _)) = config.iter().find(|(_, c)| p.starts_with(c) || c.starts_with(&p)) {
            return Some(format!("{root} overlaps {}", c.display()));
        }
    }
    None
}

/// A short, stable hex scope key for a string (e.g. a workspace path) — used to
/// give each workspace and access mode its OWN cache subtree so a sandboxed
/// stage on one workspace can't poison the cache another workspace compiles.
fn scope_key(s: &str) -> String {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    s.hash(&mut h);
    format!("{:016x}", h.finish())
}

/// Where every build cache lives: the user cache dir
/// (`~/Library/Caches/octopush/build-cache`), which is NOT a write root. Only
/// the stage's own cache root is added to its profile, so a sandboxed stage can
/// never write the cache of another workspace or access mode (as it could when
/// they all sat in the shared, writable `$TMPDIR`).
fn build_cache_base() -> Option<PathBuf> {
    dirs::cache_dir().map(|d| d.join("octopush").join("build-cache"))
}

/// Where the sandboxed Claude stages' own temp dirs live:
/// `~/Library/Caches/octopush/tmp/<key>`, one per cache root (`stage_tmp_dir`).
/// Not a write root either, so a stage can't write another workspace's or
/// access mode's temp dir. It sits beside `build-cache`, not inside the cache
/// root, to keep the path short: macOS caps a Unix socket path at 104 bytes,
/// and `<cache root>/tmp` (~89 bytes for an 8-letter user name) would leave
/// too little room for a socket a test or tool binds in a temp dir of its own
/// (`tempfile::tempdir()` + `/x.sock` already overflows it).
fn stage_tmp_base() -> Option<PathBuf> {
    dirs::cache_dir().map(|d| d.join("octopush").join("tmp"))
}

/// The temp dir under `tmp_base` that belongs to the cache root `cache_root`
/// (`<base>/<workspace>/<mode>`): keyed by those two names, so it's shared
/// exactly by the stages that share the cache root and found again from it
/// when the workspace is deleted. `None` when `cache_root` has no such
/// names. Pure.
fn stage_tmp_dir(tmp_base: &Path, cache_root: &Path) -> Option<PathBuf> {
    let mode = cache_root.file_name()?.to_str()?;
    let ws = cache_root.parent()?.file_name()?.to_str()?;
    Some(tmp_base.join(scope_key(&format!("{ws}/{mode}"))))
}

/// How long a build cache may go unused before launch removes it
/// (`prune_build_caches`).
pub const BUILD_CACHE_MAX_AGE: std::time::Duration = std::time::Duration::from_secs(30 * 24 * 60 * 60);

/// The directory under `base` holding every cache root of one workspace
/// (`scope`), so deleting the workspace removes them all
/// (`remove_workspace_build_caches`). A trailing `/` doesn't make another
/// workspace. Pure.
fn workspace_cache_dir(base: &Path, scope: &str) -> PathBuf {
    let trimmed = scope.trim_end_matches('/');
    base.join(scope_key(if trimmed.is_empty() { scope } else { trimmed }))
}

/// Who a sandboxed launch shares its cache root (and the temp dir keyed by
/// it, `stage_tmp_dir`) with, besides launches on the same workspace with the
/// same write roots. A read-confined Claude stage names both dirs with
/// `--add-dir`, and Claude Code loads `.claude/skills`, agents and commands
/// from an `--add-dir` dir. A readonly mission's stages can't write the
/// worktree, so for them these dirs are the only place another launch could
/// plant such files. Each kind of launch therefore gets its own dirs: only
/// read-confined Claude stages of the same workspace, write roots and exec
/// choice write the dirs such a stage loads from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CacheTenant<'a> {
    /// A CLI stage (Claude or Codex) in a sandboxed mission. `exec_choice` is
    /// the mission's own choice (`StageIsolation::exec_choice`), before a
    /// `readonly` mission forces the sandbox on; `reads_confined` is whether
    /// it is a Claude stage with the read guard (`confine_reads_in_sandbox`),
    /// the only kind that `--add-dir`s its dirs.
    Cli { exec_choice: &'a str, reads_confined: bool },
    /// TALK's inline `run_command` and an API-substrate DIRECT stage's
    /// (`chat_engine::execute_tool`): reads open, no `--add-dir`.
    InProcess,
    /// A Codex writer in Codex's own `workspace-write` sandbox, outside a
    /// sandboxed mission (`codex_build_cache`).
    CodexWorkspaceWrite,
    /// A first-build stage's commands (#1318, [`Confinement::FirstBuild`]):
    /// its reads are confined too, so it shares its dirs with no other kind
    /// of launch.
    FirstBuild,
}

impl CacheTenant<'_> {
    /// The tenant's part of the cache root's key. Pure.
    fn tag(&self) -> String {
        match self {
            CacheTenant::Cli { exec_choice, reads_confined } => {
                format!("cli:exec={exec_choice}:reads={}", if *reads_confined { "confined" } else { "open" })
            }
            CacheTenant::InProcess => "in-process".to_string(),
            CacheTenant::CodexWorkspaceWrite => "codex:workspace-write".to_string(),
            CacheTenant::FirstBuild => "first-build".to_string(),
        }
    }
}

/// A cache root under `base`: `<workspace dir>/<key of the write roots and
/// the tenant>`, so a readonly mission on a workspace doesn't share the
/// writer's cache, and no other kind of launch shares a read-confined Claude
/// stage's ([`CacheTenant`]). Launches with the same workspace, write roots
/// and tenant (two read-confined readonly reviews, say) share one. Pure.
fn mission_cache_root(base: &Path, scope: &str, write_roots: &[String], tenant: CacheTenant) -> PathBuf {
    // `\0` can't occur in a path, so roots and tag can't run into each other.
    let key = format!("{}\0\0{}", write_roots.join("\0"), tenant.tag());
    workspace_cache_dir(base, scope).join(scope_key(&key))
}

/// The dirs a sandboxed launch on the workspace `scope` with `write_roots`
/// and `tenant` writes besides its write roots, before they are created: its
/// cache root and, with `private_tmp`, its temp dir. `None` for the temp dir
/// only when the root has no names to key it by. Pure; `StageDirs::make`
/// creates exactly these.
pub(crate) fn stage_dir_paths(
    cache_base: &Path,
    tmp_base: &Path,
    scope: &str,
    write_roots: &[String],
    tenant: CacheTenant,
    private_tmp: bool,
) -> (PathBuf, Option<PathBuf>) {
    let root = mission_cache_root(cache_base, scope, write_roots, tenant);
    let tmp = if private_tmp { stage_tmp_dir(tmp_base, &root) } else { None };
    (root, tmp)
}

/// Remove every build cache of the workspace at `scope` (all its access
/// modes), and its sandboxed Codex homes. Called when the workspace is deleted. Never follows a symlink in
/// the workspace dir's place; a missing dir is fine.
pub fn remove_workspace_build_caches(scope: &str) -> std::io::Result<()> {
    remove_workspace_dirs(build_cache_base().as_deref(), stage_tmp_base().as_deref(), codex_home_base().as_deref(), scope)
}

/// [`remove_workspace_build_caches`] under the given bases: each removal runs
/// whether or not the one before it failed, so a build cache that can't be
/// removed never keeps the workspace's Codex homes (its sessions and its
/// sign-in copy) around; the first error is returned.
fn remove_workspace_dirs(
    cache_base: Option<&Path>,
    tmp_base: Option<&Path>,
    codex_base: Option<&Path>,
    scope: &str,
) -> std::io::Result<()> {
    let mut results = Vec::new();
    if let Some(base) = cache_base {
        let ws_dir = workspace_cache_dir(base, scope);
        if let Some(tmp_base) = tmp_base {
            results.push(remove_stage_tmps(&ws_dir, tmp_base));
        }
        results.push(remove_cache_dir(&ws_dir));
    }
    if let Some(codex) = codex_base {
        results.push(remove_cache_dir(&workspace_cache_dir(codex, scope)));
    }
    results.into_iter().collect::<std::io::Result<Vec<()>>>().map(drop)
}

/// Remove the stage temp dirs (`stage_tmp_dir`) of every cache root in the
/// workspace dir `ws_dir`. Lists `ws_dir` only when it's a real dir (never
/// through a link); a missing temp dir is fine.
fn remove_stage_tmps(ws_dir: &Path, tmp_base: &Path) -> std::io::Result<()> {
    if !std::fs::symlink_metadata(ws_dir).is_ok_and(|m| m.is_dir()) {
        return Ok(());
    }
    for root in std::fs::read_dir(ws_dir)?.flatten() {
        if let Some(tmp) = stage_tmp_dir(tmp_base, &root.path()) {
            remove_cache_dir(&tmp)?;
        }
    }
    Ok(())
}

fn remove_cache_dir(dir: &Path) -> std::io::Result<()> {
    match std::fs::symlink_metadata(dir) {
        Ok(m) if m.is_dir() => std::fs::remove_dir_all(dir),
        Ok(_) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
    }
}

/// Remove the build caches, stage temp dirs and sandboxed Codex homes unused
/// for longer than `max_age`; returns how many went. Run once on launch, off the main thread.
pub fn prune_build_caches(max_age: std::time::Duration) -> usize {
    let now = std::time::SystemTime::now();
    let caches = build_cache_base().map_or(0, |base| prune_cache_base(&base, now, max_age));
    let tmps = stage_tmp_base().map_or(0, |base| prune_tmp_base(&base, now, max_age));
    // Codex homes are laid out like the build cache, and each launch marks
    // its home as just used (`ensure_cache_root`).
    let codex = codex_home_base().map_or(0, |base| prune_cache_base(&base, now, max_age));
    caches + tmps + codex
}

/// `prune_build_caches` over the stage temp dirs in `base` (one level, each
/// refreshed whenever a stage uses it): removes those unused for longer than
/// `max_age`, links without following them. Same guard as
/// `prune_cache_base`: nothing unless `base` and its parent are real
/// directories owned by this user.
fn prune_tmp_base(base: &Path, now: std::time::SystemTime, max_age: std::time::Duration) -> usize {
    if check_own_dir(base).is_err() || !base.parent().is_some_and(|p| check_own_dir(p).is_ok()) {
        return 0;
    }
    let Ok(entries) = std::fs::read_dir(base) else { return 0 };
    let mut removed = 0;
    for entry in entries.flatten() {
        let path = entry.path();
        if !is_stale(&path, now, max_age) {
            continue;
        }
        let gone = match entry.file_type() {
            Ok(t) if t.is_dir() => std::fs::remove_dir_all(&path),
            _ => std::fs::remove_file(&path),
        };
        if gone.is_ok() {
            removed += 1;
        }
    }
    removed
}

/// Whether `p` (not followed if a link) was last modified more than
/// `max_age` before `now`.
fn is_stale(p: &Path, now: std::time::SystemTime, max_age: std::time::Duration) -> bool {
    std::fs::symlink_metadata(p)
        .and_then(|m| m.modified())
        .is_ok_and(|t| now.duration_since(t).is_ok_and(|age| age > max_age))
}

/// `prune_build_caches` over `base`: each workspace dir's entries older than
/// `max_age` are removed (a cache root's mtime is refreshed every time a stage
/// uses it, `ensure_cache_root`), then the workspace dir if that left it empty
/// and it was itself stale. Links are removed, never followed. Pre-#762 flat
/// roots (`<base>/<key>/cargo`…) are pruned the same way. Prunes nothing
/// unless `base` and its parent (`…/Caches/octopush`) are real directories
/// owned by this user: through a link it would delete old entries wherever
/// the link points.
///
/// A stage starting meanwhile (a detached worker, a resumed run) may have its
/// root removed between the staleness check and the removal, or its workspace
/// dir between `ensure_cache_root`'s two `create_dir`s. Its `ensure_cache_root`
/// or its build then fails closed; nothing escapes the sandbox.
fn prune_cache_base(base: &Path, now: std::time::SystemTime, max_age: std::time::Duration) -> usize {
    if check_own_dir(base).is_err() || !base.parent().is_some_and(|p| check_own_dir(p).is_ok()) {
        return 0;
    }
    let Ok(dirs) = std::fs::read_dir(base) else { return 0 };
    let mut removed = 0;
    for ws in dirs.flatten() {
        if !ws.file_type().is_ok_and(|t| t.is_dir()) {
            continue;
        }
        let ws_dir = ws.path();
        let ws_stale = is_stale(&ws_dir, now, max_age);
        let Ok(roots) = std::fs::read_dir(&ws_dir) else { continue };
        for root in roots.flatten() {
            let path = root.path();
            if !is_stale(&path, now, max_age) {
                continue;
            }
            let gone = match root.file_type() {
                Ok(t) if t.is_dir() => std::fs::remove_dir_all(&path),
                _ => std::fs::remove_file(&path),
            };
            if gone.is_ok() {
                removed += 1;
            }
        }
        if ws_stale {
            // Only succeeds when empty.
            let _ = std::fs::remove_dir(&ws_dir);
        }
    }
    removed
}

/// Env vars that redirect common build toolchains' WRITE caches into a confined
/// cache root per workspace and access mode (`mission_cache_root`, the one cache
/// subtree the stage's profile may write), so a sandboxed `npm install`/`cargo build`
/// works WITHOUT exposing the user's real `~/.cargo` etc. AND without sandboxed
/// stages on different workspaces sharing (and poisoning) one cache. Read-only global
/// installs (toolchains, tool binaries on PATH) still work — reads are open;
/// only writes are redirected. Returned by `prepare` for the CLI substrate and
/// TALK's sandboxed `run_command`. Pure over its inputs.
fn sandbox_cache_env(cache_root: &str) -> Vec<(String, String)> {
    let base = cache_root.trim_end_matches('/');
    vec![
        ("CARGO_HOME".into(), format!("{base}/cargo")), // rust: registry/git/config/bin (fresh, confined)
        ("npm_config_cache".into(), format!("{base}/npm")),
        ("YARN_CACHE_FOLDER".into(), format!("{base}/yarn")),
        ("npm_config_store_dir".into(), format!("{base}/pnpm")), // pnpm store
        ("GOPATH".into(), format!("{base}/go")),
        ("GOCACHE".into(), format!("{base}/go-build")),
        ("GOMODCACHE".into(), format!("{base}/go/pkg/mod")),
        ("GRADLE_USER_HOME".into(), format!("{base}/gradle")),
        ("DENO_DIR".into(), format!("{base}/deno")),
        ("PIP_CACHE_DIR".into(), format!("{base}/pip")),
        // The shared `~/.cache` is not a write root (#774): XDG-aware tools
        // (pre-commit, uv, Hugging Face, torch, …) cache here instead, and so
        // do the few that ignore `XDG_CACHE_HOME`.
        ("XDG_CACHE_HOME".into(), format!("{base}/xdg-cache")),
        ("PRE_COMMIT_HOME".into(), format!("{base}/xdg-cache/pre-commit")),
        ("UV_CACHE_DIR".into(), format!("{base}/xdg-cache/uv")),
    ]
}

/// Env for a sandboxed Claude stage (#774): auto memory off, since
/// `projects/<p>/memory` is denied (`claude_config_denies`) and the CLI would
/// otherwise create it at start and offer the model a memory it can't write.
/// Pure.
pub fn claude_stage_env() -> Vec<(String, String)> {
    vec![("CLAUDE_CODE_DISABLE_AUTO_MEMORY".into(), "1".into())]
}

/// The cache root of a Codex writer stage in Codex's own `workspace-write`
/// sandbox, keyed by the workspace and its own tenant so it never shares a
/// sandboxed mission's root. Pure.
pub(crate) fn codex_cache_root(base: &Path, scope: &str) -> PathBuf {
    mission_cache_root(base, scope, &[], CacheTenant::CodexWorkspaceWrite)
}

/// Set up the build cache of a Codex writer stage outside a sandboxed
/// mission: `npm install`, `cargo build` & co. can't write `~/.npm` or
/// `~/.cargo` under Codex's `workspace-write` sandbox, so their caches go to
/// this stage's own root, which the runner adds to Codex's writable roots.
/// Returns the root and the same env as a sandboxed stage gets
/// (`sandbox_cache_env`). Same checks as `prepare`'s cache root.
pub fn codex_build_cache(scope: &str) -> std::io::Result<(String, Vec<(String, String)>)> {
    let base = build_cache_base().ok_or_else(|| std::io::Error::other("no cache directory for builds"))?;
    codex_build_cache_in(&base, scope)
}

/// [`codex_build_cache`] under the build-cache base `base`.
fn codex_build_cache_in(base: &Path, scope: &str) -> std::io::Result<(String, Vec<(String, String)>)> {
    let root = ensure_cache_root(&codex_cache_root(base, scope))?.to_string_lossy().into_owned();
    let env = sandbox_cache_env(&root);
    Ok((root, env))
}

// ─── A sandboxed Codex stage's own CODEX_HOME (#784) ───────────────────────

/// Where each sandboxed Codex stage's own `CODEX_HOME` lives:
/// `~/Library/Caches/octopush/codex-home/<workspace>/<mode>`, laid out like
/// the build cache (`codex_home_dir`). Not a write root: only the stage's own
/// home is added to its profile, so a stage never writes another
/// workspace's or access mode's Codex sessions. Codex writes its session
/// rollouts, thread-writer locks, `.tmp`, logs and its state DB there, never
/// in the user's `~/.codex`.
fn codex_home_base() -> Option<PathBuf> {
    dirs::cache_dir().map(|d| d.join("octopush").join("codex-home"))
}

/// The single files in a Codex home that Codex reads back as config,
/// instructions, credentials, env, model metadata or managed config, denied
/// in the stage's own home and in the user's Codex home (`codex_home_rules`),
/// matched case-insensitively (`ci_regex`: the home sits on a
/// case-insensitive volume, where `AGENTS.MD` is `AGENTS.md`). Every
/// top-level `*.toml` and every `managed-config-<ns>.json` is denied too
/// (`codex_home_patterns`). From an audit of openai/codex
/// (`codex-rs`, Nov 2026): `.env` is loaded into Codex's env at start;
/// `models_cache.json` carries each model's `base_instructions` (the system
/// prompt) and a planted future `fetched_at` never goes stale;
/// `cloud-config-bundle-cache.json` and `managed-config-<ns>.json` are
/// cached managed config whose HMAC key ships in the binary. `config.toml`
/// and `auth.json` in the stage's home are Octopush's read-only copies
/// (`prepare_codex_home`).
const CODEX_HOME_DENIED_FILES: &[&str] = &[
    "auth.json",
    "AGENTS.md",
    "AGENTS.override.md",
    "instructions.md",
    "hooks.json",
    ".env",
    "models_cache.json",
    "cloud-config-bundle-cache.json",
    ".tmp/plugins.sha",
    ".tmp/plugin-share-local-paths-v1.json",
];

/// The Codex home dirs Codex reads back as prompts, rules, skills, memories,
/// plugins (and their marketplaces and curated copies under `.tmp`), hooks,
/// agents, secrets, tool and plugin catalogs (`cache/`), installed packages
/// or its network proxy's CA, denied as subtrees the same way. Codex's own
/// writes there (installing its bundled skills into `skills/.system`,
/// syncing curated plugins into `.tmp/plugins`, caching tool catalogs) fail,
/// and Codex logs that and carries on (`ext/skills`
/// `ensure_system_skills_installed`, `core-plugins` `startup_sync`).
const CODEX_HOME_DENIED_DIRS: &[&str] = &[
    "prompts",
    "rules",
    "skills",
    "migrated-command-skills",
    "memories",
    "memories_v2",
    "memories_extensions",
    "plugins",
    "hooks",
    "agents",
    "secrets",
    "cache",
    "packages",
    "proxy",
    ".tmp/marketplaces",
    ".tmp/plugins",
];

/// The dirs Octopush creates in a stage's home and pins (denied as a path),
/// because denied paths sit inside them: a stage that could swap `.tmp` for
/// a link would move `.tmp/plugins` out from under its rule.
const CODEX_HOME_PINNED_DIRS: &[&str] = &[".tmp"];

/// The user's Codex config, copied read-only into the stage's home on every
/// launch.
const CODEX_CONFIG_FILE: &str = "config.toml";

/// Codex's sign-in file: in the stage's home only as a read-only copy of a
/// ChatGPT sign-in without its refresh token (`codex_auth_plan`).
const CODEX_AUTH_FILE: &str = "auth.json";

/// The largest `config.toml` or `auth.json` Octopush copies.
const CODEX_SOURCE_MAX_BYTES: u64 = 1 << 20;

/// A ChatGPT sign-in older than this (`last_refresh`) fails the stage before
/// it starts. Codex refreshes the tokens itself once they are 8 days old
/// (openai/codex `login/src/auth/manager.rs` `TOKEN_REFRESH_INTERVAL`), and a
/// sandboxed stage must never attempt that rotating refresh.
pub const CODEX_SIGN_IN_MAX_AGE_DAYS: i64 = 7;

/// A ChatGPT access token that expires sooner than this also fails the stage
/// before it starts: Codex refreshes 5 minutes before it expires.
const CODEX_ACCESS_TOKEN_MIN_LEFT_HOURS: i64 = 24;

/// The stage failure when the ChatGPT sign-in is too old for a sandboxed
/// stage (the user's own Codex refreshes it).
pub const CODEX_REFRESH_SIGN_IN: &str = "Open Codex once to refresh sign-in";

/// The stage failure when Codex's sign-in can't be read or parsed.
pub const CODEX_SIGN_IN_UNREADABLE: &str = "Octopush couldn't read Codex's sign-in (auth.json), so this sandboxed \
     stage can't sign in. Open Codex once to check your sign-in.";

/// The stage failure for a sign-in a sandboxed stage can't use.
pub const CODEX_SIGN_IN_UNSUPPORTED: &str = "This sandboxed stage can't use Codex's saved sign-in. Sign in to Codex \
     with ChatGPT or an API key, or give this stage a Claude model.";

/// A sandboxed Codex stage's `CODEX_HOME` under `base`: one per workspace
/// (`scope`), write roots and tenant, keyed exactly like the stage's build
/// cache (`mission_cache_root`), so a readonly mission never shares the
/// writer's sessions and a resumed stage finds its own. Pure.
pub(crate) fn codex_home_dir(base: &Path, scope: &str, write_roots: &[String], tenant: CacheTenant) -> PathBuf {
    mission_cache_root(base, scope, write_roots, tenant)
}

/// `s` as an SBPL regex that matches every name the way a case-insensitive
/// APFS volume compares names (`name_fold::fold`, #1270): each spelling is
/// a run of the characters `name_fold::forms_at` gives, so a letter is also
/// its other case, `k` and `s` the Kelvin sign and the long s, and `ff`,
/// `fi`, `fl`, `ffi`, `ffl`, `st` and `ss` their ligatures. What still isn't
/// ASCII once folded (a mark, a letter of another script) can't be spelled
/// out: it, the ASCII letters on either side of it (a composed character or
/// a ligature can take them in) and the character before it (a mark's
/// base) match any run of characters but `/`, so the regex denies the whole
/// family of names. A longer run of ligatures' letters than [`STRETCH_MAX`]
/// matches any run of those. Pure.
fn ci_regex(s: &str) -> String {
    let folded: Vec<char> = crate::name_fold::fold(s).chars().collect();
    let mut family = vec![false; folded.len()];
    for i in (0..folded.len()).filter(|&i| !folded[i].is_ascii()) {
        family[i] = true;
        let mut j = i;
        while j > 0 && folded[j - 1].is_ascii_alphabetic() {
            j -= 1;
            family[j] = true;
        }
        if j == i && j > 0 && folded[j - 1] != '/' {
            family[j - 1] = true;
        }
        let mut k = i + 1;
        while k < folded.len() && folded[k].is_ascii_alphabetic() {
            family[k] = true;
            k += 1;
        }
    }
    let mut out = String::new();
    let mut start = 0;
    while start < folded.len() {
        let end = (start..folded.len()).find(|&i| family[i] != family[start]).unwrap_or(folded.len());
        if family[start] {
            out.push_str("[^/]+");
        } else {
            out.push_str(&ascii_ci_regex(&folded[start..end].iter().collect::<String>()));
        }
        start = end;
    }
    out
}

/// How many letters that ligatures can join, one after another, are spelled
/// out ([`spelled`]). No word has as many; more, such as twenty `f`s, match a
/// run of the same letters of any length, so that no name takes much room.
const STRETCH_MAX: usize = 16;

/// [`ci_regex`] of the ASCII `s`: cut into the shortest stretches no
/// ligature crosses, each spelled out ([`spelled`]) up to [`STRETCH_MAX`].
fn ascii_ci_regex(s: &str) -> String {
    let folded = crate::name_fold::fold(s);
    let longest = |i: usize| crate::name_fold::forms_at(&folded[i..]).iter().map(|(n, _)| *n).max().unwrap_or(1);
    let mut out = String::new();
    let mut start = 0;
    while start < folded.len() {
        let (mut i, mut end) = (start, start + 1);
        while i < end {
            end = end.max(i + longest(i));
            i += 1;
        }
        match end - start > STRETCH_MAX {
            true => {
                let forms = (start..end).flat_map(|i| crate::name_fold::forms_at(&folded[i..end])).flat_map(|(_, forms)| forms);
                let letters: BTreeSet<char> = forms.collect();
                out.push_str(&format!("({})+", letters.iter().map(|c| regex_escape(&c.to_string())).collect::<Vec<_>>().join("|")));
            }
            false => out.push_str(&spelled(&folded[start..end])),
        }
        start = end;
    }
    out
}

/// Every spelling of the folded ASCII `stretch`, as one regex. Each has either
/// a break or a ligature in the middle, so it is the two halves, or that
/// ligature and what is on either side of it, spelled the same way: a stretch
/// twice as long takes some four times the room, where a list of its spellings
/// more than doubles with every two letters. Pure.
///
/// What seatbelt's regexes take isn't documented, so a Mac was asked (macOS
/// 15.8.3). It takes an alternation, groups in groups, `(…)?` right after `^`,
/// `(…)+`, `[^/]+`, escaped characters and letters past ASCII, each for what it
/// says; a regex of 32 KB; and a thousand regexes in one rule. What it doesn't
/// take is a long string in the profile's text, whatever is in it
/// ([`sbpl_string`] joins short ones), and too many places in the whole of it
/// ([`LINKS_COMPILED_MAX`]). A regex without `+` or `*` counts there by the
/// names it lists, folded, so another spelling of one adds nothing.
fn spelled(stretch: &str) -> String {
    let any_of = |forms: &[char]| match forms {
        [one] => regex_escape(&one.to_string()),
        _ if forms.iter().all(char::is_ascii_alphabetic) => format!("[{}]", forms.iter().collect::<String>()),
        _ => format!("({})", forms.iter().map(|c| regex_escape(&c.to_string())).collect::<Vec<_>>().join("|")),
    };
    let forms_at = crate::name_fold::forms_at;
    let middle = stretch.len() / 2;
    if middle == 0 {
        return forms_at(stretch).iter().map(|(_, forms)| any_of(forms)).collect();
    }
    let mut ways = vec![format!("{}{}", spelled(&stretch[..middle]), spelled(&stretch[middle..]))];
    for at in 0..middle {
        for (long, forms) in forms_at(&stretch[at..]).iter().filter(|(long, _)| at + long > middle) {
            ways.push(format!("{}{}{}", spelled(&stretch[..at]), any_of(forms), spelled(&stretch[at + long..])));
        }
    }
    match ways.as_slice() {
        [one] => one.clone(),
        many => format!("({})", many.join("|")),
    }
}

/// The deny regexes for the Codex home `base` (as given): every file of
/// `CODEX_HOME_DENIED_FILES`, every dir of `CODEX_HOME_DENIED_DIRS` with
/// everything under it, every top-level `*.toml` (`config.toml`,
/// `managed_config.toml`, `requirements.toml`, `environments.toml`, a
/// `<profile>.config.toml`) and every `managed-config-<ns>.json`, all
/// case-insensitive. Pure.
fn codex_home_patterns(base: &str) -> Vec<String> {
    let b = regex_escape(base.trim_end_matches('/'));
    let mut v: Vec<String> = CODEX_HOME_DENIED_FILES.iter().map(|f| format!("^{b}/{}$", ci_regex(f))).collect();
    v.extend(CODEX_HOME_DENIED_DIRS.iter().map(|d| format!("^{b}/{}(/|$)", ci_regex(d))));
    v.push(format!("^{b}/[^/]*{}$", ci_regex(".toml")));
    v.push(format!("^{b}/{}[^/]*{}$", ci_regex("managed-config-"), ci_regex(".json")));
    v
}

/// The write rules for a sandboxed Codex stage: its own home `home` (a
/// realpath) is writable; the home dir itself is denied as a literal (so it
/// can't be renamed or swapped for a link that would widen the next stage's
/// profile) and its pinned dirs (`CODEX_HOME_PINNED_DIRS`) as paths; and in
/// it and in each of `user_homes` (the user's Codex home, as given and as its
/// realpath) every entry of `codex_home_patterns` is denied, the user's home
/// dir itself too. Pure.
fn codex_home_rules(home: &str, user_homes: &[String]) -> WriteRules {
    let home = home.trim_end_matches('/').to_string();
    let mut rules = WriteRules { subpaths: vec![home.clone()], ..WriteRules::default() };
    let pinned = regex_escape(&home);
    rules.deny_regexes.extend(CODEX_HOME_PINNED_DIRS.iter().map(|d| format!("^{pinned}/{}$", ci_regex(d))));
    let bases = std::iter::once(home).chain(user_homes.iter().map(|u| u.trim_end_matches('/').to_string()));
    for b in bases.filter(|b| !b.is_empty()) {
        rules.deny_regexes.extend(codex_home_patterns(&b));
        rules.deny_literals.push(b);
    }
    rules.dedup();
    rules
}

/// The top-level entries a stage's Codex home keeps from one launch to the
/// next (#979): what `codex exec` writes there itself (its session rollouts
/// and their archive, thread-writer locks, `.tmp` and `tmp` with its arg0
/// helpers, logs, shell snapshots, history, session index, update check,
/// installation id and `.personality_migration`, an empty marker file) and
/// Octopush's two read-only copies, which are rewritten on each launch. Its
/// state DBs are kept too (`is_codex_state_db`). Anything
/// else at the top level goes before each launch (`purge_codex_home`), so a
/// file an earlier stage of the same workspace and mode left there never
/// reaches the next one: not one a relative path in the copied `config.toml`
/// (`model_instructions_file`, `notify`, an MCP command) would resolve to,
/// and not a name the volume folds onto a denied one (a ligature).
const CODEX_HOME_KEPT: &[&str] = &[
    "sessions",
    "archived_sessions",
    "thread-writer-locks",
    ".tmp",
    "tmp",
    "log",
    "shell_snapshots",
    "history.jsonl",
    "session_index.jsonl",
    "version.json",
    "installation_id",
    ".personality_migration",
    CODEX_CONFIG_FILE,
    CODEX_AUTH_FILE,
];

/// Whether `name` is one of Codex's state DBs: `<kind>_<n>.sqlite`
/// (`state_5`, `logs_2`, `goals_1`…), or its `-wal`, `-shm` or `-journal`
/// file, with `kind` in lowercase ASCII letters and `_`. Pure.
fn is_codex_state_db(name: &str) -> bool {
    let db = ["-wal", "-shm", "-journal"].iter().find_map(|s| name.strip_suffix(s)).unwrap_or(name);
    let Some((kind, n)) = db.strip_suffix(".sqlite").and_then(|stem| stem.rsplit_once('_')) else {
        return false;
    };
    !kind.is_empty()
        && kind.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
        && !n.is_empty()
        && n.bytes().all(|b| b.is_ascii_digit())
}

/// Whether the top-level entry `name` of a stage's Codex home is kept
/// between launches: exactly as listed (`CODEX_HOME_KEPT`) or a state DB,
/// byte for byte, so another case or a ligature spelling of a name is not
/// kept. Pure.
fn is_kept_top_level(name: &str) -> bool {
    CODEX_HOME_KEPT.contains(&name) || is_codex_state_db(name)
}

/// Remove `path` without following a link: a dir with everything in it,
/// anything else as an entry. A missing one is fine.
fn remove_entry(path: &Path) -> std::io::Result<()> {
    match std::fs::symlink_metadata(path) {
        Ok(m) if m.is_dir() => std::fs::remove_dir_all(path),
        Ok(_) => std::fs::remove_file(path),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
    }
}

/// Clear, outside the sandbox before each launch, the stage's Codex home
/// `home` down to what it keeps (#979): every top-level entry that isn't
/// kept (`is_kept_top_level`), or is a link, is removed without following it,
/// and so is every denied path under the pinned dirs (`.tmp/plugins`…),
/// looked up as written so the volume's own case folding finds a variant.
/// The profile already keeps a stage from creating what Codex reads back as
/// config; this also clears whatever else an earlier stage left, so Codex
/// never reads it. An entry that resists is made removable once and retried
/// (`remove_from_codex_home`). Fails on an entry it can't read, or still
/// can't remove, so the stage never starts with it there.
fn purge_codex_home(home: &Path) -> std::io::Result<()> {
    for entry in std::fs::read_dir(home)? {
        let entry = entry?;
        let link = entry.file_type()?.is_symlink();
        if link || !entry.file_name().to_str().is_some_and(is_kept_top_level) {
            remove_from_codex_home(home, &entry.path())?;
        }
    }
    for name in CODEX_HOME_DENIED_FILES.iter().chain(CODEX_HOME_DENIED_DIRS).filter(|n| n.contains('/')) {
        remove_from_codex_home(home, &home.join(name))?;
    }
    Ok(())
}

/// Remove `path` from the Codex home `home` (`remove_entry`). A stage can
/// leave an entry it made read-only or locked, which would otherwise fail
/// every later launch, so when the first try fails it is made removable
/// (`make_removable`) and tried once more. The error that is left names the
/// entry and the folder the person can delete (Octopush makes the home again
/// at the next launch).
fn remove_from_codex_home(home: &Path, path: &Path) -> std::io::Result<()> {
    if remove_entry(path).is_ok() {
        return Ok(());
    }
    make_removable(path);
    remove_entry(path).map_err(|e| {
        std::io::Error::new(
            e.kind(),
            format!(
                "{} can't be removed ({e}). Delete it, or the whole folder {}, and start the stage again",
                path.display(),
                home.display()
            ),
        )
    })
}

/// Try once to make `path` removable, never through a link: its parent dir
/// and, when it is a real dir, `path` itself get owner read, write and search
/// (a file's own mode doesn't bear on removing it), and on macOS both lose
/// the user immutable and append-only flags (`uchg`, `uappnd`), which block
/// a removal (and a chmod) whatever the mode. Only that one level: a locked
/// entry deeper inside is left for the caller to report. Best effort.
#[cfg(unix)]
fn make_removable(path: &Path) {
    if let Some(parent) = path.parent() {
        unlock_for_removal(parent);
    }
    unlock_for_removal(path);
}

#[cfg(not(unix))]
fn make_removable(_path: &Path) {}

/// [`make_removable`] for `path` alone. A link is left as it is: removing
/// one takes only its parent's write bit, and changing it would change
/// wherever it points. The flags go first, since `uchg` also refuses a chmod;
/// both calls leave a final link alone (`lchflags`, `AT_SYMLINK_NOFOLLOW`).
#[cfg(unix)]
fn unlock_for_removal(path: &Path) {
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::MetadataExt;
    let Ok(meta) = std::fs::symlink_metadata(path) else { return };
    if meta.file_type().is_symlink() {
        return;
    }
    let Ok(c_path) = std::ffi::CString::new(path.as_os_str().as_bytes()) else { return };
    #[cfg(target_os = "macos")]
    {
        let flags = std::os::macos::fs::MetadataExt::st_flags(&meta);
        let blocking = libc::UF_IMMUTABLE | libc::UF_APPEND;
        if flags & blocking != 0 {
            // SAFETY: `c_path` is a valid NUL-terminated path for the call's
            // duration; `lchflags` only reads it.
            unsafe { libc::lchflags(c_path.as_ptr(), flags & !blocking) };
        }
    }
    if meta.is_dir() {
        let mode = (meta.mode() | 0o700) & 0o7777;
        // SAFETY: as above; `fchmodat` with `AT_FDCWD` resolves `c_path` like
        // a plain path and only reads it.
        unsafe { libc::fchmodat(libc::AT_FDCWD, c_path.as_ptr(), mode as libc::mode_t, libc::AT_SYMLINK_NOFOLLOW) };
    }
}

/// How a sandboxed Codex stage signs in, decided before it starts
/// (`codex_auth_plan`). Its `Debug` never shows a secret.
#[derive(Clone, PartialEq, Eq)]
pub enum CodexAuthPlan {
    /// `CODEX_API_KEY` already reaches the stage (login shell or app env),
    /// and `codex exec` prefers it to any saved sign-in: nothing is copied.
    EnvKey,
    /// No saved sign-in: nothing is copied. Codex says it isn't signed in,
    /// unless the user's config points at a provider with its own env key.
    Nothing,
    /// An API-key sign-in: the key goes to the stage as `CODEX_API_KEY`,
    /// never into a file.
    ApiKey(String),
    /// A ChatGPT sign-in: `auth.json` with its refresh token blanked, written
    /// read-only into the stage's home, so Codex in the stage can never
    /// perform a rotating refresh. Reads aren't confined: a process in the
    /// stage can still read the user's own `auth.json`.
    ChatGpt(String),
}

impl std::fmt::Debug for CodexAuthPlan {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            CodexAuthPlan::EnvKey => "EnvKey",
            CodexAuthPlan::Nothing => "Nothing",
            CodexAuthPlan::ApiKey(_) => "ApiKey(<redacted>)",
            CodexAuthPlan::ChatGpt(_) => "ChatGpt(<redacted>)",
        })
    }
}

/// The `exp` claim of a JWT, read without checking its signature (the token
/// stays with Codex; this only decides whether a stage may start). `None`
/// when it isn't a JWT with a numeric `exp`. Pure.
fn jwt_expiry(token: &str) -> Option<chrono::DateTime<chrono::Utc>> {
    use base64::Engine;
    let payload = token.split('.').nth(1)?;
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(payload.trim_end_matches('=')).ok()?;
    let claims: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    chrono::DateTime::from_timestamp(claims.get("exp")?.as_i64()?, 0)
}

/// The unsandboxed sign-in preflight of a sandboxed Codex stage: how it signs
/// in, from whether `CODEX_API_KEY` reaches it (`env_key`) and the user's
/// `auth.json` (`auth_json`, `None` when there is none) at `now`. Mirrors
/// Codex's own mode resolution (`AuthDotJson::resolved_mode`): `auth_mode`
/// when set, else a personal access token or Bedrock key, else
/// `OPENAI_API_KEY`, else ChatGPT. Fails closed, with the stage's message:
/// [`CODEX_REFRESH_SIGN_IN`] when a ChatGPT sign-in was last refreshed more
/// than [`CODEX_SIGN_IN_MAX_AGE_DAYS`] ago (or not at all, or in an unknown
/// format) or its access token expires within a day;
/// [`CODEX_SIGN_IN_UNREADABLE`] for a file that isn't a JSON object;
/// [`CODEX_SIGN_IN_UNSUPPORTED`] for any other sign-in (external tokens,
/// agent identity, personal access tokens, Bedrock, an API-key mode with no
/// key). Pure.
pub fn codex_auth_plan(
    env_key: bool,
    auth_json: Option<&str>,
    now: chrono::DateTime<chrono::Utc>,
) -> Result<CodexAuthPlan, &'static str> {
    use serde_json::Value;
    if env_key {
        return Ok(CodexAuthPlan::EnvKey);
    }
    let Some(text) = auth_json else { return Ok(CodexAuthPlan::Nothing) };
    let Ok(Value::Object(mut auth)) = serde_json::from_str::<Value>(text) else {
        return Err(CODEX_SIGN_IN_UNREADABLE);
    };
    let present = |k: &str| auth.get(k).is_some_and(|v| !v.is_null());
    let mode = match auth.get("auth_mode") {
        Some(Value::String(m)) => m.clone(),
        None | Some(Value::Null) if present("personal_access_token") || present("bedrock_api_key") || present("bedrock_access_keys") => {
            return Err(CODEX_SIGN_IN_UNSUPPORTED)
        }
        None | Some(Value::Null) if present("OPENAI_API_KEY") => "apikey".to_string(),
        None | Some(Value::Null) => "chatgpt".to_string(),
        Some(_) => return Err(CODEX_SIGN_IN_UNREADABLE),
    };
    match mode.as_str() {
        "apikey" => match auth.get("OPENAI_API_KEY").and_then(Value::as_str).map(str::trim) {
            Some(key) if !key.is_empty() => Ok(CodexAuthPlan::ApiKey(key.to_string())),
            _ => Err(CODEX_SIGN_IN_UNSUPPORTED),
        },
        "chatgpt" => {
            let Some(tokens) = auth.get_mut("tokens").filter(|t| !t.is_null()) else {
                return Ok(CodexAuthPlan::Nothing);
            };
            let Some(tokens) = tokens.as_object_mut() else { return Err(CODEX_SIGN_IN_UNREADABLE) };
            let Some(access) = tokens.get("access_token").and_then(Value::as_str) else {
                return Err(CODEX_SIGN_IN_UNREADABLE);
            };
            if jwt_expiry(access).is_some_and(|exp| exp <= now + chrono::Duration::hours(CODEX_ACCESS_TOKEN_MIN_LEFT_HOURS)) {
                return Err(CODEX_REFRESH_SIGN_IN);
            }
            tokens.insert("refresh_token".to_string(), Value::String(String::new()));
            let last = auth
                .get("last_refresh")
                .and_then(Value::as_str)
                .and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok())
                .map(|t| t.with_timezone(&chrono::Utc));
            match last {
                Some(t) if now - t <= chrono::Duration::days(CODEX_SIGN_IN_MAX_AGE_DAYS) => {
                    Ok(CodexAuthPlan::ChatGpt(Value::Object(auth).to_string()))
                }
                _ => Err(CODEX_REFRESH_SIGN_IN),
            }
        }
        _ => Err(CODEX_SIGN_IN_UNSUPPORTED),
    }
}

/// A user file Octopush copies into a stage's Codex home (`config.toml`,
/// `auth.json`): `None` when it doesn't exist. The checks and the read go
/// through one handle, so the file read is the one checked: it must be a
/// regular file (a link is followed, as Codex follows it) owned by `owner`
/// (this user) and at most [`CODEX_SOURCE_MAX_BYTES`].
fn read_user_file(path: &Path, owner: Option<u32>) -> std::io::Result<Option<Vec<u8>>> {
    use std::io::Read;
    let mut file = match std::fs::File::open(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        other => other?,
    };
    let meta = file.metadata()?;
    let refuse = |why: &str| std::io::Error::other(format!("{} {why}", path.display()));
    if !meta.is_file() {
        return Err(refuse("is not a regular file"));
    }
    if !owned_by(&meta, owner) {
        return Err(refuse("is not owned by you"));
    }
    let mut bytes = Vec::new();
    (&mut file).take(CODEX_SOURCE_MAX_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > CODEX_SOURCE_MAX_BYTES {
        return Err(refuse("is too large to copy"));
    }
    Ok(Some(bytes))
}

/// Put `contents` at `<home>/<name>` as a read-only (0400) file, or remove
/// what is there when `contents` is `None`. The copy is written in `staging`
/// (the home's parent, which no stage can write, so no running stage can
/// change it before it lands), created fresh with `O_EXCL | O_NOFOLLOW`, then
/// renamed into place: a rename replaces a link at `name` instead of writing
/// through it. Both dirs must be real directories owned by this user.
#[cfg(unix)]
fn install_read_only_copy(home: &Path, staging: &Path, name: &str, contents: Option<&[u8]>) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    check_own_dir(home)?;
    check_own_dir(staging)?;
    let dest = home.join(name);
    let Some(bytes) = contents else {
        return match std::fs::remove_file(&dest) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            other => other,
        };
    };
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_nanos());
    let key = home.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let tmp = staging.join(format!(".{key}.{name}.{}-{nanos}", std::process::id()));
    let written = (|| {
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o400)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        std::fs::rename(&tmp, &dest)
    })();
    if written.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    written
}

#[cfg(not(unix))]
fn install_read_only_copy(_home: &Path, _staging: &Path, _name: &str, _contents: Option<&[u8]>) -> std::io::Result<()> {
    Err(std::io::Error::other("a sandboxed Codex home needs macOS"))
}

/// A sandboxed Codex stage's own home, ready for its profile and env.
#[derive(Clone, PartialEq, Eq)]
pub struct CodexHome {
    /// The stage's `CODEX_HOME`: a realpath `ensure_cache_root` checked.
    pub dir: String,
    /// The user's own Codex home, as given and as its realpath: its config,
    /// instructions and credentials are denied in the profile too.
    pub user_home: Vec<String>,
    /// `CODEX_HOME` and `CODEX_SQLITE_HOME` (both the stage's home) and, for
    /// an API-key sign-in, `CODEX_API_KEY`.
    pub env: Vec<(String, String)>,
    /// The `-c` overrides that keep the state DB and logs in the stage's
    /// home even when the user's `config.toml` sets `sqlite_home` or
    /// `log_dir` (`codex_home_overrides`).
    pub args: Vec<String>,
}

/// The `-c` overrides for a stage's Codex home `dir`: `sqlite_home` and
/// `log_dir`, which a user's `config.toml` would otherwise point at a dir
/// shared by every workspace (a `-c` override wins over `config.toml`). Since
/// 0.175.0 `-c` refuses a key Codex doesn't know (exit 1); both keys are
/// accepted through 0.180.0 (`tests/fixtures/codex/0.180.0/`). From 0.179.0
/// `log_dir` warns "deprecated. Set log_dir in config.toml.": it stays on `-c`
/// until the stage's own Codex home gets a `config.toml` to carry it. The
/// values are TOML strings; a JSON string is one. Pure.
pub fn codex_home_overrides(dir: &str) -> Vec<String> {
    let toml = |p: &str| serde_json::to_string(p).unwrap_or_else(|_| "\"\"".to_string());
    let dir = dir.trim_end_matches('/');
    vec![
        "-c".to_string(),
        format!("sqlite_home={}", toml(dir)),
        "-c".to_string(),
        format!("log_dir={}", toml(&format!("{dir}/log"))),
    ]
}

impl std::fmt::Debug for CodexHome {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let names: Vec<&str> = self.env.iter().map(|(k, _)| k.as_str()).collect();
        f.debug_struct("CodexHome")
            .field("dir", &self.dir)
            .field("user_home", &self.user_home)
            .field("env", &names)
            .field("args", &self.args)
            .finish()
    }
}

/// Why a sandboxed Codex stage's home couldn't be prepared.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CodexHomeError {
    /// The sign-in preflight failed: the stage's whole failure message.
    SignIn(&'static str),
    /// The home or a copy couldn't be made safely.
    Setup(String),
}

/// Prepare a sandboxed Codex stage's own `CODEX_HOME`, outside the sandbox
/// and before its profile is built: run the sign-in preflight
/// (`codex_auth_plan`, on the user's `auth.json` in `user_home`, the user's
/// Codex home, which must be absolute), create the home (`codex_home_dir`,
/// with `ensure_cache_root`'s `O_NOFOLLOW`, owner and 0700 checks), clear it
/// down to what it keeps (`purge_codex_home`), make its pinned dirs
/// (`CODEX_HOME_PINNED_DIRS`) after that, copy the
/// user's `config.toml` into it read-only (removing a stale copy when there
/// is none), write or remove the sign-in copy, and return the env. `env_key`:
/// `CODEX_API_KEY` already reaches the stage.
pub fn prepare_codex_home(
    scope: &str,
    write_roots: &[String],
    tenant: CacheTenant,
    user_home: &Path,
    env_key: bool,
) -> Result<CodexHome, CodexHomeError> {
    let base = codex_home_base().ok_or_else(|| CodexHomeError::Setup("no cache directory for Codex's home".into()))?;
    prepare_codex_home_in(&base, scope, write_roots, tenant, user_home, env_key, chrono::Utc::now())
}

/// [`prepare_codex_home`] under `base` at `now`.
fn prepare_codex_home_in(
    base: &Path,
    scope: &str,
    write_roots: &[String],
    tenant: CacheTenant,
    user_home: &Path,
    env_key: bool,
    now: chrono::DateTime<chrono::Utc>,
) -> Result<CodexHome, CodexHomeError> {
    let setup = CodexHomeError::Setup;
    if !user_home.is_absolute() {
        return Err(setup(format!("CODEX_HOME {} is not an absolute path", user_home.display())));
    }
    let user_real = canonical_lenient(user_home);
    if user_real.starts_with(canonical_lenient(base)) {
        return Err(setup(format!("CODEX_HOME {} is inside Octopush's own Codex homes", user_home.display())));
    }
    // The preflight runs before anything is created or copied.
    let auth = match env_key {
        true => None,
        false => read_user_file(&user_home.join(CODEX_AUTH_FILE), current_uid()).map_err(|_| CodexHomeError::SignIn(CODEX_SIGN_IN_UNREADABLE))?,
    };
    let auth_text = auth
        .as_deref()
        .map(std::str::from_utf8)
        .transpose()
        .map_err(|_| CodexHomeError::SignIn(CODEX_SIGN_IN_UNREADABLE))?;
    let plan = codex_auth_plan(env_key, auth_text, now).map_err(CodexHomeError::SignIn)?;
    let config = read_user_file(&user_home.join(CODEX_CONFIG_FILE), current_uid())
        .map_err(|e| setup(format!("couldn't read your Codex config: {e}")))?;
    let home = ensure_cache_root(&codex_home_dir(base, scope, write_roots, tenant))
        .map_err(|e| setup(format!("couldn't set up Codex's home for this stage: {e}")))?;
    let staging = home.parent().ok_or_else(|| setup("Codex's home has no parent".into()))?;
    purge_codex_home(&home).map_err(|e| setup(format!("couldn't clear Codex's home for this stage: {e}")))?;
    // After the purge: on a case-insensitive volume a `.TMP` on disk is the
    // pinned `.tmp`, and the purge removes it, since it keeps names byte for
    // byte. Made first, the pinned dir would then be missing.
    for name in CODEX_HOME_PINNED_DIRS {
        let dir = home.join(name);
        create_dir_0700(&dir)
            .and_then(|()| check_own_dir(&dir))
            .map_err(|e| setup(format!("couldn't set up Codex's home for this stage: {e}")))?;
    }
    install_read_only_copy(&home, staging, CODEX_CONFIG_FILE, config.as_deref())
        .map_err(|e| setup(format!("couldn't copy your Codex config: {e}")))?;
    let auth_copy = match &plan {
        CodexAuthPlan::ChatGpt(json) => Some(json.as_bytes()),
        _ => None,
    };
    install_read_only_copy(&home, staging, CODEX_AUTH_FILE, auth_copy)
        .map_err(|e| setup(format!("couldn't copy Codex's sign-in: {e}")))?;
    let dir = home.to_string_lossy().into_owned();
    let mut env = vec![("CODEX_HOME".to_string(), dir.clone()), ("CODEX_SQLITE_HOME".to_string(), dir.clone())];
    if let CodexAuthPlan::ApiKey(key) = plan {
        env.push(("CODEX_API_KEY".to_string(), key));
    }
    let mut user = vec![user_home.to_string_lossy().into_owned(), user_real.to_string_lossy().into_owned()];
    user.dedup();
    let args = codex_home_overrides(&dir);
    Ok(CodexHome { dir, user_home: user, env, args })
}

/// Writable individual *files* (as opposed to subtrees). Seatbelt's `subpath`
/// won't cover a bare file sibling of an allowed dir, so the CLI's top-level
/// `~/.claude.json` state file (`<CLAUDE_CONFIG_DIR>/.claude.json` when
/// `config` is set) needs its own `literal` rule.
fn system_write_files(home: Option<&str>, config: Option<&str>) -> Vec<String> {
    match (home, config) {
        (Some(h), Some(c)) => vec![format!("{}/.claude.json", claude_dir(h, Some(c)))],
        (Some(h), None) => vec![format!("{h}/.claude.json")],
        (None, _) => Vec::new(),
    }
}

/// This process's user id, which owns the user-home write roots.
#[cfg(unix)]
fn current_uid() -> Option<u32> {
    // SAFETY: `getuid` has no preconditions and can't fail.
    Some(unsafe { libc::getuid() })
}

#[cfg(not(unix))]
fn current_uid() -> Option<u32> {
    None
}

#[cfg(unix)]
fn owner_of(meta: &std::fs::Metadata) -> Option<u32> {
    use std::os::unix::fs::MetadataExt;
    Some(meta.uid())
}

#[cfg(not(unix))]
fn owner_of(_meta: &std::fs::Metadata) -> Option<u32> {
    None
}

/// Whether `meta` is owned by `owner` (always, when there is no owner to
/// check against or the platform has no uids).
fn owned_by(meta: &std::fs::Metadata, owner: Option<u32>) -> bool {
    match (owner, owner_of(meta)) {
        (Some(want), Some(got)) => want == got,
        _ => true,
    }
}

/// The dirs no system write root may resolve to: `/`, `/Users`, `$HOME` and
/// every ancestor of `$HOME`, each as given and as its realpath.
fn forbidden_root_targets(home: Option<&str>) -> Vec<PathBuf> {
    let mut v = vec![PathBuf::from("/"), PathBuf::from("/Users"), canonical_lenient(Path::new("/Users"))];
    if let Some(h) = home {
        for base in [PathBuf::from(h), canonical_lenient(Path::new(h))] {
            v.extend(base.ancestors().map(Path::to_path_buf));
        }
    }
    v.sort();
    v.dedup();
    v
}

/// The dirs only Octopush may hand out (#1877): the build-cache, stage temp
/// and Codex home bases, each as given and as its realpath (`all`). No
/// system write root may be, hold or sit inside one, so a stage never writes
/// another stage's cache root, temp dir or Codex home. The one exception is
/// the process's own `$TMPDIR` strictly inside the stage temp base
/// (`stage_tmp`, #1888): Octopush itself running in a sandboxed stage.
#[derive(Debug, Default, Clone)]
struct PrivateBases {
    all: Vec<PathBuf>,
    stage_tmp: Vec<PathBuf>,
}

/// This user's [`PrivateBases`].
fn private_bases() -> PrivateBases {
    let mut all: Vec<PathBuf> =
        [build_cache_base(), stage_tmp_base(), codex_home_base()].into_iter().flatten().flat_map(and_real).collect();
    all.sort();
    all.dedup();
    PrivateBases { all, stage_tmp: stage_tmp_base().map(and_real).unwrap_or_default() }
}

/// A path's components as the case-insensitive volume compares names
/// (`name_fold::fold`). Pure.
fn folded_components(p: &Path) -> Vec<String> {
    p.components().map(|c| crate::name_fold::fold(&c.as_os_str().to_string_lossy())).collect()
}

/// Whether `p` is `base` or sits inside it, by components and as the volume
/// compares names, so `~/.SSH/x` is inside `~/.ssh`. The root guard refuses
/// with it; an allowed parent is matched exactly instead ([`inside_exactly`]),
/// so neither direction can be widened by a name's case. Pure.
fn within_folded(p: &Path, base: &Path) -> bool {
    let (p, base) = (folded_components(p), folded_components(base));
    p.len() >= base.len() && p[..base.len()] == base[..]
}

/// Whether `p` sits strictly inside `base`, by components, exactly. Pure.
fn inside_exactly(p: &Path, base: &Path) -> bool {
    p != base && p.starts_with(base)
}

/// Where the system write root `path` leads: its realpath or, for one not
/// made yet, where it would be made (`talk_guard::resolve`: each existing
/// component resolved, a `..` taken from where a link leads). `Err` when
/// that can't be known: an existing entry that doesn't resolve (a dangling
/// link), or a chain of links too long to follow.
fn leads_to(root: &str, path: &Path, exists: bool) -> Result<PathBuf, String> {
    if exists {
        return std::fs::canonicalize(path).map_err(|e| format!("{root} doesn't resolve ({e})"));
    }
    crate::talk_guard::resolve(path).ok_or_else(|| format!("{root} doesn't resolve (too many links)"))
}

/// Claude Code's own entries in `secret_places::HOME_SECRETS`: they hold
/// the state dirs every Claude stage writes (`CLAUDE_STATE_DIRS`), so the
/// root guard leaves them to `claude_state_dir_conflict` (which closes
/// `~/.claude` whole to a `$TMPDIR`, #1900) and `claude_config_denies`, which
/// keep its config shut.
const CLAUDE_HOME_SECRETS: &[&str] = &[".claude", ".claude.json"];

/// Places in home no system write root may be, hold or sit inside (#1888),
/// besides the credentials locations, Octopush's own data and the
/// toolchain folders ([`home_closed_places`]): Octopush's release signing
/// keys, the dirs whose programs, packages, plugins, caches or settings a
/// later build, shell, editor or app runs outside the sandbox (#1900),
/// chezmoi's source folder, whose `run_*` scripts run on its next apply, and
/// the user's documents.
const HOME_CLOSED_DIRS: &[&str] = &[
    ".octopush-keys",
    ".cargo",
    ".gradle",
    ".m2",
    ".gem",
    "go",
    ".local/bin",
    ".local/lib",
    ".local/share/chezmoi",
    "bin",
    ".oh-my-zsh",
    ".zsh",
    ".vim",
    ".emacs.d",
    ".vscode",
    ".git-templates",
    ".ipython",
    ".hammerspoon",
    ".tmux",
    ".npm",
    ".yarn",
    ".sdkman",
    ".deno",
    ".cache",
    "Applications",
    "Documents",
];

/// Every place in home, relative to it, that no system write root may be,
/// hold or sit inside (#1888): the credentials locations
/// (`secret_places::HOME_SECRETS`, but for Claude Code's own,
/// [`CLAUDE_HOME_SECRETS`]), Octopush's own data ([`OCTOPUSH_DATA_DIRS`]),
/// the toolchain folders ([`TOOLCHAIN_DIRS`] and the homes of
/// [`TOOLCHAIN_HOMES`], whose programs a later build runs) and
/// [`HOME_CLOSED_DIRS`].
fn home_closed_places() -> impl Iterator<Item = &'static str> {
    crate::secret_places::HOME_SECRETS
        .iter()
        .map(|(rel, _)| *rel)
        .filter(|rel| !CLAUDE_HOME_SECRETS.contains(rel))
        .chain(OCTOPUSH_DATA_DIRS.iter().copied())
        .chain(TOOLCHAIN_DIRS.iter().map(|(rel, _)| *rel))
        .chain(TOOLCHAIN_HOMES.iter().map(|(_, rel)| *rel))
        .chain(HOME_CLOSED_DIRS.iter().copied())
}

/// The names people give the folder they keep their dotfiles in (#1900),
/// folded ([`in_dotfiles_folder`]).
const DOTFILES_DIRS: &[&str] = &["dotfiles", ".dotfiles"];

/// Whether `real` sits where a person keeps a state dir on purpose (#1900),
/// with `homes` as `$HOME` as given and as its realpath: strictly inside a
/// folder called one of [`DOTFILES_DIRS`], in any case and at any depth in
/// home, in `~/.config/claude` ([`CONFIG_OPEN_DIRS`]) or in a folder in a
/// cloud drive ([`cloud_depth`]: a state dir is granted whole, so never one
/// that can be the drive). It only opens what the guards leave open: a closed
/// place stays closed to a `dotfiles` folder in it. Pure.
fn in_dotfiles_folder(real: &Path, homes: &[PathBuf]) -> bool {
    homes.iter().any(|h| {
        let names = real.strip_prefix(h).map(folded_components).unwrap_or_default();
        names.split_last().is_some_and(|(_, above)| above.iter().any(|n| DOTFILES_DIRS.contains(&n.as_str())))
            || CONFIG_OPEN_DIRS.iter().any(|d| real.starts_with(h.join(".config").join(d)))
            || cloud_depth(real, &h.join("Library")).is_some_and(|depth| depth > 3)
    })
}

/// Whether `p` is, or sits inside, a Git folder (#1900): a `.git` dir, or the
/// `hooks` of a bare repo, known by its name (`<name>.git`) or its `HEAD`
/// (people call one `~/.dotfiles`). Its hooks and config run outside the
/// sandbox on the next commit. Names are matched as the volume compares them.
/// Reads the filesystem.
fn in_git_dir(p: &Path) -> bool {
    let name = |d: &Path| crate::name_fold::fold(&d.file_name().unwrap_or_default().to_string_lossy());
    let is_bare = |d: &Path| name(d).ends_with(".git") || std::fs::symlink_metadata(d.join("HEAD")).is_ok();
    p.ancestors().any(|d| name(d) == ".git" || (name(d) == "hooks" && d.parent().is_some_and(is_bare)))
}

/// The path regexes denied inside the granted root `root` of `kind`, for
/// Git's own files (#1900). In a state dir, which may be a repo of the
/// person's: what makes a folder a repo, a `.git` or a bare one's `HEAD`, at
/// any depth and, when it is a bare repo already, what git takes its hooks
/// and config from. In a `$TMPDIR` in `home`: the `.git` it holds, a repo
/// they pointed it at. Any other temp folder is a command's to make repos
/// in. Reads the filesystem.
fn git_denies(root: &str, kind: RootKind, home: Option<&str>) -> Vec<String> {
    let r = regex_escape(root.trim_end_matches('/'));
    let holds = |name: &str| std::fs::symlink_metadata(Path::new(root).join(name)).is_ok();
    let in_home = || home.is_some_and(|h| canonical_lenient(Path::new(root)).starts_with(canonical_lenient(Path::new(h))));
    let git = ci_regex(".git");
    match kind {
        RootKind::StateDir(_) => {
            let mut out = vec![format!("^{r}/(.*/)?({git}|{})(/|$)", ci_regex("HEAD"))];
            if holds("HEAD") {
                out.push(format!("^{r}/({}|{}[^/]*|{})(/|$)", ci_regex("hooks"), ci_regex("config"), ci_regex("commondir")));
            }
            out
        }
        RootKind::Tmp if holds(".git") && in_home() => vec![format!("^{r}/{git}(/|$)")],
        _ => Vec::new(),
    }
}

/// The only folder in `~/.config` a system root may sit in: Claude Code's
/// own, where a `CLAUDE_CONFIG_DIR` or a linked `~/.claude` may live. Every
/// other one holds a tool's settings (git and its hooks, fish's startup
/// files, gh, gcloud, 1Password…), which run outside the sandbox.
const CONFIG_OPEN_DIRS: &[&str] = &["claude"];

/// The folders in `~/Library` that iCloud Drive (`Mobile Documents`) and the
/// cloud-storage apps (`CloudStorage`: Dropbox, Google Drive, OneDrive) sync,
/// where people keep their dotfiles. Only a folder below a provider's own
/// (`Mobile Documents/com~apple~CloudDocs/<dir>`, `CloudStorage/Dropbox/<dir>`)
/// is open: one that is or holds a provider's folder would hold everything it
/// syncs. The rest of `~/Library` (keychains, launch agents, preferences,
/// other apps' caches) is closed.
const LIBRARY_OPEN_DIRS: &[&str] = &["Mobile Documents", "CloudStorage"];

/// How many names below `library` (`~/Library`) `real` is, when it is one of
/// the cloud drives' folders ([`LIBRARY_OPEN_DIRS`]) or sits in one: 2 is a
/// provider's own, 3 a folder directly in it, which can be a whole drive too
/// (`CloudStorage/GoogleDrive-<acct>/My Drive`). Pure.
fn cloud_depth(real: &Path, library: &Path) -> Option<usize> {
    let rest = real.strip_prefix(library).ok()?;
    let first = rest.components().next()?;
    LIBRARY_OPEN_DIRS.iter().any(|d| first.as_os_str() == *d).then(|| rest.components().count())
}

/// Why `real` (where a system root leads) must not be written, with `$HOME`
/// as given and as its realpath (`home_real`), or `None` (#1888). Refused,
/// with names matched as the volume compares them ([`within_folded`]):
/// `$HOME` and above it; a place that is, holds or sits inside one of
/// [`home_closed_places`], but for the ordinary work in `~/.octopush`
/// (`secret_places::HOME_OPEN`: a folder strictly inside `projects` or
/// `.octopus-worktrees`, and the Sketchbook); `~/.config` and `~/Library`, and
/// what sits in them, but for `~/.config/claude` ([`CONFIG_OPEN_DIRS`]) and a
/// folder in a cloud drive ([`cloud_depth`]). `stage_tmp` (the process's own
/// `$TMPDIR`, strictly inside the stage temp base in `~/Library/Caches`)
/// skips the `~/Library` check only. The reason names the closed place
/// itself, not one inside it (#1900): the shallowest `real` sits in, else
/// `~/.config` or `~/Library`, else the shallowest it holds. Pure.
fn guarded_home_dir(real: &Path, home: &str, home_real: &Path, stage_tmp: bool) -> Option<String> {
    let shown_home = home.trim_end_matches('/');
    let shown = |rel: &str| if rel.is_empty() { home.to_string() } else { format!("{shown_home}/{rel}") };
    let depth = |rel: &&str| Path::new(rel).components().count();
    for base in [Path::new(home), home_real] {
        let is_or_holds = |rel: &str| within_folded(&base.join(rel), real);
        let inside = |rel: &str| within_folded(real, &base.join(rel));
        for rel in ["", ".config", "Library"] {
            if is_or_holds(rel) {
                return Some(format!("resolves to {} or above it", shown(rel)));
            }
        }
        let opened = |rel: &str| {
            crate::secret_places::HOME_OPEN.iter().any(|o| {
                let place = base.join(o.rel);
                Path::new(o.rel).starts_with(rel) && (inside_exactly(real, &place) || (o.whole && real == place))
            })
        };
        if let Some(rel) = home_closed_places().filter(|rel| inside(rel) && !opened(rel)).min_by_key(depth) {
            return Some(match is_or_holds(rel) {
                true => format!("resolves to {} or above it", shown(rel)),
                false => format!("resolves under {}", shown(rel)),
            });
        }
        for (rel, open) in [(".config", false), ("Library", stage_tmp)] {
            let place = base.join(rel);
            let opened = open
                || match rel {
                    ".config" => CONFIG_OPEN_DIRS.iter().any(|d| real.starts_with(place.join(d))),
                    _ => cloud_depth(real, &place).is_some_and(|depth| depth >= 3),
                };
            if inside(rel) && !opened {
                return Some(match cloud_depth(real, &place) {
                    _ if rel == ".config" => format!("resolves under {} outside its claude folder", shown(rel)),
                    Some(_) => format!("resolves to {}, a whole cloud drive or above it", real.display()),
                    None => format!("resolves under {} outside a synced cloud folder", shown(rel)),
                });
            }
        }
        if let Some(rel) = home_closed_places().filter(|rel| is_or_holds(rel)).min_by_key(depth) {
            return Some(format!("resolves to {} or above it", shown(rel)));
        }
    }
    None
}

/// [`guarded_home_dir`] for the closed places in home that a link leads
/// somewhere else, each folder in `~/.config` included: `real` is judged by
/// the name it has through that link, so with `~/.config` linked into a
/// dotfiles folder, that folder's `fish` is `~/.config/fish`. A place linked to
/// `$HOME` or above it says nothing. Reads the filesystem.
fn guarded_by_link(real: &Path, home: &str, home_real: &Path) -> Option<String> {
    let config = std::fs::read_dir(home_real.join(".config")).into_iter().flatten().flatten();
    let places = [".config", "Library"].into_iter().chain(home_closed_places()).map(PathBuf::from);
    places.chain(config.map(|e| Path::new(".config").join(e.file_name()))).find_map(|rel| {
        let place = home_real.join(rel);
        let leads = unaliased(&canonical_lenient(&place));
        if leads == place || within_folded(home_real, &leads) {
            return None;
        }
        let name = match within_folded(real, &leads) {
            true => place.join(real.components().skip(leads.components().count()).collect::<PathBuf>()),
            false if within_folded(&leads, real) => place,
            false => return None,
        };
        guarded_home_dir(&name, home, home_real, false)
    })
}

/// The startup disk's data volume, which macOS also shows at `/` through
/// firmlinks (#1900): `/System/Volumes/Data/Users/<me>/.ssh` is `~/.ssh`,
/// and a realpath can come back in either form.
const DATA_VOLUME: &str = "/System/Volumes/Data";

/// `p` with the data volume's own prefix ([`DATA_VOLUME`]) mapped back to
/// `/`, so a place is judged by the name the guards know it by (#1900).
/// Matched as the volume compares names. Pure.
fn unaliased(p: &Path) -> PathBuf {
    let data = Path::new(DATA_VOLUME);
    match within_folded(p, data) {
        true => Path::new("/").join(p.components().skip(data.components().count()).collect::<PathBuf>()),
        false => p.to_path_buf(),
    }
}

/// The data volume's own name ([`DATA_VOLUME`]) for `p`, one at `/`. Pure.
fn on_data_volume(p: &Path) -> PathBuf {
    Path::new(DATA_VOLUME).join(p.strip_prefix("/").unwrap_or(p))
}

/// Places outside home no system write root may be, hold or sit inside
/// (#1888), besides `secret_places::SYSTEM_SECRETS`: apps and the Homebrew
/// and `/usr/local` prefixes, whose programs run outside the sandbox (all
/// three are often the user's own), `/Library` (system launch agents and
/// daemons), and the other names macOS gives files (#1900): the rest of
/// `/System` (its data volume is mapped back first, [`unaliased`]) and
/// `/.vol` (files by volume and inode number). Matched as the volume
/// compares names.
const SYSTEM_CLOSED_DIRS: &[&str] = &["/Applications", "/Library", "/opt/homebrew", "/usr/local", "/System", "/.vol"];

/// Why `real` (where a system root leads) is a closed place outside home
/// ([`SYSTEM_CLOSED_DIRS`]), or `None`. Pure.
fn guarded_system_dir(real: &Path) -> Option<String> {
    let closed = SYSTEM_CLOSED_DIRS.iter().copied().chain(crate::secret_places::SYSTEM_SECRETS.iter().map(|(p, _)| *p));
    for place in closed {
        if within_folded(Path::new(place), real) {
            return Some(format!("resolves to {place} or above it"));
        }
        if within_folded(real, Path::new(place)) {
            return Some(format!("resolves under {place}"));
        }
    }
    None
}

/// What a system write root is for, which decides the parents it may sit
/// under ([`allowed_parent`], #1888). A denylist can't name every place a
/// stage must not write, so a root must also sit where its kind belongs.
#[derive(Debug, Clone, Copy)]
enum RootKind<'a> {
    /// `/dev` and `/private/tmp`: only themselves ([`FIXED_SYSTEM_ROOTS`]).
    Fixed,
    /// The process's `$TMPDIR`.
    Tmp,
    /// The CLI's config dir: `~/.claude`, or the stage's `CLAUDE_CONFIG_DIR`
    /// (`named`).
    ClaudeDir { named: bool },
    /// A state dir in it, whose paths (as given and resolved) are the slice.
    StateDir(&'a [String]),
}

impl RootKind<'_> {
    /// What the person can do about a root of this kind that is left out,
    /// for the launch line (#1900).
    fn fix(self) -> &'static str {
        match self {
            RootKind::Fixed => "restore macOS's own folder there",
            RootKind::Tmp => "unset TMPDIR, or set it to a folder of its own in your home",
            RootKind::ClaudeDir { named: true } => "set CLAUDE_CONFIG_DIR to a folder of its own in your home",
            RootKind::ClaudeDir { named: false } => "make ~/.claude a real folder, or link it to one elsewhere in your home",
            RootKind::StateDir(_) => "make it a real folder, or link it to one inside a `dotfiles` folder elsewhere in your home",
        }
    }
}

/// What to do about a CLI state file that is left out ([`resolve_state_file`]).
const STATE_FILE_FIX: &str = "make it a plain file of your own, or link it to one in your Claude Code folder";

/// The system write roots of [`RootKind::Fixed`], as their realpaths.
const FIXED_SYSTEM_ROOTS: &[&str] = &["/dev", "/private/tmp"];

/// The shared temp dirs a `$TMPDIR` may be or sit in: `/private/tmp` (`/tmp`
/// elsewhere).
const TEMP_PARENTS: &[&str] = &["/private/tmp", "/tmp"];

/// Whether `real` is or sits inside a user's own temp dir,
/// `/private/var/folders/<a>/<b>/T` (macOS's `_CS_DARWIN_USER_TEMP_DIR`),
/// never its siblings (`C` holds that user's caches). Pure.
fn in_user_temp_dir(real: &Path) -> bool {
    real.strip_prefix("/private/var/folders").is_ok_and(|rest| rest.components().nth(2).is_some_and(|c| c.as_os_str() == "T"))
}

/// Whether `real` sits on another disk, strictly inside `/Volumes/<name>`.
/// The startup disk's entry there is a link to `/`, so no realpath leads
/// through it. Pure.
fn on_another_volume(real: &Path) -> bool {
    real.strip_prefix("/Volumes").is_ok_and(|rest| rest.components().count() >= 2)
}

/// The first link on the way to `root` as typed, but for macOS's own at `/`
/// ([`ROOT_LINKS`]: `/tmp`, `/var`), or `None` (#1900). Reads the filesystem
/// (no links followed).
fn link_on_the_way(root: &str) -> Option<&Path> {
    let is_link = |p: &Path| std::fs::symlink_metadata(p).is_ok_and(|m| m.file_type().is_symlink());
    Path::new(root).ancestors().filter(|p| is_link(p) && !ROOT_LINKS.iter().any(|l| *p == Path::new(l))).last()
}

/// Whether `real` is one of `~/.claude`'s own state dirs (`CLAUDE_STATE_DIRS`,
/// #1900), wherever `~/.claude` leads: every stage without a
/// `CLAUDE_CONFIG_DIR` writes them, and a second config dir may link its own
/// there, so two accounts share their sessions. Never a folder inside one: a
/// stage could have made it. Reads the filesystem (realpaths).
fn is_default_state_dir(real: &Path, homes: &[PathBuf]) -> bool {
    homes.iter().any(|h| {
        let claude = unaliased(&canonical_lenient(&h.join(".claude")));
        CLAUDE_STATE_DIRS.iter().any(|d| real == claude.join(d))
    })
}

/// Whether `real`, where the system root `root` of `kind` leads, sits under a
/// parent its kind may use (#1888): [`RootKind::Fixed`] only as itself;
/// `$TMPDIR` in the user's temp dir ([`in_user_temp_dir`]), in
/// [`TEMP_PARENTS`], strictly inside the stage temp base (`own_stage_tmp`) or
/// strictly inside `$HOME`; the CLI's config dir strictly inside `$HOME` or
/// on another disk ([`on_another_volume`]), or for a `CLAUDE_CONFIG_DIR`
/// anywhere it is named with no link on the way ([`link_on_the_way`]). A
/// state dir is granted whole, so it sits strictly inside its config dir, on
/// another disk, where the person keeps one on purpose
/// ([`in_dotfiles_folder`]) or is `~/.claude`'s own
/// ([`is_default_state_dir`]). `homes` is `$HOME` as given and as its
/// realpath. Reads the filesystem.
fn allowed_parent(root: &str, real: &Path, kind: RootKind, own_stage_tmp: bool, homes: &[PathBuf]) -> Result<(), String> {
    let in_home = homes.iter().any(|h| inside_exactly(real, h));
    let (ok, why) = match kind {
        RootKind::Fixed => (FIXED_SYSTEM_ROOTS.iter().any(|f| real == Path::new(f)), "not to itself"),
        RootKind::Tmp if homes.iter().any(|h| cloud_depth(real, &h.join("Library")) == Some(3)) => (false, "directly in a cloud drive"),
        RootKind::Tmp => (
            own_stage_tmp || in_home || in_user_temp_dir(real) || TEMP_PARENTS.iter().any(|t| real.starts_with(t)),
            "outside your temp folder, /private/tmp and your home folder",
        ),
        RootKind::ClaudeDir { named: true } => (
            in_home || on_another_volume(real) || link_on_the_way(root).is_none(),
            "outside your home folder and through a link",
        ),
        RootKind::ClaudeDir { named: false } => (in_home || on_another_volume(real), "outside your home folder and other disks"),
        RootKind::StateDir(claude) => (
            claude.iter().any(|c| inside_exactly(real, &unaliased(Path::new(c))))
                || on_another_volume(real)
                || in_dotfiles_folder(real, homes)
                || is_default_state_dir(real, homes),
            "outside its Claude Code folder, and not inside a `dotfiles` folder in your home or on another disk",
        ),
    };
    match ok {
        true => Ok(()),
        false => Err(format!("{root} resolves to {}, {why}", real.display())),
    }
}

/// The paths a profile may grant for the system write root dir `root` of
/// `kind`: the root as given and, when it differs, its realpath. A root that
/// doesn't exist yet is checked where it would be made ([`leads_to`]) and
/// granted as given (the root deny keeps a stage from creating it). Fails
/// closed, with the reason, when the root isn't an absolute path, resolves to
/// `/`, `/Users`, `$HOME` or an ancestor of `$HOME`, is, holds or sits inside
/// one of `private` (the process's own `$TMPDIR` may sit strictly inside the
/// stage temp base), is, holds or sits inside a closed place outside home
/// ([`guarded_system_dir`]) or in it ([`guarded_home_dir`]), sits in a Git
/// folder ([`in_git_dir`]) or outside the parents its kind may use
/// ([`allowed_parent`]), doesn't resolve, isn't a directory, or (with
/// `owner`, for the user-home roots) the entry or what it resolves to isn't
/// owned by `owner`.
fn resolve_system_root(
    root: &str,
    home: Option<&str>,
    owner: Option<u32>,
    private: &PrivateBases,
    kind: RootKind,
) -> Result<Vec<String>, String> {
    let path = Path::new(root);
    if !path.is_absolute() {
        return Err(format!("\"{root}\" is not an absolute path"));
    }
    let entry = std::fs::symlink_metadata(path).ok();
    let real = leads_to(root, path, entry.is_some())?;
    // Judged by the name the guards know it by (#1900).
    let judged = unaliased(&real);
    if forbidden_root_targets(home).iter().any(|f| within_folded(f, &judged) && within_folded(&judged, f)) {
        return Err(format!("{root} resolves to {}", judged.display()));
    }
    if let Some(base) = private.all.iter().find(|b| within_folded(b, &judged)) {
        return Err(format!("{root} holds Octopush's own stage dirs ({})", base.display()));
    }
    let own_stage_tmp = matches!(kind, RootKind::Tmp) && private.stage_tmp.iter().any(|b| inside_exactly(&judged, b));
    if let Some(base) = private.all.iter().find(|b| !own_stage_tmp && within_folded(&judged, b)) {
        // One not made yet, too: Octopush may make it later, as another stage's.
        let how = if entry.is_some() { "resolves" } else { "is" };
        return Err(format!("{root} {how} inside Octopush's own stage dirs ({})", base.display()));
    }
    let homes: Vec<PathBuf> = home.map(|h| vec![PathBuf::from(h), unaliased(&canonical_lenient(Path::new(h)))]).unwrap_or_default();
    if let Some(why) = guarded_system_dir(&judged) {
        return Err(format!("{root} {why}"));
    }
    if let Some(why) = home.and_then(|h| guarded_home_dir(&judged, h, &homes[1], own_stage_tmp)) {
        return Err(format!("{root} {why}"));
    }
    // One granted whole, but in its own config dir or a temp folder, by where
    // the closed places lead too.
    let whole = match kind {
        RootKind::StateDir(claude) => !claude.iter().any(|c| inside_exactly(&judged, &unaliased(Path::new(c)))),
        RootKind::Tmp => homes.iter().any(|h| inside_exactly(&judged, h)),
        RootKind::Fixed | RootKind::ClaudeDir { .. } => false,
    };
    if let Some(why) = home.filter(|_| whole).and_then(|h| guarded_by_link(&judged, h, &homes[1])) {
        return Err(format!("{root} {why}"));
    }
    if in_git_dir(&judged) {
        return Err(format!("{root} resolves inside a Git folder, whose hooks run outside the sandbox"));
    }
    allowed_parent(root, &judged, kind, own_stage_tmp, &homes)?;
    let Some(entry) = entry else { return Ok(vec![root.to_string()]) };
    let target = std::fs::metadata(&real).map_err(|e| format!("{root} can't be read ({e})"))?;
    if !target.is_dir() {
        return Err(format!("{root} is not a directory"));
    }
    if !owned_by(&entry, owner) || !owned_by(&target, owner) {
        return Err(format!("{root} is not owned by you"));
    }
    let real = real.to_string_lossy().into_owned();
    Ok(if real == root { vec![real] } else { vec![root.to_string(), real] })
}

/// The paths a profile may grant for the CLI state file `file`
/// (`~/.claude.json`, or `.credentials.json` in the CLI's config dir): the
/// file as given and, when it differs, its realpath. A file that doesn't
/// exist yet is granted as given (the caller checks first where that must not
/// happen). Fails closed, with the reason, when it doesn't resolve, isn't a
/// regular file, has another hard link, isn't owned by `owner`, or is a
/// symlink to anything outside `claude` (the CLI's config dir, `claude_dir`;
/// a path-component prefix: `~/.claude-old` is outside `~/.claude`).
fn resolve_state_file(file: &str, claude: &str, owner: Option<u32>) -> Result<Vec<String>, String> {
    let path = Path::new(file);
    let Ok(entry) = std::fs::symlink_metadata(path) else {
        return Ok(vec![file.to_string()]);
    };
    let real = std::fs::canonicalize(path).map_err(|e| format!("{file} doesn't resolve ({e})"))?;
    let target = std::fs::metadata(&real).map_err(|e| format!("{file} can't be read ({e})"))?;
    if !target.is_file() {
        return Err(format!("{file} is not a regular file"));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if target.nlink() != 1 {
            return Err(format!("{file} has more than one hard link"));
        }
    }
    if !owned_by(&entry, owner) || !owned_by(&target, owner) {
        return Err(format!("{file} is not owned by you"));
    }
    let real = real.to_string_lossy().into_owned();
    if entry.file_type().is_symlink() {
        let dot_claude = canonical_lenient(Path::new(claude));
        if !Path::new(&real).starts_with(&dot_claude) {
            return Err(format!("{file} links outside {claude}"));
        }
    }
    Ok(if real == file { vec![real] } else { vec![file.to_string(), real] })
}

/// The write roots a profile is built from (see [`assemble_write_roots`]).
#[derive(Debug, Default, PartialEq)]
struct WriteRoots {
    /// Every writable subtree: the mission's roots and the system roots that
    /// passed [`resolve_system_root`], with their realpaths.
    subpaths: Vec<String>,
    /// The system root dirs themselves (as given and as realpaths), denied as
    /// paths so a stage can write inside them but never remove or replace one.
    /// A state dir that was left out is among them (#1900).
    system_roots: Vec<String>,
    /// Writable single files (`~/.claude.json`, an existing
    /// `.credentials.json`, and their realpaths).
    files: Vec<String>,
    /// Writable path regexes (`file-write*` only): the CLI's login-refresh
    /// lock files beside its config (`oauth_lock_regexes`).
    regexes: Vec<String>,
    /// Path regexes denied inside the granted roots: a Git folder in a state
    /// dir or in a `$TMPDIR` in home ([`git_denies`]).
    deny_regexes: Vec<String>,
    /// Why a system root or file was left out, one line each.
    refused: Vec<String>,
}

/// `value`, the environment variable `name` as the profile reads it, when it
/// is an absolute path. One that isn't (empty, or relative) names no dir a
/// profile could grant, so it counts as unset and its reason goes in
/// `refused` (#1888). Pure.
fn absolute_env_dir<'a>(name: &str, value: Option<&'a str>, refused: &mut Vec<String>) -> Option<&'a str> {
    match value {
        Some(v) if !Path::new(v).is_absolute() => {
            refused.push(format!("{name} \"{v}\" is not an absolute path; set it to one"));
            None
        }
        v => v,
    }
}

/// Merge the mission's write roots with the system defaults, add canonical forms
/// (seatbelt matches realpaths, so a symlinked root must appear resolved too),
/// and de-duplicate. The system roots and the state file go through
/// [`resolve_system_root`] / [`resolve_state_file`] (user-home ones checked
/// against `owner`, none allowed to be, hold or sit inside one of `private`,
/// though `tmpdir` may sit strictly inside the stage temp base, and each
/// under the parents its [`RootKind`] may use); one that fails is
/// left out (fail closed) and its reason recorded in `refused`. The CLI's
/// config dir (`~/.claude`, or `config`, the stage's `CLAUDE_CONFIG_DIR`)
/// goes through [`resolve_system_root`] too, owner-checked: when it fails,
/// its state dirs, files and lock files are all left out with one reason. A
/// `home` or `tmpdir` that isn't an absolute path (empty, say) names no dir:
/// it is left out with its reason, and with `home` everything under it
/// (#1888). Reads the filesystem, writes nothing.
fn assemble_write_roots(
    mission_roots: &[String],
    home: Option<&str>,
    tmpdir: Option<&str>,
    config: Option<&str>,
    owner: Option<u32>,
    private: &PrivateBases,
) -> WriteRoots {
    let mut out = WriteRoots::default();
    for r in mission_roots {
        out.subpaths.push(r.clone());
        // Add the realpath form where it differs (best-effort; skip non-existent).
        if let Ok(c) = std::fs::canonicalize(r) {
            out.subpaths.push(c.to_string_lossy().into_owned());
        }
    }
    let home = absolute_env_dir("HOME", home, &mut out.refused);
    let tmpdir = absolute_env_dir("TMPDIR", tmpdir, &mut out.refused);
    let in_home = |r: &str| home.is_some_and(|h| Path::new(r).starts_with(h));
    let claude = home.map(|h| claude_dir(h, config));
    let state_dirs = claude.as_deref().map(claude_state_dirs).unwrap_or_default();
    let deny_bases = home.map(|h| claude_deny_bases(h, config)).unwrap_or_default();
    let default_bases = home.map(|h| claude_deny_bases(h, None)).unwrap_or_default();
    // Every reason says what to do about it too (#1900).
    let left_out = |why: String, kind: RootKind| format!("{why}; {}", kind.fix());
    // The config dir itself: its realpath must be a dir of the user's where
    // its kind may sit (`allowed_parent`), and in no closed place.
    let claude_kind = RootKind::ClaudeDir { named: config.is_some() };
    let claude_paths = match &claude {
        Some(c) => match resolve_system_root(c, home, owner, private, claude_kind) {
            Ok(paths) => {
                out.regexes.extend(oauth_lock_regexes(&paths));
                Some(paths)
            }
            Err(why) => {
                out.refused.push(left_out(why, claude_kind));
                None
            }
        },
        None => None,
    };
    let claude_ok = claude_paths.is_some();
    for r in system_write_roots(home, tmpdir, config) {
        let is_state_dir = state_dirs.contains(&r);
        if is_state_dir && !claude_ok {
            continue;
        }
        let check_owner = if in_home(&r) || is_state_dir { owner } else { None };
        let kind = match is_state_dir {
            true => RootKind::StateDir(claude_paths.as_deref().unwrap_or_default()),
            false if tmpdir == Some(r.as_str()) => RootKind::Tmp,
            false => RootKind::Fixed,
        };
        let conflict = |paths: &[String]| match kind {
            RootKind::Fixed => None,
            // `~/.claude` is closed to it (#1900), as is where a config entry
            // leads. A config dir the user named inside it stays: the denies
            // on that one come after this grant, as they do in `/private/tmp`.
            RootKind::Tmp => {
                let inside = |b: &String| paths.iter().any(|p| inside_exactly(Path::new(b), Path::new(p)));
                let bases: Vec<String> = deny_bases.iter().filter(|b| default_bases.contains(b) || !inside(b)).cloned().collect();
                claude_state_dir_conflict(&r, paths, &bases, &default_bases)
            }
            _ => claude_state_dir_conflict(&r, paths, &deny_bases, &[]),
        };
        match resolve_system_root(&r, home, check_owner, private, kind).and_then(|paths| conflict(&paths).map_or(Ok(paths), Err)) {
            Ok(paths) => {
                out.deny_regexes.extend(paths.iter().flat_map(|p| git_denies(p, kind, home)));
                out.subpaths.extend(paths.iter().cloned());
                out.system_roots.extend(paths);
            }
            Err(why) => {
                out.refused.push(left_out(why, kind));
                // Pinned all the same, with where it leads: neither may be
                // replaced, since the next launch reads them again.
                if is_state_dir {
                    out.system_roots.extend(crate::talk_guard::resolve(Path::new(&r)).map(|p| p.to_string_lossy().into_owned()));
                    out.system_roots.push(r);
                }
            }
        }
    }
    if let Some(c) = claude.as_deref() {
        let mut files = Vec::new();
        // `~/.claude.json` sits in `$HOME`, outside the config dir, unless
        // `CLAUDE_CONFIG_DIR` is set.
        if claude_ok || config.is_none() {
            files.extend(system_write_files(home, config));
        }
        // An existing login file only: a missing one is never created.
        let credentials = format!("{c}/{CLAUDE_CREDENTIALS_FILE}");
        if claude_ok && std::fs::symlink_metadata(&credentials).is_ok() {
            files.push(credentials);
        }
        for f in files {
            match resolve_state_file(&f, c, owner) {
                Ok(paths) => out.files.extend(paths),
                Err(why) => out.refused.push(format!("{why}; {STATE_FILE_FIX}")),
            }
        }
    }
    for v in [&mut out.subpaths, &mut out.system_roots, &mut out.files, &mut out.regexes, &mut out.deny_regexes] {
        v.sort();
        v.dedup();
    }
    out
}

/// Create the user-home write roots, the `~/.claude` state dirs
/// (`CLAUDE_STATE_DIRS`), when they don't exist yet, outside the sandbox and
/// before the profile is built: a stage can't create entries in `~/.claude`
/// itself, and never gets to create a root entry. With `config` (the stage's
/// `CLAUDE_CONFIG_DIR`), that dir takes `~/.claude`'s place. The config dir
/// is judged first with the same checks as a system root
/// (`resolve_system_root`: a dir of the user's, not `$HOME` or above it, in no
/// closed place), so nothing is made where it may not be. When it passes and
/// is missing it is made (the last component only) and judged again, now that
/// it resolves; the state dirs go in its realpath. Each `create_dir` never
/// follows a link in the dir's place, a new dir is owner-only (0700, as the
/// CLI makes them), and it must be a real directory of the user's. An
/// existing dir is left as it is. Best-effort: a dir that can't be made is
/// still resolved (and checked) as usual.
fn ensure_home_roots(home: &str, config: Option<&str>) {
    let claude = PathBuf::from(claude_dir(home, config));
    let claude_str = claude.to_string_lossy();
    let kind = RootKind::ClaudeDir { named: config.is_some() };
    let judge = || resolve_system_root(&claude_str, Some(home), current_uid(), &private_bases(), kind);
    let mut judged = judge();
    if judged.is_ok() && std::fs::symlink_metadata(&claude).is_err() {
        if let Err(e) = create_dir_0700(&claude).and_then(|()| check_own_dir(&claude)) {
            tracing::warn!(dir = %claude.display(), error = %e, "sandbox: couldn't create the Claude config dir");
            return;
        }
        judged = judge();
    }
    let base = match judged {
        Ok(paths) => PathBuf::from(paths.last().cloned().unwrap_or_else(|| claude_str.to_string())),
        Err(why) => {
            tracing::warn!(reason = %why, "sandbox: not creating the ~/.claude state dirs");
            return;
        }
    };
    for name in CLAUDE_STATE_DIRS {
        let dir = base.join(name);
        if std::fs::symlink_metadata(&dir).is_ok() {
            continue;
        }
        if let Err(e) = create_dir_0700(&dir).and_then(|()| check_own_dir(&dir)) {
            tracing::warn!(dir = %dir.display(), error = %e, "sandbox: couldn't create a write root");
        }
    }
}

/// Escape `s` so an SBPL `(regex …)` matches it literally.
fn regex_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        if "\\.^$|?*+()[]{}".contains(ch) {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

/// The write rules a profile is rendered from: re-allowed subtrees and files,
/// then the subtrees, files and path regexes denied again on top of them.
#[derive(Debug, Default, PartialEq)]
struct WriteRules {
    subpaths: Vec<String>,
    literals: Vec<String>,
    /// Re-allowed for `file-write*` only (never `file-link`).
    regexes: Vec<String>,
    deny_subpaths: Vec<String>,
    deny_literals: Vec<String>,
    deny_regexes: Vec<String>,
}

impl WriteRules {
    fn extend(&mut self, other: WriteRules) {
        self.subpaths.extend(other.subpaths);
        self.literals.extend(other.literals);
        self.regexes.extend(other.regexes);
        self.deny_subpaths.extend(other.deny_subpaths);
        self.deny_literals.extend(other.deny_literals);
        self.deny_regexes.extend(other.deny_regexes);
    }

    fn dedup(&mut self) {
        for v in [
            &mut self.subpaths,
            &mut self.literals,
            &mut self.regexes,
            &mut self.deny_subpaths,
            &mut self.deny_literals,
            &mut self.deny_regexes,
        ] {
            v.sort();
            v.dedup();
        }
    }
}

/// Where a workspace's git metadata lives (all realpaths): `git_dir` is the
/// per-worktree dir (index, HEAD) and `common_dir` the shared one (objects,
/// refs, hooks, config) — the same dir for a main checkout. `hooks_dir` is the
/// dir git actually runs hooks from: `<common>/hooks`, or `core.hooksPath`.
#[derive(Debug, Clone, PartialEq)]
struct GitLayout {
    git_dir: String,
    common_dir: String,
    hooks_dir: String,
}

/// The dirs strictly between `root` (a writable root) and `path` (nearest
/// first). Denying them stops an agent renaming an ancestor of the hooks dir
/// and putting a symlink in its place. Empty when `path` isn't inside `root`.
/// Pure.
fn ancestors_within(root: &str, path: &str) -> Vec<String> {
    let root = Path::new(root);
    Path::new(path)
        .ancestors()
        .skip(1)
        .take_while(|dir| *dir != root && dir.starts_with(root))
        .map(|dir| dir.to_string_lossy().into_owned())
        .collect()
}

/// The shared git subtrees `git add`/`git commit`/`git stash` write: objects,
/// refs, reflogs and the reftable. Never hooks, `info/` or config. Pure.
fn shared_git_write_subpaths(common_dir: &str) -> [String; 4] {
    let c = common_dir.trim_end_matches('/');
    ["objects", "refs", "logs", "reftable"].map(|d| format!("{c}/{d}"))
}

/// The git write rules for a workspace. Allows what `git add`/`git commit` need
/// — the per-worktree git dir plus the shared objects, refs, reflogs and
/// packed-refs (or reftable) — which a linked worktree keeps outside its own
/// subtree. Then denies everything that runs code or changes git's behaviour
/// on the host: the effective hooks dir (and `<common>/hooks`) plus its parent
/// dirs inside the workspace or any other of `write_roots` (a `core.hooksPath`
/// may point into `$TMPDIR` or `~/.cache`), `info/`, the legacy `remotes/` and
/// `branches/` (a planted file there redirects a later `git fetch`), the
/// shared and per-worktree config, every worktree's `commondir`/`gitdir`/
/// `config.worktree` (a main checkout could otherwise repoint a sibling
/// worktree), submodule git dirs under every `modules/` (shared, own and each
/// sibling worktree's), `<common>/worktrees` and each worktree's git dir as
/// paths (so none can be renamed and replaced), the workspace's own `.git`
/// entry and writes under any nested `.git` path in it (replacing one would
/// redirect git to a planted config). Not covered: moving in a directory that
/// already holds a `.git`. A hook planted there would run unsandboxed on the
/// user's next commit or `git status`. Applies to main checkouts too. Pure.
fn git_write_rules(workspace: &str, layout: &GitLayout, write_roots: &[String]) -> WriteRules {
    let ws = workspace.trim_end_matches('/');
    let g = layout.git_dir.trim_end_matches('/');
    let c = layout.common_dir.trim_end_matches('/');
    let hooks = layout.hooks_dir.trim_end_matches('/');
    let mut deny_literals = vec![
        format!("{c}/config"),
        format!("{c}/config.lock"),
        format!("{c}/config.worktree"),
        format!("{c}/config.worktree.lock"),
        format!("{g}/config.worktree"),
        format!("{g}/config.worktree.lock"),
        format!("{g}/commondir"),
        format!("{ws}/.git"),
        // Seatbelt checks a rename only against its source and destination, so
        // `worktrees/` itself must not be movable or the denies below are moot.
        format!("{c}/worktrees"),
    ];
    let other_roots = write_roots.iter().map(|r| r.trim_end_matches('/')).filter(|r| !r.is_empty());
    for root in std::iter::once(ws).chain(other_roots) {
        deny_literals.extend(ancestors_within(root, hooks));
    }
    let mut rules = WriteRules {
        subpaths: std::iter::once(g.to_string()).chain(shared_git_write_subpaths(c)).collect(),
        literals: vec![format!("{c}/packed-refs"), format!("{c}/packed-refs.lock")],
        regexes: Vec::new(),
        deny_subpaths: vec![
            hooks.to_string(),
            format!("{c}/hooks"),
            format!("{c}/info"),
            format!("{c}/remotes"),
            format!("{c}/branches"),
            format!("{c}/modules"),
            format!("{g}/modules"),
        ],
        deny_literals,
        deny_regexes: vec![
            format!(
                "^{}/worktrees/[^/]+/(commondir|gitdir|config\\.worktree|config\\.worktree\\.lock)$",
                regex_escape(c)
            ),
            // Each worktree's git dir itself (not its contents), so no worktree
            // can be renamed away and replaced by a planted dir. Writes inside
            // the own linked git dir (index, HEAD) stay allowed.
            format!("^{}/worktrees/[^/]+$", regex_escape(c)),
            // `modules/` is per worktree, so a sibling's submodule git dirs sit
            // under `<common>/worktrees/<name>/modules`, inside a main checkout.
            format!("^{}/worktrees/[^/]+/modules(/|$)", regex_escape(c)),
            format!("^{}/.+/{}(/|$)", regex_escape(ws), ci_regex(".git")),
        ],
    };
    rules.dedup();
    rules
}

/// Whether a resolved layout looks like one git itself would create for this
/// workspace: a main checkout's `<ws>/.git`, or a linked worktree's
/// `<common>/worktrees/<name>`. Anything else (a `.git` file edited to point at
/// `$HOME`, say) refuses the sandbox, so it can't widen the write roots. Pure.
fn is_plausible_layout(workspace: &str, layout: &GitLayout) -> bool {
    let ws = Path::new(workspace);
    let git_dir = Path::new(&layout.git_dir);
    let common = Path::new(&layout.common_dir);
    let main_checkout = git_dir == common && git_dir == ws.join(".git");
    let linked = git_dir.parent() == Some(common.join("worktrees").as_path());
    main_checkout || linked
}

/// The realpath of `p`. A path that doesn't exist yet (a hooks dir husky hasn't
/// created, say) keeps its missing tail on its nearest existing ancestor's
/// realpath, so seatbelt still matches it.
fn canonical_lenient(p: &Path) -> PathBuf {
    if let Ok(c) = std::fs::canonicalize(p) {
        return c;
    }
    match (p.parent(), p.file_name()) {
        (Some(parent), Some(name)) => canonical_lenient(parent).join(name),
        _ => p.to_path_buf(),
    }
}

fn canonical_string(p: &Path) -> String {
    canonical_lenient(p).to_string_lossy().into_owned()
}

/// Resolve a workspace's git layout with `git rev-parse --git-dir
/// --git-common-dir --git-path hooks`. `Ok(None)` only when the workspace has
/// no `.git` entry of its own. Fails closed: when git can't answer (an agent
/// may have corrupted `HEAD`) or the layout is implausible, it errors instead
/// of dropping the git rules, so the stage doesn't run with hooks writable.
fn resolve_git_layout(workspace: &str) -> AppResult<Option<GitLayout>> {
    let ws = Path::new(workspace);
    // `symlink_metadata`, so a dangling `.git` symlink still counts as present.
    if std::fs::symlink_metadata(ws.join(".git")).is_err() {
        return Ok(None);
    }
    let refuse = |why: &str| {
        AppError::Other(format!(
            "the sandbox can't protect the git hooks and config of {workspace} ({why}). \
             Run `git status` there to check the repository."
        ))
    };
    let output = std::process::Command::new("git")
        .arg("-C")
        .arg(ws)
        .args(["rev-parse", "--git-dir", "--git-common-dir", "--git-path", "hooks"])
        .env_remove("GIT_DIR")
        .env_remove("GIT_COMMON_DIR")
        .env_remove("GIT_WORK_TREE")
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .map_err(|e| refuse(&format!("git could not run: {e}")))?;
    if !output.status.success() {
        return Err(refuse("git can't read the repository"));
    }
    let text = String::from_utf8_lossy(&output.stdout).into_owned();
    let lines: Vec<&str> = text.lines().collect();
    let [git_dir, common_dir, hooks_dir] = lines[..] else {
        return Err(refuse("git gave an unexpected answer"));
    };
    // Relative answers are relative to `-C <ws>`; absolute ones replace it. A
    // relative `core.hooksPath` is relative to the worktree root, i.e. `<ws>`.
    let ws_real = canonical_string(ws);
    let base = Path::new(&ws_real);
    let layout = GitLayout {
        git_dir: canonical_string(&base.join(git_dir)),
        common_dir: canonical_string(&base.join(common_dir)),
        hooks_dir: canonical_string(&base.join(hooks_dir)),
    };
    if !is_plausible_layout(&ws_real, &layout) {
        return Err(refuse("its `.git` points somewhere git itself wouldn't put it"));
    }
    Ok(Some(layout))
}

/// A workspace's `.git` entry as a Codex writer stage found it. In a linked
/// worktree it is a file holding `gitdir: <common>/worktrees/<name>`; an agent
/// that rewrites it can point git at a dir it planted, with its own config
/// (`core.fsmonitor`, `core.hooksPath`) and hooks, which the next git command
/// run outside the sandbox would execute. The Seatbelt profile denies writing
/// it; Codex's writable roots can't deny a path, so the runner records it
/// before the stage and checks it after ([`restore_git_entry`]).
#[derive(Debug, Clone, PartialEq)]
pub enum GitEntry {
    Missing,
    Dir,
    File(Vec<u8>),
    Symlink(PathBuf),
    Other,
}

impl GitEntry {
    /// `<workspace>/.git`, without following a symlink.
    pub fn read(workspace: &Path) -> GitEntry {
        let path = workspace.join(".git");
        match std::fs::symlink_metadata(&path) {
            Err(_) => GitEntry::Missing,
            Ok(m) if m.file_type().is_symlink() => {
                std::fs::read_link(&path).map(GitEntry::Symlink).unwrap_or(GitEntry::Other)
            }
            Ok(m) if m.is_dir() => GitEntry::Dir,
            Ok(m) if m.is_file() => std::fs::read(&path).map(GitEntry::File).unwrap_or(GitEntry::Other),
            Ok(_) => GitEntry::Other,
        }
    }
}

/// Compare `<workspace>/.git` with `before`, recorded ahead of a Codex writer
/// stage. `None` when it is unchanged, or when there was none (a stage may
/// `git init` a plain dir). When a gitdir pointer file changed, the changed
/// entry is moved aside to `.git.changed-by-stage` and the original written
/// back, before anything runs git there again. Returns the stage's failure
/// message whenever the entry changed, saying whether it was put back.
pub fn restore_git_entry(workspace: &Path, before: &GitEntry) -> Option<String> {
    let now = GitEntry::read(workspace);
    if now == *before || *before == GitEntry::Missing {
        return None;
    }
    let shown = workspace.display();
    let GitEntry::File(original) = before else {
        return Some(format!(
            "This stage changed {shown}/.git, which tells git where the repository lives. \
             Don't run git there until you have put it back."
        ));
    };
    let git = workspace.join(".git");
    let put_back = || -> std::io::Result<Option<PathBuf>> {
        let aside = if now == GitEntry::Missing {
            None
        } else {
            let aside = std::iter::once(".git.changed-by-stage".to_string())
                .chain((2..100).map(|n| format!(".git.changed-by-stage-{n}")))
                .map(|name| workspace.join(name))
                .find(|p| std::fs::symlink_metadata(p).is_err())
                .ok_or_else(|| std::io::Error::other("no free name to move the changed one to"))?;
            std::fs::rename(&git, &aside)?;
            Some(aside)
        };
        // `create_new`, so a symlink planted in the meantime is never followed.
        let mut file = std::fs::OpenOptions::new().write(true).create_new(true).open(&git)?;
        std::io::Write::write_all(&mut file, original)?;
        Ok(aside)
    };
    Some(match put_back() {
        Ok(Some(aside)) => format!(
            "This stage changed the worktree's .git file, which tells git where the repository \
             lives. Octopush put the original back and kept the changed one as {} for you to look at.",
            aside.display()
        ),
        Ok(None) => "This stage removed the worktree's .git file. Octopush put it back.".to_string(),
        Err(e) => format!(
            "This stage changed the worktree's .git file, which tells git where the repository \
             lives, and Octopush couldn't put it back ({e}). Don't run git in {shown} until .git \
             holds its original gitdir line again."
        ),
    })
}

/// Render an SBPL profile that allows everything by default, denies all file
/// writes and hard links, then re-allows writes under `subpaths` (directory
/// subtrees) and to `literals` (individual files), re-allows hard links under
/// `subpaths` only, and finally denies writes to and hard links of
/// `deny_subpaths`, `deny_literals` and `deny_regexes`. In SBPL the last
/// matching rule wins, so the trailing denies beat any allow above them.
/// `(allow default)` keeps reads and network working — confinement is on
/// writes only — except the services that put a system dialog in front of
/// the user ([`render_dialog_denies`], #1349), denied last. Pure.
fn render_profile(rules: &WriteRules) -> String {
    let mut p = String::new();
    p.push_str("(version 1)\n");
    p.push_str("(allow default)\n");
    p.push_str(&render_write_rules(rules));
    p.push_str(&render_dialog_denies());
    p
}

/// The lookup deny of [`DIALOG_SERVICES`] (#1349), which every sandboxed
/// launch's profile ends with: a sandboxed process can't ask the system to
/// show a password, keychain, Touch ID or alert dialog. Pure.
fn render_dialog_denies() -> String {
    let names: Vec<String> = DIALOG_SERVICES.iter().map(|(name, _)| name.to_string()).collect();
    let mut p = String::new();
    render_rule(&mut p, "deny mach-lookup", &[("global-name", names.as_slice())]);
    p
}

/// The write rules of a profile, after its header: every write denied, then
/// `rules`' allows and their trailing denies. The first-build profile
/// renders the same rules under its own header ([`render_first_build`]).
/// Pure.
fn render_write_rules(rules: &WriteRules) -> String {
    fn filters(p: &mut String, kind: &str, values: &[String]) {
        for v in values {
            p.push_str("  (");
            p.push_str(kind);
            p.push(' ');
            p.push_str(&sbpl_string(v));
            p.push_str(")\n");
        }
    }
    let mut p = String::new();
    p.push_str("(deny file-write*)\n");
    // `file-link` isn't part of `file-write*`, and `(allow default)` would
    // otherwise let a stage hard-link a file from outside its roots into one
    // and write through the link. Seatbelt checks the link's source as well as
    // the new name, so allowing it only under the write roots keeps both
    // inside them. Symlinks are plain writes and need no rule of their own.
    p.push_str("(deny file-link)\n");
    // An allow with no filters would match every path, so an empty list
    // renders no allow at all.
    if !rules.subpaths.is_empty() || !rules.literals.is_empty() || !rules.regexes.is_empty() {
        p.push_str("(allow file-write*\n");
        filters(&mut p, "subpath", &rules.subpaths);
        filters(&mut p, "literal", &rules.literals);
        filters(&mut p, "regex", &rules.regexes);
        p.push_str(")\n");
    }
    if !rules.subpaths.is_empty() {
        p.push_str("(allow file-link\n");
        filters(&mut p, "subpath", &rules.subpaths);
        p.push_str(")\n");
    }
    if !rules.deny_subpaths.is_empty() || !rules.deny_literals.is_empty() || !rules.deny_regexes.is_empty() {
        // Hard links of the same paths are denied again on top of the
        // `file-link` allow: without it a stage could hard-link `.git/config`
        // or a hook into the workspace and write through the link.
        for op in ["file-write*", "file-link"] {
            p.push_str("(deny ");
            p.push_str(op);
            p.push('\n');
            filters(&mut p, "subpath", &rules.deny_subpaths);
            filters(&mut p, "literal", &rules.deny_literals);
            filters(&mut p, "regex", &rules.deny_regexes);
            p.push_str(")\n");
        }
    }
    p
}

/// Resolve the effective sandbox write-roots for a mission's execution, unifying
/// the two isolation axes into one confinement decision:
///
/// - **`git_isolation = "readonly"`** (review/probe missions) is *read-only by
///   construction*: the sandbox is forced ON with **no workspace in the write
///   roots** (temp-only writes), so the agent can read the checkout but never
///   modify it — regardless of the mission's own `exec_isolation`.
/// - else **`exec_isolation = "sandbox"`** → confine writes to the workspace.
/// - else → `None` (unconfined; a `none`/unimplemented tier is handled by the
///   caller / `cli_runner`'s fail-closed match).
///
/// `Some(vec![])` means "sandboxed, temp-only"; `Some(vec![ws])` means
/// "sandboxed, workspace-writable"; `None` means "not sandboxed". Pure.
pub fn sandbox_write_roots(
    git_isolation: &str,
    exec_isolation: &str,
    workspace_path: &str,
) -> Option<Vec<String>> {
    if git_isolation == "readonly" {
        Some(Vec::new())
    } else if exec_isolation == "sandbox" {
        Some(vec![workspace_path.to_string()])
    } else {
        None
    }
}

/// A stage's isolation, derived from its mission (see [`stage_isolation`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StageIsolation {
    /// The effective tier: `sandbox` whenever [`sandbox_write_roots`] confines
    /// the stage (a `readonly` mission included), else the mission's choice.
    pub exec_isolation: String,
    /// The mission's own `exec_isolation`, before a `readonly` mission forces
    /// the sandbox on. Gates what only that choice asks for (the Claude read
    /// guard, #702).
    pub exec_choice: String,
    pub allowed_write_roots: Vec<String>,
}

/// Derive a stage's [`StageIsolation`] from its mission's two isolation axes.
/// Pure.
pub fn stage_isolation(git_isolation: &str, exec_choice: &str, workspace_path: &str) -> StageIsolation {
    let (exec_isolation, allowed_write_roots) = match sandbox_write_roots(git_isolation, exec_choice, workspace_path) {
        Some(roots) => ("sandbox".to_string(), roots),
        None => (exec_choice.to_string(), vec![workspace_path.to_string()]),
    };
    StageIsolation { exec_isolation, exec_choice: exec_choice.to_string(), allowed_write_roots }
}

/// Build the seatbelt profile text for a mission's write roots, resolving the
/// system dirs from the environment and each workspace root's git layout. A
/// readonly mission has no mission roots, so it gets no git rules (temp-only).
/// `cache_roots` (the stage's own build cache and temp dir, as realpaths
/// `prepare` checked) are writable too but never treated as workspaces. They go in as given, not
/// re-resolved, and each root dir itself is denied: a `subpath` also matches
/// its root, so without the deny a stage could swap the root for a symlink and
/// widen the next stage's profile to wherever it points. The system write root
/// dirs (`/dev`, `/private/tmp`, `$TMPDIR`, the `~/.claude` state dirs) and
/// their realpaths are denied as paths the same way, and a system root or the
/// `~/.claude.json` state file that fails its check is left out with a
/// warning (see [`assemble_write_roots`]). Claude Code's own config in
/// `~/.claude` (skills, agents, hooks, settings, auto memory…) is denied after
/// every allow (`claude_config_denies`). Errors when a workspace's git
/// layout can't be resolved (fail closed).
pub fn build_seatbelt_profile(mission_write_roots: &[String], cache_roots: &[String]) -> AppResult<String> {
    seatbelt_profile_and_refusals(mission_write_roots, cache_roots, None, None).map(|(profile, _)| profile)
}

/// [`build_seatbelt_profile`], plus why each system root or state file left
/// out of the profile was refused (one line each), for the stage launch line.
/// The missing user-home roots are created only on macOS, the one platform
/// that runs the sandbox, so a test elsewhere never writes the real `$HOME`.
/// `claude_config` is a Claude stage's absolute `CLAUDE_CONFIG_DIR`
/// (`claude_config_dir`), which takes `~/.claude`'s place. `codex` is a Codex
/// stage's own home (`prepare_codex_home`, `codex_home_rules`).
fn seatbelt_profile_and_refusals(
    mission_write_roots: &[String],
    cache_roots: &[String],
    claude_config: Option<&str>,
    codex: Option<&CodexHome>,
) -> AppResult<(String, Vec<String>)> {
    let home = std::env::var("HOME").ok();
    let tmpdir = std::env::var("TMPDIR").ok();
    // Only a Claude stage's state goes in its `CLAUDE_CONFIG_DIR`, but no
    // sandboxed command may change what is in it.
    let named = env_config_dir();
    // Nothing is made under a `$HOME` that isn't an absolute path (#1888).
    if let (true, Some(h)) = (cfg!(target_os = "macos"), home.as_deref().filter(|h| Path::new(h).is_absolute())) {
        ensure_home_roots(h, claude_config);
    }
    let config = ClaudeConfig { granted: claude_config, kept: claude_config.or(named.as_deref()) };
    profile_and_refusals_of(home.as_deref(), tmpdir.as_deref(), config, codex, mission_write_roots, cache_roots)
}

/// The `CLAUDE_CONFIG_DIR` a profile follows.
#[derive(Debug, Clone, Copy)]
struct ClaudeConfig<'a> {
    /// A Claude stage's: its state dirs are granted instead of `~/.claude`'s.
    granted: Option<&'a str>,
    /// The one no stage or command may change ([`claude_links`]).
    kept: Option<&'a str>,
}

/// [`profile_and_refusals_of`] for a Claude stage's `CLAUDE_CONFIG_DIR`.
#[cfg(test)]
fn profile_and_refusals_for(
    home: Option<&str>,
    tmpdir: Option<&str>,
    claude_config: Option<&str>,
    codex: Option<&CodexHome>,
    mission_write_roots: &[String],
    cache_roots: &[String],
) -> AppResult<(String, Vec<String>)> {
    let config = ClaudeConfig { granted: claude_config, kept: claude_config };
    profile_and_refusals_of(home, tmpdir, config, codex, mission_write_roots, cache_roots)
}

/// [`seatbelt_profile_and_refusals`] for the given `$HOME`, `$TMPDIR`,
/// `CLAUDE_CONFIG_DIR` and Codex home, without creating anything. With the
/// refusals goes the note on the Claude Code config the workspace holds, and
/// a workspace that is all config is an error ([`claude_links`]). Reads the
/// filesystem (realpaths, git layouts).
fn profile_and_refusals_of(
    home: Option<&str>,
    tmpdir: Option<&str>,
    config: ClaudeConfig,
    codex: Option<&CodexHome>,
    mission_write_roots: &[String],
    cache_roots: &[String],
) -> AppResult<(String, Vec<String>)> {
    let claude_config = config.granted;
    let roots = assemble_write_roots(mission_write_roots, home, tmpdir, claude_config, current_uid(), &private_bases());
    for why in &roots.refused {
        tracing::warn!(reason = %why, "sandbox: a system write root was left out of the profile");
    }
    let mut refused = roots.refused;
    let mut subpaths = roots.subpaths;
    subpaths.extend(cache_roots.iter().cloned());
    let mut deny_literals = roots.system_roots;
    deny_literals.extend(cache_roots.iter().cloned());
    let mut rules = WriteRules {
        subpaths,
        literals: roots.files,
        regexes: roots.regexes,
        deny_literals,
        deny_regexes: roots.deny_regexes,
        ..WriteRules::default()
    };
    if let Some(h) = home.filter(|h| Path::new(h).is_absolute()) {
        let projects = canonical_string(&Path::new(&claude_dir(h, claude_config)).join("projects"));
        rules.extend(claude_config_denies(&claude_deny_bases(h, claude_config), &[projects]));
        let links = claude_links(&claude_shown_dirs(h, config.kept), &rules.subpaths, mission_write_roots).map_err(AppError::Other)?;
        rules.extend(links.denies);
        refused.extend(links.note);
    }
    if let Some(c) = codex {
        rules.extend(codex_home_rules(&c.dir, &c.user_home));
    }
    let write_roots = rules.subpaths.clone();
    for root in mission_write_roots {
        if let Some(layout) = resolve_git_layout(root)? {
            rules.extend(git_write_rules(&canonical_string(Path::new(root)), &layout, &write_roots));
        }
    }
    rules.dedup();
    Ok((render_profile(&rules), refused))
}

/// The launch-line note for the system roots left out of a stage's profile
/// (`Prepared::left_out`), so a dropped root never breaks a stage quietly:
/// `left out of the sandbox: <why>; <why>`. `None` when nothing was. Pure.
pub fn left_out_label(left_out: &[String]) -> Option<String> {
    (!left_out.is_empty()).then(|| format!("left out of the sandbox: {}", left_out.join("; ")))
}

/// What the sandbox of a command run in-process (Talk's, an API stage's)
/// leaves out that the command may count on, and what to do about it
/// (#1900): `$TMPDIR`, `/private/tmp` and, for a `HOME` that names no dir,
/// everything there. By those names only: a model reads this, so it never
/// says where one is or leads. `None` when nothing is, and off macOS, where
/// no sandbox runs. Reads the environment and the filesystem.
pub fn commands_left_out() -> Option<String> {
    let env = |name: &str| std::env::var(name).ok();
    cfg!(target_os = "macos").then(|| places_left_out(env("HOME").as_deref(), env("TMPDIR").as_deref())).flatten()
}

/// [`commands_left_out`] for the given `$HOME` and `$TMPDIR`.
fn places_left_out(home: Option<&str>, tmpdir: Option<&str>) -> Option<String> {
    let roots = assemble_write_roots(&[], home, tmpdir, None, current_uid(), &private_bases());
    let missing = |root: &str| !roots.subpaths.iter().any(|s| s == root);
    let places = [
        (tmpdir.is_some_and(missing), "$TMPDIR", RootKind::Tmp.fix()),
        (missing("/private/tmp"), "/private/tmp", RootKind::Fixed.fix()),
        (home.is_some_and(|h| !Path::new(h).is_absolute()), "HOME", "set it to an absolute path"),
    ];
    let out: Vec<String> = places.iter().filter(|(out, ..)| *out).map(|(_, name, fix)| format!("{name} ({fix})")).collect();
    (!out.is_empty()).then(|| out.join("; "))
}

/// What the person is told about Claude Code config in the workspace `roots`,
/// for a command or an API stage, which have no launch line ([`claude_links`]):
/// `Err` when it is all of it, so nothing sandboxed can work there. `Ok(None)`
/// off macOS, where no sandbox runs. Reads the environment and the filesystem.
pub fn claude_links_note(roots: &[String]) -> Result<Option<String>, String> {
    workspace_links(roots).map(|links| links.note)
}

/// [`claude_links`] for the workspace `roots` and the config dirs of the
/// environment; none off macOS.
fn workspace_links(roots: &[String]) -> Result<ClaudeLinks, String> {
    let home = std::env::var("HOME").ok().filter(|h| cfg!(target_os = "macos") && Path::new(h).is_absolute());
    let Some(home) = home else { return Ok(ClaudeLinks::default()) };
    let named = env_config_dir();
    let write_roots: Vec<String> = roots.iter().map(|r| canonical_string(Path::new(r))).collect();
    claude_links(&claude_shown_dirs(&home, named.as_deref()), &write_roots, roots)
}

/// `out`, what a command sandboxed to `roots` printed in-process, with a note
/// on what its sandbox leaves out ([`commands_left_out`], #1900) and one on
/// the config its workspace holds ([`claude_links_note`]) when it failed
/// because something wasn't permitted, as the read-only note does; and, when
/// it failed or not, the one on config it left as it was ([`kept_note`]).
pub fn note_left_out(out: String, ok: bool, roots: &[String]) -> String {
    let left_out = || commands_left_out().map(|places| format!("Left out of this command's sandbox: {places}"));
    with_command_notes(out, ok, left_out, || workspace_links(roots).unwrap_or_default())
}

/// [`note_left_out`] for what the sandbox leaves out and the config the
/// workspace holds.
fn with_command_notes(out: String, ok: bool, left_out: impl FnOnce() -> Option<String>, links: impl Fn() -> ClaudeLinks) -> String {
    let kept = kept_note(&out, ok, || links().closed);
    let mut out = with_notes(out, ok, || left_out().into_iter().chain(links().note).collect());
    if let Some(kept) = kept {
        push_note(&mut out, &kept);
    }
    out
}

/// [`note_left_out`] for a file tool's write, which needs the workspace only.
pub fn note_claude_links(out: String, ok: bool, roots: &[String]) -> String {
    with_notes(out, ok, || claude_links_note(roots).ok().flatten().into_iter().collect())
}

fn with_notes(mut out: String, ok: bool, notes: impl FnOnce() -> Vec<String>) -> String {
    if ok || !out.to_ascii_lowercase().contains("not permitted") {
        return out;
    }
    for note in notes() {
        push_note(&mut out, &note);
    }
    out
}

fn push_note(out: &mut String, note: &str) {
    if !out.ends_with('\n') {
        out.push('\n');
    }
    out.push_str(&format!("({note}.)"));
}

/// The note on config a sandboxed command that printed `out` couldn't change,
/// when it worked without it, or when Git shows that config as changed: Git
/// moves to another branch, say, and leaves there the file it can't replace,
/// or stages the other branch's and leaves this one on the disk. Only for a
/// line that both says so and names one of the `closed` entries, so a warning
/// about anything else adds nothing. Reads the workspace's Git status, for
/// such a line only.
fn kept_note(out: &str, ok: bool, closed: impl FnOnce() -> Vec<ClosedConfig>) -> Option<String> {
    let refused = |line: &&str| {
        let line = line.to_ascii_lowercase();
        line.contains("not permitted") || line.contains("unable to unlink")
    };
    let lines: Vec<&str> = out.lines().filter(refused).collect();
    if lines.is_empty() {
        return None;
    }
    let mut kept = closed();
    // By its last name first, which is quick: there can be thousands.
    let said = crate::name_fold::fold(&lines.join("\n"));
    let said = |p: &Path| p.file_name().is_some_and(|n| said.contains(&crate::name_fold::fold(&n.to_string_lossy())));
    kept.retain(|c| (said(&c.rel) || said(&c.given)) && c.named().is_some_and(|re| lines.iter().any(|l| re.is_match(l))));
    // What Git shows as changed, staged or not; a folder it doesn't track
    // comes as one.
    let mut shows: std::collections::HashMap<PathBuf, Vec<PathBuf>> = Default::default();
    let (changed, same): (Vec<ClosedConfig>, Vec<ClosedConfig>) = kept.into_iter().partition(|c| {
        let files = shows.entry(c.mission.clone()).or_insert_with(|| {
            let files = crate::git_ops::status_files(&c.mission).map(|s| s.changed_files).unwrap_or_default();
            files.into_iter().map(|f| PathBuf::from(f.path)).collect()
        });
        files.iter().any(|f| within_folded(f, &c.rel) || within_folded(&c.rel, f))
    });
    let (kept, git) = match changed.is_empty() {
        // One that failed has said it can't edit it.
        true if !ok => return None,
        true => (same, ""),
        false => (changed, ". Git shows it as changed, so check it before you commit"),
    };
    let mut names: Vec<String> = kept.into_iter().map(|c| c.shown).collect();
    names.sort();
    // One in another that is named too, such as a hook, says nothing more.
    names.dedup_by(|b, a| Path::new(b).starts_with(a));
    let this = if ok { "The command went on, but this" } else { "This" };
    (!names.is_empty()).then(|| format!("{this} Claude Code config, closed to the sandbox, stayed as it was: {}{git}", first_few(&names)))
}

/// Wrap a program + args as a `sandbox-exec -p <profile> <program> <args…>` argv.
/// The profile text travels inline, so no profile file exists that a stage
/// already running (with its temp dir writable) could overwrite before this
/// one starts. Pure — returns the new program and full arg vector.
fn sandbox_argv(program: &OsStr, args: &[String], profile: &str) -> (OsString, Vec<OsString>) {
    let mut wrapped: Vec<OsString> = Vec::with_capacity(args.len() + 3);
    wrapped.push(OsString::from("-p"));
    wrapped.push(OsString::from(profile));
    wrapped.push(program.to_os_string());
    for a in args {
        wrapped.push(OsString::from(a));
    }
    (OsString::from(SANDBOX_EXEC), wrapped)
}

/// The wrapped command ready to spawn, plus the env that points its build
/// caches at the stage's own cache root (empty when none was asked for) and,
/// for a stage that asked for one, `TMPDIR` at its own temp dir.
pub struct Prepared {
    pub program: OsString,
    pub args: Vec<OsString>,
    pub env: Vec<(String, String)>,
    /// Why each system root or state file was left out of the profile (see
    /// [`left_out_label`]).
    pub left_out: Vec<String>,
    /// The profile in `args`, for [`check_starts`] and [`never_ran`].
    pub profile: String,
}

/// The start of what is said of a stage, a command or a write whose sandbox
/// didn't start: the reason follows.
pub const NOT_STARTED: &str = "The sandbox couldn't start, so nothing ran";

/// The start of the error of a CLI stage whose sandbox couldn't be set up.
pub const SETUP_FAILED: &str = "Sandbox setup failed";

/// What is said when a sandbox didn't start, and why. Pure.
pub fn not_started(why: &str) -> String {
    format!("{NOT_STARTED}: {why}")
}

/// True when a stage error is that its sandbox didn't start: the drive must
/// not escalate it, since a stronger model gets the same sandbox. Pure.
pub fn is_not_started(error: &str) -> bool {
    error.starts_with(NOT_STARTED) || error.starts_with(SETUP_FAILED)
}

/// The first line of its own `sandbox-exec` has in `said`, what a command
/// printed (its stderr tagged, or not), without its name. Pure.
fn sandbox_exec_line(said: &str) -> Option<&str> {
    said.lines().find_map(|l| l.strip_prefix("[stderr] ").unwrap_or(l).strip_prefix("sandbox-exec: ")).map(str::trim_end)
}

/// Start `profile` with nothing in it through `driver`: `Err` is what it said,
/// or how it ended, when it doesn't start.
fn start_empty(driver: &str, profile: &str) -> Result<(), String> {
    let out = std::process::Command::new(driver)
        .args(["-p", profile, "/usr/bin/true"])
        .stdin(std::process::Stdio::null())
        .output()
        .map_err(|e| e.to_string())?;
    let said = String::from_utf8_lossy(&out.stderr);
    match out.status.success() {
        true => Ok(()),
        false => Err(sandbox_exec_line(&said).map_or_else(|| format!("sandbox-exec ended with {}", out.status), str::to_string)),
    }
}

/// `Err` when macOS doesn't start `profile`, with what to say ([`not_started`]):
/// asked before a stage begins, so nothing is spent on one that can't work.
pub fn check_starts(profile: &str) -> Result<(), String> {
    start_empty(SANDBOX_EXEC, profile).map_err(|why| not_started(&short(&why)))
}

/// [`check_starts`] for the commands of an API stage that writes `roots`, on the
/// workspace `scope`. `Ok` off macOS, where each command says that no sandbox
/// runs.
pub fn check_commands_start(roots: &[String], scope: &str) -> Result<(), String> {
    if !cfg!(target_os = "macos") {
        return Ok(());
    }
    let prepared = prepare(roots, Some(scope), OsStr::new("/usr/bin/true"), &[]).map_err(|e| not_started(&e.to_string()))?;
    check_starts(&prepared.profile)
}

/// What to say of a command that failed under `profile`, having printed `said`,
/// when it was never started ([`not_started`]). A line of `sandbox-exec`'s own
/// is only a hint, since any program can print one: the profile is started
/// again with nothing in it, and only the same line from that one counts.
pub fn never_ran(profile: &str, said: &str) -> Option<String> {
    never_ran_through(SANDBOX_EXEC, profile, said)
}

fn never_ran_through(driver: &str, profile: &str, said: &str) -> Option<String> {
    let line = sandbox_exec_line(said)?;
    let again = start_empty(driver, profile).err()?;
    (again == line).then(|| not_started(&short(line)))
}

/// `sandbox-exec`'s line as it is quoted. Pure.
fn short(line: &str) -> String {
    let some: String = line.chars().take(200).collect();
    format!("macOS says \u{201c}{some}\u{201d}")
}

/// Make `dir` owner-only (0700), refusing unless it is a real directory (not a
/// symlink) owned by this user. The checks and the chmod go through one
/// `O_NOFOLLOW` handle, so a link swapped in at any point fails the open and
/// the app never chmods wherever a link points.
#[cfg(unix)]
fn own_dir_0700(dir: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    open_own_dir(dir)?.set_permissions(std::fs::Permissions::from_mode(0o700))
}

#[cfg(not(unix))]
fn own_dir_0700(dir: &Path) -> std::io::Result<()> {
    check_own_dir(dir)
}

/// Open `dir` through an `O_NOFOLLOW` handle, refusing unless it is a real
/// directory (not a symlink) owned by this user.
#[cfg(unix)]
fn open_own_dir(dir: &Path) -> std::io::Result<std::fs::File> {
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    let refuse = |why: String| std::io::Error::other(format!("{} must be a directory you own ({why})", dir.display()));
    let handle = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_DIRECTORY)
        .open(dir)
        .map_err(|e| refuse(e.to_string()))?;
    let meta = handle.metadata()?;
    // SAFETY: `getuid` has no preconditions and can't fail.
    let uid = unsafe { libc::getuid() };
    if !meta.is_dir() || meta.uid() != uid {
        return Err(refuse(format!("owner uid {}", meta.uid())));
    }
    Ok(handle)
}

/// `own_dir_0700`'s checks without the chmod.
#[cfg(unix)]
fn check_own_dir(dir: &Path) -> std::io::Result<()> {
    open_own_dir(dir).map(drop)
}

#[cfg(not(unix))]
fn check_own_dir(dir: &Path) -> std::io::Result<()> {
    let meta = std::fs::symlink_metadata(dir)?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(std::io::Error::other(format!("{} must be a real directory", dir.display())));
    }
    Ok(())
}

/// `create_dir`, not `create_dir_all`: it never follows a link in `dir`'s
/// place; an existing entry is left for `own_dir_0700` to check.
fn create_dir_once(dir: &Path) -> std::io::Result<()> {
    match std::fs::create_dir(dir) {
        Err(e) if e.kind() != std::io::ErrorKind::AlreadyExists => Err(e),
        _ => Ok(()),
    }
}

/// [`create_dir_once`], but a dir it creates starts out owner-only (0700), so
/// there is no moment it is open to others.
#[cfg(unix)]
fn create_dir_0700(dir: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    match std::fs::DirBuilder::new().mode(0o700).create(dir) {
        Err(e) if e.kind() != std::io::ErrorKind::AlreadyExists => Err(e),
        _ => Ok(()),
    }
}

#[cfg(not(unix))]
fn create_dir_0700(dir: &Path) -> std::io::Result<()> {
    create_dir_once(dir)
}

/// Mark `dir` as just used (its mtime), so `prune_build_caches` keeps it.
/// Best-effort, and never through a link.
#[cfg(unix)]
fn touch_dir(dir: &Path) {
    use std::os::unix::fs::OpenOptionsExt;
    if let Ok(handle) = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_DIRECTORY)
        .open(dir)
    {
        let _ = handle.set_modified(std::time::SystemTime::now());
    }
}

#[cfg(not(unix))]
fn touch_dir(_dir: &Path) {}

/// Create the cache root `root` (`<base>/<workspace>/<key>`) and return it as
/// `<realpath of base>/<workspace>/<key>`. Fails closed when the base, the
/// workspace dir or the root is a symlink, not a directory, or not owned by
/// this user: a stage can write inside its root, and a root it replaced with
/// a link must never get chmodded or put in the next profile. All three end
/// up 0700; the workspace dir and the root are marked as just used.
fn ensure_cache_root(root: &Path) -> std::io::Result<PathBuf> {
    let not_a_root = || std::io::Error::other(format!("{} is not a cache root", root.display()));
    let ws_dir = root.parent().ok_or_else(not_a_root)?;
    let (Some(base), Some(ws), Some(key)) = (ws_dir.parent(), ws_dir.file_name(), root.file_name()) else {
        return Err(not_a_root());
    };
    std::fs::create_dir_all(base)?;
    own_dir_0700(base)?;
    let ws_dir = std::fs::canonicalize(base)?.join(ws);
    create_dir_once(&ws_dir)?;
    own_dir_0700(&ws_dir)?;
    let root = ws_dir.join(key);
    create_dir_once(&root)?;
    own_dir_0700(&root)?;
    touch_dir(&ws_dir);
    touch_dir(&root);
    Ok(root)
}

/// Create the temp dir `dir` (`<tmp base>/<key>`, `stage_tmp_dir`) and return
/// it as `<realpath of tmp base>/<key>`. Same checks as `ensure_cache_root`:
/// fails closed when the base or the dir is a symlink, not a directory, or
/// not owned by this user; both end up 0700 and the dir is marked as just
/// used.
fn ensure_stage_tmp(dir: &Path) -> std::io::Result<PathBuf> {
    let not_a_tmp = || std::io::Error::other(format!("{} is not a stage temp dir", dir.display()));
    let (Some(base), Some(key)) = (dir.parent(), dir.file_name()) else {
        return Err(not_a_tmp());
    };
    std::fs::create_dir_all(base)?;
    own_dir_0700(base)?;
    let dir = std::fs::canonicalize(base)?.join(key);
    create_dir_once(&dir)?;
    own_dir_0700(&dir)?;
    touch_dir(&dir);
    Ok(dir)
}

/// The dirs a sandboxed launch writes besides its write roots: the build-cache
/// root (with a `cache_scope`) and, when asked for, the stage's own temp dir.
/// Both are realpaths the `ensure_*` checks passed.
#[derive(Debug, Default)]
struct StageDirs {
    cache_root: Option<String>,
    tmp: Option<String>,
}

impl StageDirs {
    /// Create the dirs for `write_roots` and `tenant` on the workspace
    /// `cache_scope` (the paths `stage_dir_paths` gives); the temp dir only
    /// with `private_tmp` (and a cache root to key it by).
    /// Errors, so the launch fails closed, when one can't be made or isn't a
    /// real directory of the user's.
    fn make(
        write_roots: &[String],
        cache_scope: Option<&str>,
        tenant: CacheTenant,
        private_tmp: bool,
    ) -> AppResult<StageDirs> {
        StageDirs::make_in(build_cache_base(), stage_tmp_base(), write_roots, cache_scope, tenant, private_tmp)
    }

    /// [`StageDirs::make`] under the build-cache base `base` and the stage
    /// temp base `tmp_base`.
    fn make_in(
        base: Option<PathBuf>,
        tmp_base: Option<PathBuf>,
        write_roots: &[String],
        cache_scope: Option<&str>,
        tenant: CacheTenant,
        private_tmp: bool,
    ) -> AppResult<StageDirs> {
        let Some(scope) = cache_scope else { return Ok(StageDirs::default()) };
        let base = base.ok_or_else(|| AppError::Other("the sandbox found no cache directory for builds".into()))?;
        let no_tmp = || AppError::Other("the sandbox found no directory for the stage's temp files".into());
        let tmp_base = match private_tmp {
            true => tmp_base.ok_or_else(no_tmp)?,
            false => PathBuf::new(),
        };
        let (root, tmp) = stage_dir_paths(&base, &tmp_base, scope, write_roots, tenant, private_tmp);
        let root = ensure_cache_root(&root)
            .map_err(|e| AppError::Other(format!("could not set up the sandbox build cache: {e}")))?;
        let tmp = match (private_tmp, tmp) {
            (false, _) => None,
            (true, None) => return Err(no_tmp()),
            (true, Some(dir)) => {
                let dir = ensure_stage_tmp(&dir)
                    .map_err(|e| AppError::Other(format!("could not set up the stage's temp dir: {e}")))?;
                Some(dir.to_string_lossy().into_owned())
            }
        };
        Ok(StageDirs { cache_root: Some(root.to_string_lossy().into_owned()), tmp })
    }

    /// The dirs themselves, cache root first: writable in the profile, and the
    /// ones a read-confined stage names with `--add-dir`.
    fn dirs(&self) -> Vec<String> {
        self.cache_root.iter().chain(self.tmp.iter()).cloned().collect()
    }

    /// The env pointing the launch at them: `sandbox_cache_env` for the cache
    /// root, plus `TMPDIR` for the temp dir. Pure.
    fn env(&self) -> Vec<(String, String)> {
        let mut env = self.cache_root.as_deref().map(sandbox_cache_env).unwrap_or_default();
        if let Some(t) = &self.tmp {
            env.push(("TMPDIR".into(), t.clone()));
        }
        env
    }
}

/// Prepare an in-process sandboxed launch (`chat_engine`'s `run_command`
/// and `write_file`, wrapping `bash`): verify the platform + driver, build a
/// fresh seatbelt profile, and return the wrapped argv. With `cache_scope`
/// (the workspace), the build-cache root for that workspace, these write
/// roots and [`CacheTenant::InProcess`] is created, made writable in the
/// profile, and returned as `env`; it is never a CLI stage's root. Errors (no
/// silent fallback) if sandboxing is unavailable or the cache root can't be
/// made or isn't a real directory of the user's.
pub fn prepare(
    write_roots: &[String],
    cache_scope: Option<&str>,
    program: &OsStr,
    args: &[String],
) -> AppResult<Prepared> {
    prepare_with(write_roots, cache_scope, CacheTenant::InProcess, program, args, false, None, None, |_| Vec::new())
}

/// [`prepare`] for a CLI stage, whose dirs are keyed by `tenant`
/// ([`CacheTenant::Cli`]). With `private_tmp` (and a
/// `cache_scope`), the stage also gets its own temp dir (`stage_tmp_dir`,
/// 0700, writable in the profile) and `TMPDIR` pointing at it, instead of the
/// user-wide `$TMPDIR` every app and stage shares. `extra_args` gets the
/// stage's own dirs (cache root, then temp dir; empty without a
/// `cache_scope`) and its result is appended to the wrapped program's argv:
/// a read-confined Claude stage names them with `--add-dir`, so it can read
/// the caches its builds write and its own temp files. `claude_config` is a
/// Claude stage's absolute `CLAUDE_CONFIG_DIR` (`claude_config_dir`): the
/// profile then grants that dir's state, not `~/.claude`'s (`None` keeps
/// `~/.claude`). `codex` is a Codex stage's own home (`prepare_codex_home`):
/// the profile grants it and denies its root and copies
/// (`codex_home_rules`), and its env is added to the returned env.
#[allow(clippy::too_many_arguments)]
pub fn prepare_with(
    write_roots: &[String],
    cache_scope: Option<&str>,
    tenant: CacheTenant,
    program: &OsStr,
    args: &[String],
    private_tmp: bool,
    claude_config: Option<&str>,
    codex: Option<&CodexHome>,
    extra_args: impl FnOnce(&[String]) -> Vec<String>,
) -> AppResult<Prepared> {
    check_driver()?;
    let stage_dirs = StageDirs::make(write_roots, cache_scope, tenant, private_tmp)?;
    let own_dirs = stage_dirs.dirs();
    let (profile, left_out) = seatbelt_profile_and_refusals(write_roots, &own_dirs, claude_config, codex)?;
    let mut args = args.to_vec();
    args.extend(extra_args(&own_dirs));
    let (prog, wrapped) = sandbox_argv(program, &args, &profile);
    let mut env = stage_dirs.env();
    env.extend(codex.map(|c| c.env.clone()).unwrap_or_default());
    Ok(Prepared { program: prog, args: wrapped, env, left_out, profile })
}

/// Refuse a sandboxed launch where the sandbox can't run: off macOS, or
/// without the system driver. There is no silent fallback.
fn check_driver() -> AppResult<()> {
    if !cfg!(target_os = "macos") {
        return Err(AppError::Other(
            "sandboxed execution is only available on macOS".into(),
        ));
    }
    if !Path::new(SANDBOX_EXEC).exists() {
        return Err(AppError::Other(format!(
            "the sandbox driver ({SANDBOX_EXEC}) was not found"
        )));
    }
    Ok(())
}

// ─── The first-build boundary (#1318) ─────────────────────────────

/// What a sandboxed launch's profile confines.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub enum Confinement {
    /// Writes only, as in every sandboxed mission ([`render_profile`]):
    /// `(allow default)`, so reads, the network and system services stay
    /// open.
    #[default]
    Writes,
    /// The first-build boundary (#1318, `boundary::Boundary`): `(deny
    /// default)`, then only what a crew's toolchain needs
    /// ([`render_first_build`]).
    FirstBuild(FirstBuildReads),
}

/// What a first-build profile is built around, besides the project and the
/// stage's own dirs.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct FirstBuildReads {
    /// The user's home folder (`$HOME`): only its toolchain folders
    /// ([`TOOLCHAIN_DIRS`]) are read.
    pub home: String,
    /// Folders outside the project that its processes must still read and
    /// run from, as absolute paths: the process barrier's
    /// (`ship_barrier::Barrier::folders`).
    pub dirs: Vec<String>,
    /// Single files likewise: the barrier's helper, which every shim runs.
    pub files: Vec<String>,
}

/// The system folders a first-build stage reads, runs and loads code from
/// (#1318), and why. Nothing else outside home is open to it.
pub const SYSTEM_READ_DIRS: &[(&str, &str)] = &[
    ("/System", "the operating system"),
    ("/usr", "system programs, libraries and data, and /usr/local"),
    ("/bin", "the shells and basic programs"),
    ("/sbin", "system programs such as ping"),
    ("/private/etc", "system settings: shells, hosts, the time zone link"),
    ("/private/var/db/timezone", "time zone data"),
    ("/private/var/select", "which shell /bin/sh starts"),
    ("/Library/Developer/CommandLineTools", "Apple's command-line developer tools"),
    ("/Library/Apple/usr/libexec/oah", "Rosetta, for Intel programs"),
    ("/Library/Java/JavaVirtualMachines", "JDKs"),
    ("/Library/Frameworks/Python.framework", "Python from python.org"),
    ("/opt/homebrew", "Homebrew on Apple silicon"),
];

/// Single system paths a first-build stage reads: the root folder itself
/// (the shells list it as they start, and are killed when they can't) and
/// the link that says which developer tools `/usr/bin/git` and the other
/// tool shims run.
const SYSTEM_READ_FILES: &[&str] = &["/", "/private/var/db/xcode_select_link"];

/// Xcode's app bundles, whatever their version suffix, as SBPL regexes.
const SYSTEM_READ_REGEXES: &[&str] = &["^/Applications/Xcode[^/]*\\.app(/|$)"];

/// The links at the root of the disk, read for their metadata only, so
/// `/etc`, `/tmp` and `/var` paths resolve.
const ROOT_LINKS: &[&str] = &["/", "/Applications", "/etc", "/tmp", "/var"];

/// Folders inside [`SYSTEM_READ_DIRS`] that hold settings and data rather
/// than toolchains, closed again after the allows (#1318).
pub const TOOLCHAIN_DATA_DIRS: &[(&str, &str)] = &[
    ("/opt/homebrew/etc", "the settings of Homebrew's services"),
    ("/opt/homebrew/var", "the data of Homebrew's services: databases, logs"),
    ("/usr/local/etc", "the settings of services installed in /usr/local"),
    ("/usr/local/var", "the data of services installed in /usr/local"),
];

/// What a toolchain reads at start inside [`TOOLCHAIN_DATA_DIRS`], read
/// again: its TLS settings and certificates.
const TOOLCHAIN_DATA_READ_AGAIN: &[&str] = &[
    "/opt/homebrew/etc/openssl@3",
    "/opt/homebrew/etc/ca-certificates",
    "/usr/local/etc/openssl@3",
    "/usr/local/etc/openssl@1.1",
    "/usr/local/etc/ca-certificates",
];

/// The folders under home a first-build stage may read (#1318), besides the
/// project and its own dirs: where version managers and installers keep
/// language toolchains and the programs on PATH that start them. A layout
/// that isn't listed is refused by the kernel, and the refusal is legible;
/// the fix is a row here and its test.
///
/// Each entry was checked for the credentials its tool keeps inside it.
/// The credentials locations (`secret_places::HOME_SECRETS`) are closed
/// again after these allows, and so is any file inside them named like one
/// a package tool keeps credentials in (`secret_places::CREDENTIAL_FILE_NAMES`:
/// the global `etc/npmrc` of a Node.js version that nvm, Volta, fnm,
/// nodenv, asdf or mise installed, a Python version's `pip.conf`, a Ruby
/// version's `etc/gemrc`, a Maven install's `conf/settings.xml`). Narrowed:
/// uv to its Pythons and tools (its `credentials/` holds `uv auth login`
/// tokens in plain text), Bun to its programs and global packages (not its
/// install cache), Deno to its programs. Not granted at all, because they
/// hold settings with credentials beside what a build needs: `~/.gradle`,
/// `~/.m2`, `~/.gem`, `~/.config` (pip, Poetry, pnpm, Yarn, Go, gh),
/// `~/.cargo` beyond `bin`, `~/go` and `~/.sdkman` beyond `candidates`; the
/// stage gets fresh build caches of its own instead (`sandbox_cache_env`).
/// `~/.local/bin` is kept whole: it holds the programs uv and pipx install
/// (and uv itself), and no tool keeps credentials in it.
pub const TOOLCHAIN_DIRS: &[(&str, &str)] = &[
    (".nvm", "Node.js versions (nvm)"),
    (".volta", "Node.js versions (Volta)"),
    (".fnm", "Node.js versions (fnm)"),
    ("Library/Application Support/fnm", "Node.js versions (fnm)"),
    (".local/state/fnm_multishells", "fnm's per-shell links on PATH"),
    (".nodenv", "Node.js versions (nodenv)"),
    (".bun/bin", "Bun and the programs it installs"),
    (".bun/install/global", "Bun's global packages"),
    (".deno/bin", "Deno and the programs it installs"),
    ("Library/pnpm", "pnpm and the programs it installs"),
    (".pyenv", "Python versions (pyenv)"),
    (".local/share/uv/python", "Python versions (uv)"),
    (".local/share/uv/tools", "tools uv installs"),
    (".local/bin", "programs installed for this user (uv, pipx)"),
    (".local/pipx", "pipx environments"),
    (".rbenv", "Ruby versions (rbenv)"),
    (".rustup", "Rust toolchains (rustup)"),
    (".cargo/bin", "the Rust programs on PATH"),
    (".asdf", "language versions (asdf)"),
    (".local/share/mise", "language versions (mise)"),
    (".sdkman/candidates", "JDKs and JVM tools (SDKMAN)"),
    ("Library/Java/JavaVirtualMachines", "JDKs installed for this user"),
];

/// The variables that tell a version manager where it lives, and the
/// folder under home each one names. A first-build stage's `HOME` is a
/// folder of its own, so each that exists is set to the real one.
const TOOLCHAIN_HOMES: &[(&str, &str)] = &[
    ("RUSTUP_HOME", ".rustup"),
    ("NVM_DIR", ".nvm"),
    ("VOLTA_HOME", ".volta"),
    ("FNM_DIR", ".fnm"),
    ("NODENV_ROOT", ".nodenv"),
    ("BUN_INSTALL", ".bun"),
    ("PYENV_ROOT", ".pyenv"),
    ("RBENV_ROOT", ".rbenv"),
    ("ASDF_DATA_DIR", ".asdf"),
    ("MISE_DATA_DIR", ".local/share/mise"),
];

/// Octopush's own data under home: its settings and API keys, its database
/// and the process barriers, plus the folder names from before the rename.
/// Denied to a first-build stage after every allow. The barrier folders of
/// the stage's own workspace are read again after that
/// ([`FirstBuildReads::dirs`]), and so is a project kept there
/// (`secret_places::HOME_OPEN`, #1830): one inside `~/.octopush/projects`,
/// the Sketchbook, or a worktree of its missions (#1948).
pub const OCTOPUSH_DATA_DIRS: &[&str] = &[
    ".octopush",
    "Library/Application Support/octopush",
    ".octopus-sh",
    "Library/Application Support/octopus-sh",
];

/// The only system services a first-build stage may look up (#1318): what
/// the shells, git, node and npm need to start and run.
pub const FIRST_BUILD_SERVICES: &[(&str, &str)] = &[
    ("com.apple.system.opendirectoryd.libinfo", "user and group lookups"),
    ("com.apple.system.opendirectoryd.membership", "group membership checks"),
    ("com.apple.system.notification_center", "the system notifications the C library follows"),
    ("com.apple.logd", "the system log"),
    ("com.apple.system.logger", "the older system log"),
];

/// System services that would read a credential or reach the network for a
/// process, named and denied after the allows so a later allow can't open
/// them by accident.
pub const FIRST_BUILD_DENIED_SERVICES: &[(&str, &str)] = &[
    ("com.apple.SecurityServer", "read keychain items"),
    ("com.apple.securityd", "read keychain items"),
    ("com.apple.trustd", "check certificates online"),
    ("com.apple.trustd.agent", "check certificates online"),
    ("com.apple.dnssd.service", "look up host names"),
    ("com.apple.nsurlsessiond", "download for the process"),
    ("com.apple.coreservices.launchservicesd", "open links and apps"),
    ("com.apple.coreservices.appleevents", "script other apps"),
    ("com.apple.pasteboard.1", "read the clipboard"),
    ("com.apple.cfprefsd.daemon", "read or change any app's settings"),
    ("com.apple.cfprefsd.agent", "read or change any app's settings"),
    // #1349: a privacy consent prompt and any window. Only here: a crew in
    // an ordinary sandboxed mission may open the app it built, and its
    // project may sit in a folder macOS guards with consent.
    ("com.apple.tccd", "ask for privacy consent"),
    ("com.apple.tccd.system", "ask for privacy consent"),
    ("com.apple.windowserver.active", "open a window"),
];

/// System services that put a dialog in front of the user on a process's
/// behalf (#1349), denied last in every sandboxed launch's profile: the
/// write-only one ([`render_dialog_denies`]) and the first-build one, with
/// [`FIRST_BUILD_DENIED_SERVICES`]. The one the issue saw: when `HOME` has
/// no default keychain (a first-build stage's own home, or a tool that sets
/// `HOME` itself), a program that adds a keychain item (Chrome storing its
/// "Chrome Safe Storage" key) makes the Security framework ask the
/// authorization service for `system.keychain.create.loginkc`, whose
/// mechanisms (`loginKC:queryCreate`) show SecurityAgent's "Keychain Not
/// Found" panel; its **Reset To Defaults** acts on the user's keychain. With
/// these out of reach that request fails at once, for every program at
/// every path. Reading a keychain item (how a CLI reads its own sign-in)
/// goes through the keychain service instead, which the write-only profile
/// keeps open. `boundary::Probe::ShowDialog` proves a first build's before
/// each run.
pub const DIALOG_SERVICES: &[(&str, &str)] = &[
    ("com.apple.authd", "show a password or keychain dialog"),
    ("com.apple.security.agent", "show a password or keychain dialog"),
    ("com.apple.security.agent.login", "show a password or keychain dialog"),
    ("com.apple.CoreAuthentication.daemon", "ask for Touch ID or the login password"),
    ("com.apple.UNCUserNotification", "show an alert"),
];

/// Operations named and denied after the allows, and why: each would act
/// outside the sandbox on the process's behalf.
pub const FIRST_BUILD_DENIED_OPERATIONS: &[(&str, &str)] = &[
    ("job-creation", "start a background job, which runs unsandboxed"),
    ("lsopen", "open an app or a link"),
    ("user-preference-read", "read any app's settings"),
    ("user-preference-write", "change any app's settings"),
    ("authorization-right-obtain", "ask for an administrator right"),
    ("appleevent-send", "script other apps"),
];

/// The device files a first-build stage may read and write, and why.
const DEV_READ_WRITE: &[&str] = &["/dev/null", "/dev/zero", "/dev/tty", "/dev/dtracehelper"];

/// The device files it may only read.
const DEV_READ: &[&str] = &["/dev/random", "/dev/urandom"];

/// A first-build profile's process, file and service rules before its write
/// rules, in the order they render ([`render_first_build`]): in SBPL the
/// last matching rule wins.
#[derive(Debug, Default, PartialEq)]
struct ReadRules {
    /// Metadata only: [`ROOT_LINKS`] and every folder on the way to a path
    /// read, so paths resolve.
    metadata: Vec<String>,
    /// Read, run and loaded as code: subtrees.
    dirs: Vec<String>,
    /// The same, single files.
    files: Vec<String>,
    /// The same, path regexes.
    regexes: Vec<String>,
    /// Then closed again: the credentials locations, Octopush's own data and
    /// [`TOOLCHAIN_DATA_DIRS`].
    deny: Vec<String>,
    /// And, as SBPL regexes, every file inside a toolchain folder named like
    /// a credentials file (`secret_places::CREDENTIAL_FILE_NAMES`).
    deny_regexes: Vec<String>,
    /// Then read again, last: the extra folders that sit in a place closed
    /// again (the barrier's, in Octopush's data) and
    /// [`TOOLCHAIN_DATA_READ_AGAIN`].
    again_dirs: Vec<String>,
    /// The extra files that do.
    again_files: Vec<String>,
    /// The metadata of the folders on the way to those.
    again_metadata: Vec<String>,
}

impl ReadRules {
    fn dedup(&mut self) {
        for v in [
            &mut self.metadata,
            &mut self.dirs,
            &mut self.files,
            &mut self.regexes,
            &mut self.deny,
            &mut self.deny_regexes,
            &mut self.again_dirs,
            &mut self.again_files,
            &mut self.again_metadata,
        ] {
            v.sort();
            v.dedup();
        }
    }
}

/// Whether `p` is one of `bases` or sits inside one.
fn inside_any(p: &Path, bases: &[String]) -> bool {
    bases.iter().any(|b| p.starts_with(b))
}

/// Every proper ancestor of each of `paths`. Pure.
fn ancestors_of(paths: &[String]) -> Vec<String> {
    let mut v: Vec<String> = paths
        .iter()
        .flat_map(|p| Path::new(p).ancestors().skip(1).map(|a| a.to_string_lossy().into_owned()).collect::<Vec<_>>())
        .filter(|a| !a.is_empty())
        .collect();
    v.sort();
    v.dedup();
    v
}

/// `p` and, when `real` gives a different one, its realpath.
fn with_real(p: String, real: &dyn Fn(&str) -> Option<String>) -> Vec<String> {
    match real(&p) {
        Some(r) if r != p => vec![p, r],
        _ => vec![p],
    }
}

/// Whether `p` holds no `.` or `..`, so a component-wise `starts_with`
/// says where it is. Pure.
fn plain(p: &Path) -> bool {
    p.components().all(|c| matches!(c, Component::Prefix(_) | Component::RootDir | Component::Normal(_)))
}

/// The folders in Octopush's data under `home` that hold ordinary work
/// (`secret_places::HOME_OPEN`, #1830), as named and with the folders above
/// them resolved by `real`, never where they resolve themselves: a link
/// named `projects` or `sketchbook` opens nothing. Each with whether it is
/// work itself (`secret_places::OpenPlace::whole`). Pure over its inputs.
fn open_places(home: &str, real: &dyn Fn(&str) -> Option<String>) -> Vec<(String, bool)> {
    let home = home.trim_end_matches('/');
    crate::secret_places::HOME_OPEN
        .iter()
        .flat_map(|o| {
            let (up, name) = o.rel.rsplit_once('/').map_or((home.to_string(), o.rel), |(up, name)| (format!("{home}/{up}"), name));
            with_real(up, real).into_iter().map(move |u| (format!("{u}/{name}"), o.whole))
        })
        .collect()
}

/// Whether `p` is ordinary work in one of the `open` folders that is inside
/// `place` (#1830): strictly inside it, or the folder itself when it is one
/// project (#1948). Component-wise, as given. Pure.
fn opened_in(p: &Path, open: &[(String, bool)], place: &Path) -> bool {
    plain(p)
        && open.iter().any(|(o, whole)| {
            let o = Path::new(o);
            o.starts_with(place) && p.starts_with(o) && (*whole || p != o)
        })
}

/// An SBPL regex for every file under `dir` named like a credentials file
/// (`secret_places::CREDENTIAL_FILE_NAMES`), in every spelling the
/// case-insensitive volume takes for the same name ([`ci_regex`]: `NPMRC`,
/// `credentialſ.toml`…). Pure.
fn credential_files_in(dir: &str) -> String {
    let names: Vec<String> = crate::secret_places::CREDENTIAL_FILE_NAMES.iter().map(|n| ci_regex(n)).collect();
    format!("^{}/(.*/)?({})$", regex_escape(dir.trim_end_matches('/')), names.join("|"))
}

/// The read side of a first-build stage (#1318) whose home is `home`, whose
/// own folders are `dirs` (the project, the stage's cache root, temp dir
/// and home, each with its realpath) and which also reads `reads.dirs` and
/// `reads.files`. `real` gives a path's realpath when it differs: seatbelt
/// matches realpaths, so a toolchain or credentials location reached
/// through a link gets a rule for both. Pure over its inputs.
fn first_build_read_rules(home: &str, dirs: &[String], reads: &FirstBuildReads, real: &dyn Fn(&str) -> Option<String>) -> ReadRules {
    let home = home.trim_end_matches('/');
    let under_home = |rel: &str| format!("{home}/{rel}");
    let mut read_dirs: Vec<String> = SYSTEM_READ_DIRS.iter().map(|(d, _)| d.to_string()).collect();
    read_dirs.extend(dirs.iter().cloned());
    let toolchains: Vec<String> = TOOLCHAIN_DIRS.iter().flat_map(|(rel, _)| with_real(under_home(rel), real)).collect();
    read_dirs.extend(toolchains.iter().cloned());
    read_dirs.extend(reads.dirs.iter().cloned());
    let mut files: Vec<String> = SYSTEM_READ_FILES.iter().map(|f| f.to_string()).collect();
    files.extend(reads.files.iter().cloned());
    let mut deny = Vec::new();
    for (rel, _) in crate::secret_places::HOME_SECRETS {
        deny.extend(with_real(under_home(rel), real));
    }
    for (path, _) in crate::secret_places::SYSTEM_SECRETS {
        deny.extend(with_real(path.to_string(), real));
    }
    for rel in OCTOPUSH_DATA_DIRS {
        deny.extend(with_real(under_home(rel), real));
    }
    deny.extend(TOOLCHAIN_DATA_DIRS.iter().map(|(d, _)| d.to_string()));
    let mut again_dirs: Vec<String> = reads.dirs.iter().filter(|d| inside_any(Path::new(d), &deny)).cloned().collect();
    // A project kept in Octopush's own folder is read again (#1830, #1948);
    // the rest of `~/.octopush` stays closed, and a link out of the project
    // is matched where it lands.
    let open = open_places(home, real);
    again_dirs.extend(dirs.iter().filter(|d| deny.iter().any(|place| opened_in(Path::new(d), &open, Path::new(place)))).cloned());
    again_dirs.extend(TOOLCHAIN_DATA_READ_AGAIN.iter().map(|d| d.to_string()));
    let again_files: Vec<String> = reads.files.iter().filter(|f| inside_any(Path::new(f), &deny)).cloned().collect();
    let read: Vec<String> = read_dirs.iter().chain(&files).cloned().collect();
    let mut metadata = ancestors_of(&read);
    metadata.extend(ROOT_LINKS.iter().map(|l| l.to_string()));
    let again: Vec<String> = again_dirs.iter().chain(&again_files).cloned().collect();
    let again_metadata: Vec<String> = ancestors_of(&again).into_iter().filter(|a| inside_any(Path::new(a), &deny)).collect();
    let mut rules = ReadRules {
        metadata,
        dirs: read_dirs,
        files,
        regexes: SYSTEM_READ_REGEXES.iter().map(|r| r.to_string()).collect(),
        deny,
        deny_regexes: toolchains.iter().map(|dir| credential_files_in(dir)).collect(),
        again_dirs,
        again_files,
        again_metadata,
    };
    rules.dedup();
    rules
}

/// The write rules of a first-build stage (#1318): the project
/// (`mission_roots`, each with its realpath from `real`) and the stage's own
/// dirs (`own_dirs`, realpaths), each own dir denied as a path so it can't
/// be replaced, as system roots are in [`profile_and_refusals_for`].
/// Nothing else: not the shared temp dirs, not `~/.claude`, and of `/dev`
/// only what [`render_dev`] grants. Pure over its inputs.
fn first_build_write_rules(mission_roots: &[String], own_dirs: &[String], real: &dyn Fn(&str) -> Option<String>) -> WriteRules {
    let mut subpaths: Vec<String> = mission_roots.iter().flat_map(|r| with_real(r.clone(), real)).collect();
    subpaths.extend(own_dirs.iter().cloned());
    let mut rules = WriteRules { subpaths, deny_literals: own_dirs.to_vec(), ..WriteRules::default() };
    rules.dedup();
    rules
}

/// `p` as given and, when it differs, as its realpath.
fn and_real(p: PathBuf) -> Vec<PathBuf> {
    let r = canonical_lenient(&p);
    if r == p { vec![p] } else { vec![p, r] }
}

/// Why the first-build boundary can't grant `path` (#1318), or `None`: it
/// isn't absolute; it is `/`, `/Users`, home or a folder above home; it is,
/// holds or sits inside a credentials location; or it holds Octopush's own
/// data, or sits inside it unless `in_data_ok` (the barrier's folders do).
/// A project kept in `~/.octopush` (`secret_places::HOME_OPEN`) is ordinary
/// work, not data (#1830, #1948). Checked as given and as its realpath. Reads the filesystem (realpaths).
pub(crate) fn first_build_grant_problem(path: &str, home: &str, in_data_ok: bool) -> Option<String> {
    let given = PathBuf::from(path);
    if !given.is_absolute() {
        return Some(format!("{path} is not an absolute path"));
    }
    let real = canonical_lenient(&given);
    let forbidden = forbidden_root_targets(Some(home));
    let homes = [PathBuf::from(home), canonical_lenient(Path::new(home))];
    let secrets: Vec<PathBuf> = homes
        .iter()
        .flat_map(|h| crate::secret_places::HOME_SECRETS.iter().map(move |(rel, _)| h.join(rel)))
        .chain(crate::secret_places::SYSTEM_SECRETS.iter().map(|(p, _)| PathBuf::from(p)))
        .flat_map(and_real)
        .collect();
    let data: Vec<PathBuf> =
        homes.iter().flat_map(|h| OCTOPUSH_DATA_DIRS.iter().map(move |rel| h.join(rel))).flat_map(and_real).collect();
    // A project kept in Octopush's own folder is ordinary work (#1830, #1948).
    let lenient = |p: &str| Some(canonical_lenient(Path::new(p)).to_string_lossy().into_owned());
    let open: Vec<(String, bool)> = homes.iter().flat_map(|h| open_places(&h.to_string_lossy(), &lenient)).collect();
    for p in [&given, &real] {
        if forbidden.contains(p) {
            return Some(format!("{path} is home or a folder above it"));
        }
        if let Some(s) = secrets.iter().find(|s| (p.starts_with(s) && !opened_in(p, &open, s)) || s.starts_with(p)) {
            return Some(format!("{path} overlaps a credentials location ({})", s.display()));
        }
        if let Some(d) = data.iter().find(|d| d.starts_with(p) || (!in_data_ok && p.starts_with(d) && !opened_in(p, &open, d))) {
            return Some(format!("{path} overlaps Octopush's own data ({})", d.display()));
        }
    }
    None
}

/// Render one SBPL rule, `(<head>` with each filter, then `)`; nothing when
/// every list is empty, since a rule without filters matches everything.
fn render_rule(p: &mut String, head: &str, filters: &[(&str, &[String])]) {
    if filters.iter().all(|(_, values)| values.is_empty()) {
        return;
    }
    p.push('(');
    p.push_str(head);
    p.push('\n');
    for (kind, values) in filters {
        for v in values.iter() {
            p.push_str("  (");
            p.push_str(kind);
            p.push(' ');
            p.push_str(&sbpl_string(v));
            p.push_str(")\n");
        }
    }
    p.push_str(")\n");
}

/// What a first-build process may do with processes and the system (#1318):
/// fork, run what it can read ([`render_reads`]), signal its own sandbox
/// (itself and the processes it started), learn about itself and nobody
/// else, read system values, open sockets (the network rules decide where
/// they go), use semaphores, and look up only [`FIRST_BUILD_SERVICES`].
fn render_processes() -> String {
    let mut p = String::from(
        "(allow process-fork)\n\
(allow signal (target same-sandbox))\n\
(allow process-info* (target self))\n\
(allow sysctl-read)\n\
(allow system-socket)\n\
(allow ipc-posix-sem)\n\
(allow ipc-posix-shm-read* (ipc-posix-name \"apple.shm.notification_center\"))\n",
    );
    let services: Vec<String> = FIRST_BUILD_SERVICES.iter().map(|(name, _)| name.to_string()).collect();
    render_rule(&mut p, "allow mach-lookup", &[("global-name", services.as_slice())]);
    p
}

/// A first-build profile's file reads (#1318), in the order SBPL needs:
/// the metadata of the folders on the way; then reading, running and
/// loading code from the system folders, toolchains, the stage's folders
/// and the extra paths; then the credentials locations, Octopush's data and
/// the toolchains' data closed again; then the extra paths that sit in
/// those read again, with their folders' metadata. Pure.
fn render_reads(r: &ReadRules) -> String {
    const READ: &str = "file-read* file-map-executable process-exec*";
    let mut p = String::new();
    render_rule(&mut p, "allow file-read-metadata", &[("literal", r.metadata.as_slice())]);
    render_rule(
        &mut p,
        &format!("allow {READ}"),
        &[("subpath", r.dirs.as_slice()), ("literal", r.files.as_slice()), ("regex", r.regexes.as_slice())],
    );
    render_rule(&mut p, &format!("deny {READ}"), &[("subpath", r.deny.as_slice()), ("regex", r.deny_regexes.as_slice())]);
    render_rule(&mut p, "allow file-read-metadata", &[("literal", r.again_metadata.as_slice())]);
    render_rule(&mut p, &format!("allow {READ}"), &[("subpath", r.again_dirs.as_slice()), ("literal", r.again_files.as_slice())]);
    p
}

/// A first-build profile's devices (#1318): the null, zero, random and
/// terminal devices, its own file descriptors, and pseudo-terminals it
/// opens itself (`/dev/ptmx` and the `ttys` it is handed for them). Other
/// terminals' devices stay closed. Pure.
fn render_dev() -> String {
    let rw: Vec<String> = DEV_READ_WRITE.iter().map(|d| d.to_string()).collect();
    let ro: Vec<String> = DEV_READ.iter().map(|d| d.to_string()).collect();
    let mut p = String::from("(allow file-read-metadata (literal \"/dev\"))\n");
    render_rule(&mut p, "allow file-read* file-write* file-ioctl", &[("literal", rw.as_slice())]);
    render_rule(&mut p, "allow file-read*", &[("literal", ro.as_slice())]);
    p.push_str(
        "(allow file-read* file-write* (subpath \"/dev/fd\"))\n\
(allow pseudo-tty)\n\
(allow file-read* file-write* file-ioctl (literal \"/dev/ptmx\"))\n\
(allow file-read* file-write* file-ioctl (require-all (regex \"^/dev/ttys[0-9]+$\") (extension \"com.apple.sandbox.pty\")))\n",
    );
    p
}

/// A first-build profile's network rules (#1318): nothing in or out except
/// on this Mac's loopback, so a crew can start its own server and call it.
/// The model's own requests leave from the app, not from a sandboxed
/// process, and aren't affected. Loopback is open as a whole: a command
/// reaches any service on this Mac that listens on `localhost`, a local
/// proxy or a local container engine's TCP API included (accepted, and said
/// in the consent text and `docs/FEATURES.md`).
const FIRST_BUILD_NETWORK: &str = "(allow network-outbound (remote ip \"localhost:*\"))\n\
(allow network-bind network-inbound (local ip \"localhost:*\"))\n";

/// The services and operations named and denied last (#1318):
/// [`FIRST_BUILD_DENIED_SERVICES`], [`DIALOG_SERVICES`] (#1349)
/// and [`FIRST_BUILD_DENIED_OPERATIONS`]. `(deny default)` denies them
/// already; naming them keeps an allow added above from opening one. Pure.
fn render_denied() -> String {
    let names: Vec<String> =
        FIRST_BUILD_DENIED_SERVICES.iter().chain(DIALOG_SERVICES).map(|(name, _)| name.to_string()).collect();
    let mut p = String::new();
    render_rule(&mut p, "deny mach-lookup", &[("global-name", names.as_slice())]);
    for (op, _) in FIRST_BUILD_DENIED_OPERATIONS {
        p.push_str(&format!("(deny {op})\n"));
    }
    p
}

/// The whole first-build profile (#1318): `(deny default)`, then the
/// process and service rules, the reads, [`render_write_rules`]' write
/// rules for the project (git's included), the devices, loopback, and the
/// named denies. Pure.
fn render_first_build(writes: &WriteRules, reads: &ReadRules) -> String {
    let mut p = String::from("(version 1)\n(deny default)\n");
    p.push_str(&render_processes());
    p.push_str(&render_reads(reads));
    p.push_str(&render_write_rules(writes));
    p.push_str(&render_dev());
    p.push_str(FIRST_BUILD_NETWORK);
    p.push_str(&render_denied());
    p
}

/// The realpath of `p` (`canonical_lenient`), as a resolver for the rule
/// builders.
fn realpath_of(p: &str) -> Option<String> {
    Some(canonical_string(Path::new(p)))
}

/// The first-build profile (#1318) for the project `mission_roots`, the
/// stage's own dirs `own_dirs` (the realpaths `StageDirs::make` checked,
/// plus the stage's home) and `reads`. Reads the filesystem (realpaths, git
/// layouts). Fails closed: errors when the home isn't an absolute path, a
/// path is one the boundary can't grant ([`first_build_grant_problem`]), or
/// a project isn't a git repository whose layout resolves (its hooks and
/// config must be kept out of reach).
fn first_build_profile(mission_roots: &[String], own_dirs: &[String], reads: &FirstBuildReads) -> AppResult<String> {
    let home = reads.home.trim_end_matches('/');
    if home.is_empty() || !Path::new(home).is_absolute() {
        return Err(AppError::Other("the first-build boundary needs the user's home folder".into()));
    }
    let checks = mission_roots
        .iter()
        .chain(own_dirs)
        .map(|p| (p, false))
        .chain(reads.dirs.iter().chain(&reads.files).map(|p| (p, true)));
    for (p, in_data_ok) in checks {
        if let Some(why) = first_build_grant_problem(p, home, in_data_ok) {
            return Err(AppError::Other(format!("the first-build boundary can't be set up: {why}")));
        }
    }
    let mut writes = first_build_write_rules(mission_roots, own_dirs, &realpath_of);
    let write_roots = writes.subpaths.clone();
    for root in mission_roots {
        let Some(layout) = resolve_git_layout(root)? else {
            return Err(AppError::Other(format!(
                "the first-build boundary can't be set up: {root} isn't a git repository, so its hooks couldn't be kept out of reach"
            )));
        };
        writes.extend(git_write_rules(&canonical_string(Path::new(root)), &layout, &write_roots));
    }
    writes.dedup();
    let dirs: Vec<String> =
        mission_roots.iter().flat_map(|r| with_real(r.clone(), &realpath_of)).chain(own_dirs.iter().cloned()).collect();
    let reads = FirstBuildReads {
        home: home.to_string(),
        dirs: reads.dirs.iter().flat_map(|d| with_real(d.clone(), &realpath_of)).collect(),
        files: reads.files.iter().flat_map(|f| with_real(f.clone(), &realpath_of)).collect(),
    };
    Ok(render_first_build(&writes, &first_build_read_rules(home, &dirs, &reads, &realpath_of)))
}

/// The variables a first-build stage's processes start with besides PATH,
/// the barrier's and git's (#1318), for the stage whose cache root is
/// `cache_root` and whose home is `stage_home`, on the user's home `home`:
/// the build-cache redirections; `HOME` (and CoreFoundation's) at the
/// stage's own home, so no tool reads or writes the user's; config lookups
/// in the stage's dirs; no global or system git config, and git never
/// looking above the project (`project`); and each version manager's home
/// that `exists` ([`TOOLCHAIN_HOMES`]). `TMPDIR` comes from the stage's
/// dirs. Pure over its inputs.
fn first_build_env(cache_root: &str, stage_home: &str, project: &str, home: &str, exists: &dyn Fn(&Path) -> bool) -> Vec<(String, String)> {
    let base = cache_root.trim_end_matches('/');
    let mut env = sandbox_cache_env(cache_root);
    env.extend([
        ("HOME".to_string(), stage_home.to_string()),
        ("CFFIXED_USER_HOME".to_string(), stage_home.to_string()),
        ("XDG_CONFIG_HOME".to_string(), format!("{base}/xdg-config")),
        ("npm_config_userconfig".to_string(), format!("{base}/npmrc")),
        ("GIT_CONFIG_GLOBAL".to_string(), "/dev/null".to_string()),
        ("GIT_CONFIG_NOSYSTEM".to_string(), "1".to_string()),
    ]);
    if let Some(parent) = Path::new(project).parent() {
        env.push(("GIT_CEILING_DIRECTORIES".to_string(), parent.to_string_lossy().into_owned()));
    }
    let home = home.trim_end_matches('/');
    for (var, rel) in TOOLCHAIN_HOMES {
        let dir = format!("{home}/{rel}");
        if exists(Path::new(&dir)) {
            env.push((var.to_string(), dir));
        }
    }
    env
}

/// [`prepare`] under `confinement`. [`Confinement::Writes`] is exactly
/// [`prepare`]. [`Confinement::FirstBuild`] needs `cache_scope` (the
/// project): it creates the stage's own cache root, temp dir and home
/// ([`CacheTenant::FirstBuild`]) and wraps the program in the first-build
/// profile ([`first_build_profile`]); the returned env is the whole of the
/// stage's own variables ([`first_build_env`] and `TMPDIR`), for a launch
/// that starts from an empty environment (`boundary::Boundary::command`).
/// Errors, so nothing runs unconfined, when the sandbox can't run here, a
/// dir can't be made or a path can't be granted.
pub fn prepare_confined(
    confinement: &Confinement,
    write_roots: &[String],
    cache_scope: Option<&str>,
    program: &OsStr,
    args: &[String],
) -> AppResult<Prepared> {
    let reads = match confinement {
        Confinement::Writes => return prepare(write_roots, cache_scope, program, args),
        Confinement::FirstBuild(reads) => reads,
    };
    check_driver()?;
    let scope = cache_scope
        .ok_or_else(|| AppError::Other("the first-build boundary needs the stage's own dirs, and no cache scope was given".into()))?;
    let (cache_root, tmp, stage_home) = first_build_stage_dirs(write_roots, scope)?;
    let own = vec![cache_root.clone(), tmp.clone()];
    let profile = first_build_profile(write_roots, &own, reads)?;
    let (prog, wrapped) = sandbox_argv(program, args, &profile);
    let project = write_roots.first().map(String::as_str).unwrap_or("");
    let mut env = first_build_env(&cache_root, &stage_home, project, &reads.home, &|p: &Path| p.is_dir());
    env.push(("TMPDIR".to_string(), tmp));
    Ok(Prepared { program: prog, args: wrapped, env, left_out: Vec::new(), profile })
}

/// A first-build stage's own dirs on the project `scope` with
/// `write_roots`: its cache root, its temp dir and its home (`home` in the
/// cache root, 0700), created and checked as every stage's dirs are
/// (`StageDirs::make`). Errors when one can't be made or isn't a real
/// directory of the user's.
fn first_build_stage_dirs(write_roots: &[String], scope: &str) -> AppResult<(String, String, String)> {
    let stage_dirs = StageDirs::make(write_roots, Some(scope), CacheTenant::FirstBuild, true)?;
    let (Some(cache_root), Some(tmp)) = (stage_dirs.cache_root, stage_dirs.tmp) else {
        return Err(AppError::Other("the first-build boundary found no dirs of the stage's own".into()));
    };
    let home = Path::new(&cache_root).join("home");
    create_dir_0700(&home)
        .and_then(|()| own_dir_0700(&home))
        .map_err(|e| AppError::Other(format!("could not set up the stage's home: {e}")))?;
    Ok((cache_root, tmp, home.to_string_lossy().into_owned()))
}

/// A first-build stage's own dirs on the project `scope` with `write_roots`
/// (its cache root, then its temp dir), created as [`prepare_confined`]
/// creates them: the folders besides the project that its in-process file
/// tools may read (`boundary::Boundary::read_roots`). Errors when one can't
/// be made or isn't a real directory of the user's.
pub fn first_build_own_dirs(write_roots: &[String], scope: &str) -> AppResult<Vec<String>> {
    let (cache_root, tmp, _) = first_build_stage_dirs(write_roots, scope)?;
    Ok(vec![cache_root, tmp])
}

/// Collapse `.`/`..` components lexically (no filesystem access, so it works for
/// paths that don't exist yet — e.g. a `write_file` target). Absolute inputs
/// stay absolute; `..` can't climb above root.
fn normalize_lexical(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in p.components() {
        match comp {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// Whether an in-process `write_file` target is permitted for a sandboxed
/// mission: the lexically-normalized absolute path must sit under one of the
/// mission's write roots. Catches absolute-path and `..` escapes; a symlink
/// escape would first need `run_command`, which is itself sandboxed.
pub fn is_write_allowed(target: &Path, write_roots: &[String]) -> bool {
    let normalized = normalize_lexical(target);
    write_roots.iter().any(|r| {
        let root = normalize_lexical(Path::new(r));
        normalized.starts_with(&root)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(target_os = "macos")]
    use crate::test_support::{ran, sandbox_started};

    /// A read-confined Claude stage's tenant (a `sandbox` mission).
    const RC: CacheTenant<'static> = CacheTenant::Cli { exec_choice: "sandbox", reads_confined: true };

    #[test]
    fn sbpl_string_escapes_quotes_and_backslashes() {
        assert_eq!(sbpl_string("/a/b"), "\"/a/b\"");
        assert_eq!(sbpl_string("/a \"x\""), "\"/a \\\"x\\\"\"");
        assert_eq!(sbpl_string("/a\\b"), "\"/a\\\\b\"");
    }

    /// Every string of a profile's text, as macOS reads each.
    fn sbpl_strings(text: &str) -> Vec<String> {
        let (mut out, mut one, mut chars) = (Vec::new(), None::<String>, text.chars());
        while let Some(c) = chars.next() {
            match (&mut one, c) {
                (None, '"') => one = Some(String::new()),
                (None, _) => {}
                (Some(_), '"') => out.extend(one.take()),
                (Some(s), '\\') => s.extend(chars.next()),
                (Some(s), c) => s.push(c),
            }
        }
        assert!(one.is_none(), "a string that doesn't end");
        out
    }

    #[test]
    fn a_long_sbpl_string_is_joined_from_short_ones() {
        assert_eq!(sbpl_string(&"a".repeat(SBPL_STRING_MAX)), format!("\"{}\"", "a".repeat(SBPL_STRING_MAX)));
        assert_eq!(sbpl_string(&"a".repeat(SBPL_STRING_MAX + 1)), format!("(string-append \"{}\" \"a\")", "a".repeat(SBPL_STRING_MAX)));
        // Never cut inside a character or its escape.
        for of in ["\u{e9}", "\u{fb03}x", "\\.", "\"", "\\\"\u{f3}", "ab\\"] {
            for long in [999, 1000, 1001, 1023, 1024, 5000] {
                let s: String = of.chars().cycle().take(long).collect();
                let written = sbpl_string(&s);
                let parts = sbpl_strings(&written);
                assert_eq!(parts.concat(), s);
                assert!(parts.iter().all(|p| p.len() <= SBPL_STRING_MAX && !p.is_empty()), "{of}: {long}");
                assert_eq!(written.starts_with("(string-append \""), s.len() > SBPL_STRING_MAX, "{of}: {long}");
            }
        }
    }

    #[test]
    fn render_profile_confines_writes_but_allows_default() {
        let p = render_profile(&WriteRules {
            subpaths: vec!["/ws".to_string(), "/tmp".to_string()],
            literals: vec!["/home/u/.claude.json".to_string()],
            ..WriteRules::default()
        });
        assert!(p.contains("(version 1)"));
        assert!(p.contains("(allow default)"));
        assert!(p.contains("(deny file-write*)"));
        assert!(p.contains("(subpath \"/ws\")"));
        assert!(p.contains("(subpath \"/tmp\")"));
        // Individual files use `literal`, not `subpath`.
        assert!(p.contains("(literal \"/home/u/.claude.json\")"));
        // The deny must precede the write-allow so the re-allow wins.
        assert!(p.find("(deny file-write*)").unwrap() < p.find("(allow file-write*").unwrap());
        // No git rules → no trailing deny block.
        assert!(!p.contains("(deny file-write*\n"));
    }

    #[test]
    fn render_profile_allows_hard_links_only_under_the_write_roots() {
        let mut rules = WriteRules {
            subpaths: vec!["/ws".to_string(), "/tmp".to_string()],
            literals: vec!["/home/u/.claude.json".to_string()],
            ..WriteRules::default()
        };
        rules.extend(git_write_rules("/ws", &main_layout(), &[]));
        let p = render_profile(&rules);
        // Hard links are denied everywhere first, ahead of every allow.
        let deny_all = p.find("(deny file-link)\n").expect("a global file-link deny");
        let allow_write = p.find("(allow file-write*\n").unwrap();
        let allow_link = p.find("(allow file-link\n").expect("a file-link allow");
        assert!(deny_all < allow_write && deny_all < allow_link);
        // Then re-allowed under each subtree root, never for a single-file grant.
        let end = allow_link + p[allow_link..].find(")\n)\n").unwrap() + 2;
        let block = &p[allow_link..end];
        for root in &rules.subpaths {
            assert!(block.contains(&format!("(subpath {})", sbpl_string(root))), "{root} allows links");
        }
        assert!(!block.contains("(literal "), "a single writable file can't be linked");
        assert!(!block.contains("(regex "));
        // The trailing per-path denies still come after the allow and win.
        let deny_link = p.rfind("(deny file-link\n").expect("a trailing file-link deny");
        assert!(allow_link < deny_link);
        assert!(p[deny_link..].contains("(literal \"/ws/.git/config\")"));
        assert!(p[deny_link..].contains("(subpath \"/ws/.git/hooks\")"));
        // Nothing grants hard links unconditionally.
        assert!(!p.contains("(allow file-link)"));
        // With no write roots there is no allow at all, so the deny stands.
        let empty = render_profile(&WriteRules::default());
        assert!(empty.contains("(deny file-link)\n"));
        assert!(!empty.contains("(allow file-link"));
        assert!(!empty.contains("(allow file-write*"));
    }

    fn main_layout() -> GitLayout {
        GitLayout {
            git_dir: "/ws/.git".into(),
            common_dir: "/ws/.git".into(),
            hooks_dir: "/ws/.git/hooks".into(),
        }
    }

    fn linked_layout() -> GitLayout {
        GitLayout {
            git_dir: "/repo/.git/worktrees/wt".into(),
            common_dir: "/repo/.git".into(),
            hooks_dir: "/repo/.git/hooks".into(),
        }
    }

    /// Whether any of the rules' deny regexes matches `path` (SBPL regexes are
    /// POSIX ERE; the subset we emit means the same in the `regex` crate).
    fn regex_denies(r: &WriteRules, path: &str) -> bool {
        r.deny_regexes.iter().any(|re| regex::Regex::new(re).unwrap().is_match(path))
    }

    #[test]
    fn regex_escape_quotes_metacharacters() {
        assert_eq!(regex_escape("/a.b/c+d(e)"), "/a\\.b/c\\+d\\(e\\)");
        let re = regex::Regex::new(&format!("^{}$", regex_escape("/x[1]/y.z"))).unwrap();
        assert!(re.is_match("/x[1]/y.z"));
        assert!(!re.is_match("/x1/yaz"));
    }

    #[test]
    fn git_rules_deny_every_worktrees_pointers_not_just_the_own() {
        // From a main checkout, a sibling worktree's commondir sits inside the
        // workspace subtree; repointing it would plant config for that worktree.
        let r = git_write_rules("/ws", &main_layout(), &[]);
        for d in [
            "/ws/.git/worktrees/sib/commondir",
            "/ws/.git/worktrees/sib/gitdir",
            "/ws/.git/worktrees/sib/config.worktree",
            "/ws/.git/worktrees/sib/config.worktree.lock",
        ] {
            assert!(regex_denies(&r, d), "{d} must be denied");
        }
        // The sibling's index/HEAD aren't code; git may still touch them.
        assert!(!regex_denies(&r, "/ws/.git/worktrees/sib/HEAD"));
        assert!(!regex_denies(&r, "/ws/.git/worktrees/sib/commondir2"));
        let l = git_write_rules("/wt", &linked_layout(), &[]);
        assert!(regex_denies(&l, "/repo/.git/worktrees/other/commondir"));
        assert!(regex_denies(&l, "/repo/.git/worktrees/wt/gitdir"));
    }

    #[test]
    fn git_rules_deny_renaming_worktrees_or_a_worktree_dir() {
        // Seatbelt checks a rename against its source and destination only, so
        // the parents of the pointer denies must be pinned as paths too.
        let r = git_write_rules("/ws", &main_layout(), &[]);
        assert!(r.deny_literals.contains(&"/ws/.git/worktrees".to_string()));
        assert!(r.deny_regexes.contains(&"^/ws/\\.git/worktrees/[^/]+$".to_string()));
        for d in ["/ws/.git/worktrees/wt", "/ws/.git/worktrees/wt-old"] {
            assert!(regex_denies(&r, d), "{d} must be denied");
        }
        let l = git_write_rules("/wt", &linked_layout(), &[]);
        assert!(l.deny_literals.contains(&"/repo/.git/worktrees".to_string()));
        assert!(regex_denies(&l, "/repo/.git/worktrees/wt"));
        // Writes inside the own linked git dir stay allowed.
        for ok in ["/repo/.git/worktrees/wt/index", "/repo/.git/worktrees/wt/HEAD", "/repo/.git/worktrees/wt/index.lock"] {
            assert!(!regex_denies(&l, ok), "{ok} must stay writable");
            assert!(!l.deny_literals.contains(&ok.to_string()));
        }
    }

    #[test]
    fn git_rules_deny_submodule_git_dirs_and_nested_dot_git() {
        let r = git_write_rules("/ws", &main_layout(), &[]);
        assert!(r.deny_subpaths.contains(&"/ws/.git/modules".to_string()));
        let l = git_write_rules("/wt", &linked_layout(), &[]);
        // A linked worktree's submodules live under its own git dir.
        assert!(l.deny_subpaths.contains(&"/repo/.git/modules".to_string()));
        assert!(l.deny_subpaths.contains(&"/repo/.git/worktrees/wt/modules".to_string()));
        // From a main checkout, a sibling worktree's submodule git dirs.
        for d in [
            "/ws/.git/worktrees/sib/modules",
            "/ws/.git/worktrees/sib/modules/m/config",
            "/ws/.git/worktrees/sib/modules/m/hooks/pre-commit",
        ] {
            assert!(regex_denies(&r, d), "{d} must be denied");
        }
        assert!(regex_denies(&l, "/repo/.git/worktrees/other/modules/m/config"));
        assert!(!regex_denies(&r, "/ws/.git/worktrees/sib/modules2"));
        assert!(!regex_denies(&r, "/ws/.git/worktrees/sib/index"));
        // A submodule's `.git` pointer (or an embedded `.git` dir) in the tree.
        // In any case, as the volume compares names.
        for d in ["/wt/sub/.git", "/wt/a/b/.git/hooks/pre-commit", "/wt/a/.git/config", "/wt/sub/.GIT", "/wt/a/.Git/config"] {
            assert!(regex_denies(&l, d), "{d} must be denied");
        }
        for ok in ["/wt/.github/workflows/ci.yml", "/wt/src/.gitignore", "/wt/a/.gitkeep"] {
            assert!(!regex_denies(&l, ok), "{ok} must stay writable");
        }
    }

    #[test]
    fn git_rules_deny_a_configured_hooks_path_inside_the_workspace() {
        // Husky v9: core.hooksPath=.husky/_ (gitignored, so invisible in a diff).
        let layout = GitLayout { hooks_dir: "/wt/.husky/_".into(), ..linked_layout() };
        let r = git_write_rules("/wt", &layout, &[]);
        assert!(r.deny_subpaths.contains(&"/wt/.husky/_".to_string()));
        // The default hooks dir stays denied too.
        assert!(r.deny_subpaths.contains(&"/repo/.git/hooks".to_string()));
        // `.husky` can't be swapped for a symlink to an unprotected dir...
        assert!(r.deny_literals.contains(&"/wt/.husky".to_string()));
        // ...but the workspace root itself isn't frozen.
        assert!(!r.deny_literals.contains(&"/wt".to_string()));
        assert_eq!(ancestors_within("/wt", "/wt/a/b/hooks"), vec!["/wt/a/b".to_string(), "/wt/a".to_string()]);
        assert!(ancestors_within("/wt", "/elsewhere/hooks").is_empty());
    }

    #[test]
    fn git_rules_deny_a_hooks_path_parents_inside_any_writable_root() {
        // core.hooksPath pointed into $TMPDIR or ~/.cache: its parents there are
        // writable too, so they must be pinned like the workspace's.
        let roots = vec!["/private/tmp".to_string(), "/home/u/.cache/".to_string(), "/wt".to_string()];
        let layout = GitLayout { hooks_dir: "/private/tmp/shared/git/hooks".into(), ..linked_layout() };
        let r = git_write_rules("/wt", &layout, &roots);
        assert!(r.deny_subpaths.contains(&"/private/tmp/shared/git/hooks".to_string()));
        for d in ["/private/tmp/shared/git", "/private/tmp/shared"] {
            assert!(r.deny_literals.contains(&d.to_string()), "{d} must be denied");
        }
        // The allowed root itself stays usable.
        assert!(!r.deny_literals.contains(&"/private/tmp".to_string()));
        let layout = GitLayout { hooks_dir: "/home/u/.cache/hooks/x".into(), ..linked_layout() };
        let r = git_write_rules("/wt", &layout, &roots);
        assert!(r.deny_literals.contains(&"/home/u/.cache/hooks".to_string()));
        assert!(!r.deny_literals.contains(&"/home/u/.cache".to_string()));
        // A hooks dir outside every writable root needs no parent denies.
        let layout = GitLayout { hooks_dir: "/opt/hooks/x".into(), ..linked_layout() };
        let r = git_write_rules("/wt", &layout, &roots);
        assert!(!r.deny_literals.iter().any(|d| d.starts_with("/opt")));
    }

    #[test]
    fn git_rules_for_a_main_checkout_deny_hooks_config_and_info() {
        let r = git_write_rules("/ws", &main_layout(), &[]);
        // `remotes/` and `branches/` are legacy remote definitions `git fetch` still reads.
        for d in ["/ws/.git/hooks", "/ws/.git/info", "/ws/.git/remotes", "/ws/.git/branches"] {
            assert!(r.deny_subpaths.contains(&d.to_string()), "{d} must be denied");
        }
        for d in ["/ws/.git/config", "/ws/.git/config.lock", "/ws/.git/config.worktree", "/ws/.git"] {
            assert!(r.deny_literals.contains(&d.to_string()), "{d} must be denied");
        }
        // The objects/refs a commit writes stay allowed (inside the workspace anyway).
        assert!(r.subpaths.contains(&"/ws/.git/objects".to_string()));
        assert!(r.literals.contains(&"/ws/.git/packed-refs".to_string()));
    }

    #[test]
    fn git_rules_for_a_linked_worktree_allow_commits_but_not_hooks() {
        let r = git_write_rules("/wt", &linked_layout(), &[]);
        // What `git add` / `git commit` write, outside the worktree's own subtree.
        for a in ["/repo/.git/worktrees/wt", "/repo/.git/objects", "/repo/.git/refs", "/repo/.git/logs"] {
            assert!(r.subpaths.contains(&a.to_string()), "{a} must be writable");
        }
        assert!(r.literals.contains(&"/repo/.git/packed-refs".to_string()));
        assert!(r.literals.contains(&"/repo/.git/packed-refs.lock".to_string()));
        // Never the whole common dir, so config and hooks stay out of reach.
        assert!(!r.subpaths.contains(&"/repo/.git".to_string()));
        assert!(r.deny_subpaths.contains(&"/repo/.git/hooks".to_string()));
        assert!(r.deny_subpaths.contains(&"/repo/.git/info".to_string()));
        for d in [
            "/repo/.git/config",
            "/repo/.git/worktrees/wt/config.worktree",
            "/repo/.git/worktrees/wt/commondir",
            "/wt/.git",
        ] {
            assert!(r.deny_literals.contains(&d.to_string()), "{d} must be denied");
        }
    }

    #[test]
    fn render_profile_puts_git_denies_after_every_allow() {
        // SBPL: the last matching rule wins, so the denies must come last to
        // beat the workspace (and $TMPDIR) subtree allows.
        let mut rules = WriteRules { subpaths: vec!["/ws".into()], ..WriteRules::default() };
        rules.extend(git_write_rules("/ws", &main_layout(), &[]));
        let p = render_profile(&rules);
        let allow = p.find("(allow file-write*").unwrap();
        let deny = p.rfind("(deny file-write*\n").unwrap();
        assert!(allow < deny);
        let tail = &p[deny..];
        assert!(tail.contains("(subpath \"/ws/.git/hooks\")"));
        assert!(tail.contains("(literal \"/ws/.git/config\")"));
        assert!(tail.contains("(subpath \"/ws/.git/info\")"));
        assert!(tail.contains("(subpath \"/ws/.git/modules\")"));
        assert!(tail.contains("(literal \"/ws/.git/worktrees\")"));
        // Regex backslashes are doubled once more for the SBPL string literal.
        assert!(tail.contains("(regex \"^/ws/\\\\.git/worktrees/[^/]+/(commondir|"));
        assert!(tail.contains("(regex \"^/ws/\\\\.git/worktrees/[^/]+$\")"));
        // Hardlinking a protected file (to write through the link) is denied
        // for the same paths; `file-link` isn't covered by `file-write*`.
        let link = p.find("(deny file-link\n").expect("a file-link deny block");
        assert!(allow < link);
        let link_block = &p[link..];
        assert!(link_block.contains("(literal \"/ws/.git/config\")"));
        assert!(link_block.contains("(subpath \"/ws/.git/hooks\")"));
    }

    #[test]
    fn readonly_profile_has_no_git_rules() {
        // A readonly mission has no mission roots: still temp-only, no git allows.
        let p = build_seatbelt_profile(&[], &[]).unwrap();
        assert!(!p.contains("/objects\""));
        // The only trailing denies are the system root dirs themselves, a Git
        // folder in them and Claude Code's config in `~/.claude`.
        let (home, tmpdir) = (std::env::var("HOME").ok(), std::env::var("TMPDIR").ok());
        let roots = assemble_write_roots(&[], home.as_deref(), tmpdir.as_deref(), None, current_uid(), &private_bases());
        let claude = std::env::var("HOME")
            .map(|h| claude_config_denies(&claude_dir_bases(&claude_dir(&h, None)), &[canonical_string(&Path::new(&h).join(".claude/projects"))]))
            .unwrap_or_default();
        if let Some(deny) = p.find("(deny file-write*\n") {
            for line in p[deny..].lines().filter(|l| l.contains("(subpath ") || l.contains("(regex ")) {
                let mut listed = claude.deny_subpaths.iter().chain(&claude.deny_regexes).chain(&roots.deny_regexes);
                let listed = listed.any(|v| line.contains(&sbpl_string(v)));
                assert!(listed, "unexpected deny: {line}");
            }
        }
        assert!(!p.contains("/.git/"));
    }

    /// The kind of system root most guard tests check: a dir the user keeps
    /// in `$HOME`, as `~/.claude` (or a link to it) is.
    const IN_HOME: RootKind<'static> = RootKind::ClaudeDir { named: false };

    /// Profile-free check of `resolve_system_root` with `home` as `$HOME`.
    fn root_ok(root: &Path, home: &Path, owner: Option<u32>) -> bool {
        resolve_system_root(root.to_str().unwrap(), home.to_str(), owner, &PrivateBases::default(), IN_HOME).is_ok()
    }

    #[test]
    #[cfg(unix)]
    fn a_system_root_resolving_to_home_or_an_ancestor_is_left_out() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let home = std::fs::canonicalize(dir.path()).unwrap().join("home");
        std::fs::create_dir_all(home.join("dotfiles/claude")).unwrap();
        let uid = current_uid();
        // A real dir, a missing one and a link to a dir of the user's are granted.
        std::fs::create_dir(home.join(".claude")).unwrap();
        assert!(root_ok(&home.join(".claude"), &home, uid));
        std::fs::remove_dir(home.join(".claude")).unwrap();
        assert_eq!(
            resolve_system_root(home.join(".claude").to_str().unwrap(), home.to_str(), uid, &PrivateBases::default(), IN_HOME).unwrap(),
            vec![home.join(".claude").to_string_lossy().into_owned()]
        );
        symlink(home.join("dotfiles/claude"), home.join(".claude")).unwrap();
        let granted = resolve_system_root(home.join(".claude").to_str().unwrap(), home.to_str(), uid, &PrivateBases::default(), IN_HOME).unwrap();
        assert!(granted.contains(&home.join(".claude").to_string_lossy().into_owned()));
        assert!(granted.contains(&home.join("dotfiles/claude").to_string_lossy().into_owned()));
        // Links to `$HOME`, each of its ancestors and `/` are not.
        let mut targets: Vec<PathBuf> = home.ancestors().map(Path::to_path_buf).collect();
        targets.push(PathBuf::from("/"));
        for (i, t) in targets.iter().enumerate() {
            let link = home.join(format!(".link-{i}"));
            symlink(t, &link).unwrap();
            assert!(!root_ok(&link, &home, uid), "a link to {} must be left out", t.display());
            assert!(!root_ok(&link, &home, None), "a link to {} must be left out unchecked too", t.display());
        }
        // Through a chain of links as well.
        symlink(home.join(".link-0"), home.join(".chain")).unwrap();
        assert!(!root_ok(&home.join(".chain"), &home, uid));
        // `/Users` (macOS's home parent) is never a root, even outside `$HOME`'s chain.
        if Path::new("/Users").is_dir() {
            symlink("/Users", home.join(".users")).unwrap();
            assert!(!root_ok(&home.join(".users"), &home, None));
        }
        // A dangling link or a link to a file is left out.
        symlink(home.join("gone"), home.join(".dangling")).unwrap();
        assert!(!root_ok(&home.join(".dangling"), &home, uid));
        std::fs::write(home.join("file"), "x").unwrap();
        symlink(home.join("file"), home.join(".to-file")).unwrap();
        assert!(!root_ok(&home.join(".to-file"), &home, uid));
    }

    #[test]
    #[cfg(unix)]
    fn a_system_root_holding_the_stage_dirs_or_in_a_guarded_home_dir_is_left_out() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let home = std::fs::canonicalize(dir.path()).unwrap().join("home");
        let caches = home.join("Library/Caches");
        let private = PrivateBases {
            all: vec![caches.join("octopush/build-cache"), caches.join("octopush/tmp")],
            stage_tmp: vec![caches.join("octopush/tmp")],
        };
        for d in [
            ".config/gh",
            ".config/git",
            ".config/claude",
            ".ssh",
            ".gnupg",
            "Library/LaunchAgents",
            "Library/Keychains",
            "Library/Preferences",
            "Library/Mobile Documents/com~apple~CloudDocs/dotfiles/claude",
            "Library/CloudStorage/Dropbox/dotfiles/claude",
            "Library/Caches/octopush/tmp/key",
            "Library/Caches/octopush/build-cache/ws/key",
            "Library/Caches/other",
        ] {
            std::fs::create_dir_all(home.join(d)).unwrap();
        }
        let uid = current_uid();
        let h = home.to_str();
        let ok = |name: &str, target: PathBuf| {
            symlink(&target, home.join(name)).unwrap();
            resolve_system_root(home.join(name).to_str().unwrap(), h, uid, &private, IN_HOME)
        };
        // A root that is, or holds, the cache or temp base (even one not made yet).
        let holders = [home.join("Library"), caches.clone(), caches.join("octopush"), caches.join("octopush/tmp")];
        for (i, t) in holders.into_iter().enumerate() {
            let why = ok(&format!(".holds-{i}"), t.clone()).unwrap_err();
            assert!(why.contains("stage dirs"), "{}: {why}", t.display());
        }
        // A root inside the cache or temp base: another stage's cache root or
        // temp dir.
        let inside = [caches.join("octopush/tmp/key"), caches.join("octopush/build-cache/ws"), caches.join("octopush/build-cache/ws/key")];
        for (i, t) in inside.into_iter().enumerate() {
            let why = ok(&format!(".inside-{i}"), t.clone()).unwrap_err();
            assert!(why.contains("inside Octopush's own stage dirs"), "{}: {why}", t.display());
        }
        // One not made yet, too: Octopush may make it later, for another stage.
        let missing = caches.join("octopush/tmp/missing").to_string_lossy().into_owned();
        let why = resolve_system_root(&missing, h, uid, &private, IN_HOME).unwrap_err();
        assert!(why.contains("inside Octopush's own stage dirs"), "{why}");
        // ...except for the process's own `$TMPDIR`, which may only sit in the
        // stage temp base (#1888): never in the build-cache base, never a base.
        let tmp = |name: &str| resolve_system_root(&home.join(name).to_string_lossy(), h, uid, &private, RootKind::Tmp);
        assert!(tmp(".inside-0").is_ok(), "{:?}", tmp(".inside-0"));
        assert!(tmp(".inside-1").unwrap_err().contains("inside Octopush's own stage dirs"));
        assert!(tmp(".inside-2").unwrap_err().contains("inside Octopush's own stage dirs"));
        assert!(tmp(".holds-3").is_err(), "never one that is a base");
        // A root that is or holds a sensitive dir, or sits in `~/Library`
        // outside its cloud folders: another app's cache included (#1888).
        let guarded = [
            home.join(".config"),
            home.join(".config/gh"),
            home.join(".config/git"),
            home.join(".ssh"),
            home.join(".gnupg"),
            home.join("Library/LaunchAgents"),
            home.join("Library/Keychains"),
            home.join("Library/Preferences"),
            caches.join("other"),
        ];
        for (i, t) in guarded.into_iter().enumerate() {
            let why = ok(&format!(".guarded-{i}"), t.clone()).unwrap_err();
            assert!(why.contains("or above it") || why.contains("resolves under"), "{}: {why}", t.display());
        }
        // A dir in `~/.config/claude`, or below a provider's folder in iCloud
        // Drive or a cloud-storage folder, is fine (dotfiles kept there).
        let open = [
            home.join(".config/claude"),
            home.join("Library/Mobile Documents/com~apple~CloudDocs/dotfiles/claude"),
            home.join("Library/CloudStorage/Dropbox/dotfiles/claude"),
        ];
        for (i, t) in open.into_iter().enumerate() {
            assert!(ok(&format!(".open-{i}"), t.clone()).is_ok(), "{}", t.display());
        }
        assert!(resolve_system_root(caches.to_str().unwrap(), h, uid, &PrivateBases::default(), IN_HOME).is_err());
        assert!(resolve_system_root(home.join(".ssh").to_str().unwrap(), h, uid, &PrivateBases::default(), IN_HOME).is_err());
        assert!(resolve_system_root(home.join("Library").to_str().unwrap(), h, uid, &PrivateBases::default(), IN_HOME).is_err());
        // Pure: the guarded dirs by name, with `$HOME` as given or resolved,
        // and the reason names them as given.
        let g = |p: &str| guarded_home_dir(Path::new(p), "/home/u", Path::new("/real/u"), false);
        assert_eq!(g("/home/u/.ssh").as_deref(), Some("resolves to /home/u/.ssh or above it"));
        assert_eq!(g("/home/u/.ssh/keys").as_deref(), Some("resolves under /home/u/.ssh"));
        assert_eq!(g("/real/u/.config").as_deref(), Some("resolves to /home/u/.config or above it"));
        assert_eq!(g("/real/u").as_deref(), Some("resolves to /home/u or above it"));
        assert_eq!(g("/").as_deref(), Some("resolves to /home/u or above it"));
        assert_eq!(g("/home/u/Library").as_deref(), Some("resolves to /home/u/Library or above it"));
        // The reason names the closed place itself, not one inside it (#1900).
        assert_eq!(
            g("/real/u/Library/Preferences").as_deref(),
            Some("resolves under /home/u/Library outside a synced cloud folder")
        );
        assert_eq!(
            g("/home/u/Library/Application Support").as_deref(),
            Some("resolves under /home/u/Library outside a synced cloud folder")
        );
        assert_eq!(g("/home/u/.config/gh/hosts").as_deref(), Some("resolves under /home/u/.config/gh"));
        assert_eq!(g("/home/u/.cargo/bin/x").as_deref(), Some("resolves under /home/u/.cargo"));
        assert_eq!(g("/home/u/.local").as_deref(), Some("resolves to /home/u/.local/bin or above it"));
        assert_eq!(
            g("/real/u/Library/Saved Application State").as_deref(),
            Some("resolves under /home/u/Library outside a synced cloud folder")
        );
        assert!(g("/home/u/Library/Keychains/login").is_some());
        for other_cache in ["/real/u/Library/Caches/x", "/real/u/Library/Caches", "/home/u/Library/Caches/go-build/ab", "/home/u/Library/Caches/Homebrew"] {
            assert_eq!(g(other_cache).as_deref(), Some("resolves under /home/u/Library outside a synced cloud folder"), "{other_cache}");
        }
        // A cloud drive's own folder says what it is, not that it is outside one.
        for drive in ["/real/u/Library/Mobile Documents/com~apple~CloudDocs", "/real/u/Library/CloudStorage"] {
            assert_eq!(g(drive), Some(format!("resolves to {drive}, a whole cloud drive or above it")));
        }
        assert_eq!(g("/home/u/Library/Mobile Documents/com~apple~CloudDocs/dotfiles"), None);
        assert_eq!(g("/home/u/Library/CloudStorage/Dropbox/dotfiles"), None);
        assert_eq!(g("/home/u/Library/Caches2"), Some("resolves under /home/u/Library outside a synced cloud folder".into()));
        assert_eq!(g("/home/u/.config/claude"), None);
        assert_eq!(g("/home/u/.config/claude/profiles/work"), None);
        assert_eq!(g("/home/u/.configs"), None, "a path-component prefix, not a string one");
        assert_eq!(g("/home/u/.cache").as_deref(), Some("resolves to /home/u/.cache or above it"), "#1900");
        assert_eq!(g("/home/u/.cache/x").as_deref(), Some("resolves under /home/u/.cache"));
        assert_eq!(g("/home/u/.claude"), None);
        assert_eq!(g("/home/u/.claude/projects"), None, "Claude Code's own dir is left to the state-dir checks");
    }

    #[test]
    fn a_root_inside_a_credentials_settings_or_startup_dir_is_left_out() {
        // #1888: refused when the root is, holds or sits inside one of them,
        // with names matched as the case-insensitive volume compares them.
        let g = |p: &str| guarded_home_dir(Path::new(p), "/home/u", Path::new("/real/u"), false);
        for inside in [
            "/home/u/.ssh/config.d",
            "/real/u/.ssh/keys",
            "/home/u/.gnupg/private-keys-v1.d",
            "/home/u/.config/gh/x",
            "/home/u/.config/git/hooks",
            "/home/u/.config/fish/conf.d",
            "/home/u/.config/gcloud",
            "/home/u/.config/gcloud/configurations",
            "/home/u/.config/op",
            "/home/u/.config/nvim",
            "/home/u/.aws/sso",
            "/home/u/.kube/cache",
            "/home/u/.docker/contexts",
            "/home/u/.codex/sessions",
            "/home/u/.octopush/state",
            "/home/u/.octopush-keys/x",
            "/home/u/Library/Application Support/octopush/x",
            "/home/u/.cargo/registry",
            "/home/u/.cargo/bin",
            "/home/u/.gradle/init.d",
            "/home/u/.m2/repository",
            "/home/u/go/bin",
            "/home/u/.local/bin",
            "/home/u/.rustup/toolchains",
            "/home/u/.nvm/versions",
            "/home/u/.oh-my-zsh/custom",
            "/home/u/Applications/Tool.app",
            "/home/u/Documents",
            "/home/u/Documents/dotfiles/claude",
            "/home/u/Library/LaunchAgents/x",
            "/home/u/Library/Keychains/login",
            // Matched without case, as the volume compares names.
            "/home/u/.SSH/config.d",
            "/home/u/.Config/Fish/conf.d",
            "/home/u/library/launchagents",
            "/home/u/LIBRARY/caches/x",
            "/home/u/documents/x",
            // The startup, plugin and package dirs a shell, editor, REPL or
            // later build runs from, and the shared cache (#1900).
            "/home/u/.zsh/functions",
            "/home/u/.vim/plugin",
            "/home/u/.emacs.d",
            "/home/u/.emacs.d/lisp",
            "/home/u/.vscode/extensions",
            "/home/u/.git-templates/hooks",
            "/home/u/.ipython/profile_default/startup",
            "/home/u/.hammerspoon",
            "/home/u/.tmux/plugins",
            "/home/u/.npm",
            "/home/u/.npm/_npx",
            "/home/u/.cache",
            "/home/u/.cache/pre-commit",
            "/home/u/.yarn/bin",
            "/home/u/.sdkman/etc",
            "/home/u/.local/lib",
            "/home/u/.local/lib/python3.12/site-packages",
            "/home/u/.deno/gen",
            "/home/u/.VSCode/Extensions",
            "/home/u/.local/share/chezmoi",
            "/home/u/.local/share/chezmoi/dot_claude",
        ] {
            assert!(g(inside).is_some(), "{inside} must be refused");
        }
        for holds in ["/home/u/.config", "/home/u/.local", "/home/u/.local/share"] {
            assert!(g(holds).unwrap().ends_with("or above it"), "{holds}: {:?}", g(holds));
        }
        // The folders in ~/.octopush where Octopush puts projects hold
        // ordinary work (#1830, #1948), and Claude Code's own dirs are left
        // to the state-dir checks.
        for open in [
            "/home/u/.octopush/projects/app",
            "/home/u/.octopush/projects/app/.octopus-worktrees/ws",
            "/home/u/.octopush/sketchbook",
            "/home/u/.octopush/sketchbook/app",
            "/home/u/.octopush/.octopus-worktrees/ws",
            "/home/u/.claude/projects",
            "/home/u/.config/claude",
            "/home/u/dotfiles/claude",
            "/home/u/Library/Mobile Documents/com~apple~CloudDocs/dotfiles/claude",
        ] {
            assert_eq!(g(open), None, "{open}");
        }
        for around in ["/home/u/.octopush/projects", "/home/u/.octopush/.octopus-worktrees", "/home/u/.octopush/sketchbook-old", "/home/u/.octopush"] {
            assert!(g(around).is_some(), "{around} is no project");
        }
        // A provider's own folder in iCloud Drive or a cloud-storage folder,
        // or one holding it, would hold everything it syncs.
        for synced in [
            "/home/u/Library/Mobile Documents",
            "/home/u/Library/Mobile Documents/com~apple~CloudDocs",
            "/home/u/Library/Mobile Documents/iCloud~md~obsidian",
            "/home/u/Library/CloudStorage",
            "/home/u/Library/CloudStorage/Dropbox",
            "/home/u/Library/CloudStorage/GoogleDrive-x",
        ] {
            assert!(g(synced).is_some(), "{synced} must be refused");
        }
        // A folder in one is left to the root's kind (`allowed_parent`).
        for folder in ["/home/u/Library/CloudStorage/Dropbox/claude", "/home/u/Library/Mobile Documents/com~apple~CloudDocs/config/claude"] {
            assert_eq!(g(folder), None, "{folder}");
        }
        // Outside home: apps, Homebrew, `/usr/local`, `/Library`, and the
        // other names macOS gives home's files (#1900).
        for closed in [
            "/Applications",
            "/Applications/Tool.app/Contents",
            "/opt/homebrew",
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "/usr",
            "/opt",
            "/Library/LaunchDaemons",
            "/library/keychains",
            "/System/Volumes/Data/Users/u/.ssh",
            "/System/Volumes/Data/Users/u/.claude",
            "/system/volumes/data/home/u",
            "/.vol/16777220/2",
        ] {
            assert!(guarded_system_dir(Path::new(closed)).is_some(), "{closed} must be refused");
        }
        for fine in ["/private/tmp/x", "/private/var/folders/ab/cd/T/x", "/Volumes/Disk/claude", "/home/u/x"] {
            assert_eq!(guarded_system_dir(Path::new(fine)), None, "{fine}");
        }
        // A Git folder, or a bare repo's hooks.
        for git in ["/home/u/src/app/.git/hooks", "/home/u/dotfiles/.git", "/home/u/x/.GIT/info", "/home/u/repo.git/hooks"] {
            assert!(in_git_dir(Path::new(git)), "{git}");
        }
        for fine in ["/home/u/.gitconfig.d", "/home/u/repo.git", "/home/u/src/hooks", "/home/u/.github/hooks"] {
            assert!(!in_git_dir(Path::new(fine)), "{fine}");
        }
    }

    #[test]
    #[cfg(unix)]
    fn a_claude_dir_linked_into_a_credentials_or_startup_dir_is_left_out() {
        use std::os::unix::fs::symlink;
        // The trigger of #1888: a state dir or `CLAUDE_CONFIG_DIR` that resolves
        // into a credentials dir would let a stage plant an ssh include, a fish
        // startup file or gcloud config that runs outside the sandbox.
        let dir = tempfile::tempdir().unwrap();
        let home = std::fs::canonicalize(dir.path()).unwrap();
        let h = home.to_string_lossy().into_owned();
        let targets = [
            ".ssh/config.d",
            ".gnupg/private-keys-v1.d",
            ".config/gh/x",
            ".config/git/hooks",
            ".config/fish/conf.d",
            ".aws/sso",
            ".codex/sessions",
            ".octopush/state",
            ".octopush-keys/x",
            ".cargo/registry",
            ".gradle/init.d",
            ".local/bin",
            "Documents/x",
            "Library/Caches/go-build",
            // #1900: startup and plugin dirs, the shared cache, a repo's hooks.
            ".zsh/functions",
            ".vscode/extensions",
            ".ipython/profile_default/startup",
            ".cache/x",
            ".local/lib/python3.12",
            "src/app/.git/hooks",
            // What chezmoi runs on its next apply.
            ".local/share/chezmoi/x",
        ];
        std::fs::create_dir(home.join(".claude")).unwrap();
        for (i, t) in targets.iter().enumerate() {
            std::fs::create_dir_all(home.join(t)).unwrap();
            let state = CLAUDE_STATE_DIRS[i % CLAUDE_STATE_DIRS.len()];
            let link = home.join(".claude").join(state);
            let _ = std::fs::remove_file(&link);
            symlink(home.join(t), &link).unwrap();
            let roots = assemble_write_roots(&[], Some(&h), None, None, current_uid(), &PrivateBases::default());
            let r = link.to_string_lossy().into_owned();
            assert!(!roots.subpaths.iter().any(|s| s == &r || Path::new(s).starts_with(home.join(t))), "{t}: {:?}", roots.subpaths);
            assert!(roots.refused.iter().any(|w| w.starts_with(&r)), "{t}: {:?}", roots.refused);
            std::fs::remove_file(&link).unwrap();
            // As the config dir, it takes its state dirs and files with it.
            let cfg = home.join(t).to_string_lossy().into_owned();
            let roots = assemble_write_roots(&[], Some(&h), None, Some(&cfg), current_uid(), &PrivateBases::default());
            assert!(roots.refused.iter().any(|w| w.starts_with(&cfg)), "{t}: {:?}", roots.refused);
            assert!(!roots.subpaths.iter().any(|s| s.starts_with(&cfg)), "{t}: {:?}", roots.subpaths);
            assert!(roots.files.is_empty() && roots.regexes.is_empty(), "{t}");
        }
        // #1900: a state dir linked anywhere else in home but a dotfiles
        // folder is left out; a config dir the user names there is not.
        for t in ["Desktop/claude", "Downloads/x", "src/other-repo", "elsewhere"] {
            std::fs::create_dir_all(home.join(t)).unwrap();
            let link = home.join(".claude/debug");
            symlink(home.join(t), &link).unwrap();
            let roots = assemble_write_roots(&[], Some(&h), None, None, current_uid(), &PrivateBases::default());
            let r = link.to_string_lossy().into_owned();
            assert!(!roots.subpaths.iter().any(|s| s == &r || Path::new(s).starts_with(home.join(t))), "{t}: {:?}", roots.subpaths);
            // Neither the link nor the folder it leads to can be replaced.
            for pin in [r.clone(), home.join(t).to_string_lossy().into_owned()] {
                assert!(roots.system_roots.contains(&pin), "{pin}: {:?}", roots.system_roots);
            }
            let why = format!("{r} resolves to {}, outside its Claude Code folder", home.join(t).display());
            assert!(roots.refused.iter().any(|w| w.starts_with(&why) && w.ends_with(RootKind::StateDir(&[]).fix())), "{t}: {:?}", roots.refused);
            std::fs::remove_file(&link).unwrap();
            let cfg = home.join(t).to_string_lossy().into_owned();
            let roots = assemble_write_roots(&[], Some(&h), None, Some(&cfg), current_uid(), &PrivateBases::default());
            assert!(roots.refused.is_empty(), "{t}: {:?}", roots.refused);
        }
        // Pinned in the profile too, and where a link leads that isn't made yet.
        symlink(home.join("src/other-repo/new"), home.join(".claude/debug")).unwrap();
        let (profile, refused) = profile_and_refusals_for(Some(&h), None, None, None, &[], &[]).unwrap();
        assert!(refused.len() == 1 && refused[0].contains("doesn't resolve"), "{refused:?}");
        let denies = &profile[profile.find("(deny file-write*\n").unwrap()..];
        for pin in [format!("{h}/.claude/debug"), format!("{h}/src/other-repo/new")] {
            assert_eq!(denies.matches(&format!("(literal {})", sbpl_string(&pin))).count(), 2, "{pin}");
        }
        std::fs::remove_file(home.join(".claude/debug")).unwrap();
        // Linked into one, it is granted; never the folder itself, nor a
        // folder that can be a whole cloud drive.
        for (t, ok) in [
            ("dotfiles/claude-debug", true),
            ("code/.DotFiles/debug", true),
            ("Library/CloudStorage/Dropbox/claude/debug", true),
            ("dotfiles", false),
            ("Library/CloudStorage/Dropbox/dotfiles", false),
            ("Library/CloudStorage/GoogleDrive-x/My Drive", false),
        ] {
            std::fs::create_dir_all(home.join(t)).unwrap();
            let link = home.join(".claude/debug");
            symlink(home.join(t), &link).unwrap();
            let roots = assemble_write_roots(&[], Some(&h), None, None, current_uid(), &PrivateBases::default());
            let real = home.join(t).to_string_lossy().into_owned();
            assert_eq!(roots.subpaths.contains(&real), ok, "{t}: {:?}", roots.refused);
            std::fs::remove_file(&link).unwrap();
        }
        // Octopush's projects folder is ordinary work (#1830).
        std::fs::create_dir_all(home.join(".octopush/projects/app")).unwrap();
        let cfg = home.join(".octopush/projects/app/claude").to_string_lossy().into_owned();
        let roots = assemble_write_roots(&[], Some(&h), None, Some(&cfg), current_uid(), &PrivateBases::default());
        assert!(roots.refused.is_empty(), "{:?}", roots.refused);
        assert!(roots.subpaths.contains(&format!("{cfg}/projects")));
    }

    #[test]
    #[cfg(unix)]
    fn a_tmpdir_or_an_alias_never_opens_claude_or_a_closed_place() {
        use std::os::unix::fs::symlink;
        // #1900, from the review of #1892.
        let dir = tempfile::tempdir().unwrap();
        let home = std::fs::canonicalize(dir.path()).unwrap();
        let h = home.to_string_lossy().into_owned();
        for d in [".claude/projects", ".ssh", "alt", "dotfiles/claude", "dotfiles/skills"] {
            std::fs::create_dir_all(home.join(d)).unwrap();
        }
        let assemble = |tmpdir: Option<&str>, config: Option<&str>| {
            assemble_write_roots(&[], Some(&h), tmpdir, config, current_uid(), &PrivateBases::default())
        };
        let refused = |roots: &WriteRoots, root: &str, why: &str| {
            assert!(!roots.subpaths.iter().any(|s| s == root), "{root}: {:?}", roots.subpaths);
            assert!(roots.refused.iter().any(|w| w.starts_with(root) && w.contains(why)), "{root}: {:?}", roots.refused);
        };
        // A `$TMPDIR` of `~/.claude`, or in it, would let a stage create
        // `.credentials.json` or plant config: `.claude` is closed to it.
        for t in [format!("{h}/.claude"), format!("{h}/.claude/new"), format!("{h}/.claude/projects/x")] {
            let roots = assemble(Some(t.as_str()), None);
            refused(&roots, &t, &format!("{h}/.claude"));
            assert!(roots.subpaths.contains(&format!("{h}/.claude/projects")), "the state dirs stay");
        }
        // Nor one where a config entry of Claude Code's leads, by either of
        // the names that folder has.
        symlink(home.join("dotfiles/skills"), home.join(".claude/skills")).unwrap();
        for t in [format!("{h}/dotfiles/skills"), format!("{DATA_VOLUME}{h}/dotfiles/skills")] {
            refused(&assemble(Some(t.as_str()), None), &t, "overlaps");
        }
        // The data volume's other name for `~/.ssh`: refused, and nothing is
        // made in it.
        let alias = format!("{DATA_VOLUME}{h}/.ssh");
        let roots = assemble(None, Some(alias.as_str()));
        assert!(roots.refused.iter().any(|w| w.starts_with(&alias)), "{:?}", roots.refused);
        assert!(!roots.subpaths.iter().any(|s| s.contains(".ssh")), "{:?}", roots.subpaths);
        ensure_home_roots(&h, Some(&alias));
        assert_eq!(std::fs::read_dir(home.join(".ssh")).unwrap().count(), 0, "nothing made in ~/.ssh");
        // Where `~/.claude` is a link, the folder it leads to is closed to a
        // `$TMPDIR` too.
        std::fs::remove_dir_all(home.join(".claude")).unwrap();
        symlink(home.join("dotfiles/claude"), home.join(".claude")).unwrap();
        for t in [format!("{h}/dotfiles"), format!("{h}/dotfiles/claude"), format!("{h}/dotfiles/claude/new"), format!("{h}/.claude/new")] {
            refused(&assemble(Some(t.as_str()), None), &t, "claude");
        }
        assert!(assemble(Some(format!("{h}/alt").as_str()), None).refused.is_empty());
    }

    #[test]
    fn a_state_dir_conflict_is_found_through_the_data_volumes_other_name() {
        // Either side can come by it: the root (as given or as its realpath)
        // or the config dir. Nothing here exists, so nothing is resolved.
        let bases = ["/home/u/.claude".to_string()];
        let alias = |p: &str| format!("{DATA_VOLUME}{p}");
        let conflict = |real: String, bases: &[String]| claude_state_dir_conflict("/r", &["/r".to_string(), real], bases, &[]);
        for real in [
            "/home/u/.claude/skills",
            "/home/u/.claude/skills/x",
            "/home/u/.claude/settings.json",
            "/home/u/.claude",
            "/home/u",
            // As the volume compares names, too.
            "/home/u/.claude/Skills",
        ] {
            assert!(conflict(real.to_string(), &bases).is_some(), "{real}");
            assert!(conflict(alias(real), &bases).is_some(), "{real} by its other name");
            assert!(conflict(real.to_string(), &[alias("/home/u/.claude")]).is_some(), "{real} beside a config dir by its other name");
        }
        for fine in ["/home/u/.claude/projects", "/home/u/.claude/skills-old", "/home/u/dotfiles/x"] {
            assert_eq!(conflict(fine.to_string(), &bases), None, "{fine}");
            assert_eq!(conflict(alias(fine), &bases), None, "{fine} by its other name");
        }
    }

    #[test]
    #[cfg(unix)]
    fn a_persons_own_link_to_a_claude_folder_keeps_working() {
        use std::os::unix::fs::symlink;
        // The setups people keep, each from its links to the rendered profile:
        // the link, where it leads, a `CLAUDE_CONFIG_DIR` and the state dir
        // that must be writable.
        let setups: &[(&str, &str, Option<&str>, &str)] = &[
            // `~/.claude` anywhere in home that isn't closed: only its state
            // dirs are granted.
            (".claude", "claude-config", None, "claude-config/projects"),
            (".claude", "Desktop/claude", None, "Desktop/claude/projects"),
            (".claude", "dotfiles/claude", None, "dotfiles/claude/projects"),
            (".claude", "code/Dotfiles/claude", None, "code/Dotfiles/claude/projects"),
            // GNU Stow's layout.
            (".claude", "dotfiles/claude/.claude", None, "dotfiles/claude/.claude/projects"),
            (".claude", ".config/claude", None, ".config/claude/projects"),
            (".claude", "Dropbox/claude", None, "Dropbox/claude/projects"),
            (".claude", "Library/CloudStorage/Dropbox/claude", None, "Library/CloudStorage/Dropbox/claude/projects"),
            (
                ".claude",
                "Library/Mobile Documents/com~apple~CloudDocs/claude",
                None,
                "Library/Mobile Documents/com~apple~CloudDocs/claude/projects",
            ),
            // A config dir named through a link, at its end or above it.
            (".claude", "claude-config", Some(".claude"), "claude-config/projects"),
            ("claude-work", "plain/claude", Some("claude-work"), "plain/claude/projects"),
            (".config", "dotfiles/config", Some(".config/claude"), "dotfiles/config/claude/projects"),
            (".config", "plain/config", Some(".config/claude"), "plain/config/claude/projects"),
            ("claude-work", ".claude", Some("claude-work"), ".claude/projects"),
            // One state dir on its own, and one two accounts share.
            (".claude/projects", "code/.dotfiles/claude/projects", None, "code/.dotfiles/claude/projects"),
            ("claude-work/projects", ".claude/projects", Some("claude-work"), ".claude/projects"),
        ];
        for (link, target, config, state) in setups {
            let dir = tempfile::tempdir().unwrap();
            let home = std::fs::canonicalize(dir.path()).unwrap();
            let h = home.to_string_lossy().into_owned();
            std::fs::create_dir_all(home.join(target)).unwrap();
            std::fs::create_dir_all(home.join(link).parent().unwrap()).unwrap();
            symlink(home.join(target), home.join(link)).unwrap();
            let config = config.map(|c| format!("{h}/{c}"));
            ensure_home_roots(&h, config.as_deref());
            let (profile, refused) = profile_and_refusals_for(Some(&h), None, config.as_deref(), None, &[], &[]).unwrap();
            assert!(refused.is_empty(), "{link} -> {target}: {refused:?}");
            assert!(home.join(state).is_dir(), "{link} -> {target}: {state} was made");
            let grant = profile.find(&format!("(subpath {})", sbpl_string(&format!("{h}/{state}")))).unwrap_or(usize::MAX);
            assert!(grant < profile.find("(deny file-write*\n").unwrap(), "{link} -> {target}: {state} is writable");
            // Its config stays shut there, and nothing beside its state opens.
            let claude = Path::new(state).parent().unwrap().to_string_lossy();
            if !link.ends_with("projects") {
                let skills = format!("(subpath {})", sbpl_string(&format!("{h}/{claude}/skills")));
                assert!(profile.find(&skills).unwrap() > grant, "{link} -> {target}: skills stay denied");
            }
            assert!(!profile.contains(&format!("(subpath {})", sbpl_string(&format!("{h}/{claude}")))), "{link} -> {target}");
        }
        // Two accounts share a state dir, never a folder inside one, which a
        // stage could have made.
        let dir = tempfile::tempdir().unwrap();
        let home = std::fs::canonicalize(dir.path()).unwrap();
        let (h, cfg) = (home.to_string_lossy().into_owned(), home.join("claude-work").to_string_lossy().into_owned());
        std::fs::create_dir_all(home.join(".claude/projects/-ws")).unwrap();
        std::fs::create_dir_all(home.join("claude-work")).unwrap();
        symlink(home.join(".claude/projects/-ws"), home.join("claude-work/projects")).unwrap();
        let roots = assemble_write_roots(&[], Some(&h), None, Some(&cfg), current_uid(), &PrivateBases::default());
        assert!(roots.refused.len() == 1 && roots.refused[0].starts_with(&format!("{cfg}/projects ")), "{:?}", roots.refused);
        assert!(!roots.subpaths.iter().any(|s| s.contains("projects")), "{:?}", roots.subpaths);
        // The same where `~/.claude` is a link itself.
        std::fs::rename(home.join(".claude"), home.join("claude-config")).unwrap();
        symlink(home.join("claude-config"), home.join(".claude")).unwrap();
        std::fs::remove_file(home.join("claude-work/projects")).unwrap();
        symlink(home.join(".claude/projects"), home.join("claude-work/projects")).unwrap();
        let roots = assemble_write_roots(&[], Some(&h), None, Some(&cfg), current_uid(), &PrivateBases::default());
        assert!(roots.refused.is_empty() && roots.subpaths.contains(&format!("{h}/claude-config/projects")), "{:?}", roots.refused);
    }

    /// Whether the deny rules of the rendered `profile` match `path`.
    #[cfg(unix)]
    fn profile_denies(profile: &str, path: &str) -> bool {
        let denies = &profile[profile.find("(deny file-write*\n").unwrap()..profile.find("(deny file-link\n").unwrap()];
        denies.lines().filter_map(|l| l.strip_prefix("  (")?.split_once(' ')).any(|(kind, value)| {
            let value = sbpl_strings(value).concat();
            match kind {
                "literal" => path == value,
                "subpath" => Path::new(path).starts_with(&value),
                _ => regex::Regex::new(&value).unwrap().is_match(path),
            }
        })
    }

    /// A home under `base` for a mission around Claude Code's config: `files`
    /// made in it, then `links` (each `(link, target)`, both under home, the
    /// target made as a folder unless it is there or ends in `?`). Each is a
    /// relative link, up to home and down again.
    #[cfg(unix)]
    fn linked_home(base: &Path, files: &[&str], links: &[(&str, &str)]) -> PathBuf {
        let home = base.join(format!("h{}", std::fs::read_dir(base).unwrap().count()));
        std::fs::create_dir(&home).unwrap();
        for f in files {
            std::fs::create_dir_all(home.join(f).parent().unwrap()).unwrap();
            std::fs::write(home.join(f), "x").unwrap();
        }
        for (link, target) in links {
            let up: PathBuf = Path::new(link).components().skip(1).map(|_| std::path::Component::ParentDir).collect();
            let link = home.join(link);
            std::fs::create_dir_all(link.parent().unwrap()).unwrap();
            let to = target.trim_end_matches('?');
            if !target.ends_with('?') && !home.join(to).exists() {
                std::fs::create_dir_all(home.join(to)).unwrap();
            }
            std::os::unix::fs::symlink(up.join(to), &link).unwrap();
        }
        home
    }

    #[test]
    #[cfg(unix)]
    fn a_mission_around_claude_codes_folders_keeps_them_as_they_are() {
        let dir = tempfile::tempdir().unwrap();
        let base = std::fs::canonicalize(dir.path()).unwrap();
        // The profile of a mission in `ws` of that home, and whether it denies
        // each place.
        let check = |home: &Path, ws: &str, tmpdir: Option<&str>, config: Option<&str>, shut: &[&str], open: &[&str]| {
            let at = |rel: &str| home.join(rel).to_string_lossy().into_owned();
            let (tmpdir, config) = (tmpdir.map(at), config.map(at));
            for d in [at(ws)].iter().chain(&tmpdir).chain(&config) {
                std::fs::create_dir_all(d).unwrap();
            }
            ensure_home_roots(home.to_str().unwrap(), config.as_deref());
            let (profile, _) = profile_and_refusals_for(home.to_str(), tmpdir.as_deref(), config.as_deref(), None, &[at(ws)], &[]).unwrap();
            for (rel, denied) in shut.iter().map(|r| (r, true)).chain(open.iter().map(|r| (r, false))) {
                assert_eq!(profile_denies(&profile, &at(rel)), denied, "{ws}: {rel}");
            }
        };
        // A dotfiles repo in Stow's layout, two folders deep: the folder
        // between and the mission's own can't be moved away, nor any config
        // written, in any case, whether it is there or not.
        // The same where a name isn't plain ASCII: in the home's path, on the
        // way to the config dir and in it, none of which closes what is beside.
        let accented = base.join("cafetería");
        std::fs::create_dir(&accented).unwrap();
        for (base, between) in [(&base, "claude"), (&accented, "claude"), (&base, "configuración")] {
            let c = &format!("dotfiles/{between}/.claude");
            let files = ["settings.json", "statusline.sh", ".credentials.json", "configuración/x.sh"].map(|f| format!("{c}/{f}"));
            let home = linked_home(base, &files.each_ref().map(String::as_str), &[(".claude", c)]);
            let inside = |names: &[&str]| names.iter().map(|n| format!("{c}/{n}")).collect::<Vec<_>>();
            let shut = inside(&["settings.json", "statusline.sh", "agents/a.md", "Agents/a.md", "Hooks/pre.sh", "Settings.local.json", "claude.md", "Policy-limits.json", "configuración", "configuración/x.sh", "projects", "projects/-ws/Memory/MEMORY.md"]);
            let open = inside(&["projects/-ws/s.jsonl", ".credentials.json", ".oauth_refresh.lock", "notes.md"]);
            let between = format!("dotfiles/{between}");
            let notes = format!("{between}/notes.md");
            let shut: Vec<&str> = ["dotfiles", &between, c].into_iter().chain(shut.iter().map(String::as_str)).collect();
            let open: Vec<&str> = ["dotfiles/README.md", "dotfiles/zsh/rc", "dotfiles/node_modules/a/i.js", &notes].into_iter().chain(open.iter().map(String::as_str)).collect();
            check(&home, "dotfiles", None, None, &shut, &open);
            // The same for `~/.claude` when a `CLAUDE_CONFIG_DIR` is set.
            check(&home, "dotfiles", None, Some("claude-work"), &shut, &open);
        }
        // Entries linked on their own, one to a place not made yet: closed
        // where they lead, that place in any case.
        let links = [(".claude/settings.json", "dotfiles/ai/settings.json"), (".claude/skills", "dotfiles/ai/skills"), (".claude/rules", "dotfiles/new/rules?")];
        let home = linked_home(&base, &["dotfiles/ai/settings.json"], &links);
        let shut = ["dotfiles", "dotfiles/ai", "dotfiles/ai/settings.json", "dotfiles/ai/skills/s/SKILL.md", "dotfiles/New", "dotfiles/New/rules", "dotfiles/new/Rules/r.md"];
        check(&home, "dotfiles", None, None, &shut, &["dotfiles/ai/notes.md", "dotfiles/newer/x"]);
        // So is a folder of the person's own naming, whose scripts the
        // settings may run.
        let home = linked_home(&base, &["dotfiles/claude/scripts/run.sh"], &[(".claude/scripts", "dotfiles/claude/scripts")]);
        let shut = ["dotfiles/claude", "dotfiles/claude/scripts/run.sh", "dotfiles/claude/Scripts/new.sh"];
        check(&home, "dotfiles", None, None, &shut, &["dotfiles/claude/x", "dotfiles/scripts/x"]);
        // Through a link inside the mission, which stays too, by its own
        // place whatever way the link before it takes there.
        let home = linked_home(&base, &[], &[("dotfiles/current", "dotfiles/v2"), (".claude/skills", "dotfiles/current/skills")]);
        check(&home, "dotfiles", None, None, &["dotfiles", "dotfiles/current", "dotfiles/v2", "dotfiles/v2/skills/s"], &["dotfiles/v2/x"]);
        // A hook linked on its own runs in every session; a skill's project
        // can still be worked on.
        let home = linked_home(&base, &["code/app/tools/pre.sh"], &[(".claude/hooks/pre.sh", "code/app/tools/pre.sh"), (".claude/skills/s", "code/app/skill")]);
        check(&home, "code/app", None, None, &["code/app/tools", "code/app/tools/pre.sh"], &["code/app/skill", "code/app/skill/SKILL.md", "code/app/tools/x"]);
        // A state dir that is left out, two folders deep in a project.
        let home = linked_home(&base, &[], &[(".claude/projects", "code/app/a/b/transcripts")]);
        check(&home, "code/app", None, None, &[".claude/projects", "code/app", "code/app/a", "code/app/a/b", "code/app/a/b/transcripts"], &["code/app/a/x"]);
        // A config dir two folders deep in `$TMPDIR`.
        let home = linked_home(&base, &[], &[]);
        let shut = ["tmp", "tmp/a", "tmp/a/claude-x", "tmp/a/claude-x/Skills/s", "tmp/a/claude-x/projects/p/memory/m"];
        check(&home, "code/app", Some("tmp"), Some("tmp/a/claude-x"), &shut, &["tmp/x", "tmp/a/x", "code/app", "code/app/x", "tmp/a/claude-x/.claude.json"]);
        // A command that isn't Claude Code's leaves it alone too, and keeps
        // its own state in `~/.claude`.
        let at = |rel: &str| home.join(rel).to_string_lossy().into_owned();
        let (tmpdir, config) = (at("tmp"), at("tmp/a/claude-x"));
        let config = ClaudeConfig { granted: None, kept: Some(&config) };
        let (profile, _) = profile_and_refusals_of(home.to_str(), Some(&tmpdir), config, None, &[at("code/app")], &[]).unwrap();
        assert!(profile_denies(&profile, &at("tmp/a")) && profile_denies(&profile, &at("tmp/a/claude-x/settings.json")));
        assert!(profile.contains(&format!("(subpath {})", sbpl_string(&at(".claude/projects")))) && !profile_denies(&profile, &at("tmp/x")));
    }

    #[test]
    #[cfg(unix)]
    fn linked_config_is_kept_whichever_of_its_two_names_a_place_comes_by() {
        // Nothing is at the data volume's name here, so a path through it
        // comes back as it is, as a realpath can on a Mac.
        let dir = tempfile::tempdir().unwrap();
        let base = std::fs::canonicalize(dir.path()).unwrap();
        let alias = |p: &str| format!("{DATA_VOLUME}{p}");
        let kept = |config: &str, ws: &str| claude_links(&[(config.to_string(), "~/.claude")], &[ws.to_string()], &[ws.to_string()]);
        let denies = |links: &ClaudeLinks, place: &str| {
            links.denies.deny_literals.iter().any(|l| l == place) || links.denies.deny_regexes.iter().any(|r| regex::Regex::new(r).unwrap().is_match(place))
        };
        // The config dir in the workspace, either of them by either name.
        let home = linked_home(&base, &["dotfiles/claude/settings.json"], &[]);
        let (ws, config) = (home.join("dotfiles").display().to_string(), home.join("dotfiles/claude").display().to_string());
        for (config, by) in [(&config, &ws), (&alias(&config), &ws), (&config, &alias(&ws)), (&alias(&config), &alias(&ws))] {
            let links = kept(config, by).unwrap();
            assert_eq!(links.note, Some(cant_edit("~/.claude leads into this workspace", "it")), "{config} in {by}");
            // By the name at `/`, and by the one the workspace is granted by.
            for name in [&ws, by] {
                for shut in ["", "/claude", "/claude/settings.json", "/claude/Agents/a.md"] {
                    assert!(denies(&links, &format!("{name}{shut}")), "{config} in {by}: {name}{shut}");
                }
                assert!(!denies(&links, &format!("{name}/README.md")), "{config} in {by}: {name}");
            }
            // A command's output may name it at `/`, and Git is asked where the
            // workspace really is.
            let line = format!("rm: {ws}/claude/settings.json: Operation not permitted");
            assert!(links.closed.iter().any(|c| c.named().unwrap().is_match(&line)), "{config} in {by}");
            assert!(!links.closed.is_empty() && links.closed.iter().all(|c| c.mission == Path::new(by)), "{by}");
        }
        assert!(kept(&alias(&config), &config).unwrap_err().starts_with("~/.claude is this whole workspace"));
        // Entries whose own links are written through that name, a state dir
        // among them, in the profile of a workspace by either name. One that
        // macOS doesn't show at `/` is granted by the data volume's alone.
        std::fs::create_dir_all(home.join(".claude")).unwrap();
        for (entry, to) in [("skills", "skills"), ("projects", "transcripts")] {
            std::os::unix::fs::symlink(alias(&format!("{ws}/{to}")), home.join(".claude").join(entry)).unwrap();
        }
        for by in [&ws, &alias(&ws)] {
            let (profile, told) = profile_and_refusals_for(home.to_str(), None, None, None, std::slice::from_ref(by), &[]).unwrap();
            assert!(told.contains(&cant_edit("~/.claude/skills leads into this workspace", "it")), "{by}: {told:?}");
            assert!(profile.contains(&format!("(subpath {})", sbpl_string(by))), "{by}");
            for shut in ["skills", "skills/s/SKILL.md", "Skills/s", "transcripts", "transcripts/-ws/Memory/m.md"] {
                assert!(profile_denies(&profile, &format!("{by}/{shut}")), "{by}: {shut}");
            }
            for open in ["claude/x", "transcripts/-ws/s.jsonl"] {
                assert!(!profile_denies(&profile, &format!("{by}/{open}")), "{by}: {open}");
            }
        }
    }

    /// The denies of [`claude_links`] with rules of its own for each place and
    /// each of its names, as they were before they were kept short.
    #[cfg(unix)]
    fn one_by_one(dirs: &[(String, &str)], write_roots: &[String]) -> WriteRules {
        let mut denies = WriteRules::default();
        for (dir, name, entry) in dirs.iter().flat_map(|(d, _)| claude_entries(Path::new(d)).into_iter().map(move |(n, e)| (Path::new(d), n, e))) {
            let trail = link_trail(&dir.join(&name));
            for (place, given) in trail.iter().flat_map(|p| write_roots.iter().map(move |r| (p, Path::new(r)))) {
                let root = unaliased(given);
                let names = |p: &Path| match within_folded(given, Path::new(DATA_VOLUME)) {
                    true => vec![p.to_path_buf(), on_data_volume(p)],
                    false => vec![p.to_path_buf()],
                };
                for up in place.ancestors().take_while(|p| within_folded(p, &root)) {
                    for at in names(up) {
                        if !within_folded(&root, up) {
                            denies.deny_regexes.push(format!("^{}$", ci_path_regex(&at)));
                        }
                        denies.deny_literals.push(at.to_string_lossy().into_owned());
                    }
                }
                if !within_folded(place, &root) || within_folded(&root, place) || Some(place) != trail.last() {
                    continue;
                }
                for end in names(place).iter().map(|p| ci_path_regex(p)) {
                    match entry {
                        ClaudeEntry::State if name.as_os_str() == "projects" => {
                            denies.deny_regexes.push(format!("^{end}/[^/]+/{}(/|$)", ci_regex("memory")));
                        }
                        ClaudeEntry::State => {}
                        _ => denies.deny_regexes.push(format!("^{end}(/|$)")),
                    }
                }
            }
        }
        denies.dedup();
        denies
    }

    #[test]
    #[cfg(unix)]
    fn the_short_rules_shut_and_open_what_one_for_each_place_did() {
        use unicode_normalization::UnicodeNormalization;
        let dir = tempfile::tempdir().unwrap();
        let base = std::fs::canonicalize(dir.path()).unwrap();
        let c = "dotfiles/m\u{e1}s/claude";
        let own = [
            "settings.json", "statusline.sh", "my script.sh", "Revisio\u{301}n.txt", "a+b (c).md", "stra\u{df}e", "hooks/pre.sh", "hooks/lib/x.sh",
            "agents/a.md", "skills/s/SKILL.md", "projects/-ws/s.jsonl", "tasks/t.json",
        ];
        let files: Vec<String> = own.iter().map(|f| format!("{c}/{f}")).chain(["dotfiles/README.md", "dotfiles/bin/run.sh"].map(String::from)).collect();
        // The config dir in the workspace, with links of its own to more of it.
        let (tools, post, plans) = (format!("{c}/tools"), format!("{c}/hooks/post.sh"), format!("{c}/plans"));
        let links = [(".claude", c), (&*tools, "dotfiles/lib/tools"), (&*post, "dotfiles/bin/run.sh"), (&*plans, "dotfiles/state/plans")];
        let home = linked_home(&base, &files.iter().map(String::as_str).collect::<Vec<_>>(), &links);
        let at = |rel: &str| home.join(rel).display().to_string();
        let alias = |p: String| format!("{DATA_VOLUME}{p}");
        let dirs = claude_shown_dirs(home.to_str().unwrap(), None);
        // What is there, what isn't yet, what is beside, and the way to them.
        let there = files.iter().cloned().chain([tools.clone(), post.clone(), plans.clone()]);
        let new = ["CLAUDE.md", "commands/x.md", "notes.md", "tools/t.sh", "projects/-ws/memory/m.md", "projects/memory", "settings.json.bak", "skills-old/s", ".credentials.json"];
        let beside = ["dotfiles/lib/tools/t.sh", "dotfiles/lib/x", "dotfiles/state/plans/p.md", "dotfiles/state/x", "dotfiles/mas/claude/settings.json", "other/claude/settings.json"];
        let mut paths: std::collections::BTreeSet<String> = Default::default();
        for rel in there.chain(new.iter().map(|n| format!("{c}/{n}"))).chain(beside.map(String::from)) {
            for up in Path::new(&at(&rel)).ancestors().take_while(|p| p.starts_with(&home)) {
                let up = up.display().to_string();
                for p in [up.clone(), format!("{up}/x"), format!("{up}x"), up.to_uppercase(), up.nfd().collect(), up.nfc().collect()] {
                    paths.extend([alias(p.clone()), format!("{}{p}", DATA_VOLUME.to_lowercase()), p]);
                }
            }
        }
        let ws = at("dotfiles");
        for roots in [
            vec![ws.clone()],
            vec![alias(ws.clone())],
            // By both names, whichever comes last.
            vec![ws.clone(), alias(ws.clone())],
            vec![alias(ws.clone()), ws.clone()],
            // One in the other, granted by the other name.
            vec![ws.clone(), alias(at(&format!("{c}/hooks")))],
            vec![at("dotfiles/m\u{e1}s"), at("dotfiles/bin")],
        ] {
            let shut_by = |rules: WriteRules| {
                let regexes: Vec<regex::Regex> = rules.deny_regexes.iter().map(|r| regex::Regex::new(r).unwrap()).collect();
                paths.iter().filter(|p| rules.deny_literals.contains(p) || regexes.iter().any(|r| r.is_match(p))).cloned().collect::<Vec<_>>()
            };
            let short = claude_links(&dirs, &roots, std::slice::from_ref(&ws)).unwrap().denies;
            let long = one_by_one(&dirs, &roots);
            assert!(render_write_rules(&short).len() * 2 < render_write_rules(&long).len(), "{roots:?}");
            let shut = shut_by(short);
            assert_eq!(shut, shut_by(long), "{roots:?}");
            assert!(shut.len() > 100 && paths.len() - shut.len() > 100, "{roots:?}: {} of {}", shut.len(), paths.len());
        }
    }

    #[test]
    #[cfg(unix)]
    fn a_name_in_a_folder_has_the_trail_it_has_by_itself() {
        let dir = tempfile::tempdir().unwrap();
        let base = std::fs::canonicalize(dir.path()).unwrap();
        let files = ["repo/v2/claude/settings.json", "repo/v2/claude/revisi\u{f3}n.sh", "repo/v2/claude/lib/x", "repo/shared.json"];
        // Two links on the way to the folder, and in it a link to a file, to a
        // folder, through another link and to nothing.
        let links = [
            ("repo/current", "repo/v2"),
            (".claude", "repo/current/claude"),
            ("repo/v2/claude/shared.json", "repo/shared.json"),
            ("repo/v2/claude/tools", "repo/current/claude/lib"),
            ("repo/v2/claude/late.json", "repo/none/late.json?"),
        ];
        let home = linked_home(&base, &files, &links);
        let mut seen = 0;
        for folder in [".claude", "repo/current/claude", "repo/v2/claude", ".claude/tools", ".claude/lib"].map(|d| home.join(d)) {
            let way = link_trail(&folder);
            for name in std::fs::read_dir(&folder).unwrap().map(|e| PathBuf::from(e.unwrap().file_name())) {
                assert_eq!(link_trail_in(&folder, &name, &way), link_trail(&folder.join(&name)), "{} in {}", name.display(), folder.display());
                seen += 1;
            }
            // One that isn't there any more.
            assert_eq!(link_trail_in(&folder, Path::new("gone"), &way), link_trail(&folder.join("gone")));
        }
        assert_eq!(seen, 3 * 6 + 2);
    }

    #[test]
    #[cfg(unix)]
    fn the_rules_follow_links_that_change_between_two_commands() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let base = std::fs::canonicalize(dir.path()).unwrap();
        let files = ["dotfiles/claude/run.sh", "dotfiles/claude/hooks/pre.sh", "dotfiles/bin/run.sh", "dotfiles/other/x.sh", "dotfiles/README.md"];
        let home = linked_home(&base, &files, &[(".claude", "dotfiles/claude")]);
        let at = |rel: &str| home.join(rel);
        let ws = at("dotfiles").display().to_string();
        let roots = [ws.clone(), format!("{DATA_VOLUME}{ws}")];
        let dirs = claude_shown_dirs(home.to_str().unwrap(), None);
        // What one command's rules shut, the same as with one for each place.
        let shut = |rel: &str| {
            let short = claude_links(&dirs, &roots, std::slice::from_ref(&ws)).unwrap().denies;
            let by = |rules: &WriteRules, place: &str| {
                rules.deny_literals.iter().any(|l| l == place) || rules.deny_regexes.iter().any(|r| regex::Regex::new(r).unwrap().is_match(place))
            };
            let long = one_by_one(&dirs, &roots);
            for place in files.iter().map(|f| f.to_string()).chain(["claude", "claude/hooks", "bin", "other", "other/settings.json"].map(|d| format!("dotfiles/{d}"))) {
                for place in [at(&place).display().to_string(), format!("{DATA_VOLUME}{}", at(&place).display())] {
                    assert_eq!(by(&short, &place), by(&long, &place), "{place}");
                }
            }
            by(&short, &at(rel).display().to_string())
        };
        assert!(shut("dotfiles/claude/run.sh") && !shut("dotfiles/bin/run.sh") && !shut("dotfiles/other/x.sh"));
        // One of the person's own becomes a link to a file beside the config.
        std::fs::remove_file(at("dotfiles/claude/run.sh")).unwrap();
        symlink(at("dotfiles/bin/run.sh"), at("dotfiles/claude/run.sh")).unwrap();
        assert!(shut("dotfiles/bin/run.sh") && shut("dotfiles/claude/run.sh"));
        // The hooks folder becomes a link to another one.
        std::fs::remove_dir_all(at("dotfiles/claude/hooks")).unwrap();
        symlink(at("dotfiles/other"), at("dotfiles/claude/hooks")).unwrap();
        assert!(shut("dotfiles/other/x.sh"));
        // And `~/.claude` leads somewhere else.
        std::fs::remove_file(at(".claude")).unwrap();
        symlink(at("dotfiles/other"), at(".claude")).unwrap();
        assert!(shut("dotfiles/other/settings.json") && !shut("dotfiles/bin/run.sh") && !shut("dotfiles/claude/run.sh"));
        // Back to a file of its own.
        std::fs::remove_file(at(".claude")).unwrap();
        symlink(at("dotfiles/claude"), at(".claude")).unwrap();
        std::fs::remove_file(at("dotfiles/claude/run.sh")).unwrap();
        std::fs::write(at("dotfiles/claude/run.sh"), "x").unwrap();
        assert!(shut("dotfiles/claude/run.sh") && !shut("dotfiles/bin/run.sh") && shut("dotfiles/other/x.sh"));
    }

    #[test]
    #[cfg(unix)]
    fn a_config_dir_full_of_the_persons_files_keeps_the_profile_short() {
        let dir = tempfile::tempdir().unwrap();
        let base = std::fs::canonicalize(dir.path()).unwrap();
        let home = linked_home(&base, &[], &[(".claude", "dotfiles/configuraci\u{f3}n/m\u{e1}s/claude")]);
        let c = home.join("dotfiles/configuraci\u{f3}n/m\u{e1}s/claude");
        std::fs::create_dir(c.join("hooks")).unwrap();
        let name = |n: usize| format!("{}-{n:04}.sh", ["my-script", "revisi\u{f3}n"][n % 2]);
        for n in 0..1000 {
            std::fs::write(c.join(name(n)), "").unwrap();
            std::fs::write(c.join("hooks").join(name(n)), "").unwrap();
        }
        // The workspace by the data volume's name, which is denied by both.
        let ws = format!("{DATA_VOLUME}{}/dotfiles", home.display());
        let profile = |ws: &str| profile_and_refusals_for(home.to_str(), None, None, None, &[ws.to_string()], &[]).unwrap().0;
        let full = profile(&ws);
        assert!(full.len() < 256 * 1024, "{} KB", full.len() / 1024);
        assert!(sbpl_strings(&full).iter().all(|s| s.len() <= SBPL_STRING_MAX), "macOS reads each");
        let dirs = claude_shown_dirs(home.to_str().unwrap(), None);
        let long = render_write_rules(&one_by_one(&dirs, std::slice::from_ref(&ws))).len();
        assert!(long > ARGS_MAX, "a rule for each place: {} KB", long / 1024);
        // The rest of a profile leaves these rules the room they count on.
        assert!(profile(&home.join("code").display().to_string()).len() < 128 * 1024);
        let denies = claude_links(&dirs, std::slice::from_ref(&ws), std::slice::from_ref(&ws)).unwrap().denies;
        assert!(denies.deny_regexes.iter().all(|r| r.len() < NAMES_MAX + 1024), "none takes them all");
        let shut = |rel: &str| profile_denies(&full, &format!("{ws}/configuraci\u{f3}n/m\u{e1}s/claude/{rel}"));
        assert!([0, 1, 499, 500, 998, 999].iter().all(|n| shut(&name(*n)) && shut(&format!("hooks/{}", name(*n)))));
        assert!(!shut("my-script-1000.sh") && !shut("projects/-ws/s.jsonl"));
    }

    /// `n` names of `long` of `letters`, always the same ones.
    #[cfg(unix)]
    fn names_of(letters: &str, long: usize, n: usize) -> Vec<String> {
        let mut seed = 7u64;
        let mut letter = || {
            seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
            char::from(letters.as_bytes()[(seed >> 33) as usize % letters.len()])
        };
        (0..n).map(|_| (0..long).map(|_| letter()).collect()).collect()
    }

    /// Names of 17 characters that share little, which take macOS more room
    /// than others as long, and how many of them a config dir may hold.
    #[cfg(unix)]
    fn unlike_names(n: usize) -> Vec<String> {
        names_of("abcdefghijklmnopqrstuvwxyz0123456789-_", 14, n).into_iter().map(|n| n + ".sh").collect()
    }
    #[cfg(unix)]
    const UNLIKE_MAX: usize = 1750;

    #[test]
    #[cfg(unix)]
    fn as_many_places_are_let_through_as_macos_takes_in_one_profile() {
        let kept = |names: Vec<String>, other: bool| {
            let folder = Path::new("/Users/u/dotfiles/claude");
            KeptPlaces { trees: names.iter().map(|n| (folder.join(n), other)).collect(), ..KeptPlaces::default() }.compiled()
        };
        // What a Mac (macOS 15.8.3) made of names like these: never more than
        // is counted, and not much less.
        let letters = "abcdefghijlmnopqrtuvwxyz";
        for (what, names, took) in [
            ("unlike", unlike_names(2750), 69_209),
            ("unlike", unlike_names(5000), 124_663),
            ("alike", (0..5000).map(|n| format!("script-{n:04}.sh")).collect(), 67_757),
            ("short", names_of(letters, 8, 100), 1_593),
            ("long", names_of(letters, 34, 100), 4_180),
            ("longer", names_of(letters, 68, 100), 7_732),
            ("of two letters", names_of("sk", 17, 100), 2_224),
        ] {
            let counted = kept(names, false);
            assert!(counted >= took && counted < took + took / 4 + 100, "{what}: {counted} for {took}");
        }
        assert!(kept(unlike_names(1500), true) >= 76_083, "by both names");
        assert!(kept(unlike_names(UNLIKE_MAX), false) < LINKS_COMPILED_MAX && kept(unlike_names(UNLIKE_MAX + 250), false) > LINKS_COMPILED_MAX);
        // One in a closed folder takes nothing.
        let mut one = KeptPlaces::default();
        one.trees.insert("/w/claude/hooks".into(), false);
        let before = one.compiled();
        one.trees.insert("/w/claude/hooks/pre.sh".into(), false);
        one.paths.insert("/w/claude/hooks/lib".into(), false);
        assert_eq!(one.compiled(), before);
    }

    #[test]
    #[cfg(unix)]
    fn a_config_dir_too_full_for_the_sandbox_is_said_before_a_stage_starts() {
        let dir = tempfile::tempdir().unwrap();
        let base = std::fs::canonicalize(dir.path()).unwrap();
        let home = linked_home(&base, &[], &[(".claude", "dotfiles/claude")]);
        let ws = home.join("dotfiles").display().to_string();
        let c = home.join("dotfiles/claude");
        // Long names, so that it takes few.
        let file = |n: usize| format!("{n:03}{}", "x".repeat(200));
        (0..400).for_each(|n| std::fs::write(c.join(file(n)), "").unwrap());
        let links = || claude_links(&claude_shown_dirs(home.to_str().unwrap(), None), std::slice::from_ref(&ws), std::slice::from_ref(&ws));
        let profile = || profile_and_refusals_for(home.to_str(), None, None, None, std::slice::from_ref(&ws), &[]);
        let why = "~/.claude holds 400 files and folders at its top level, more than the sandbox can close one by one; \
                   move the ones Claude Code doesn't use into one folder, or use a mission without the sandbox";
        assert_eq!(links().unwrap_err(), why);
        assert!(profile().unwrap_err().to_string().ends_with(why));
        // As many as fit leave half of what macOS takes.
        (215..400).for_each(|n| std::fs::remove_file(c.join(file(n))).unwrap());
        let size = render_write_rules(&links().unwrap().denies).len();
        assert!(size > LINKS_MAX / 10 * 9, "{size}");
        assert!(profile().unwrap().0.len() < ARGS_MAX / 2);
        // Short names that share little fill what macOS compiles first.
        (0..215).for_each(|n| std::fs::remove_file(c.join(file(n))).unwrap());
        let names = unlike_names(UNLIKE_MAX + 300);
        names.iter().for_each(|n| std::fs::write(c.join(n), "").unwrap());
        assert_eq!(links().unwrap_err(), why.replace("400", &names.len().to_string()));
        names[UNLIKE_MAX..].iter().for_each(|n| std::fs::remove_file(c.join(n)).unwrap());
        assert!(render_write_rules(&links().unwrap().denies).len() < LINKS_MAX);
        names[..UNLIKE_MAX].iter().for_each(|n| std::fs::remove_file(c.join(n)).unwrap());
        // Letters with more spellings than two fill the argument first.
        let names = names_of("sk", 100, 400);
        names.iter().for_each(|n| std::fs::write(c.join(n), "").unwrap());
        assert_eq!(links().unwrap_err(), why);
        names.iter().for_each(|n| std::fs::remove_file(c.join(n)).unwrap());
        (0..215).for_each(|n| std::fs::write(c.join(file(n)), "").unwrap());
        // In one folder they take one rule.
        std::fs::create_dir(c.join("more")).unwrap();
        (0..215).for_each(|n| std::fs::rename(c.join(file(n)), c.join("more").join(file(n))).unwrap());
        (215..2000).for_each(|n| std::fs::write(c.join("more").join(file(n)), "").unwrap());
        assert!(render_write_rules(&links().unwrap().denies).len() < 32 * 1024);
    }

    #[test]
    #[cfg(unix)]
    fn a_mission_that_holds_no_claude_code_config_gets_no_new_rule() {
        let dir = tempfile::tempdir().unwrap();
        let base = std::fs::canonicalize(dir.path()).unwrap();
        // The usual `~/.claude`, one linked into dotfiles, and one with a link
        // to the folder the projects are in, which is left alone.
        for links in [&[][..], &[(".claude", "dotfiles/claude")][..], &[(".claude/repos", "code")][..]] {
            let home = linked_home(&base, &["code/app/x"], links);
            ensure_home_roots(home.to_str().unwrap(), None);
            std::fs::write(home.join(".claude/statusline.sh"), "x").unwrap();
            let app = home.join("code/app").to_string_lossy().into_owned();
            let roots = assemble_write_roots(std::slice::from_ref(&app), home.to_str(), None, None, current_uid(), &PrivateBases::default());
            let dirs = claude_shown_dirs(home.to_str().unwrap(), None);
            let kept = claude_links(&dirs, &roots.subpaths, std::slice::from_ref(&app)).unwrap();
            assert_eq!(kept.note, None, "{links:?}");
            assert!(kept.denies.deny_regexes.is_empty() && kept.denies.deny_subpaths.is_empty(), "{links:?}: {:?}", kept.denies);
            assert!(kept.denies.deny_literals.iter().all(|l| roots.system_roots.contains(l)), "{links:?}: {:?}", kept.denies);
        }
    }

    #[test]
    #[cfg(unix)]
    fn every_launch_leaves_the_config_dir_of_the_environment_alone() {
        let dir = tempfile::tempdir().unwrap();
        let ws = canonical_string(dir.path());
        let config = format!("{ws}/a/claude-x");
        std::fs::create_dir_all(&config).unwrap();
        crate::orchestrator::cli_runner::with_login_shell_env(&[("CLAUDE_CONFIG_DIR", &config)], || {
            // A command or a Codex stage, which isn't granted that dir's state,
            // and a Claude stage, which is.
            for granted in [None, Some(config.as_str())] {
                let (profile, told) = seatbelt_profile_and_refusals(std::slice::from_ref(&ws), &[], granted, None).unwrap();
                for shut in ["a", "a/claude-x", "a/claude-x/settings.json", "a/claude-x/Hooks/x"] {
                    assert!(profile_denies(&profile, &format!("{ws}/{shut}")), "{granted:?}: {shut}");
                }
                assert!(!profile_denies(&profile, &format!("{ws}/x")) && !profile_denies(&profile, &format!("{ws}/a/x")));
                assert!(told.iter().any(|t| t.starts_with("$CLAUDE_CONFIG_DIR leads into this workspace")), "{told:?}");
            }
            if cfg!(target_os = "macos") {
                let note = claude_links_note(std::slice::from_ref(&ws)).unwrap().unwrap();
                assert!(note.starts_with("$CLAUDE_CONFIG_DIR leads into this workspace"), "{note}");
                // A command says it when it failed, or what it went on without.
                let refused = "rm: a/claude-x/settings.json: Operation not permitted";
                let said = |ok: bool| note_left_out(refused.to_string(), ok, std::slice::from_ref(&ws));
                assert!(said(false).ends_with(&format!("({note}.)")), "{}", said(false));
                assert!(said(true).ends_with("stayed as it was: $CLAUDE_CONFIG_DIR/settings.json.)"), "{}", said(true));
            }
        });
    }

    #[test]
    #[cfg(unix)]
    fn the_person_is_told_about_the_config_a_workspace_holds() {
        const NOTE: &str = "so a sandboxed stage can't edit it; use a mission without the sandbox";
        let dir = tempfile::tempdir().unwrap();
        let base = std::fs::canonicalize(dir.path()).unwrap();
        let profile = |links: &[(&str, &str)], ws: &str, tmpdir: Option<&str>, config: Option<&str>| {
            let home = linked_home(&base, &["dotfiles/x", "dotfiles/settings.json"], links);
            let at = |rel: &str| home.join(rel).to_string_lossy().into_owned();
            let (tmpdir, config) = (tmpdir.map(at), config.map(at));
            for d in [at(ws)].iter().chain(&tmpdir).chain(&config) {
                std::fs::create_dir_all(d).unwrap();
            }
            profile_and_refusals_for(home.to_str(), tmpdir.as_deref(), config.as_deref(), None, &[at(ws)], &[])
        };
        let told = |links: &[(&str, &str)], ws: &str, tmpdir: Option<&str>, config: Option<&str>| profile(links, ws, tmpdir, config).unwrap().1;
        assert_eq!(told(&[(".claude/skills", "dotfiles/skills")], "dotfiles", None, None), vec![format!("~/.claude/skills leads into this workspace, {NOTE}")]);
        assert_eq!(told(&[(".claude", "dotfiles/claude")], "dotfiles", None, None), vec![format!("~/.claude leads into this workspace, {NOTE}")]);
        // The config dir by the variable that names it, never its path.
        let named = [("private-client/settings.json", "dotfiles/settings.json")];
        assert_eq!(told(&named, "dotfiles", None, Some("private-client")), vec![format!("$CLAUDE_CONFIG_DIR/settings.json leads into this workspace, {NOTE}")]);
        let several = [(".claude/agents", "dotfiles/a"), (".claude/commands", "dotfiles/c"), (".claude/rules", "dotfiles/r"), (".claude/skills", "dotfiles/s")];
        let them = NOTE.replace("edit it", "edit them");
        assert_eq!(
            told(&several, "dotfiles", None, None),
            vec![format!("~/.claude/agents, ~/.claude/commands, ~/.claude/rules and more lead into this workspace, {them}")]
        );
        assert_eq!(told(&several[..2], "dotfiles", None, None), vec![format!("~/.claude/agents, ~/.claude/commands lead into this workspace, {them}")]);
        // Nothing to tell a mission that holds none, nor for `$TMPDIR`.
        assert!(told(&[(".claude/skills", "dotfiles/skills")], "code/app", None, None).is_empty());
        assert!(told(&[], "code/app", Some("tmp"), Some("tmp/claude-x")).is_empty());
        // One that is all config, where not even Git could write, isn't begun.
        for (links, ws, why) in [
            (&[(".claude/skills", "skills")][..], "skills", "~/.claude/skills holds this whole workspace"),
            (&[(".claude/skills", "skills")][..], "skills/one", "~/.claude/skills holds this whole workspace"),
            (&[(".claude", "claude")][..], "claude", "~/.claude is this whole workspace"),
            (&[][..], ".claude/agents", "~/.claude/agents holds this whole workspace"),
        ] {
            let refused = profile(links, ws, None, None).unwrap_err().to_string();
            assert!(refused.ends_with(&format!(": {why}, {NOTE}")), "{ws}: {refused}");
        }
        // A skill linked on its own, and a state dir, are no such thing.
        assert!(told(&[(".claude/skills/one", "one")], "one", None, None).is_empty());
        assert!(told(&[], ".claude/plans", None, None).is_empty());
        // Nor what the person keeps there that holds the workspace or is it.
        assert!(told(&[(".claude/repos", "code")], "code/app", None, None).is_empty());
        assert!(told(&[], ".claude/my-project", None, None).is_empty());
    }

    #[test]
    #[cfg(unix)]
    fn a_command_that_went_on_without_linked_config_says_so() {
        let dir = tempfile::tempdir().unwrap();
        let base = std::fs::canonicalize(dir.path()).unwrap();
        let files = ["dotfiles/claude/settings.json", "dotfiles/claude/hooks/pre.sh", "dotfiles/claude/agents/a.md", "dotfiles/README.md"];
        let home = linked_home(&base, &files, &[(".claude", "dotfiles/claude")]);
        let (h, ws) = (home.display().to_string(), home.join("dotfiles").display().to_string());
        let git = |script: &str| {
            let script = format!("cd '{ws}' && {}", script.replace("git commit", "git -c user.name=t -c user.email=t@example.com commit -q"));
            assert!(std::process::Command::new("bash").args(["-c", &script]).status().unwrap().success(), "{script}");
        };
        // What is added to the output of a command that worked, or failed.
        let noted = |out: &str, ok: bool| {
            let links = || claude_links(&claude_shown_dirs(&h, None), &[], std::slice::from_ref(&ws)).unwrap();
            with_command_notes(out.to_string(), ok, || None, links).strip_prefix(out).unwrap().to_string()
        };
        let added = |out: &str| noted(out, true);
        let kept = |names: &str| format!("\n(The command went on, but this Claude Code config, closed to the sandbox, stayed as it was: {names}.)");
        const GIT: &str = "Git shows it as changed, so check it before you commit";
        let changed = |names: &str| kept(&format!("{names}. {GIT}"));
        let cant = format!("\n({}.)", cant_edit("~/.claude leads into this workspace", "it"));
        let failed = |names: &str| format!("{cant}\n(This Claude Code config, closed to the sandbox, stayed as it was: {names}. {GIT}.)");
        let settings = "~/.claude/settings.json";
        let checkout = "error: unable to unlink old 'claude/settings.json': Operation not permitted\nSwitched to branch 'other'\nM\tclaude/settings.json";
        git("git init -q && git add -A && git commit -m a");

        // Git shows nothing as changed, as after a merge that stopped there in
        // a longer command, so the note doesn't mention it. The entry is found
        // by each way a program names it.
        assert_eq!(added(checkout), kept(settings));
        assert_eq!(noted(checkout, false), cant);
        for named in [
            "rm: claude/settings.json: Operation not permitted".to_string(),
            "bash: line 1: ./claude/settings.json: Operation not permitted".into(),
            "mv: rename claude/settings.json to old.json: Operation not permitted".into(),
            "error: unable to unlink old 'Claude/Settings.json': Permission denied".into(),
            format!("rm: {ws}/claude/settings.json: Operation not permitted"),
            format!("rm: {DATA_VOLUME}{ws}/claude/settings.json: Operation not permitted"),
            format!("PermissionError: [Errno 1] Operation not permitted: '{h}/.claude/settings.json'"),
        ] {
            assert_eq!(added(&named), kept(settings), "{named}");
        }

        // On a branch with its own version, which couldn't be put there.
        git("echo other > claude/settings.json && git commit -am b && printf x > claude/settings.json");
        assert_eq!(added(checkout), changed(settings));
        assert_eq!(added(&format!("{checkout}\n")), changed(settings)[1..], "on a line of its own");
        // The same for a `git checkout -f`, which moves there and fails.
        assert_eq!(noted(checkout, false), failed(settings));
        assert_eq!(noted("rm: README.md: Operation not permitted", false), cant, "another file");
        // And when that change is staged.
        git("git add claude/settings.json");
        assert_eq!(added(checkout), changed(settings));
        git("git reset -q");
        // Only what Git shows, when another refusal is beside it.
        assert_eq!(added(&format!("{checkout}\nrm: claude/hooks/pre.sh: Operation not permitted")), changed(settings));
        // One the branch added, and one it removed.
        git("echo n > claude/agents/new.md && git add claude/agents && git commit -m c && rm claude/agents/new.md");
        assert_eq!(added("error: unable to create file claude/agents/new.md: Operation not permitted"), changed("~/.claude/agents"));
        git("git rm -q --cached claude/hooks/pre.sh && git commit -m d");
        assert_eq!(added("warning: unable to unlink 'claude/hooks/pre.sh': Operation not permitted"), changed("~/.claude/hooks"));

        // Nothing for a warning about anything else, though that config does
        // show as changed.
        for harmless in [
            "bash: child setpgid (501 to 501): Operation not permitted",
            "tar: ./notes.md: could not set the owner: Operation not permitted",
            "warning: unable to unlink 'node_modules/.cache/x': Operation not permitted",
            // Nor for the config named in a line that says no such thing.
            " M claude/settings.json",
            "claude/settings.json: ok\nchown: notes.md: Operation not permitted",
        ] {
            assert_eq!(added(harmless), "", "{harmless}");
        }
        // Nor for a line that names another path.
        for other in ["old/claude/settings.json", "old-claude/settings.json", "my claude/settings.json", "claude/settings.json.bak", "claude/notes.md", "claude/projects/-ws/s.jsonl", "claude", "README.md", "/claude/settings.json"] {
            assert_eq!(added(&format!("error: unable to unlink old '{other}': Operation not permitted")), "", "{other}");
        }
        for other in ["old/claude/settings.json", "old-claude/settings.json", "claude/settings.json.bak", "claude/notes.md"] {
            assert_eq!(added(&format!("rm: {other}: Operation not permitted")), "", "{other}");
        }
        assert_eq!(kept_note("done\n", true, || unreachable!("nothing was refused")), None);
        // One linked under another name is found by either.
        let other = linked_home(&base, &["dotfiles/shared.json"], &[(".claude/settings.json", "dotfiles/shared.json")]);
        for named in ["dotfiles/shared.json", ".claude/settings.json"] {
            let closed = || claude_links(&claude_shown_dirs(other.to_str().unwrap(), None), &[], &[other.join("dotfiles").display().to_string()]).unwrap().closed;
            let line = format!("rm: {}: Operation not permitted", other.join(named).display());
            assert!(kept_note(&line, true, closed).is_some_and(|note| note.ends_with(settings)), "{line}");
        }

        // Several, by the first few.
        git("git rm -q --cached -r claude && git commit -m e");
        let lines = ["settings.json", "hooks/pre.sh", "agents/a.md", "CLAUDE.md"].map(|f| format!("warning: unable to unlink 'claude/{f}': Operation not permitted"));
        assert_eq!(added(&lines[..3].join("\n")), changed("~/.claude/agents, ~/.claude/hooks, ~/.claude/settings.json"));
        assert_eq!(added(&lines.join("\n")), changed("~/.claude/CLAUDE.md, ~/.claude/agents, ~/.claude/hooks and more"));
    }

    #[test]
    #[cfg(unix)]
    fn a_closed_place_is_closed_where_a_link_of_the_persons_leads_it() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let home = std::fs::canonicalize(dir.path()).unwrap();
        let h = home.to_string_lossy().into_owned();
        for d in [".claude", "dotfiles/config/fish/conf.d", "dotfiles/config/claude", "dotfiles/config/claude-work", "dotfiles/ssh/keys", "dotfiles/nvim/.config/nvim", "dotfiles/tmp"] {
            std::fs::create_dir_all(home.join(d)).unwrap();
        }
        symlink(home.join("dotfiles/config"), home.join(".config")).unwrap();
        symlink(home.join("dotfiles/ssh"), home.join(".ssh")).unwrap();
        // One folder of `~/.config` linked on its own, as Stow does.
        symlink(home.join("dotfiles/nvim/.config/nvim"), home.join(".config/nvim")).unwrap();
        // One that leads home says nothing.
        symlink(&home, home.join("bin")).unwrap();
        let link = home.join(".claude/plans");
        let state = |target: &str| {
            std::fs::create_dir_all(home.join(target)).unwrap();
            symlink(home.join(target), &link).unwrap();
            let roots = assemble_write_roots(&[], Some(&h), None, None, current_uid(), &PrivateBases::default());
            std::fs::remove_file(&link).unwrap();
            assert_eq!(roots.subpaths.contains(&format!("{h}/{target}")), roots.refused.is_empty(), "{target}: {:?}", roots.refused);
            roots.refused
        };
        let tmpdir = |t: &str| assemble_write_roots(&[], Some(&h), Some(&format!("{h}/{t}")), None, current_uid(), &PrivateBases::default()).refused;
        for (target, why) in [
            ("dotfiles/config", ".config or above it"),
            ("dotfiles/config/fish", ".config outside its claude folder"),
            ("dotfiles/config/fish/conf.d", ".config outside its claude folder"),
            ("dotfiles/ssh", ".ssh or above it"),
            ("dotfiles/ssh/keys", ".ssh"),
            // Holding one is the same.
            ("dotfiles/nvim", ".config outside its claude folder"),
        ] {
            for refused in [state(target), tmpdir(target)] {
                assert!(refused.len() == 1 && refused[0].contains(&format!("{h}/{why};")), "{target}: {refused:?}");
            }
        }
        for fine in ["dotfiles/plans", "dotfiles/config/claude/plans", "dotfiles/tmp"] {
            assert!(state(fine).is_empty(), "{fine}: {:?}", state(fine));
            assert!(tmpdir(fine).is_empty(), "{fine}: {:?}", tmpdir(fine));
        }
        // Claude Code's folder is granted by its state dirs only, so a config
        // dir named through that link keeps working.
        let cfg = format!("{h}/.config/claude-work");
        let roots = assemble_write_roots(&[], Some(&h), None, Some(&cfg), current_uid(), &PrivateBases::default());
        assert!(roots.refused.is_empty() && roots.subpaths.contains(&format!("{cfg}/projects")), "{:?}", roots.refused);
    }

    #[test]
    #[cfg(unix)]
    fn a_config_dir_named_outside_home_needs_no_link_on_the_way() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let base = std::fs::canonicalize(dir.path()).unwrap();
        let (home, outside) = (base.join("home"), base.join("outside"));
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(outside.join("claude")).unwrap();
        symlink(outside.join("claude"), outside.join("link")).unwrap();
        symlink(&outside, base.join("up")).unwrap();
        let h = home.to_string_lossy().into_owned();
        let assemble = |config: &Path, tmpdir: Option<&str>, owner: Option<u32>| {
            assemble_write_roots(&[], Some(&h), tmpdir, config.to_str(), owner, &PrivateBases::default())
        };
        // Where it is named, made already or not, when it is the person's.
        for fine in [outside.join("claude"), outside.join("new")] {
            let roots = assemble(&fine, None, current_uid());
            assert!(roots.refused.is_empty(), "{:?}", roots.refused);
            assert!(roots.subpaths.contains(&fine.join("projects").to_string_lossy().into_owned()));
        }
        let foreign = current_uid().map(|u| u.wrapping_add(1));
        assert!(assemble(&outside.join("claude"), None, foreign).refused[0].contains("is not owned by you"));
        // Through a link, at its end or above it.
        for linked in [outside.join("link"), base.join("up/claude")] {
            let roots = assemble(&linked, None, current_uid());
            assert!(roots.refused[0].contains("outside your home folder and through a link; set CLAUDE_CONFIG_DIR to"), "{:?}", roots.refused);
            assert!(!roots.subpaths.iter().any(|s| s.contains("projects")), "{:?}", roots.subpaths);
        }
        // macOS's own `/tmp` and `/var` are links and don't count.
        for l in ["/tmp", "/var"] {
            assert_eq!(link_on_the_way(&format!("{l}/octopush-nowhere/claude")), None, "{l}");
        }
        // In a temp folder every stage writes, it costs that folder nothing.
        for config in ["/private/tmp/octopush-nowhere", "/private/tmp"] {
            let roots = assemble(Path::new(config), None, current_uid());
            assert!(roots.subpaths.contains(&"/private/tmp".to_string()) && roots.subpaths.contains(&"/dev".to_string()), "{config}");
        }
        let t = outside.to_string_lossy().into_owned();
        let roots = assemble(&outside.join("claude"), Some(&t), current_uid());
        assert!(roots.refused.is_empty() && roots.subpaths.contains(&t), "{:?}", roots.refused);
        let (profile, _) = profile_and_refusals_for(Some(&h), Some(&t), outside.join("claude").to_str(), None, &[], &[]).unwrap();
        let settings = format!("(literal {})", sbpl_string(&format!("{t}/claude/settings.json")));
        assert!(profile.find(&settings).unwrap() > profile.find("(deny file-write*\n").unwrap(), "its config stays shut");
        // But the folder itself is no `$TMPDIR`.
        let same = outside.join("claude").to_string_lossy().into_owned();
        let roots = assemble(&outside.join("claude"), Some(&same), current_uid());
        assert!(!roots.subpaths.contains(&same), "{:?}", roots.subpaths);
    }

    #[test]
    #[cfg(unix)]
    fn a_dotfiles_folder_in_a_closed_place_opens_nothing() {
        use std::os::unix::fs::symlink;
        for (closed, why) in [
            (".ssh/dotfiles/claude", "/.ssh;"),
            (".codex/.dotfiles/claude", "/.codex;"),
            (".octopush/dotfiles/claude", "/.octopush;"),
            (".config/dotfiles/claude", "/.config outside its claude folder;"),
            ("Documents/Dotfiles/claude", "/Documents;"),
            ("Library/Application Support/dotfiles/claude", "/Library outside a synced cloud folder;"),
            ("Library/Keychains/dotfiles/claude", "/Library/Keychains;"),
            ("app/.git/dotfiles/claude", "inside a Git folder, whose hooks run outside the sandbox;"),
            (".local/bin/dotfiles/claude", "/.local/bin;"),
            (".local/share/chezmoi/dotfiles/claude", "/.local/share/chezmoi;"),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let home = std::fs::canonicalize(dir.path()).unwrap();
            let h = home.to_string_lossy().into_owned();
            std::fs::create_dir_all(home.join(closed)).unwrap();
            std::fs::create_dir(home.join("claude-work")).unwrap();
            symlink(home.join(closed), home.join("claude-work/projects")).unwrap();
            symlink(home.join(closed), home.join("linked")).unwrap();
            symlink(home.join(closed), home.join(".claude")).unwrap();
            // As `~/.claude`, as a named config dir reached by a link, as one
            // named there, and as a state dir.
            for (config, root) in [
                (None, ".claude"),
                (Some("linked"), "linked"),
                (Some(closed), closed),
                (Some("claude-work"), "claude-work/projects"),
            ] {
                let config = config.map(|c| format!("{h}/{c}"));
                ensure_home_roots(&h, config.as_deref());
                let roots = assemble_write_roots(&[], Some(&h), None, config.as_deref(), current_uid(), &PrivateBases::default());
                let root = format!("{h}/{root}");
                assert!(roots.refused.iter().any(|w| w.starts_with(&root) && w.contains(why)), "{root}: {:?}", roots.refused);
                assert!(!roots.subpaths.iter().any(|s| Path::new(s).starts_with(home.join(closed))), "{:?}", roots.subpaths);
                assert_eq!(std::fs::read_dir(home.join(closed)).unwrap().count(), 0, "{root}: nothing made in {closed}");
            }
        }
    }

    #[test]
    #[cfg(unix)]
    fn a_state_dir_that_is_a_repo_works_and_never_takes_a_git_hook() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let home = std::fs::canonicalize(dir.path()).unwrap();
        let h = home.to_string_lossy().into_owned();
        let bare = |d: &Path| {
            for n in ["objects", "refs", "hooks"] {
                std::fs::create_dir_all(d.join(n)).unwrap();
            }
            std::fs::write(d.join("HEAD"), "ref: refs/heads/main\n").unwrap();
        };
        let assemble = |tmpdir: Option<&Path>| {
            assemble_write_roots(&[], Some(&h), tmpdir.and_then(Path::to_str), None, current_uid(), &PrivateBases::default())
        };
        let denied = |roots: &WriteRoots, path: &str| roots.deny_regexes.iter().any(|r| regex::Regex::new(r).unwrap().is_match(path));
        // One kept in its own repo, one linked into dotfiles, one a stage
        // filled like a bare repo and a plain one: all granted.
        std::fs::create_dir_all(home.join(".claude/plans/.git/hooks")).unwrap();
        std::fs::create_dir_all(home.join("dotfiles/tasks/.git/hooks")).unwrap();
        symlink(home.join("dotfiles/tasks"), home.join(".claude/tasks")).unwrap();
        bare(&home.join(".claude/debug"));
        let roots = assemble(None);
        assert!(roots.refused.is_empty(), "{:?}", roots.refused);
        for (state, repo) in [(".claude/plans", false), (".claude/tasks", false), ("dotfiles/tasks", false), (".claude/debug", true), (".claude/projects", false)] {
            let s = format!("{h}/{state}");
            assert!(roots.subpaths.contains(&s), "{s}");
            // No repo can be made or changed there, at any depth and in any case.
            for shut in [".git", ".git/hooks/pre-commit", ".GIT/config", "x/y/.git", "x/.git/config", "HEAD", "x/HEAD", "head"] {
                assert!(denied(&roots, &format!("{s}/{shut}")), "{s}/{shut} is denied");
            }
            for of_a_bare_one in ["hooks", "hooks/pre-commit", "config", "config.lock", "commondir"] {
                assert_eq!(denied(&roots, &format!("{s}/{of_a_bare_one}")), repo, "{s}/{of_a_bare_one}");
            }
            for fine in ["-ws/s.jsonl", "a.git.txt", ".github/x", "HEADER", "x/.gitignore", "config-notes/x.md"] {
                assert!(repo || !denied(&roots, &format!("{s}/{fine}")), "{s}/{fine} stays writable");
            }
        }
        // In the profile the denies come after the grants, for hard links too.
        let (profile, _) = profile_and_refusals_for(Some(&h), None, None, None, &[], &[]).unwrap();
        for r in &roots.deny_regexes {
            assert_eq!(profile.matches(&format!("(regex {})", sbpl_string(r))).count(), 2, "{r}");
            assert!(profile.find(&sbpl_string(r)).unwrap() > profile.find("(deny file-write*\n").unwrap());
        }
        // A `$TMPDIR` in home that is a repo of the person's: the same. The
        // Mac's own temp folder is a command's to make repos in.
        let own = home.join("tmp");
        std::fs::create_dir_all(own.join(".git")).unwrap();
        let roots = assemble(Some(&own));
        let t = own.to_string_lossy().into_owned();
        assert!(roots.refused.is_empty() && roots.subpaths.contains(&t), "{:?}", roots.refused);
        assert!(denied(&roots, &format!("{t}/.git/hooks/x")) && !denied(&roots, &format!("{t}/x/.git")));
        let system = tempfile::tempdir().unwrap();
        let system = std::fs::canonicalize(system.path()).unwrap();
        std::fs::create_dir_all(system.join(".git")).unwrap();
        bare(&system);
        let roots = assemble(Some(&system));
        let t = system.to_string_lossy().into_owned();
        assert!(roots.refused.is_empty() && roots.subpaths.contains(&t), "{:?}", roots.refused);
        assert!(!denied(&roots, &format!("{t}/.git/hooks/x")));
        // One linked onto the hooks of a bare repo is no state dir, whatever
        // the repo is called.
        bare(&home.join(".dotfiles"));
        symlink(home.join(".dotfiles/hooks"), home.join(".claude/todos")).unwrap();
        let roots = assemble(None);
        assert!(roots.refused.len() == 1 && roots.refused[0].starts_with(&format!("{h}/.claude/todos resolves inside a Git folder")), "{:?}", roots.refused);
        assert!(!roots.subpaths.iter().any(|s| s.contains("hooks")), "{:?}", roots.subpaths);
    }

    #[test]
    #[cfg(unix)]
    fn every_reason_a_root_is_left_out_says_what_to_do() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let home = std::fs::canonicalize(dir.path()).unwrap();
        let h = home.to_string_lossy().into_owned();
        let refused = |tmpdir: Option<&str>, config: Option<&str>| {
            assemble_write_roots(&[], Some(&h), tmpdir, config, current_uid(), &PrivateBases::default()).refused
        };
        // `~/.claude` in a closed place.
        std::fs::create_dir_all(home.join("Documents/claude")).unwrap();
        symlink(home.join("Documents/claude"), home.join(".claude")).unwrap();
        assert_eq!(
            refused(None, None),
            vec![format!("{h}/.claude resolves under {h}/Documents; make ~/.claude a real folder, or link it to one elsewhere in your home")]
        );
        std::fs::remove_file(home.join(".claude")).unwrap();
        // A state dir linked to a plain folder.
        std::fs::create_dir_all(home.join(".claude")).unwrap();
        std::fs::create_dir_all(home.join("plans")).unwrap();
        symlink(home.join("plans"), home.join(".claude/plans")).unwrap();
        assert_eq!(
            refused(None, None),
            vec![format!(
                "{h}/.claude/plans resolves to {h}/plans, outside its Claude Code folder, and not inside a `dotfiles` folder in your home \
                 or on another disk; make it a real folder, or link it to one inside a `dotfiles` folder elsewhere in your home"
            )]
        );
        std::fs::remove_file(home.join(".claude/plans")).unwrap();
        // A `$TMPDIR` on a config entry, a config dir that is closed, a state
        // file with a second name and a relative path.
        std::fs::create_dir_all(home.join("dotfiles/skills")).unwrap();
        symlink(home.join("dotfiles/skills"), home.join(".claude/skills")).unwrap();
        let skills = format!("{h}/dotfiles/skills");
        assert_eq!(refused(Some(&skills), None), vec![format!("{skills} overlaps {skills}; {}", RootKind::Tmp.fix())]);
        let ssh = format!("{h}/.ssh/claude");
        assert_eq!(refused(None, Some(&ssh)), vec![format!("{ssh} resolves under {h}/.ssh; {}", RootKind::ClaudeDir { named: true }.fix())]);
        std::fs::write(home.join(".claude.json"), "{}").unwrap();
        std::fs::hard_link(home.join(".claude.json"), home.join("other-name")).unwrap();
        assert_eq!(refused(None, None), vec![format!("{h}/.claude.json has more than one hard link; {STATE_FILE_FIX}")]);
        std::fs::remove_file(home.join("other-name")).unwrap();
        assert_eq!(refused(Some("rel"), None), vec!["TMPDIR \"rel\" is not an absolute path; set it to one".to_string()]);
    }

    #[test]
    #[cfg(unix)]
    fn a_commands_note_names_no_folder_and_only_when_it_wasnt_permitted() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let home = std::fs::canonicalize(dir.path()).unwrap();
        let h = home.to_str();
        std::fs::create_dir_all(home.join("Documents/private-client/plans")).unwrap();
        std::fs::create_dir_all(home.join(".claude")).unwrap();
        // Nothing a command counts on is missing: a refused state dir is
        // Claude Code's business, so it isn't mentioned.
        symlink(home.join("Documents/private-client/plans"), home.join(".claude/plans")).unwrap();
        assert_eq!(places_left_out(h, None), None);
        assert_eq!(places_left_out(h, h.map(|h| format!("{h}/tmp")).as_deref()), None);
        // A `$TMPDIR` linked to a private folder, by its name alone.
        symlink(home.join("Documents/private-client"), home.join("t")).unwrap();
        let t = home.join("t").to_string_lossy().into_owned();
        let tmpdir = "$TMPDIR (unset TMPDIR, or set it to a folder of its own in your home)";
        assert_eq!(places_left_out(h, Some(&t)).as_deref(), Some(tmpdir));
        assert_eq!(places_left_out(Some("rel"), Some("")), Some(format!("{tmpdir}; HOME (set it to an absolute path)")));
        // On a failed command whose output says something wasn't permitted.
        let left_out = || places_left_out(h, Some(&t)).map(|p| format!("Left out of this command's sandbox: {p}"));
        let with = |out: &str, ok: bool| with_notes(out.to_string(), ok, || left_out().into_iter().collect());
        let note = format!("(Left out of this command's sandbox: {tmpdir}.)");
        for denied in ["mktemp: Operation not permitted", "EPERM: operation not permitted\n"] {
            assert_eq!(with(denied, false), format!("{}\n{note}", denied.trim_end()));
            assert_eq!(with(denied, true), denied, "it worked");
        }
        assert_eq!(with("no matches", false), "no matches", "it failed on its own");
        assert_eq!(with_notes("Operation not permitted".into(), false, Vec::new), "Operation not permitted");
        assert_eq!(with_notes("Operation not permitted".into(), false, || vec!["a".into(), "b".into()]), "Operation not permitted\n(a.)\n(b.)");
        if !cfg!(target_os = "macos") {
            assert_eq!(commands_left_out(), None);
            assert_eq!(claude_links_note(&["/ws".to_string()]), Ok(None));
        }
    }

    #[test]
    #[cfg(unix)]
    fn a_root_not_made_yet_is_judged_where_it_would_be_made() {
        use std::os::unix::fs::symlink;
        // #1888: `..`, links and a name's case are followed before comparing,
        // as the kernel would when the dir is made.
        let dir = tempfile::tempdir().unwrap();
        let home = std::fs::canonicalize(dir.path()).unwrap();
        let h = home.to_string_lossy().into_owned();
        std::fs::create_dir_all(home.join(".ssh/sub")).unwrap();
        std::fs::create_dir_all(home.join(".claude")).unwrap();
        symlink(home.join(".ssh/sub"), home.join("to-sub")).unwrap();
        symlink(home.join(".ssh"), home.join("to-ssh")).unwrap();
        let check = |root: String| resolve_system_root(&root, Some(&h), current_uid(), &PrivateBases::default(), IN_HOME);
        for root in [
            format!("{h}/.claude/../.ssh/new"),
            format!("{h}/to-sub/../new"),
            format!("{h}/to-ssh/new/deeper"),
            format!("{h}/.SSH/new"),
        ] {
            let why = check(root.clone()).unwrap_err();
            assert!(why.contains(".ssh"), "{root}: {why}");
        }
        // A plain one is granted as given.
        assert_eq!(check(format!("{h}/.claude/new")).unwrap(), vec![format!("{h}/.claude/new")]);
        // Through `assemble_write_roots`: a `CLAUDE_CONFIG_DIR` not made yet.
        let cfg = format!("{h}/.claude/../.ssh/claude");
        let roots = assemble_write_roots(&[], Some(&h), None, Some(&cfg), current_uid(), &PrivateBases::default());
        assert!(roots.refused.iter().any(|w| w.starts_with(&cfg)), "{:?}", roots.refused);
        assert!(roots.regexes.is_empty() && roots.files.is_empty());
    }

    #[test]
    fn each_kind_of_system_root_must_sit_under_its_own_parents() {
        // #1888: a denylist can't name every place, so each root also needs
        // an allowed parent. Paths not made yet, so nothing here is created.
        let home = Some("/home/u");
        let p = PrivateBases::default();
        let ok = |root: &str, kind: RootKind| resolve_system_root(root, home, None, &p, kind);
        // `/dev` and `/private/tmp` only as themselves.
        assert!(ok("/dev", RootKind::Fixed).is_ok());
        assert!(ok("/private/tmp", RootKind::Fixed).is_ok());
        assert!(ok("/private/var/octopush-nowhere", RootKind::Fixed).unwrap_err().contains("not to itself"));
        // `$TMPDIR`: the user's temp dir, `/private/tmp`, or home.
        for fine in ["/private/var/folders/ab/cd/T", "/private/var/folders/ab/cd/T/x", "/private/tmp/x", "/home/u/tmp"] {
            assert!(ok(fine, RootKind::Tmp).is_ok(), "{fine}: {:?}", ok(fine, RootKind::Tmp));
        }
        for refused in ["/private/var/folders/ab/cd/C/x", "/private/var/folders/ab", "/opt/octopush-nowhere/tmp", "/Volumes/Disk/tmp", "/Users/Shared/tmp"] {
            assert!(ok(refused, RootKind::Tmp).is_err(), "{refused}");
        }
        for refused in ["/home/u/Library/CloudStorage/GoogleDrive-x/My Drive", "/home/u/Library/CloudStorage/Dropbox/tmp"] {
            assert!(ok(refused, RootKind::Tmp).unwrap_err().contains("directly in a cloud drive"), "{refused}");
        }
        // The config dir, of which only the state dirs are granted: in home or
        // on another disk, and for a `CLAUDE_CONFIG_DIR` anywhere it is named
        // (#1900) but for the closed places.
        let named = RootKind::ClaudeDir { named: true };
        for fine in ["/home/u/.claude", "/home/u/claude", "/home/u/Desktop/claude", "/home/u/dotfiles", "/home/u/.config/claude", "/Volumes/Disk/claude"] {
            assert!(ok(fine, IN_HOME).is_ok(), "{fine}: {:?}", ok(fine, IN_HOME));
            assert!(ok(fine, named).is_ok(), "{fine}: {:?}", ok(fine, named));
        }
        for outside in ["/octopush-nowhere/claude", "/Users/Shared/claude", "/private/tmp/claude-x"] {
            assert!(ok(outside, IN_HOME).unwrap_err().contains("outside your home folder and other disks"), "{outside}");
            assert!(ok(outside, named).is_ok(), "{outside}: {:?}", ok(outside, named));
        }
        for refused in ["/opt/homebrew/claude", "/Applications/claude", "/usr/local/claude", "/System/Library/claude", "/.vol/1/2", "/Users"] {
            assert!(ok(refused, named).is_err(), "{refused}");
        }
        // The data volume's other name is judged as the place it is (#1900).
        for kind in [named, IN_HOME, RootKind::Tmp] {
            let why = ok("/System/Volumes/Data/home/u/.ssh", kind).unwrap_err();
            assert!(why.contains("/home/u/.ssh"), "{why}");
            assert!(ok("/System/Volumes/Data/home/u", kind).is_err() && ok("/System/Volumes/Data", kind).is_err());
        }
        assert_eq!(unaliased(Path::new("/System/Volumes/Data/Users/u/.ssh")), PathBuf::from("/Users/u/.ssh"));
        assert_eq!(unaliased(Path::new("/system/volumes/data/Users/u")), PathBuf::from("/Users/u"));
        assert_eq!(unaliased(Path::new("/System/Volumes/Data")), PathBuf::from("/"));
        assert_eq!(unaliased(Path::new("/System/Volumes/Preboot")), PathBuf::from("/System/Volumes/Preboot"));
        assert_eq!(unaliased(Path::new("/Users/u")), PathBuf::from("/Users/u"));
        // A state dir, granted whole: in its config dir, on another disk,
        // inside a dotfiles folder or a cloud drive's, or `~/.claude`'s own.
        let claude = ["/octopush-nowhere/claude".to_string()];
        let state = RootKind::StateDir(&claude);
        for fine in [
            "/octopush-nowhere/claude/projects",
            "/Volumes/Disk/projects",
            "/home/u/dotfiles/projects",
            "/home/u/src/deep/Dotfiles/ai/projects",
            "/home/u/.config/claude/projects",
            "/home/u/Library/CloudStorage/Dropbox/claude/projects",
            "/home/u/.claude/projects",
        ] {
            assert!(ok(fine, state).is_ok(), "{fine}: {:?}", ok(fine, state));
        }
        for refused in [
            "/octopush-nowhere/projects",
            "/octopush-nowhere/dotfiles/projects",
            "/home/u/projects",
            "/home/u/Desktop/projects",
            "/home/u/dotfiles",
            "/home/u/my-dotfiles/projects",
            "/home/u/Library/CloudStorage/Dropbox/dotfiles",
            "/home/u/.claude/new",
            "/home/u/.claude/projects/-ws",
        ] {
            assert!(ok(refused, state).unwrap_err().contains("outside its Claude Code folder"), "{refused}");
        }
        // Never a relative or empty path.
        for bad in ["", "rel/tmp", "./tmp"] {
            assert!(ok(bad, RootKind::Tmp).unwrap_err().contains("is not an absolute path"), "{bad:?}");
        }
        // Pure helpers.
        assert!(in_user_temp_dir(Path::new("/private/var/folders/ab/cd/T")));
        assert!(!in_user_temp_dir(Path::new("/private/var/folders/ab/cd/C")));
        assert!(!in_user_temp_dir(Path::new("/var/folders/ab/cd/T")), "a realpath");
        assert!(on_another_volume(Path::new("/Volumes/Disk/x")));
        assert!(!on_another_volume(Path::new("/Volumes/Disk")));
    }

    #[test]
    #[cfg(unix)]
    fn a_state_dir_linked_outside_home_is_left_out() {
        use std::os::unix::fs::symlink;
        // A plain dir no denylist names, outside home: refused by the allowlist.
        let dir = tempfile::tempdir().unwrap();
        let base = std::fs::canonicalize(dir.path()).unwrap();
        let home = base.join("home");
        let outside = base.join("outside");
        std::fs::create_dir_all(home.join(".claude")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        symlink(&outside, home.join(".claude/debug")).unwrap();
        let h = home.to_string_lossy().into_owned();
        let roots = assemble_write_roots(&[], Some(&h), None, None, current_uid(), &PrivateBases::default());
        let debug = format!("{h}/.claude/debug");
        assert!(!roots.subpaths.iter().any(|s| s == &debug || Path::new(s).starts_with(&outside)), "{:?}", roots.subpaths);
        assert!(roots.refused.iter().any(|w| w.starts_with(&debug) && w.contains("outside its Claude Code folder")), "{:?}", roots.refused);
        assert_eq!(roots.refused.len(), 1, "{:?}", roots.refused);
        // The other state dirs stay.
        assert!(roots.subpaths.contains(&format!("{h}/.claude/projects")));
    }

    #[test]
    fn an_empty_or_relative_home_or_tmpdir_names_no_dir() {
        // #1888: an empty `$TMPDIR` would become an empty subpath, a relative
        // one a path seatbelt reads from wherever the stage runs.
        for (home, tmpdir) in [(Some(""), Some("")), (Some("rel/home"), Some("rel/tmp")), (Some(" /home/u"), Some(" /tmp/x"))] {
            let roots = assemble_write_roots(&[], home, tmpdir, None, None, &PrivateBases::default());
            assert!(roots.refused.iter().any(|w| w.starts_with("HOME \"") && w.contains("is not an absolute path")), "{:?}", roots.refused);
            assert!(roots.refused.iter().any(|w| w.starts_with("TMPDIR \"") && w.contains("is not an absolute path")), "{:?}", roots.refused);
            assert!(roots.subpaths.iter().all(|s| Path::new(s).is_absolute()), "{:?}", roots.subpaths);
            assert!(!roots.subpaths.iter().any(|s| s.contains(".claude")), "{:?}", roots.subpaths);
            assert!(roots.files.is_empty() && roots.regexes.is_empty());
            assert!(roots.subpaths.contains(&"/dev".to_string()));
        }
        // An absolute `$HOME` beside an empty `$TMPDIR` keeps its own roots.
        let roots = assemble_write_roots(&[], Some("/home/u"), Some(""), None, None, &PrivateBases::default());
        assert!(roots.subpaths.contains(&"/home/u/.claude/projects".to_string()));
        assert!(!roots.subpaths.iter().any(|s| s.is_empty()));
        // The profile carries no `~/.claude` denies for a relative `$HOME`.
        let (profile, refused) = profile_and_refusals_for(Some("rel"), Some(""), None, None, &[], &[]).unwrap();
        assert!(!profile.contains("rel/.claude"), "{profile}");
        assert_eq!(refused.len(), 2, "{refused:?}");
    }

    #[test]
    #[cfg(unix)]
    fn the_process_tmpdir_may_sit_in_a_stage_temp_dir_but_no_other_root_may() {
        use std::os::unix::fs::symlink;
        // Octopush itself running in a sandboxed stage: its `$TMPDIR` is that
        // stage's temp dir, under the stage temp base.
        let dir = tempfile::tempdir().unwrap();
        let home = std::fs::canonicalize(dir.path()).unwrap().join("home");
        let caches = home.join("Library/Caches/octopush");
        let tmp_base = caches.join("tmp");
        let stage_tmp = tmp_base.join("key");
        std::fs::create_dir_all(&stage_tmp).unwrap();
        std::fs::create_dir_all(caches.join("build-cache/ws/key")).unwrap();
        std::fs::create_dir_all(caches.join("codex-home/ws/key")).unwrap();
        std::fs::create_dir_all(home.join(".claude")).unwrap();
        symlink(&stage_tmp, home.join(".claude/projects")).unwrap();
        let private = PrivateBases {
            all: vec![caches.join("build-cache"), tmp_base.clone(), caches.join("codex-home")],
            stage_tmp: vec![tmp_base.clone()],
        };
        let (h, t) = (home.to_string_lossy().into_owned(), stage_tmp.to_string_lossy().into_owned());
        let roots = assemble_write_roots(&[], Some(&h), Some(&t), None, current_uid(), &private);
        assert!(roots.subpaths.contains(&t), "{:?}", roots.refused);
        let projects = format!("{h}/.claude/projects");
        assert!(!roots.subpaths.contains(&projects));
        assert!(roots.refused.iter().any(|w| w.starts_with(&projects) && w.contains("inside Octopush's own stage dirs")), "{:?}", roots.refused);
        // A `$TMPDIR` that is the base itself, or sits in the build-cache or
        // Codex home base, is still refused (#1888).
        for other in [tmp_base.clone(), caches.join("build-cache/ws/key"), caches.join("codex-home/ws/key")] {
            let o = other.to_string_lossy().into_owned();
            let roots = assemble_write_roots(&[], Some(&h), Some(&o), None, current_uid(), &private);
            assert!(!roots.subpaths.contains(&o), "{o}");
            assert!(roots.refused.iter().any(|w| w.starts_with(&o) && w.contains("Octopush's own stage dirs")), "{:?}", roots.refused);
        }
    }

    #[test]
    #[cfg(unix)]
    fn a_user_home_root_owned_by_someone_else_is_left_out() {
        use std::os::unix::fs::{symlink, MetadataExt};
        let dir = tempfile::tempdir().unwrap();
        let home = std::fs::canonicalize(dir.path()).unwrap();
        std::fs::create_dir(home.join(".claude")).unwrap();
        std::fs::create_dir(home.join(".claude/projects")).unwrap();
        std::fs::create_dir_all(home.join("dotfiles/sessions")).unwrap();
        symlink(home.join("dotfiles/sessions"), home.join(".claude/sessions")).unwrap();
        let mine = std::fs::metadata(&home).unwrap().uid();
        // Stand in a different owner for "someone else": every entry here is ours.
        let foreign = Some(mine.wrapping_add(1));
        let projects = home.join(".claude/projects");
        let sessions = home.join(".claude/sessions");
        let claude = [home.join(".claude").to_string_lossy().into_owned()];
        let state_ok = |root: &Path, owner: Option<u32>| {
            resolve_system_root(root.to_str().unwrap(), home.to_str(), owner, &PrivateBases::default(), RootKind::StateDir(&claude)).is_ok()
        };
        assert!(state_ok(&projects, Some(mine)));
        assert!(!state_ok(&projects, foreign));
        assert!(state_ok(&sessions, Some(mine)));
        assert!(!state_ok(&sessions, foreign));
        // A root-owned target the user's link points at (`/` aside) is foreign too.
        if mine != 0 {
            symlink("/usr", home.join(".foreign")).unwrap();
            assert!(!root_ok(&home.join(".foreign"), &home, Some(mine)));
        }
        // `assemble_write_roots` drops a refused user-home root and says why,
        // keeping the others. Here `~/.claude` itself is someone else's, so
        // all its state dirs go with it, under one reason.
        let h = home.to_string_lossy().into_owned();
        let roots = assemble_write_roots(&[], Some(&h), None, None, foreign, &PrivateBases::default());
        let p = projects.to_string_lossy().into_owned();
        let s = sessions.to_string_lossy().into_owned();
        assert!(!roots.subpaths.iter().any(|r| r == &p || r == &s));
        assert!(!roots.subpaths.iter().any(|r| r.ends_with("/dotfiles/sessions")));
        assert_eq!(roots.refused.len(), 1, "{:?}", roots.refused);
        assert!(roots.refused[0].contains("/.claude is not owned by you; "), "{:?}", roots.refused);
        assert!(roots.regexes.is_empty(), "no lock files in a refused dir");
        assert!(roots.subpaths.contains(&"/dev".to_string()));
        let roots = assemble_write_roots(&[], Some(&h), None, None, Some(mine), &PrivateBases::default());
        assert!(roots.refused.is_empty(), "{:?}", roots.refused);
        for r in [p, s, format!("{h}/dotfiles/sessions")] {
            assert!(roots.subpaths.contains(&r), "{r} is writable");
            assert!(roots.system_roots.contains(&r), "{r} is pinned");
        }
    }

    #[test]
    #[cfg(unix)]
    fn the_state_file_is_granted_only_as_a_plain_file_of_the_users_or_a_link_into_dot_claude() {
        use std::os::unix::fs::{symlink, MetadataExt};
        let dir = tempfile::tempdir().unwrap();
        let home = std::fs::canonicalize(dir.path()).unwrap();
        let h = home.to_string_lossy().into_owned();
        let file = format!("{h}/.claude.json");
        let mine = std::fs::metadata(&home).unwrap().uid();
        let claude = format!("{h}/.claude");
        let ok = |owner: u32| resolve_state_file(&file, &claude, Some(owner));
        // Missing: granted as given, so the CLI can create it.
        assert_eq!(ok(mine).unwrap(), vec![file.clone()]);
        // A plain file of the user's.
        std::fs::write(&file, "{}").unwrap();
        assert_eq!(ok(mine).unwrap(), vec![file.clone()]);
        assert!(ok(mine.wrapping_add(1)).is_err(), "someone else's file is left out");
        // A second hard link to it is left out.
        std::fs::hard_link(&file, home.join("other-name")).unwrap();
        assert!(ok(mine).is_err());
        std::fs::remove_file(home.join("other-name")).unwrap();
        // A link into `~/.claude*` is granted, with its realpath.
        std::fs::remove_file(&file).unwrap();
        std::fs::create_dir(home.join(".claude")).unwrap();
        std::fs::write(home.join(".claude/state.json"), "{}").unwrap();
        symlink(home.join(".claude/state.json"), &file).unwrap();
        assert_eq!(ok(mine).unwrap(), vec![file.clone(), format!("{h}/.claude/state.json")]);
        // A link anywhere else (a sibling that only shares the `.claude`
        // prefix included), to a dir, or dangling is left out.
        std::fs::remove_file(&file).unwrap();
        std::fs::write(home.join(".zshrc"), "x").unwrap();
        std::fs::create_dir(home.join(".claude-old")).unwrap();
        std::fs::write(home.join(".claude-old/state.json"), "{}").unwrap();
        let near = home.join(".claude-old/state.json");
        for target in [home.join(".zshrc"), near, home.join(".claude"), home.join("gone"), PathBuf::from("/")] {
            symlink(&target, &file).unwrap();
            assert!(ok(mine).is_err(), "a link to {} must be left out", target.display());
            std::fs::remove_file(&file).unwrap();
        }
        // `assemble_write_roots` records the refusal and grants no file.
        symlink(home.join(".zshrc"), &file).unwrap();
        let roots = assemble_write_roots(&[], Some(&h), None, None, Some(mine), &PrivateBases::default());
        assert!(roots.files.is_empty());
        assert!(roots.refused.iter().any(|w| w.contains(".claude.json")), "{:?}", roots.refused);
    }

    #[test]
    fn the_profile_denies_each_system_root_dir_itself_after_the_allows() {
        let home = std::env::var("HOME").ok();
        let tmpdir = std::env::var("TMPDIR").ok();
        let p = build_seatbelt_profile(&[], &[]).unwrap();
        let allow = p.find("(allow file-write*").unwrap();
        let deny = p.find("(deny file-write*\n").expect("a deny block for the system roots");
        let link = p.find("(deny file-link\n").expect("a file-link deny for the system roots");
        assert!(allow < deny && deny < link);
        let roots = assemble_write_roots(&[], home.as_deref(), tmpdir.as_deref(), None, current_uid(), &private_bases());
        assert!(roots.system_roots.contains(&"/dev".to_string()));
        for r in &roots.system_roots {
            let subpath = format!("(subpath {})", sbpl_string(r));
            let pin = format!("(literal {})", sbpl_string(r));
            assert!(p[allow..deny].contains(&subpath), "writes inside {r} are allowed");
            assert!(p[deny..link].contains(&pin), "{r} itself can't be removed or replaced");
            assert!(p[link..].contains(&pin), "{r} itself can't be hardlinked");
            // Every root the profile grants is pinned, as given and as its realpath.
            let real = canonical_string(Path::new(r));
            if Path::new(r).exists() {
                assert!(roots.system_roots.contains(&real), "{real} is pinned too");
            }
        }
        // The state file stays writable: it is an allow literal, not a deny.
        for f in &roots.files {
            let lit = format!("(literal {})", sbpl_string(f));
            assert!(p[allow..deny].contains(&lit));
            assert!(!p[deny..].contains(&lit), "{f} stays writable");
        }
        // Pure rendering: the root deny comes after the allows.
        let rules = WriteRules {
            subpaths: vec!["/private/tmp".into()],
            deny_literals: vec!["/private/tmp".into()],
            ..WriteRules::default()
        };
        let r = render_profile(&rules);
        assert!(r.find("(subpath \"/private/tmp\")").unwrap() < r.find("(literal \"/private/tmp\")").unwrap());
    }

    #[test]
    #[cfg(unix)]
    fn ensure_home_roots_creates_missing_roots_as_owner_only_real_dirs_and_leaves_links_alone() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = tempfile::tempdir().unwrap();
        let home = std::fs::canonicalize(dir.path()).unwrap();
        std::fs::create_dir(home.join("target")).unwrap();
        // `~/.claude` exists with one state dir a link: that one is left alone.
        std::fs::create_dir(home.join(".claude")).unwrap();
        symlink(home.join("target"), home.join(".claude/projects")).unwrap();
        ensure_home_roots(home.to_str().unwrap(), None);
        for name in CLAUDE_STATE_DIRS.iter().filter(|n| **n != "projects") {
            let m = std::fs::symlink_metadata(home.join(".claude").join(name)).unwrap();
            assert!(m.is_dir() && !m.file_type().is_symlink(), "~/.claude/{name} was created");
            assert_eq!(m.permissions().mode() & 0o777, 0o700, "~/.claude/{name} is owner-only");
        }
        assert!(std::fs::symlink_metadata(home.join(".claude/projects")).unwrap().file_type().is_symlink());
        assert_eq!(std::fs::read_dir(home.join("target")).unwrap().count(), 0, "nothing written through the link");
        // The shared `~/.cache` is no write root, so it isn't made; nor is any
        // config dir.
        assert!(std::fs::symlink_metadata(home.join(".cache")).is_err());
        for name in CLAUDE_CONFIG_DIRS {
            assert!(std::fs::symlink_metadata(home.join(".claude").join(name)).is_err(), "{name} not made");
        }

        // A missing `~/.claude` is created owner-only, with its state dirs.
        let fresh = tempfile::tempdir().unwrap();
        let fresh = std::fs::canonicalize(fresh.path()).unwrap();
        ensure_home_roots(fresh.to_str().unwrap(), None);
        let claude = std::fs::symlink_metadata(fresh.join(".claude")).unwrap();
        assert!(claude.is_dir() && !claude.file_type().is_symlink(), "~/.claude was created");
        assert_eq!(claude.permissions().mode() & 0o777, 0o700, "~/.claude is owner-only");
        assert!(fresh.join(".claude/projects").is_dir());

        // One not made yet is judged first (#1900): in a closed place, by name
        // or through a link, or outside home through one, nothing is made.
        let outside = tempfile::tempdir().unwrap();
        let outside = std::fs::canonicalize(outside.path()).unwrap();
        std::fs::create_dir_all(fresh.join(".ssh")).unwrap();
        symlink(fresh.join(".ssh"), fresh.join("to-ssh")).unwrap();
        symlink(&outside, fresh.join("to-outside")).unwrap();
        for bad in [".ssh/claude", "to-ssh/claude", "to-outside/claude"] {
            ensure_home_roots(fresh.to_str().unwrap(), Some(fresh.join(bad).to_str().unwrap()));
        }
        for place in [fresh.join(".ssh"), outside] {
            assert_eq!(std::fs::read_dir(&place).unwrap().count(), 0, "nothing made in {}", place.display());
        }

        // A symlinked `~/.claude` (dotfiles) gets them in its target; one
        // that resolves to `$HOME` gets none, so nothing lands in `$HOME`.
        let dotfiles = tempfile::tempdir().unwrap();
        let dotfiles = std::fs::canonicalize(dotfiles.path()).unwrap();
        std::fs::create_dir(dotfiles.join("claude")).unwrap();
        symlink(dotfiles.join("claude"), dotfiles.join(".claude")).unwrap();
        ensure_home_roots(dotfiles.to_str().unwrap(), None);
        assert!(dotfiles.join("claude/projects").is_dir());
        let looped = tempfile::tempdir().unwrap();
        let looped = std::fs::canonicalize(looped.path()).unwrap();
        symlink(&looped, looped.join(".claude")).unwrap();
        ensure_home_roots(looped.to_str().unwrap(), None);
        assert!(std::fs::symlink_metadata(looped.join("projects")).is_err(), "nothing made in $HOME");
    }

    #[test]
    #[cfg(unix)]
    fn a_projects_memory_is_closed_in_any_case_beside_its_transcripts() {
        let dir = tempfile::tempdir().unwrap();
        let base = std::fs::canonicalize(dir.path()).unwrap();
        // In a home whose path isn't plain ASCII, too: only its own is closed.
        let base = base.join("cafetería");
        std::fs::create_dir(&base).unwrap();
        // The usual `~/.claude`, one linked elsewhere, its `projects` linked on
        // its own, and a `CLAUDE_CONFIG_DIR`.
        for (links, config, projects) in [
            (&[][..], None, ".claude/projects"),
            (&[(".claude", "dotfiles/claude")][..], None, "dotfiles/claude/projects"),
            (&[(".claude/projects", "dotfiles/claude/projects")][..], None, "dotfiles/claude/projects"),
            (&[][..], Some("claude-work"), "claude-work/projects"),
        ] {
            let home = linked_home(&base, &[], links);
            let at = |rel: &str| home.join(rel).to_string_lossy().into_owned();
            let config = config.map(at);
            ensure_home_roots(home.to_str().unwrap(), config.as_deref());
            let (profile, refused) = profile_and_refusals_for(home.to_str(), None, config.as_deref(), None, &[], &[]).unwrap();
            assert!(refused.is_empty() && profile.contains(&format!("(subpath {})", sbpl_string(&at(projects)))), "{projects}: {refused:?}");
            for shut in ["memory", "memory/MEMORY.md", "Memory", "Memory/MEMORY.md", "MEMORY/notes.md"] {
                assert!(profile_denies(&profile, &at(&format!("{projects}/-ws/{shut}"))), "{projects}: {shut}");
            }
            for open in ["", "/s.jsonl", "/s2.jsonl.tmp", "/s/subagents/a.jsonl", "/memory.jsonl", "/Memories/x"] {
                assert!(!profile_denies(&profile, &at(&format!("{projects}/-ws{open}"))), "{projects}: {open}");
            }
            let beside = at(&format!("{projects}/-ws/memory")).replace("cafetería", "otra");
            assert!(!profile_denies(&profile, &beside), "{beside}");
        }
    }

    #[test]
    fn claude_config_denies_cover_every_config_entry_after_the_allows() {
        let rules = claude_config_denies(&["/h/.claude".to_string(), "/real/claude".to_string()], &["/vol/projects".to_string()]);
        assert!(regex_denies(&rules, "/vol/projects/-ws/memory/MEMORY.md"), "a linked projects dir's memory too");
        assert!(!regex_denies(&rules, "/vol/projects/-ws/s.jsonl"));
        for b in ["/h/.claude", "/real/claude"] {
            assert!(rules.deny_literals.contains(&b.to_string()), "{b} is pinned");
            for d in ["skills", "agents", "commands", "plugins", "hooks", "rules", "output-styles", "workflows", "agent-memory", "local", "mods", "dev-mods"] {
                assert!(rules.deny_subpaths.contains(&format!("{b}/{d}")), "{b}/{d} is denied");
            }
            for f in ["settings.json", "settings.local.json", "CLAUDE.md", "keybindings.json", "remote-settings.json", "mcp.json", ".config.json"] {
                assert!(rules.deny_literals.contains(&format!("{b}/{f}")), "{b}/{f} is denied");
            }
            // The login file is granted (when it exists), never denied.
            assert!(!rules.deny_literals.contains(&format!("{b}/.credentials.json")));
            assert!(!regex_denies(&rules, &format!("{b}/.credentials.json")));
            assert!(!regex_denies(&rules, &format!("{b}/.oauth_refresh.lock")));
            for d in [
                format!("{b}/projects/-ws/memory"),
                format!("{b}/projects/-ws/memory/MEMORY.md"),
                format!("{b}/projects/-ws/Memory/MEMORY.md"),
                format!("{b}/policy-limits.json"),
                format!("{b}/policy-limits.json.stamp.json"),
            ] {
                assert!(regex_denies(&rules, &d), "{d} is denied");
            }
            // Transcripts stay writable.
            for ok in [format!("{b}/projects/-ws/s.jsonl"), format!("{b}/projects/-ws/s/subagents/a.jsonl"), format!("{b}/projects/-ws/memoryx")] {
                assert!(!regex_denies(&rules, &ok), "{ok} stays writable");
            }
        }
        // No state dir is denied: each is a write root.
        for d in CLAUDE_STATE_DIRS {
            assert!(!rules.deny_subpaths.iter().any(|s| s.ends_with(&format!("/{d}"))));
            assert!(!CLAUDE_CONFIG_DIRS.contains(d));
        }
        // Rendered after the allows, so they win over a state dir or a link.
        let mut all = WriteRules { subpaths: vec!["/h/.claude/projects".into()], ..WriteRules::default() };
        all.extend(rules);
        let p = render_profile(&all);
        let allow = p.find("(subpath \"/h/.claude/projects\")").unwrap();
        assert!(allow < p.find("(subpath \"/h/.claude/skills\")").unwrap());
        assert!(allow < p.find("(literal \"/h/.claude/settings.json\")").unwrap());
    }

    #[test]
    fn the_profile_grants_only_the_claude_state_dirs_never_the_whole_dir_or_cache() {
        let roots = assemble_write_roots(&[], Some("/home/u"), None, None, None, &PrivateBases::default());
        for d in CLAUDE_STATE_DIRS {
            let r = format!("/home/u/.claude/{d}");
            assert!(roots.subpaths.contains(&r), "{r} is writable");
            assert!(roots.system_roots.contains(&r), "{r} is pinned");
        }
        for no in ["/home/u/.claude", "/home/u/.cache", "/home/u/.claude/skills", "/home/u/.claude/plugins"] {
            assert!(!roots.subpaths.iter().any(|r| r == no), "{no} is not a write root");
        }
        assert!(!roots.subpaths.iter().any(|r| r.starts_with("/home/u/.cache")));
        assert_eq!(roots.files, vec!["/home/u/.claude.json".to_string()]);
    }

    #[test]
    #[cfg(unix)]
    fn a_claude_state_dir_linked_onto_the_dir_or_a_config_entry_is_left_out() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let home = std::fs::canonicalize(dir.path()).unwrap();
        let h = home.to_string_lossy().into_owned();
        let c = home.join(".claude");
        std::fs::create_dir_all(c.join("skills/x")).unwrap();
        std::fs::create_dir(home.join("dotfiles")).unwrap();
        std::fs::create_dir(home.join("dotfiles/projects")).unwrap();
        // projects -> ~/.claude, plans -> ~/.claude/skills, tasks -> a skill
        // inside it, sessions -> a dir holding the user's linked skills.
        symlink(&c, c.join("projects")).unwrap();
        symlink(c.join("skills"), c.join("plans")).unwrap();
        symlink(c.join("skills/x"), c.join("tasks")).unwrap();
        symlink(home.join("dotfiles"), c.join("sessions")).unwrap();
        std::fs::create_dir(home.join("dotfiles/agents")).unwrap();
        symlink(home.join("dotfiles/agents"), c.join("agents")).unwrap();
        // debug -> a plain dir elsewhere is fine.
        symlink(home.join("dotfiles/projects"), c.join("debug")).unwrap();
        let roots = assemble_write_roots(&[], Some(&h), None, None, current_uid(), &PrivateBases::default());
        for bad in ["projects", "plans", "tasks", "sessions"] {
            let r = format!("{h}/.claude/{bad}");
            assert!(!roots.subpaths.contains(&r), "{r} must be left out");
            assert!(roots.refused.iter().any(|w| w.starts_with(&r)), "{r}: {:?}", roots.refused);
        }
        assert!(!roots.subpaths.iter().any(|r| Path::new(r) == c || Path::new(r).starts_with(c.join("skills"))));
        assert!(roots.subpaths.contains(&format!("{h}/.claude/debug")));
        assert!(roots.subpaths.contains(&format!("{h}/dotfiles/projects")));
        assert_eq!(roots.refused.len(), 4, "{:?}", roots.refused);
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn seatbelt_keeps_a_system_root_writable_inside_but_not_replaceable() {
        // `$TMPDIR` and `/private/tmp` are system roots on every Mac; the
        // `~/.claude` state dirs are those of a stand-in `$HOME`, so the test
        // never writes the developer's real `~/.claude/projects`. The stand-in
        // sits in the user cache dir, not in `$TMPDIR`: a root that holds
        // `$HOME` is left out, so a `$HOME` inside `$TMPDIR` would drop it.
        let ws = tempfile::tempdir().unwrap();
        let roots = vec![ws.path().to_string_lossy().into_owned()];
        let caches = dirs::cache_dir().unwrap();
        std::fs::create_dir_all(&caches).unwrap();
        let fake_home = tempfile::Builder::new().prefix("octopush-home-test-").tempdir_in(&caches).unwrap();
        let home = canonical_string(fake_home.path());
        ensure_home_roots(&home, None);
        let tmpdir = canonical_string(Path::new(&std::env::var("TMPDIR").unwrap()));
        let (profile, _) = profile_and_refusals_for(Some(&home), Some(&tmpdir), None, None, &roots, &[]).unwrap();
        let run = |script: &str| -> bool {
            let (prog, args) = sandbox_argv(OsStr::new("bash"), &["-c".to_string(), script.to_string()], &profile);
            ran(std::process::Command::new(prog).args(args))
        };
        let cache = format!("{home}/.claude/projects");
        let tag = format!("octopush-root-test-{}", std::process::id());
        // Writes and the atomic write-then-rename editors and the CLI use work
        // inside each real root. (Renaming a real root itself is left to the
        // root below: their parents aren't writable anyway, so it would prove
        // nothing about the pin.)
        for root in ["/private/tmp".to_string(), tmpdir, cache] {
            let inside = format!("{root}/{tag}");
            let script = format!("mkdir -p '{inside}' && echo x > '{inside}/probe.tmp' && mv '{inside}/probe.tmp' '{inside}/probe'");
            assert!(run(&script), "writes and renames inside {root} work");
            assert!(Path::new(&inside).join("probe").exists() && !Path::new(&inside).join("probe.tmp").exists());
            let _ = std::fs::remove_dir_all(&inside);
        }
        assert!(run("echo x > /dev/null"), "/dev/null stays writable");
        // An empty root can't be removed or renamed, and its parent can still
        // hold other entries: the same rules, on a root whose parent is writable.
        let parent = tempfile::tempdir().unwrap();
        let root = canonical_string(&parent.path().join("root"));
        std::fs::create_dir(&root).unwrap();
        let profile = render_profile(&WriteRules {
            subpaths: vec![canonical_string(parent.path())],
            deny_literals: vec![root.clone()],
            ..WriteRules::default()
        });
        let sandboxed = |script: String| -> bool {
            let (prog, args) = sandbox_argv(OsStr::new("bash"), &["-c".to_string(), script], &profile);
            ran(std::process::Command::new(prog).args(args))
        };
        assert!(sandboxed(format!("echo x > '{root}/probe' && rm '{root}/probe'")), "the root's contents stay writable");
        assert!(!sandboxed(format!("rmdir '{root}'")), "the empty root can't be removed");
        assert!(!sandboxed(format!("mv '{root}' '{root}.moved'")), "the root can't be renamed");
        assert!(!sandboxed(format!("rmdir '{root}'; ln -s / '{root}'")), "the root can't be replaced by a link");
        let meta = std::fs::symlink_metadata(&root).unwrap();
        assert!(meta.is_dir() && !meta.file_type().is_symlink());
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn seatbelt_allows_hard_links_only_to_files_inside_the_write_roots() {
        // A root and a file beside it, outside every root of the profile.
        let parent = tempfile::tempdir().unwrap();
        let root = canonical_string(&parent.path().join("root"));
        std::fs::create_dir(&root).unwrap();
        let outside = canonical_string(&parent.path().join("outside.txt"));
        std::fs::write(&outside, "original\n").unwrap();
        let profile = render_profile(&WriteRules { subpaths: vec![root.clone()], ..WriteRules::default() });
        let sandboxed = |script: String| -> bool {
            let (prog, args) = sandbox_argv(OsStr::new("bash"), &["-c".to_string(), script], &profile);
            ran(
                std::process::Command::new(prog)
                    .args(args)
                    .current_dir(&root)
            )
        };
        // A hard link to the outside file is refused, or at least can't be
        // written through.
        let linked = sandboxed(format!("ln '{outside}' '{root}/x'"));
        let _ = sandboxed(format!("test -f '{root}/x' && echo changed >> '{root}/x'"));
        assert_eq!(std::fs::read_to_string(&outside).unwrap(), "original\n", "the outside file is unchanged");
        assert!(!linked, "no hard link to a file outside the roots");
        assert!(!Path::new(&root).join("x").exists());
        // Links whose source is inside the root work, and so do symlinks.
        assert!(sandboxed(format!("echo a > '{root}/a' && ln '{root}/a' '{root}/b' && echo b >> '{root}/b'")));
        assert_eq!(std::fs::read_to_string(Path::new(&root).join("a")).unwrap(), "a\nb\n");
        assert!(sandboxed(format!("mkdir -p '{root}/d' && ln '{root}/a' '{root}/d/c'")), "into a subdir too");
        assert!(sandboxed(format!("ln -s '{outside}' '{root}/s' && ln -s a '{root}/t'")), "symlinks are writes, not links");
        // A link can't be placed outside the root either.
        assert!(!sandboxed(format!("ln '{root}/a' '{}/escaped'", canonical_string(parent.path()))));

        // The full profile, with git: commits and repacks (which hard-link
        // objects) still work in a main checkout and a linked worktree.
        let Some((dir, main, wt)) = repo_with_worktree() else {
            eprintln!("git unavailable; skipping the git half");
            return;
        };
        let run = |ws: &Path, script: &str| -> bool {
            let roots = vec![ws.to_string_lossy().into_owned()];
            let args = vec!["-c".to_string(), script.to_string()];
            let prepared = prepare(&roots, None, OsStr::new("bash"), &args).unwrap();
            ran(
                std::process::Command::new(&prepared.program)
                    .args(&prepared.args)
                    .current_dir(ws)
            )
        };
        for ws in [&main, &wt] {
            let commit = "echo x >> note.txt && git add note.txt && git -c user.name=t -c user.email=t@example.com commit -qm note";
            assert!(run(ws, commit), "git commit works in {}", ws.display());
            assert!(run(ws, "git repack -adq"), "git repack works in {}", ws.display());
            assert!(run(ws, "ln note.txt note-link && rm note-link"), "a hard link inside the workspace works");
        }
        assert!(run(&main, "git gc -q"), "git gc works in a main checkout");
        drop(dir);
        // The temp dirs sit under $TMPDIR, a write root of the full profile, so
        // the outside file for it goes under $HOME.
        let Ok(home) = std::env::var("HOME") else { return };
        let away = tempfile::tempdir_in(&home).unwrap();
        let away_file = canonical_string(&away.path().join("outside.txt"));
        std::fs::write(&away_file, "original\n").unwrap();
        let ws = tempfile::tempdir().unwrap();
        let ws = PathBuf::from(canonical_string(ws.path()));
        let linked = run(&ws, &format!("ln '{away_file}' x"));
        let _ = run(&ws, "test -f x && echo changed >> x");
        assert_eq!(std::fs::read_to_string(&away_file).unwrap(), "original\n", "the outside file is unchanged");
        assert!(!linked, "the full profile refuses a hard link to a file outside the roots");
    }

    #[test]
    fn implausible_git_layouts_are_rejected() {
        assert!(is_plausible_layout("/ws", &main_layout()));
        assert!(is_plausible_layout("/wt", &linked_layout()));
        // A `.git` file pointed at $HOME must not make $HOME writable.
        let home = GitLayout { git_dir: "/Users/u".into(), common_dir: "/Users/u".into(), ..main_layout() };
        assert!(!is_plausible_layout("/wt", &home));
        let stray = GitLayout { git_dir: "/Users/u/x".into(), ..linked_layout() };
        assert!(!is_plausible_layout("/wt", &stray));
    }

    fn git(dir: &Path, args: &[&str]) -> bool {
        std::process::Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(["-c", "user.name=t", "-c", "user.email=t@example.com"])
            .args(args)
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    }

    /// A main checkout with one commit, plus a linked worktree of it.
    fn repo_with_worktree() -> Option<(tempfile::TempDir, PathBuf, PathBuf)> {
        let dir = tempfile::tempdir().unwrap();
        let main = dir.path().join("main");
        let wt = dir.path().join("wt");
        std::fs::create_dir(&main).unwrap();
        let ok = git(&main, &["init", "-q"])
            && git(&main, &["commit", "-q", "--allow-empty", "-m", "init"])
            && git(&main, &["worktree", "add", "-q", "-b", "wt", wt.to_str().unwrap()]);
        ok.then_some((dir, main, wt))
    }

    #[test]
    fn resolve_git_layout_finds_main_and_linked_git_dirs() {
        let Some((_dir, main, wt)) = repo_with_worktree() else {
            eprintln!("git unavailable; skipping");
            return;
        };
        let common = canonical_string(&main.join(".git"));
        let resolve = |p: &Path| resolve_git_layout(p.to_str().unwrap());
        let m = resolve(&main).unwrap().expect("main layout");
        assert_eq!(
            m,
            GitLayout {
                git_dir: common.clone(),
                common_dir: common.clone(),
                hooks_dir: format!("{common}/hooks"),
            }
        );
        let l = resolve(&wt).unwrap().expect("linked layout");
        assert_eq!(l.common_dir, common);
        assert_eq!(l.git_dir, format!("{common}/worktrees/wt"));
        assert_eq!(l.hooks_dir, format!("{common}/hooks"));
        // A plain directory is not a git workspace.
        let plain = tempfile::tempdir().unwrap();
        assert_eq!(resolve(plain.path()).unwrap(), None);
    }

    #[test]
    fn a_redirected_gitdir_pointer_is_put_back_after_a_codex_stage() {
        let Some((_dir, main, wt)) = repo_with_worktree() else {
            eprintln!("git unavailable; skipping");
            return;
        };
        let git_file = wt.join(".git");
        let original = std::fs::read(&git_file).unwrap();
        let before = GitEntry::read(&wt);
        assert_eq!(before, GitEntry::File(original.clone()));
        // Unchanged: the stage stands.
        assert_eq!(restore_git_entry(&wt, &before), None);

        // Repointed at a planted git dir: the original comes back, the changed
        // one is kept aside, and git resolves the real worktree git dir again.
        let planted = wt.join("planted");
        std::fs::create_dir(&planted).unwrap();
        std::fs::write(&git_file, format!("gitdir: {}\n", planted.display())).unwrap();
        let msg = restore_git_entry(&wt, &before).expect("a changed .git fails the stage");
        assert!(msg.contains("put the original back"), "{msg}");
        assert_eq!(std::fs::read(&git_file).unwrap(), original);
        let aside = std::fs::read_to_string(wt.join(".git.changed-by-stage")).unwrap();
        assert!(aside.contains("planted"), "{aside}");
        let layout = resolve_git_layout(wt.to_str().unwrap()).unwrap().unwrap();
        assert_eq!(layout.git_dir, format!("{}/worktrees/wt", canonical_string(&main.join(".git"))));

        // Replaced by a dir: moved aside under the next free name.
        std::fs::remove_file(&git_file).unwrap();
        std::fs::create_dir(&git_file).unwrap();
        assert!(restore_git_entry(&wt, &before).is_some());
        assert_eq!(std::fs::read(&git_file).unwrap(), original);
        assert!(wt.join(".git.changed-by-stage-2").is_dir());

        // Removed: written back.
        std::fs::remove_file(&git_file).unwrap();
        let msg = restore_git_entry(&wt, &before).unwrap();
        assert!(msg.contains("put it back"), "{msg}");
        assert_eq!(std::fs::read(&git_file).unwrap(), original);

        // A main checkout's `.git` dir that stays a dir, and a plain dir that
        // gains a repo, leave the stage alone.
        let main_before = GitEntry::read(&main);
        assert_eq!(main_before, GitEntry::Dir);
        assert_eq!(restore_git_entry(&main, &main_before), None);
        let plain = tempfile::tempdir().unwrap();
        let plain_before = GitEntry::read(plain.path());
        assert_eq!(plain_before, GitEntry::Missing);
        std::fs::create_dir(plain.path().join(".git")).unwrap();
        assert_eq!(restore_git_entry(plain.path(), &plain_before), None);
    }

    #[test]
    fn resolve_git_layout_follows_a_configured_hooks_path() {
        let Some((_dir, main, wt)) = repo_with_worktree() else {
            eprintln!("git unavailable; skipping");
            return;
        };
        // Husky v9's setting; the dir doesn't exist yet, it must still resolve.
        assert!(git(&main, &["config", "core.hooksPath", ".husky/_"]));
        for ws in [&main, &wt] {
            let layout = resolve_git_layout(ws.to_str().unwrap()).unwrap().unwrap();
            assert_eq!(layout.hooks_dir, format!("{}/.husky/_", canonical_string(ws)));
        }
    }

    #[test]
    fn resolve_git_layout_fails_closed_when_git_cant_answer() {
        let Some((dir, main, wt)) = repo_with_worktree() else {
            eprintln!("git unavailable; skipping");
            return;
        };
        // A sandboxed command could corrupt a linked worktree's HEAD (its git
        // dir is writable); the next profile must refuse, not drop the denies.
        std::fs::write(main.join(".git/worktrees/wt/HEAD"), "junk\n").unwrap();
        let wt_root = vec![wt.to_string_lossy().into_owned()];
        assert!(resolve_git_layout(&wt_root[0]).is_err());
        assert!(build_seatbelt_profile(&wt_root, &[]).is_err());
        // A `.git` file pointing at a git dir git wouldn't use for it.
        let odd = dir.path().join("odd");
        std::fs::create_dir(&odd).unwrap();
        std::fs::write(odd.join(".git"), format!("gitdir: {}\n", main.join(".git").display())).unwrap();
        assert!(resolve_git_layout(odd.to_str().unwrap()).is_err());
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn seatbelt_denies_git_hooks_and_config_but_allows_commits() {
        // Kernel check that the trailing denies beat the earlier allows (the
        // tempdir sits under the allowed $TMPDIR, so only the denies stop it).
        let Some((dir, main, wt)) = repo_with_worktree() else {
            eprintln!("git unavailable; skipping");
            return;
        };
        let run = |ws: &Path, script: &str| -> bool {
            let roots = vec![ws.to_string_lossy().into_owned()];
            let args = vec!["-c".to_string(), script.to_string()];
            let prepared = prepare(&roots, None, OsStr::new("bash"), &args).unwrap();
            ran(
                std::process::Command::new(&prepared.program)
                    .args(&prepared.args)
                    .current_dir(ws)
            )
        };
        for ws in [&main, &wt] {
            assert!(run(ws, "echo x > note.txt"), "workspace writes still work");
            let commit = "git add note.txt && git -c user.name=t -c user.email=t@example.com commit -qm note";
            assert!(run(ws, commit), "git add/commit works in {}", ws.display());
            assert!(!run(ws, "git config user.email evil@example.com"), "config is denied");
            assert!(!run(ws, "git config core.hooksPath /tmp"), "core.hooksPath is denied");
            assert!(!run(ws, "mv .git .git-moved"), "the .git entry can't be replaced");
            assert!(!run(ws, "mkdir -p sub && echo 'gitdir: /x' > sub/.git"), "no nested .git");
            assert!(!run(ws, "mkdir -p sub && echo 'gitdir: /x' > sub/.GIT"), "in any case");
        }
        let hooks = main.join(".git/hooks");
        assert!(!run(&main, &format!("echo x > '{}/pre-commit'", hooks.display())));
        assert!(!run(&wt, &format!("echo x > '{}/pre-commit'", hooks.display())));
        assert!(!hooks.join("pre-commit").exists(), "no hook was planted");
        // No hardlink to the config or a hook inside the writable tree, so
        // nothing can be written through one. `probe` isn't a hook name git runs.
        let config = main.join(".git/config");
        let config_before = std::fs::read(&config).unwrap();
        let probe = hooks.join("probe");
        std::fs::write(&probe, "#!/bin/sh\n").unwrap();
        for ws in [&main, &wt] {
            let to_config = format!("ln '{}' cfg-link && echo '[core]' >> cfg-link", config.display());
            assert!(!run(ws, &to_config), "no hardlink to .git/config from {}", ws.display());
            assert!(!ws.join("cfg-link").exists());
            let to_hook = format!("ln '{}' hook-link && echo evil >> hook-link", probe.display());
            assert!(!run(ws, &to_hook), "no hardlink to a hook from {}", ws.display());
            assert!(!ws.join("hook-link").exists());
        }
        assert_eq!(std::fs::read(&config).unwrap(), config_before, "the config is unchanged");
        assert_eq!(std::fs::read(&probe).unwrap(), b"#!/bin/sh\n", "the hook is unchanged");
        // Legacy remote definitions a later `git fetch` would follow.
        assert!(!run(&main, "mkdir -p .git/remotes && echo 'URL: /evil' > .git/remotes/origin"), "remotes/ is denied");
        assert!(!run(&main, "mkdir -p .git/branches && echo /evil > .git/branches/origin"), "branches/ is denied");
        // From the main checkout, a sibling worktree can't be repointed, and
        // submodule git dirs can't gain hooks or config.
        assert!(!run(&main, "echo /evil > .git/worktrees/wt/commondir"), "sibling commondir is denied");
        assert!(!run(&main, "echo /evil > .git/worktrees/wt/gitdir"), "sibling gitdir is denied");
        // Nor renamed away and replaced (seatbelt doesn't check moved children).
        assert!(!run(&main, "mv .git/worktrees/wt .git/worktrees/wt-old"), "a worktree dir can't be renamed");
        assert!(!run(&main, "mv .git/worktrees .git/w-old"), "worktrees/ can't be renamed");
        assert!(!run(&main, "mkdir .git/worktrees/planted"), "no new worktree dir");
        assert!(main.join(".git/worktrees/wt/commondir").exists(), "the sibling is intact");
        assert!(!run(&main, "mkdir -p .git/modules/m/hooks"), "submodule git dirs are denied");
        assert!(
            !run(&main, "mkdir -p .git/worktrees/wt/modules/m/hooks"),
            "a sibling worktree's submodule git dirs are denied"
        );
        // A configured hooks dir inside the workspace (husky) is denied too.
        assert!(git(&main, &["config", "core.hooksPath", ".husky/_"]));
        std::fs::create_dir_all(wt.join(".husky")).unwrap();
        assert!(!run(&wt, "mkdir -p .husky/_ && echo x > .husky/_/pre-commit"), "hooksPath is denied");
        assert!(!run(&wt, "mv .husky .husky-moved"), "the hooks dir's parent can't be swapped");
        assert!(!wt.join(".husky/_/pre-commit").exists(), "no hook was planted");
        // Commits still work with a configured hooks path.
        let commit = "echo y > note.txt && git add note.txt && git -c user.name=t -c user.email=t@example.com commit -qm y";
        assert!(run(&wt, commit), "git commit still works");
        // A hooks dir in another writable root ($TMPDIR holds the tempdir): its
        // parents there can't be swapped either.
        let shared = dir.path().join("shared");
        std::fs::create_dir_all(shared.join("hooks")).unwrap();
        assert!(git(&main, &["config", "core.hooksPath", shared.join("hooks").to_str().unwrap()]));
        let moved = dir.path().join("shared-old");
        for ws in [&main, &wt] {
            let swap = format!("mv '{}' '{}'", shared.display(), moved.display());
            assert!(!run(ws, &swap), "the hooks dir's parent outside the workspace can't be swapped");
            let plant = format!("echo x > '{}/pre-commit'", shared.join("hooks").display());
            assert!(!run(ws, &plant), "hooksPath outside the workspace is denied");
        }
        assert!(!moved.exists() && !shared.join("hooks/pre-commit").exists(), "nothing was swapped or planted");
        let commit = "echo z > note.txt && git add note.txt && git -c user.name=t -c user.email=t@example.com commit -qm z";
        assert!(run(&wt, commit), "git commit still works");
    }

    #[test]
    fn assemble_write_roots_is_narrow() {
        let roots = assemble_write_roots(&["/ws".to_string()], Some("/home/u"), Some("/tmp/session"), None, None, &PrivateBases::default()).subpaths;
        assert!(roots.contains(&"/ws".to_string()));
        assert!(roots.contains(&"/home/u/.claude/projects".to_string()));
        assert!(!roots.contains(&"/home/u/.claude".to_string()), "never ~/.claude as a whole");
        assert!(!roots.contains(&"/home/u/.cache".to_string()), "never the shared ~/.cache");
        assert!(roots.contains(&"/tmp/session".to_string()));
        assert!(roots.contains(&"/dev".to_string()));
        // No GLOBAL package-manager dirs are writable — several are config/exec
        // dirs (a sandboxed agent must not plant a ~/.cargo/config.toml
        // rustc-wrapper or ~/.gradle/init.d/*.gradle that runs outside the
        // sandbox). Builds get a CONFINED cache via env redirect, not these.
        assert!(!roots.iter().any(|r| {
            r == "/home/u/.ssh"
                || r == "/home/u/.aws"
                || r == "/home/u/.config"
                || r == "/home/u/Library/Caches"
                || r == "/home/u/.cargo"
                || r == "/home/u/.gradle"
                || r == "/home/u/.rustup"
                || r == "/home/u/go"
                || r == "/home/u"
                || r == "/var/folders"
                || r == "/private/var/folders"
        }));
    }

    #[test]
    fn readonly_missions_get_no_write_roots_beyond_temp() {
        // A readonly (review/probe) mission is `Some(vec![])` → temp-only. It must
        // NOT gain the workspace OR any package-manager dir. (The gap that let
        // the first cut of B3 accidentally grant readonly missions write access
        // to ~/.cargo etc.)
        let roots = assemble_write_roots(&[], Some("/home/u"), Some("/tmp/session"), None, None, &PrivateBases::default()).subpaths;
        assert!(!roots.iter().any(|r| r.starts_with("/home/u/.cargo") || r == "/home/u/go"));
        assert!(!roots.contains(&"/ws".to_string()));
        // Temp + the CLI's own dirs are still there (a shell needs them).
        assert!(roots.contains(&"/tmp/session".to_string()));
        assert!(roots.contains(&"/home/u/.claude/projects".to_string()));
    }

    #[test]
    fn sandbox_cache_env_redirects_into_the_mission_cache_root() {
        let env: std::collections::HashMap<String, String> =
            sandbox_cache_env("/c/build-cache/abc/").into_iter().collect();
        // Every redirect points under the mission's cache root, never at ~.
        for (k, v) in &env {
            assert!(v.starts_with("/c/build-cache/abc/"), "{k}={v} escaped the cache root");
        }
        assert!(env.get("CARGO_HOME").unwrap().ends_with("/cargo"));
        assert!(env.contains_key("npm_config_cache"));
        assert!(env.contains_key("GOPATH"));
        assert!(env.contains_key("GRADLE_USER_HOME"));
        // The shared ~/.cache isn't writable: XDG caches go to the root too.
        assert_eq!(env.get("XDG_CACHE_HOME").unwrap(), "/c/build-cache/abc/xdg-cache");
        for k in ["PRE_COMMIT_HOME", "UV_CACHE_DIR", "PIP_CACHE_DIR"] {
            assert!(env.contains_key(k), "{k} is redirected");
        }
        // A sandboxed Claude stage gets auto memory off (its dir is denied).
        assert_eq!(claude_stage_env(), vec![("CLAUDE_CODE_DISABLE_AUTO_MEMORY".to_string(), "1".to_string())]);
    }

    #[test]
    fn a_codex_workspace_write_stage_gets_its_own_cache_root_per_workspace() {
        let base = Path::new("/home/u/Library/Caches/octopush/build-cache");
        let a = codex_cache_root(base, "/ws-a");
        assert_eq!(a, codex_cache_root(base, "/ws-a"));
        assert_ne!(a, codex_cache_root(base, "/ws-b"));
        // Never the root a sandboxed mission on the same workspace builds with.
        assert_ne!(a, mission_cache_root(base, "/ws-a", &["/ws-a".to_string()], RC));
        assert_ne!(a, mission_cache_root(base, "/ws-a", &[], RC));
        // In the workspace's dir, so deleting the workspace removes it too.
        assert_eq!(a.parent(), Some(workspace_cache_dir(base, "/ws-a").as_path()));
    }

    #[test]
    fn codex_build_cache_makes_a_private_root_and_redirects_into_it() {
        let ws = tempfile::tempdir().unwrap();
        let caches = tempfile::tempdir().unwrap();
        let base = caches.path().join("build-cache");
        let scope = ws.path().join("octopush-codex-cache-test").to_string_lossy().into_owned();
        let (root, env) = codex_build_cache_in(&base, &scope).unwrap();
        assert!(Path::new(&root).is_dir());
        assert!(Path::new(&root).starts_with(std::fs::canonicalize(&base).unwrap()), "{root} is under the base");
        for (k, v) in &env {
            assert!(v.starts_with(&format!("{root}/")), "{k}={v} escaped the cache root");
        }
        assert!(env.iter().any(|(k, _)| k == "npm_config_cache"));
        assert!(env.iter().any(|(k, _)| k == "CARGO_HOME"));
        // Codex keeps the user's TMPDIR: only Claude stages get their own.
        assert_eq!(env, sandbox_cache_env(&root));
        assert!(!env.iter().any(|(k, _)| k == "TMPDIR"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&root).unwrap().permissions().mode() & 0o777, 0o700);
        }
        remove_workspace_dirs(Some(base.as_path()), None, None, &scope).unwrap();
        assert!(!Path::new(&root).exists(), "deleting the workspace removes its cache");
    }

    #[test]
    fn each_workspace_and_access_mode_gets_its_own_cache_root_outside_every_shared_write_root() {
        let home = "/home/u";
        let tmpdir = "/private/var/folders/xy/T";
        let base = Path::new("/home/u/Library/Caches/octopush/build-cache");
        let ws_a = vec!["/ws-a".to_string()];
        let a = mission_cache_root(base, "/ws-a", &ws_a, RC);
        let b = mission_cache_root(base, "/ws-b", &["/ws-b".to_string()], RC);
        // A different workspace, or a readonly mission on the same one, gets a
        // different root, so a readonly review never builds with a cache a
        // writer on that workspace (or any other workspace) filled.
        assert_ne!(a, b);
        assert_ne!(a, mission_cache_root(base, "/ws-a", &[], RC));
        // Missions with the same workspace and access mode share one root.
        assert_eq!(mission_cache_root(base, "/ws-a", &[], RC), mission_cache_root(base, "/ws-a", &[], RC));
        // ...but only launches of the same tenant: an exec-`none` readonly
        // stage, a Codex stage of a sandboxed readonly mission and an
        // in-process `run_command` each get their own, in the same dir.
        let tenants = [
            RC,
            CacheTenant::Cli { exec_choice: "none", reads_confined: false },
            CacheTenant::Cli { exec_choice: "sandbox", reads_confined: false },
            CacheTenant::InProcess,
            CacheTenant::CodexWorkspaceWrite,
        ];
        let roots: Vec<PathBuf> = tenants.iter().map(|t| mission_cache_root(base, "/ws-a", &[], *t)).collect();
        for (i, r) in roots.iter().enumerate() {
            assert!(roots.iter().skip(i + 1).all(|o| o != r), "{:?} shares a root", tenants[i]);
            assert_eq!(r.parent(), Some(workspace_cache_dir(base, "/ws-a").as_path()));
        }
        // Every mode's root sits in the one dir of its workspace.
        let ws_dir = workspace_cache_dir(base, "/ws-a");
        assert_eq!(a.parent(), Some(ws_dir.as_path()));
        assert_eq!(mission_cache_root(base, "/ws-a", &[], RC).parent(), Some(ws_dir.as_path()));
        assert_eq!(ws_dir.parent(), Some(base));
        assert_ne!(ws_dir, workspace_cache_dir(base, "/ws-b"));
        assert_eq!(ws_dir, workspace_cache_dir(base, "/ws-a/"), "a trailing slash is the same workspace");
        // The base sits outside every root all missions share (temp, ~/.claude,
        // ~/.cache), so only the own subtree is ever writable.
        let shared = system_write_roots(Some(home), Some(tmpdir), None);
        for r in &shared {
            assert!(!base.starts_with(r), "the cache base {} is inside the write root {r}", base.display());
        }
        let a_str = a.to_string_lossy().into_owned();
        let b_str = b.to_string_lossy().into_owned();
        let roots = assemble_write_roots(&[ws_a[0].clone(), a_str.clone()], Some(home), Some(tmpdir), None, None, &PrivateBases::default()).subpaths;
        assert!(roots.contains(&a_str));
        assert!(!roots.iter().any(|r| Path::new(&b_str).starts_with(r)), "mission B's cache is writable to A");
    }

    #[test]
    fn the_cache_root_is_allowed_as_given_and_the_root_dir_itself_is_denied() {
        // A real dir and a symlink to it: the profile must take the given path
        // and never add the link's target as another writable root.
        let dir = tempfile::tempdir().unwrap();
        let real = dir.path().join("real");
        std::fs::create_dir(&real).unwrap();
        let root = canonical_string(&real);
        let p = build_seatbelt_profile(&[], std::slice::from_ref(&root)).unwrap();
        let allow = p.find("(allow file-write*").unwrap();
        let deny = p.find("(deny file-write*\n").expect("a deny block for the cache root");
        let link = p.find("(deny file-link\n").expect("a file-link deny for the cache root");
        let rule = format!("(subpath {})", sbpl_string(&root));
        assert!(p[allow..deny].contains(&rule), "writes inside the root are allowed");
        let pin = format!("(literal {})", sbpl_string(&root));
        assert!(p[deny..link].contains(&pin), "the root can't be removed or replaced");
        assert!(p[link..].contains(&pin), "the root can't be hardlinked");
        #[cfg(unix)]
        {
            let target = dir.path().join("target");
            std::fs::create_dir(&target).unwrap();
            let via_link = dir.path().join("link");
            std::os::unix::fs::symlink(&target, &via_link).unwrap();
            let link_str = via_link.to_string_lossy().into_owned();
            let p = build_seatbelt_profile(&[], std::slice::from_ref(&link_str)).unwrap();
            let target_rule = format!("(subpath {})", sbpl_string(&canonical_string(&target)));
            assert!(!p.contains(&target_rule), "a cache root is never re-resolved");
        }
    }

    #[test]
    #[cfg(unix)]
    fn ensure_cache_root_refuses_a_root_or_base_that_isnt_a_real_dir() {
        use std::os::unix::fs::PermissionsExt;
        let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().join("build-cache");
        let root = base.join("ws").join("key");
        let made = ensure_cache_root(&root).unwrap();
        assert_eq!(made, std::fs::canonicalize(&base).unwrap().join("ws").join("key"));
        assert_eq!(std::fs::canonicalize(&made).unwrap(), made, "the returned root is its own realpath");
        assert_eq!(mode(&made), 0o700);
        assert_eq!(mode(&base.join("ws")), 0o700);
        assert_eq!(mode(&base), 0o700);
        // Idempotent for a real dir.
        assert_eq!(ensure_cache_root(&root).unwrap(), made);

        // The root swapped for a symlink to a dir outside: refused, and the
        // target isn't chmodded.
        let target = dir.path().join("target");
        std::fs::create_dir(&target).unwrap();
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::remove_dir(&made).unwrap();
        std::os::unix::fs::symlink(&target, &made).unwrap();
        assert!(ensure_cache_root(&root).is_err(), "a symlinked root is refused");
        assert_eq!(mode(&target), 0o755, "the link's target keeps its mode");
        // A dangling link, or a file, in the root's place.
        std::fs::remove_file(&made).unwrap();
        std::os::unix::fs::symlink(dir.path().join("nowhere"), &made).unwrap();
        assert!(ensure_cache_root(&root).is_err(), "a dangling link is refused");
        assert!(!dir.path().join("nowhere").exists(), "nothing was created through it");
        std::fs::remove_file(&made).unwrap();
        std::fs::write(&made, "x").unwrap();
        assert!(ensure_cache_root(&root).is_err(), "a file is refused");

        // A symlinked base is refused too.
        let link_base = dir.path().join("link-base");
        std::os::unix::fs::symlink(&target, &link_base).unwrap();
        assert!(ensure_cache_root(&link_base.join("ws").join("key")).is_err(), "a symlinked base is refused");
        assert_eq!(mode(&target), 0o755);
        assert!(!target.join("ws").exists());

        // And a symlinked workspace dir.
        let other = base.join("other");
        std::os::unix::fs::symlink(&target, &other).unwrap();
        assert!(ensure_cache_root(&other.join("key")).is_err(), "a symlinked workspace dir is refused");
        assert_eq!(mode(&target), 0o755);
        assert!(!target.join("key").exists());
    }

    #[test]
    fn a_stage_temp_dir_is_keyed_by_its_cache_root_and_short_enough_for_sockets() {
        let home = "/Users/abcdefgh";
        let base = PathBuf::from(format!("{home}/Library/Caches/octopush/build-cache"));
        let tmp_base = PathBuf::from(format!("{home}/Library/Caches/octopush/tmp"));
        let writer = mission_cache_root(&base, "/ws-a", &["/ws-a".to_string()], RC);
        let reader = mission_cache_root(&base, "/ws-a", &[], RC);
        let other_ws = mission_cache_root(&base, "/ws-b", &["/ws-b".to_string()], RC);
        let t = stage_tmp_dir(&tmp_base, &writer).unwrap();
        assert_eq!(t.parent(), Some(tmp_base.as_path()));
        assert_eq!(stage_tmp_dir(&tmp_base, &writer), Some(t.clone()), "stable");
        assert_ne!(stage_tmp_dir(&tmp_base, &reader), Some(t.clone()), "per access mode");
        assert_ne!(stage_tmp_dir(&tmp_base, &other_ws), Some(t.clone()), "per workspace");
        // The base differs between the app and a resolved form; the key
        // doesn't.
        let real = PathBuf::from("/private").join(writer.strip_prefix("/").unwrap());
        assert_eq!(stage_tmp_dir(&tmp_base, &real), Some(t.clone()));
        assert_eq!(stage_tmp_dir(&tmp_base, Path::new("/")), None);
        // macOS caps a Unix socket path at 104 bytes (103 + NUL). The temp dir
        // stays near the default `/var/folders/…/T/` (49 bytes) instead of
        // `<cache root>/tmp`.
        let t_len = t.to_string_lossy().len();
        let in_root_len = writer.join("tmp").to_string_lossy().len();
        assert_eq!(t_len, 60, "{}", t.display());
        assert_eq!(in_root_len, 89);
        // `tempfile::tempdir()` + `/x.sock` fits, as a Python multiprocessing
        // listener (`/pymp-xxxxxxxx/listener-xxxxxxxx`) does.
        assert!(t_len + "/.tmpAbC123/x.sock".len() < 104);
        assert!(t_len + "/pymp-abcdefgh/listener-abcdefgh".len() < 104);
    }

    #[test]
    fn stage_dirs_give_a_claude_stage_its_own_temp_dir_and_nothing_else() {
        use crate::orchestrator::cli_runner::sandbox_read_dir_args;
        let ws = tempfile::tempdir().unwrap();
        let caches = tempfile::tempdir().unwrap();
        let (base, tmp_base) = (caches.path().join("build-cache"), caches.path().join("tmp"));
        let roots = vec![ws.path().to_string_lossy().into_owned()];
        let scope = format!("{}-stage-tmp-test", roots[0]);
        let make = |scope: Option<&str>, private_tmp: bool| {
            StageDirs::make_in(Some(base.clone()), Some(tmp_base.clone()), &roots, scope, RC, private_tmp)
        };
        let claude = make(Some(scope.as_str()), true).unwrap();
        let root = claude.cache_root.clone().unwrap();
        let tmp = claude.tmp.clone().unwrap();
        assert_eq!(claude.dirs(), vec![root.clone(), tmp.clone()], "cache root, then temp dir");
        assert!(Path::new(&tmp).is_dir());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&tmp).unwrap().permissions().mode() & 0o777, 0o700);
        }
        assert_eq!(std::fs::canonicalize(&tmp).unwrap().to_string_lossy(), tmp, "a realpath");
        // TMPDIR is the stage's own dir, never the user-wide one, and the
        // cache env is the same as without it.
        let env = claude.env();
        let tmpdirs: Vec<&String> = env.iter().filter(|(k, _)| k == "TMPDIR").map(|(_, v)| v).collect();
        assert_eq!(tmpdirs, vec![&tmp]);
        let without_tmp: Vec<(String, String)> = env.iter().filter(|(k, _)| k != "TMPDIR").cloned().collect();
        assert_eq!(without_tmp, sandbox_cache_env(&root));
        // Outside every shared write root, so no other workspace's stage can
        // write it (or plant `.claude/skills` in it). (On Linux too, now that
        // `~/.cache`, Linux's cache dir, is no longer a shared root.) Checked
        // on the paths the real bases give, which nothing here creates.
        if let (Some(real_base), Some(real_tmp_base)) = (build_cache_base(), stage_tmp_base()) {
            let (_, tmp) = stage_dir_paths(&real_base, &real_tmp_base, &scope, &roots, RC, true);
            let tmp = tmp.unwrap();
            let home = std::env::var("HOME").ok();
            let shared = assemble_write_roots(
                &[],
                home.as_deref(),
                std::env::var("TMPDIR").ok().as_deref(),
                None,
                current_uid(),
                &private_bases(),
            )
            .subpaths;
            for r in &shared {
                assert!(!tmp.starts_with(r), "{} is inside {r}", tmp.display());
            }
        }
        // A read-confined stage names exactly these two with `--add-dir`.
        let add = sandbox_read_dir_args(true, &claude.dirs());
        assert_eq!(add, vec!["--add-dir".to_string(), root.clone(), "--add-dir".to_string(), tmp.clone()]);

        // Without `private_tmp`, for the same tenant: the same cache root, no
        // temp dir, no TMPDIR. (TALK's `run_command` and Codex stages have
        // tenants of their own, so roots of their own.)
        let plain = make(Some(scope.as_str()), false).unwrap();
        assert_eq!(plain.dirs(), vec![root.clone()]);
        assert_eq!(plain.env(), sandbox_cache_env(&root));
        // No cache scope: nothing at all, even when a temp dir was asked for.
        let none = make(None, true).unwrap();
        assert!(none.dirs().is_empty() && none.env().is_empty());

        // Deleting the workspace removes its temp dirs with its caches.
        remove_workspace_dirs(Some(base.as_path()), Some(tmp_base.as_path()), None, &scope).unwrap();
        assert!(!Path::new(&tmp).exists() && !Path::new(&root).exists());
    }

    #[test]
    #[cfg(unix)]
    fn ensure_stage_tmp_refuses_a_dir_or_base_that_isnt_a_real_dir() {
        use std::os::unix::fs::PermissionsExt;
        let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().join("tmp");
        let made = ensure_stage_tmp(&base.join("key")).unwrap();
        assert_eq!(made, std::fs::canonicalize(&base).unwrap().join("key"));
        assert_eq!((mode(&made), mode(&base)), (0o700, 0o700));
        assert_eq!(ensure_stage_tmp(&base.join("key")).unwrap(), made, "idempotent");
        let target = dir.path().join("target");
        std::fs::create_dir(&target).unwrap();
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::remove_dir(&made).unwrap();
        std::os::unix::fs::symlink(&target, &made).unwrap();
        assert!(ensure_stage_tmp(&base.join("key")).is_err(), "a symlinked temp dir is refused");
        assert_eq!(mode(&target), 0o755, "the link's target keeps its mode");
        let link_base = dir.path().join("link-base");
        std::os::unix::fs::symlink(&target, &link_base).unwrap();
        assert!(ensure_stage_tmp(&link_base.join("key")).is_err(), "a symlinked base is refused");
        assert!(!target.join("key").exists());
    }

    #[test]
    #[cfg(unix)]
    fn prune_removes_stage_temp_dirs_unused_for_too_long() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().join("octopush").join("tmp");
        let old = ensure_stage_tmp(&base.join("old")).unwrap();
        let fresh = ensure_stage_tmp(&base.join("fresh")).unwrap();
        std::fs::write(old.join("f"), "x").unwrap();
        let day = std::time::Duration::from_secs(24 * 60 * 60);
        let past = std::time::SystemTime::now() - 40 * day;
        std::fs::File::open(&old).unwrap().set_modified(past).unwrap();
        let now = std::time::SystemTime::now();
        assert_eq!(prune_tmp_base(&base, now, 30 * day), 1);
        assert!(!old.exists() && fresh.exists());
        // Through a symlinked base, nothing.
        let link = dir.path().join("octopush").join("link");
        std::os::unix::fs::symlink(&base, &link).unwrap();
        std::fs::File::open(&fresh).unwrap().set_modified(past).unwrap();
        assert_eq!(prune_tmp_base(&link, now, 30 * day), 0);
        assert!(fresh.exists());
    }

    #[test]
    #[cfg(unix)]
    fn ensure_cache_root_marks_the_root_as_just_used() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("build-cache").join("ws").join("key");
        let made = ensure_cache_root(&root).unwrap();
        let old = std::time::SystemTime::now() - 2 * BUILD_CACHE_MAX_AGE;
        let set_old = |p: &Path| std::fs::File::open(p).unwrap().set_modified(old).unwrap();
        set_old(&made);
        set_old(made.parent().unwrap());
        let now = std::time::SystemTime::now();
        assert!(is_stale(&made, now, BUILD_CACHE_MAX_AGE));
        ensure_cache_root(&root).unwrap();
        assert!(!is_stale(&made, now, BUILD_CACHE_MAX_AGE), "a used root is fresh again");
        assert!(!is_stale(made.parent().unwrap(), now, BUILD_CACHE_MAX_AGE));
    }

    #[test]
    #[cfg(unix)]
    fn pruning_removes_only_caches_unused_past_the_max_age() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().join("build-cache");
        let now = std::time::SystemTime::now();
        let old = now - 2 * BUILD_CACHE_MAX_AGE;
        let set_old = |p: &Path| std::fs::File::open(p).unwrap().set_modified(old).unwrap();

        // Workspace A: a stale readonly root beside a fresh writer root. The
        // stale one holds a link to a dir outside the base.
        let stale = ensure_cache_root(&mission_cache_root(&base, "/ws-a", &[], RC)).unwrap();
        let fresh = ensure_cache_root(&mission_cache_root(&base, "/ws-a", &["/ws-a".to_string()], RC)).unwrap();
        let outside = dir.path().join("outside");
        std::fs::create_dir(&outside).unwrap();
        std::fs::write(outside.join("keep"), "x").unwrap();
        std::fs::create_dir_all(stale.join("cargo")).unwrap();
        std::os::unix::fs::symlink(&outside, stale.join("cargo/link")).unwrap();
        set_old(&stale);
        set_old(stale.parent().unwrap());
        // Workspace B: only stale roots, so its dir goes too.
        let gone = ensure_cache_root(&mission_cache_root(&base, "/ws-b", &[], RC)).unwrap();
        set_old(&gone);
        let ws_b = gone.parent().unwrap().to_path_buf();
        set_old(&ws_b);

        assert_eq!(prune_cache_base(&base, now, BUILD_CACHE_MAX_AGE), 2);
        assert!(!stale.exists());
        assert!(fresh.is_dir(), "a cache used recently stays");
        assert!(stale.parent().unwrap().is_dir(), "a workspace with a fresh cache keeps its dir");
        assert!(!ws_b.exists(), "an emptied stale workspace dir is removed");
        assert!(outside.join("keep").exists(), "nothing behind a link is touched");
        // Nothing left to prune.
        assert_eq!(prune_cache_base(&base, now, BUILD_CACHE_MAX_AGE), 0);
        assert_eq!(prune_cache_base(&dir.path().join("missing"), now, BUILD_CACHE_MAX_AGE), 0);
    }

    #[test]
    #[cfg(unix)]
    fn pruning_through_a_symlinked_base_or_parent_removes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let old = std::time::SystemTime::now() - 2 * BUILD_CACHE_MAX_AGE;
        let set_old = |p: &Path| std::fs::File::open(p).unwrap().set_modified(old).unwrap();
        // Old user data two levels down in the dir a link points at.
        let target = dir.path().join("target");
        let entry = target.join("project").join("src");
        std::fs::create_dir_all(&entry).unwrap();
        std::fs::write(entry.join("main.rs"), "x").unwrap();
        set_old(&entry);
        set_old(entry.parent().unwrap());
        let now = std::time::SystemTime::now();

        // `build-cache` itself is the link.
        let link_base = dir.path().join("build-cache");
        std::os::unix::fs::symlink(&target, &link_base).unwrap();
        assert_eq!(prune_cache_base(&link_base, now, BUILD_CACHE_MAX_AGE), 0);
        assert!(entry.join("main.rs").exists(), "the link's target keeps its old entries");

        // `…/Caches/octopush` is the link, `build-cache` a real dir inside.
        let real_parent = dir.path().join("real-parent");
        std::fs::create_dir(&real_parent).unwrap();
        std::fs::rename(&target, real_parent.join("build-cache")).unwrap();
        let link_parent = dir.path().join("octopush");
        std::os::unix::fs::symlink(&real_parent, &link_parent).unwrap();
        let moved = real_parent.join("build-cache").join("project").join("src");
        assert_eq!(prune_cache_base(&link_parent.join("build-cache"), now, BUILD_CACHE_MAX_AGE), 0);
        assert!(moved.join("main.rs").exists(), "nothing behind a linked parent is pruned");

        // The same tree reached directly is pruned, so the refusals above are
        // the base check and not the entries being fresh.
        assert_eq!(prune_cache_base(&real_parent.join("build-cache"), now, BUILD_CACHE_MAX_AGE), 1);
        assert!(!moved.exists());
    }

    #[test]
    #[cfg(unix)]
    fn removing_a_workspaces_caches_takes_every_mode_and_spares_other_workspaces() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().join("build-cache");
        let a_ro = ensure_cache_root(&mission_cache_root(&base, "/ws-a", &[], RC)).unwrap();
        let a_rw = ensure_cache_root(&mission_cache_root(&base, "/ws-a", &["/ws-a".to_string()], RC)).unwrap();
        let a_codex = ensure_cache_root(&codex_cache_root(&base, "/ws-a")).unwrap();
        // Every tenant's root sits in the same workspace dir.
        let open = CacheTenant::Cli { exec_choice: "none", reads_confined: false };
        let a_open = ensure_cache_root(&mission_cache_root(&base, "/ws-a", &[], open)).unwrap();
        let a_talk = ensure_cache_root(&mission_cache_root(&base, "/ws-a", &[], CacheTenant::InProcess)).unwrap();
        let b = ensure_cache_root(&mission_cache_root(&base, "/ws-b", &[], RC)).unwrap();
        remove_cache_dir(&workspace_cache_dir(&base, "/ws-a/")).unwrap();
        assert!(!a_ro.exists() && !a_rw.exists() && !a_codex.exists() && !a_open.exists() && !a_talk.exists());
        assert!(!workspace_cache_dir(&base, "/ws-a").exists());
        assert!(b.is_dir(), "another workspace's cache stays");
        // Already gone, or never made: fine.
        remove_cache_dir(&workspace_cache_dir(&base, "/ws-a")).unwrap();
        // A link in the workspace dir's place is left alone, its target too.
        let target = dir.path().join("target");
        std::fs::create_dir(&target).unwrap();
        std::os::unix::fs::symlink(&target, workspace_cache_dir(&base, "/ws-c")).unwrap();
        remove_cache_dir(&workspace_cache_dir(&base, "/ws-c")).unwrap();
        assert!(target.is_dir());
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn seatbelt_stops_a_stage_swapping_its_cache_root_for_a_symlink() {
        use std::os::unix::fs::PermissionsExt;
        let ws = tempfile::tempdir().unwrap();
        let roots = vec![ws.path().to_string_lossy().into_owned()];
        let scope = format!("{}-swap-test", roots[0]);
        let base = build_cache_base().unwrap();
        // A dir outside every write root (the base itself is one).
        let target = base.join("swap-test-target");
        std::fs::create_dir_all(&target).unwrap();
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o755)).unwrap();
        let swap = format!(
            "root=\"$(dirname \"$CARGO_HOME\")\"; rm -rf \"$root\"; mv \"$root\" \"$root.old\"; ln -s '{}' \"$root\" && test -L \"$root\"",
            target.display()
        );
        let args = vec!["-c".to_string(), swap];
        let prepared = prepare(&roots, Some(scope.as_str()), OsStr::new("bash"), &args).unwrap();
        let cargo_home = prepared.env.iter().find(|(k, _)| k == "CARGO_HOME").unwrap().1.clone();
        let own = Path::new(&cargo_home).parent().unwrap().to_path_buf();
        let swapped = ran(
            std::process::Command::new(&prepared.program)
                .args(&prepared.args)
                .envs(prepared.env.iter().cloned())
        );
        assert!(!swapped, "the stage can't replace its cache root");
        let meta = std::fs::symlink_metadata(&own).unwrap();
        assert!(meta.is_dir() && !meta.file_type().is_symlink(), "the cache root is still a real dir");

        // Even if the root were swapped some other way, the next prepare
        // refuses it and leaves the target alone.
        std::fs::remove_dir_all(&own).unwrap();
        std::os::unix::fs::symlink(&target, &own).unwrap();
        let probe = vec!["-c".to_string(), "true".to_string()];
        assert!(prepare(&roots, Some(scope.as_str()), OsStr::new("bash"), &probe).is_err());
        let target_mode = std::fs::metadata(&target).unwrap().permissions().mode() & 0o777;
        let _ = std::fs::remove_file(&own);
        let _ = std::fs::remove_dir_all(workspace_cache_dir(&base, &scope));
        let _ = std::fs::remove_dir_all(&target);
        assert_eq!(target_mode, 0o755, "the link's target wasn't chmodded");
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn seatbelt_lets_a_claude_stage_write_its_own_temp_dir_only() {
        let ws = tempfile::tempdir().unwrap();
        let roots = vec![ws.path().to_string_lossy().into_owned()];
        let scope = format!("{}-seatbelt-tmp-test", roots[0]);
        let run = |script: &str| {
            let mut seen: Vec<String> = Vec::new();
            let args = vec!["-c".to_string(), script.to_string()];
            let prepared = prepare_with(&roots, Some(scope.as_str()), RC, OsStr::new("bash"), &args, true, None, None, |dirs| {
                seen = dirs.to_vec();
                Vec::new()
            })
            .unwrap();
            let ok = ran(
                std::process::Command::new(&prepared.program)
                    .args(&prepared.args)
                    .envs(prepared.env.iter().cloned())
            );
            (ok, prepared.env, seen)
        };
        let (ok, env, seen) = run("echo x > \"$TMPDIR/probe\" && mkdir -p \"$TMPDIR/d\"");
        let tmp = env.iter().find(|(k, _)| k == "TMPDIR").unwrap().1.clone();
        assert!(ok, "the stage writes its own temp dir");
        assert_eq!(seen.len(), 2);
        assert_eq!(seen[1], tmp);
        // The temp dir itself can't be swapped for a link.
        let (swapped, _, _) = run("mv \"$TMPDIR\" \"$TMPDIR.old\" || rm -rf \"$TMPDIR\"; ln -s / \"$TMPDIR\"");
        assert!(!swapped);
        assert!(std::fs::symlink_metadata(&tmp).unwrap().is_dir());
        // Another stage's temp dir (same base, other key) is denied.
        let sibling = Path::new(&tmp).parent().unwrap().join("not-this-stage");
        let (planted, _, _) = run(&format!("mkdir -p '{}'", sibling.display()));
        assert!(!planted && !sibling.exists());
        let _ = remove_workspace_build_caches(&scope);
        assert!(!Path::new(&tmp).exists());
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn the_real_cache_base_is_outside_every_shared_write_root() {
        let base = build_cache_base().expect("a user cache dir");
        let home = std::env::var("HOME").ok();
        let tmpdir = std::env::var("TMPDIR").ok();
        let shared = assemble_write_roots(&[], home.as_deref(), tmpdir.as_deref(), None, current_uid(), &private_bases()).subpaths;
        for base in [base, stage_tmp_base().expect("a user cache dir"), codex_home_base().expect("a user cache dir")] {
            let real = canonical_lenient(&base);
            for r in &shared {
                assert!(!base.starts_with(r) && !real.starts_with(r), "{} is inside {r}", base.display());
            }
        }
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn seatbelt_lets_a_mission_write_only_its_own_build_cache() {
        let ws = tempfile::tempdir().unwrap();
        let roots = vec![ws.path().to_string_lossy().into_owned()];
        let scope = format!("{}-cache-test", roots[0]);
        let args = vec!["-c".to_string(), "mkdir -p \"$CARGO_HOME\" && echo x > \"$CARGO_HOME/probe\"".to_string()];
        let prepared = prepare(&roots, Some(scope.as_str()), OsStr::new("bash"), &args).unwrap();
        let ok = ran(
            std::process::Command::new(&prepared.program)
                .args(&prepared.args)
                .envs(prepared.env.iter().cloned())
        );
        assert!(ok, "the mission's own cache is writable");
        // A sibling under the shared base is another mission's cache.
        let base = build_cache_base().unwrap();
        let sibling = base.join("not-this-mission");
        let plant = vec!["-c".to_string(), format!("mkdir -p '{}'", sibling.display())];
        let prepared = prepare(&roots, Some(scope.as_str()), OsStr::new("bash"), &plant).unwrap();
        let planted = ran(
            std::process::Command::new(&prepared.program)
                .args(&prepared.args)
        );
        assert!(!planted && !sibling.exists(), "another mission's cache is denied");

        // The same workspace's roots for other access modes sit beside this
        // one in its workspace dir: the stage can neither create them nor,
        // once they exist, write inside them.
        let run = |script: String| {
            let args = vec!["-c".to_string(), script];
            let prepared = prepare(&roots, Some(scope.as_str()), OsStr::new("bash"), &args).unwrap();
            ran(
                std::process::Command::new(&prepared.program)
                    .args(&prepared.args)
            )
        };
        let readonly = mission_cache_root(&base, &scope, &[], RC);
        let codex = codex_cache_root(&base, &scope);
        // Nor the root a read-confined Claude stage with the same write roots
        // loads with `--add-dir`: an in-process `run_command` has its own.
        let claude_same_roots = mission_cache_root(&base, &scope, &roots, RC);
        for other in [&readonly, &codex, &claude_same_roots] {
            assert!(!run(format!("mkdir '{}'", other.display())), "{} can't be created", other.display());
            assert!(!other.exists());
            let made = ensure_cache_root(other).unwrap();
            assert!(!run(format!("echo x > '{}/probe'", made.display())), "{} can't be written", made.display());
            assert!(!made.join("probe").exists());
            assert!(!run(format!("mkdir '{}/cargo'", made.display())));
            assert!(!made.join("cargo").exists());
        }
        // Nor any new entry in its own workspace dir.
        let ws_dir = workspace_cache_dir(&base, &scope);
        let planted_dir = ws_dir.join("planted-dir");
        let planted_file = ws_dir.join("planted-file");
        let planted_link = ws_dir.join("planted-link");
        assert!(!run(format!("mkdir '{}'", planted_dir.display())));
        assert!(!run(format!("echo x > '{}'", planted_file.display())));
        assert!(!run(format!("ln -s /tmp '{}'", planted_link.display())));
        for p in [&planted_dir, &planted_file, &planted_link] {
            assert!(std::fs::symlink_metadata(p).is_err(), "{} was created", p.display());
        }
        let _ = std::fs::remove_dir_all(&ws_dir);
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn seatbelt_lets_a_stage_write_claude_state_but_not_claude_config() {
        // The full profile for a stand-in `$HOME` (so the real one is never
        // touched), built the way a stage's is: state dirs made outside the
        // sandbox first, then the roots, pins and config denies.
        let dir = tempfile::tempdir().unwrap();
        let home = std::fs::canonicalize(dir.path()).unwrap();
        let h = home.to_string_lossy().into_owned();
        let c = format!("{h}/.claude");
        ensure_home_roots(&h, None);
        // Some config already exists, some doesn't.
        std::fs::create_dir_all(format!("{c}/skills/existing")).unwrap();
        std::fs::write(format!("{c}/skills/existing/SKILL.md"), "original\n").unwrap();
        std::fs::write(format!("{c}/settings.json"), "{}\n").unwrap();
        std::fs::create_dir(format!("{c}/agents")).unwrap();
        let (profile, refused) = profile_and_refusals_for(Some(&h), None, None, None, &[], &[]).unwrap();
        assert!(refused.is_empty(), "{refused:?}");
        let sandboxed = |script: String| -> bool {
            let (prog, args) = sandbox_argv(OsStr::new("bash"), &["-c".to_string(), script], &profile);
            ran(std::process::Command::new(prog).args(args))
        };
        // What a `-p` stage writes works: a transcript (atomically, too), a
        // session record, a shell snapshot, a checkpoint, and `~/.claude.json`.
        let p = format!("{c}/projects/-ws");
        assert!(sandboxed(format!("mkdir -p '{p}/s/subagents' && echo x >> '{p}/s.jsonl' && echo y > '{p}/s.tmp' && mv '{p}/s.tmp' '{p}/s2.jsonl' && echo z > '{p}/s/subagents/a.jsonl'")));
        assert!(sandboxed(format!("echo 1 > '{c}/sessions/1.json' && echo e > '{c}/shell-snapshots/snap.sh' && mkdir -p '{c}/file-history/s' && mkdir -p '{c}/session-env/s' && mkdir -p '{c}/tasks/l'")));
        assert!(sandboxed(format!("echo '{{}}' > '{h}/.claude.json'")));
        assert!(sandboxed(format!("echo x > '{p}/.gitignore' && echo x > '{p}/a.git.txt' && mkdir '{p}/headers'")), "names like Git's are fine");
        assert_eq!(std::fs::read_to_string(format!("{p}/s.jsonl")).unwrap(), "x\n");
        // The login-refresh lock and its sidecar, so an expired token can be
        // refreshed.
        let lock = format!("{c}/.oauth_refresh.lock");
        assert!(sandboxed(format!("echo 1 > '{lock}' && echo o > '{lock}.owner.tmp.123' && rm '{lock}.owner.tmp.123'")));
        assert!(Path::new(&lock).is_file());

        // Nothing Claude Code loads as instructions or config can be written.
        let denied = [
            format!("mkdir -p '{c}/skills/x' && echo x > '{c}/skills/x/SKILL.md'"),
            format!("echo x >> '{c}/skills/existing/SKILL.md'"),
            format!("echo x > '{c}/skills/existing/other.md'"),
            format!("echo '{{\"hooks\":{{}}}}' > '{c}/settings.json'"),
            format!("echo x > '{p}/new.json' && mv '{p}/new.json' '{c}/settings.json'"),
            format!("echo x > '{c}/settings.local.json'"),
            format!("mkdir -p '{c}/hooks' && echo x > '{c}/hooks/pre.sh'"),
            format!("echo x > '{c}/agents/a.md'"),
            format!("mkdir -p '{c}/commands' && echo x > '{c}/commands/c.md'"),
            format!("mkdir -p '{c}/plugins/p'"),
            format!("echo x > '{c}/CLAUDE.md'"),
            format!("mkdir -p '{p}/memory' && echo x > '{p}/memory/MEMORY.md'"),
            format!("mkdir '{p}/Memory'"),
            format!("echo x > '{c}/remote-settings.json'"),
            format!("echo x > '{c}/mcp.json'"),
            format!("echo x > '{c}/.config.json'"),
            format!("mkdir -p '{c}/mods/m'"),
            format!("mkdir -p '{c}/dev-mods/m'"),
            // No login file yet: a stage can't create one.
            format!("echo x > '{c}/.credentials.json'"),
            // A new top-level entry, or swapping a state dir for a link.
            format!("echo x > '{c}/anything-new'"),
            format!("echo x > '{c}/.oauth_refresh.lockx'"),
            format!("echo x > '{c}/.oauth_refresh'"),
            format!("mkdir '{c}/.oauth_refresh.lock.d' && echo x > '{c}/.oauth_refresh.lock.d/x'"),
            // The lock files are writable, never hard-linkable.
            format!("ln '{p}/s.jsonl' '{c}/.oauth_refresh.lock.linked'"),
            format!("mv '{c}/plans' '{c}/plans.old'"),
            format!("rmdir '{c}/plans' && ln -s '{c}/skills' '{c}/plans'"),
            // Through a link planted in a writable state dir.
            format!("ln -s '{c}/skills' '{p}/to-skills' && mkdir -p '{p}/to-skills/y' && echo x > '{p}/to-skills/y/SKILL.md'"),
            format!("ln -s '{c}/settings.json' '{p}/to-settings' && echo x >> '{p}/to-settings'"),
            // A repo in a state dir (#1900), in any case.
            format!("mkdir '{p}/.git'"),
            format!("mkdir '{p}/.GIT'"),
            format!("echo x > '{p}/HEAD'"),
            format!("git init -q '{c}/plans'"),
        ];
        for script in &denied {
            assert!(!sandboxed(script.clone()), "must be denied: {script}");
        }
        assert_eq!(std::fs::read_to_string(format!("{c}/settings.json")).unwrap(), "{}\n");
        assert_eq!(std::fs::read_to_string(format!("{c}/skills/existing/SKILL.md")).unwrap(), "original\n");
        for gone in ["skills/x", "skills/existing/other.md", "settings.local.json", "hooks", "agents/a.md", "commands", "plugins", "CLAUDE.md", "projects/-ws/memory", "remote-settings.json", "mcp.json", ".config.json", "mods", "dev-mods", ".credentials.json", "anything-new", ".oauth_refresh.lockx", ".oauth_refresh", ".oauth_refresh.lock.linked", "skills/y", "projects/-ws/.git", "projects/-ws/HEAD", "plans/.git"] {
            assert!(std::fs::symlink_metadata(format!("{c}/{gone}")).is_err(), "{gone} was created");
        }
        let plans = std::fs::symlink_metadata(format!("{c}/plans")).unwrap();
        assert!(plans.is_dir() && !plans.file_type().is_symlink(), "plans/ is still the real dir");
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn seatbelt_keeps_claude_codes_folders_in_a_mission_that_holds_them() {
        // A dotfiles repo as the mission, in Stow's layout, with one entry of
        // the config linked on its own (`claude_link_denies`).
        let dir = tempfile::tempdir().unwrap();
        let h = canonical_string(dir.path());
        let ws = format!("{h}/dotfiles");
        let c = format!("{ws}/claude/.claude");
        std::fs::create_dir_all(format!("{c}/skills/s")).unwrap();
        std::fs::create_dir_all(format!("{ws}/ai/agents")).unwrap();
        std::fs::write(format!("{c}/settings.json"), "{}\n").unwrap();
        std::os::unix::fs::symlink(&c, format!("{h}/.claude")).unwrap();
        std::os::unix::fs::symlink(format!("{ws}/ai/agents"), format!("{c}/agents")).unwrap();
        std::fs::write(format!("{c}/statusline.sh"), "echo\n").unwrap();
        // One that leads where nothing is yet.
        std::os::unix::fs::symlink(format!("{ws}/new/rules"), format!("{c}/rules")).unwrap();
        let init = std::process::Command::new("git").args(["init", "-q", &ws]).status().unwrap();
        assert!(init.success());
        ensure_home_roots(&h, None);
        let (profile, refused) = profile_and_refusals_for(Some(&h), None, None, None, std::slice::from_ref(&ws), &[]).unwrap();
        assert!(refused.len() == 1 && refused[0].starts_with("~/.claude leads into this workspace"), "{refused:?}");
        let sandboxed = |script: String| run_sandboxed(&profile, &script).0;
        // The mission's own work goes on around them.
        assert!(sandboxed(format!("echo x > '{ws}/README.md' && mkdir '{ws}/zsh' && mv '{ws}/zsh' '{ws}/shell' && echo x > '{ws}/claude/notes.md' && echo x > '{ws}/ai/a.md'")));
        assert!(sandboxed(format!("cd '{ws}' && git add README.md && git -c user.name=t -c user.email=t@example.com commit -qm x")), "Git works");
        assert!(sandboxed(format!("mkdir -p '{ws}/node_modules/a/b' && echo x > '{ws}/node_modules/a/b/i.js' && rm -rf '{ws}/node_modules'")));
        assert!(sandboxed(format!("echo y > '{ws}/.README.md.tmp' && mv '{ws}/.README.md.tmp' '{ws}/README.md'")), "a save by rename");
        assert!(sandboxed(format!("mkdir -p '{h}/.claude/projects/-ws' && echo x > '{h}/.claude/projects/-ws/s.jsonl'")));
        for script in [
            format!("mv '{ws}/claude' '{ws}/moved'"),
            format!("mv '{c}' '{ws}/moved'"),
            format!("mv '{ws}/ai' '{ws}/moved'"),
            format!("mv '{ws}' '/private/tmp/octopush-{}'", std::process::id()),
            format!("echo x > '{c}/settings.json'"),
            format!("echo x > '{c}/skills/s/SKILL.md'"),
            format!("echo x > '{ws}/ai/agents/a.md'"),
            // In another case, there already or not.
            format!("echo x > '{c}/Agents/a.md'"),
            format!("mkdir '{c}/Commands' && echo x > '{c}/Commands/c.md'"),
            format!("echo x > '{c}/Settings.local.json'"),
            format!("mkdir -p '{ws}/New/rules'"),
            // What a setting runs, and by a rename over it.
            format!("echo x >> '{c}/statusline.sh'"),
            format!("echo x > '{ws}/s.sh' && mv '{ws}/s.sh' '{c}/statusline.sh'"),
            format!("rmdir '{ws}/ai/agents' && ln -s '{ws}/shell' '{ws}/ai/agents'"),
        ] {
            assert!(!sandboxed(script.clone()), "must be denied: {script}");
        }
        assert_eq!(std::fs::read_to_string(format!("{c}/settings.json")).unwrap(), "{}\n");
        assert!(Path::new(&format!("{ws}/ai/agents")).is_dir() && !Path::new(&format!("{ws}/moved")).exists());
    }

    /// A name with an accent, composed and decomposed: two spellings the
    /// volume takes for one name; and it in capitals, which is that one too.
    const ACCENTED: [&str; 2] = ["configuraci\u{f3}n", "configuracio\u{301}n"];
    const CAPITALS: &str = "CONFIGURACI\u{d3}N";

    #[test]
    fn a_path_is_matched_in_both_forms_of_an_accent_and_any_case() {
        let closes = |path: &str, other: &str| {
            let re = format!("^{}(/|$)", ci_path_regex(Path::new(path)));
            regex::Regex::new(&re).unwrap().is_match(other)
        };
        let decomposed = "Configuracio\u{301}N";
        for (path, other) in [(ACCENTED[0], ACCENTED[1]), (ACCENTED[1], ACCENTED[0]), (ACCENTED[0], CAPITALS), (CAPITALS, ACCENTED[1]), (CAPITALS, decomposed)] {
            let path = format!("/ws/{path}/rules");
            for same in [path.clone(), format!("/ws/{other}/rules"), format!("/ws/{other}/Rules/r.md")] {
                assert!(closes(&path, &same), "{same}");
            }
            for beside in [format!("/ws/{other}"), format!("/ws/{other}/notes.md"), "/ws/configuracion/rules".into(), "/ws/src/rules".into()] {
                assert!(!closes(&path, &beside), "{beside}");
            }
        }
        // One typed as fewer characters than it has letters, however they are
        // cut, by itself and beside an accent.
        for same in ["\u{fb00}fl", "f\u{fb00}l", "ff\u{fb02}", "F\u{fb00}L", "f\u{fb04}", "fffl"] {
            assert!(closes("/ws/\u{fb00}fl", &format!("/ws/{same}")) && closes("/ws/\u{fb00}fl-\u{e1}", &format!("/ws/{same}-\u{c1}")), "{same}");
        }
        assert!(!closes("/ws/\u{fb00}fl", "/ws/ffl") && !closes("/ws/\u{fb00}fl-\u{e1}", "/ws/ffl-\u{e1}"));
        assert!(closes("/ws/ma\u{df}e", "/ws/MAS\u{17f}E"));
        // Marks in an order of their own; more than one accent, each in its
        // own form; and a letter that folds to two.
        assert!(closes("/ws/a\u{301}\u{323}", "/ws/a\u{301}\u{323}"));
        assert!(closes("/ws/\u{e1}\u{331}", "/ws/a\u{331}\u{301}"), "decomposed, the mark below comes first");
        assert!(closes("/ws/\u{e1}rea-\u{e9}lite", "/ws/A\u{301}REA-\u{c9}lite") && !closes("/ws/\u{e1}rea-\u{e9}lite", "/ws/\u{e1}rea-elite"));
        assert!(closes("/ws/stra\u{df}e-\u{e1}", "/ws/StrasSe-\u{c1}") && !closes("/ws/stra\u{df}e-\u{e1}", "/ws/strase-\u{e1}"));
    }

    #[test]
    #[cfg(unix)]
    fn a_sandbox_that_didnt_start_is_told_from_a_command_that_failed() {
        use std::os::unix::fs::PermissionsExt;
        // A stand-in for `sandbox-exec`: it doesn't start the profile `bad`,
        // is killed on `killed`, and runs what it is given on any other.
        let dir = tempfile::tempdir().unwrap();
        let driver = dir.path().join("driver");
        let script = "#!/bin/sh\nif [ \"$2\" = bad ]; then\n  echo 'sandbox-exec: Error reading string' >&2\n  echo 'Backtrace: (subpath \"/a/folder\")' >&2\n  exit 65\nfi\n\
                      if [ \"$2\" = killed ]; then kill -9 $$; fi\nshift 2\nexec \"$@\"\n";
        std::fs::write(&driver, script).unwrap();
        std::fs::set_permissions(&driver, std::fs::Permissions::from_mode(0o755)).unwrap();
        let driver = driver.to_str().unwrap();
        // Another test's child may still hold it open for a moment.
        let ready = (0..200).any(|_| start_empty(driver, "good").is_ok() || { std::thread::sleep(std::time::Duration::from_millis(10)); false });
        assert!(ready, "{:?}", start_empty(driver, "good"));
        assert_eq!(start_empty(driver, "bad"), Err("Error reading string".to_string()), "its own line, and no folder's name");
        assert_eq!(start_empty(driver, "killed"), Err("sandbox-exec ended with signal: 9 (SIGKILL)".to_string()));
        assert!(start_empty("/nowhere/sandbox-exec", "good").is_err());

        let ran = |profile: &str, said: &str| never_ran_through(driver, profile, said);
        let why = "The sandbox couldn't start, so nothing ran: macOS says \u{201c}Error reading string\u{201d}";
        // As a pipe, a tagged stream and a terminal bring it.
        for said in ["sandbox-exec: Error reading string\nBacktrace: x\n", "[stderr] sandbox-exec: Error reading string\n[stderr] Backtrace: x", "sandbox-exec: Error reading string\r\n"] {
            assert_eq!(ran("bad", said).as_deref(), Some(why), "{said:?}");
        }
        // A program that prints that line ran: its profile starts.
        assert_eq!(ran("good", "sandbox-exec: Error reading string\n"), None);
        // Nor does another line of its own count: one about the program it was
        // given, say, or anything when it can't be asked again.
        assert_eq!(ran("bad", "sandbox-exec: execvp() of 'npx' failed: No such file or directory"), None);
        assert_eq!(never_ran_through("/nowhere/sandbox-exec", "bad", "sandbox-exec: Error reading string"), None);
        for said in ["", "bash: a: Operation not permitted", "see sandbox-exec: Error reading string", "(exit code 65)"] {
            assert_eq!(never_ran_through("/nowhere/sandbox-exec", "bad", said), None, "{said:?}");
        }

        // What a stage's error starts with, so it isn't escalated.
        for error in [why, &not_started("~/.claude is this whole workspace"), "Sandbox setup failed \u{2014} refusing to run the stage"] {
            assert!(is_not_started(error), "{error}");
        }
        for error in ["claude exited with an error", "sandbox-exec: Error reading string", "Error: The sandbox couldn't start, so nothing ran"] {
            assert!(!is_not_started(error), "{error}");
        }
        assert!(short(&"x".repeat(5000)).chars().count() < 220);
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn seatbelt_that_doesnt_start_is_told_from_a_command_that_failed() {
        let written = |subpath: &str| format!("(version 1)\n(allow default)\n(deny file-write* (subpath \"{subpath}\"))\n");
        // One string longer than macOS reads ([`SBPL_STRING_MAX`]).
        let (bad, good) = (written(&format!("/{}", "a".repeat(2000))), written("/a"));
        assert_eq!(check_starts(&good), Ok(()));
        let why = check_starts(&bad).unwrap_err();
        assert!(why.starts_with(NOT_STARTED) && why.contains("Error reading string"), "{why}");
        let said = |profile: &str, script: &str| {
            let (prog, args) = sandbox_argv(OsStr::new("bash"), &["-c".to_string(), script.to_string()], profile);
            let out = std::process::Command::new(prog).args(args).output().unwrap();
            assert!(!out.status.success());
            String::from_utf8_lossy(&out.stderr).into_owned()
        };
        assert_eq!(never_ran(&bad, &said(&bad, "exit 1")), Some(why));
        let forged = said(&good, "echo 'sandbox-exec: Error reading string' >&2; exit 65");
        assert!(sandbox_exec_line(&forged).is_some() && never_ran(&good, &forged).is_none(), "{forged}");
        assert_eq!(never_ran(&good, &said(&good, "echo x > /a/b")), None);
        // The commands of an API stage, on a workspace that is fine.
        let ws = tempfile::tempdir().unwrap();
        let ws = canonical_string(ws.path());
        assert_eq!(check_commands_start(std::slice::from_ref(&ws), &ws), Ok(()));
        let _ = remove_workspace_build_caches(&ws);
    }

    #[test]
    fn a_character_is_spelled_only_as_the_volume_takes_for_the_same_one() {
        use crate::name_fold::fold;
        // Each group of a regex, as the names it lists, folded: one, or macOS
        // keeps as many of every name under a folder as there are.
        let ways = |path: &str| {
            let re = ci_path_regex(Path::new(path));
            let groups = regex::Regex::new(r"\(([^()]*)\)").unwrap();
            let ways = groups.captures_iter(&re).map(|g| g[1].split('|').map(fold).collect::<BTreeSet<_>>().len());
            ways.max().unwrap_or(1)
        };
        let cased = ('\u{80}'..='\u{1FFFF}').filter(|c| !fold(&c.to_string()).is_ascii() && (c.to_uppercase().ne([*c]) || c.to_lowercase().ne([*c])));
        let mut seen = 0;
        for c in cased {
            assert_eq!(ways(&format!("/{c}")), 1, "{c} U+{:04X}", c as u32);
            seen += 1;
        }
        assert!(seen > 2000, "{seen}");
        // A path with seven dotless ones, by both names of the volume: what is
        // counted for it is what there is.
        let folder = "/Users/u/k\u{131}\u{15f}l\u{131}k/\u{131}\u{15f}\u{131}kl\u{131}/yaz\u{131}l\u{131}m/claude";
        assert_eq!(folder.matches('\u{131}').count(), 7);
        assert_eq!(ways(folder), 1);
        let closes = |other: &str| regex::Regex::new(&format!("^{}$", ci_path_regex(Path::new(folder)))).unwrap().is_match(other);
        assert!(closes(folder) && closes(&folder.replace('\u{15f}', "S\u{327}").replace("yaz", "YAZ")));
        assert!(!closes(&folder.replacen('\u{131}', "I", 1)) && !closes(&folder.replacen('\u{131}', "i", 1)), "another name");
        let kept = KeptPlaces { trees: unlike_names(10).iter().map(|n| (Path::new(folder).join(n), true)).collect(), ..KeptPlaces::default() };
        assert!((500..1_000).contains(&kept.compiled()), "{}", kept.compiled());
    }

    /// Run `script` under `profile`: whether it worked, and what it printed.
    /// Stops the test when `sandbox-exec` didn't run it, which would pass for a
    /// refusal, with its exit code or signal and what it said.
    #[cfg(target_os = "macos")]
    fn run_sandboxed(profile: &str, script: &str) -> (bool, String) {
        let (prog, args) = sandbox_argv(OsStr::new("bash"), &["-c".to_string(), format!("{{ {script}\n}} 2>&1")], profile);
        let out = std::process::Command::new(prog).args(args).output().unwrap();
        // The script's own errors are in what it printed.
        sandbox_started(&out);
        (out.status.success(), String::from_utf8_lossy(&out.stdout).into_owned())
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn seatbelt_closes_config_under_an_accent_in_both_its_forms() {
        for (made, typed) in [(ACCENTED[0], ACCENTED[1]), (ACCENTED[1], ACCENTED[0]), (ACCENTED[0], CAPITALS), (CAPITALS, ACCENTED[1])] {
            // The folder made in one form or case, `~/.claude` linked by the
            // other.
            let dir = tempfile::tempdir().unwrap();
            let h = canonical_string(dir.path());
            let ws = format!("{h}/dotfiles");
            std::fs::create_dir_all(format!("{ws}/{made}/claude")).unwrap();
            assert!(Path::new(&format!("{ws}/{typed}/claude")).is_dir(), "the volume takes both for one name");
            std::fs::write(format!("{ws}/{made}/claude/settings.json"), "{}\n").unwrap();
            std::os::unix::fs::symlink(format!("{ws}/{typed}/claude"), format!("{h}/.claude")).unwrap();
            ensure_home_roots(&h, None);
            let (profile, told) = profile_and_refusals_for(Some(&h), None, None, None, std::slice::from_ref(&ws), &[]).unwrap();
            assert!(told.len() == 1 && told[0].starts_with("~/.claude leads into this workspace"), "{told:?}");
            // What is beside it is written by either name.
            for script in [
                format!("echo x > '{ws}/README.md' && mkdir '{ws}/src' && echo x > '{ws}/src/a'"),
                format!("echo x > '{ws}/{made}/notes.md' && echo x >> '{ws}/{typed}/notes.md' && mkdir '{ws}/{typed}/src'"),
                format!("mkdir -p '{h}/.claude/projects/-ws' && echo x > '{h}/.claude/projects/-ws/s.jsonl'"),
            ] {
                let (ok, out) = run_sandboxed(&profile, &script);
                assert!(ok, "must work: {script}: {out}");
            }
            for name in [made, typed] {
                for script in [
                    format!("echo x > '{ws}/{name}/claude/settings.json'"),
                    format!("echo x > '{ws}/{name}/claude/Settings.local.json'"),
                    format!("mkdir '{ws}/{name}/claude/Agents'"),
                    format!("mv '{ws}/{name}' '{ws}/moved'"),
                    format!("mkdir '{ws}/{name}/claude/projects/-ws/Memory'"),
                ] {
                    assert!(!run_sandboxed(&profile, &script).0, "must be denied: {script}");
                }
            }
            assert_eq!(std::fs::read_to_string(format!("{ws}/{made}/claude/settings.json")).unwrap(), "{}\n");
        }
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn seatbelt_judges_a_path_typed_through_the_data_volume_by_its_name_at_the_root() {
        let dir = tempfile::tempdir().unwrap();
        let h = canonical_string(dir.path());
        let ws = format!("{h}/dotfiles");
        std::fs::create_dir_all(format!("{ws}/ai/claude")).unwrap();
        std::fs::write(format!("{ws}/ai/claude/settings.json"), "{}\n").unwrap();
        let other = format!("{DATA_VOLUME}{ws}");
        // The link itself is written through that name.
        std::os::unix::fs::symlink(format!("{other}/ai/claude"), format!("{h}/.claude")).unwrap();
        ensure_home_roots(&h, None);
        assert!(!ws.starts_with(DATA_VOLUME) && Path::new(&other).is_dir(), "{ws} has another name there");
        let (profile, told) = profile_and_refusals_for(Some(&h), None, None, None, std::slice::from_ref(&ws), &[]).unwrap();
        assert!(told.iter().any(|t| t.starts_with("~/.claude leads into this workspace")), "{told:?}");
        let trail = link_trail(Path::new(&format!("{DATA_VOLUME}{h}/.claude")));
        assert_eq!(trail, [format!("{h}/.claude"), format!("{ws}/ai/claude")].map(PathBuf::from), "a link's own place too");
        // A grant and a deny by the name at `/` hold for a path typed by either.
        for name in [&ws, &other] {
            let (ok, out) = run_sandboxed(&profile, &format!("echo x > '{name}/README.md' && echo x > '{name}/ai/notes.md'"));
            assert!(ok, "{name}: {out}");
        }
        for name in [&ws, &other] {
            let above = Path::new(name).parent().unwrap().display().to_string();
            for script in [
                format!("echo x > '{name}/ai/claude/settings.json'"),
                format!("echo x > '{name}/ai/claude/Settings.local.json'"),
                format!("mv '{name}/ai' '{name}/moved'"),
                format!("echo x > '{above}/beside'"),
            ] {
                assert!(!run_sandboxed(&profile, &script).0, "must be denied: {script}");
            }
        }
        // The name in the profile that matches is the one the kernel reports.
        let granting = |root: &str| render_profile(&WriteRules { subpaths: vec!["/dev".into(), root.to_string()], ..WriteRules::default() });
        let writes = |granted: &str, typed: &str| run_sandboxed(&granting(granted), &format!("echo x > '{typed}/probe'")).0;
        let seen = [(&ws, &ws), (&ws, &other), (&other, &ws), (&other, &other)].map(|(granted, typed)| writes(granted, typed));
        assert_eq!(seen, [true, true, false, false], "granted at / and typed at /, at / and there, there and at /, there and there");
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn a_mac_takes_as_many_arguments_as_the_profile_counts_on() {
        // SAFETY: `sysconf` reads a system value and touches no memory of ours.
        let most = unsafe { libc::sysconf(libc::_SC_ARG_MAX) };
        assert!(usize::try_from(most).is_ok_and(|most| most >= ARGS_MAX), "{most}");
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn seatbelt_closes_as_many_files_of_the_persons_own_as_are_let_through() {
        // The workspace by its name at `/`, and by the data volume's too.
        for both in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let h = canonical_string(dir.path());
            let ws = format!("{h}/dotfiles");
            let between = format!("{ws}/{}", ACCENTED[0]);
            let c = format!("{between}/claude");
            std::fs::create_dir_all(&c).unwrap();
            let names = unlike_names(if both { UNLIKE_MAX / 2 - 60 } else { UNLIKE_MAX });
            names.iter().for_each(|n| std::fs::write(format!("{c}/{n}"), "own\n").unwrap());
            std::fs::write(format!("{c}/revisi\u{f3}n.sh"), "own\n").unwrap();
            std::os::unix::fs::symlink(&c, format!("{h}/.claude")).unwrap();
            ensure_home_roots(&h, None);
            let roots = [ws.clone(), format!("{DATA_VOLUME}{ws}")];
            let (profile, _) = profile_and_refusals_for(Some(&h), None, None, None, &roots[..if both { 2 } else { 1 }], &[]).unwrap();
            for script in [
                format!("echo x > '{ws}/README.md' && echo x > '{between}/notes.md' && echo x > '{c}/new.md'"),
                format!("mkdir -p '{h}/.claude/projects/-ws' && echo x > '{h}/.claude/projects/-ws/s.jsonl'"),
            ] {
                let (ok, out) = run_sandboxed(&profile, &script);
                assert!(ok, "must work: {script}: {out}");
            }
            // Not one of them can be written, whichever regex holds it.
            let (ok, out) = run_sandboxed(&profile, &format!("cd '{c}' && for f in *.sh; do echo x >> \"$f\" && exit 1; done; ls *.sh | wc -l"));
            assert!(ok && out.trim_end().ends_with(&format!(" {}", names.len() + 1)), "{}", out.lines().last().unwrap_or_default());
            let (first, last) = (&names[0], &names[names.len() - 1]);
            for script in [
                format!("echo x > '{c}/{}'", first.to_uppercase()),
                format!("echo x > '{c}/REVISIO\u{301}N.SH'"),
                format!("echo x > '{DATA_VOLUME}{c}/{last}'"),
                format!("mv '{c}/{last}' '{ws}/moved.sh'"),
                format!("echo x > '{c}/settings.json'"),
            ] {
                assert!(!run_sandboxed(&profile, &script).0, "must be denied: {script}");
            }
            assert_eq!(std::fs::read_to_string(format!("{c}/{last}")).unwrap(), "own\n");
        }
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn seatbelt_lets_a_claude_folder_linked_to_a_plain_one_keep_its_transcripts() {
        let dir = tempfile::tempdir().unwrap();
        let h = canonical_string(dir.path());
        std::fs::create_dir(format!("{h}/claude-config")).unwrap();
        std::fs::write(format!("{h}/claude-config/settings.json"), "{}\n").unwrap();
        std::os::unix::fs::symlink(format!("{h}/claude-config"), format!("{h}/.claude")).unwrap();
        let c = format!("{h}/.claude");
        let s = format!("{c}/projects/-ws/s.jsonl");
        let mut lines = String::new();
        for left_out in [false, true] {
            // One state dir linked on its own to a plain folder: left out.
            if left_out {
                std::fs::remove_dir(format!("{h}/claude-config/plans")).unwrap();
                std::fs::create_dir(format!("{h}/plans")).unwrap();
                std::os::unix::fs::symlink(format!("{h}/plans"), format!("{h}/claude-config/plans")).unwrap();
            }
            // Written in one launch, appended and read again in the next.
            for launch in ["one", "two"] {
                ensure_home_roots(&h, None);
                let (profile, refused) = profile_and_refusals_for(Some(&h), None, None, None, &[], &[]).unwrap();
                assert_eq!(refused.len(), usize::from(left_out), "{refused:?}");
                assert!(refused.iter().all(|r| r.starts_with(&format!("{c}/plans resolves to {h}/plans, "))), "{refused:?}");
                lines.push_str(&format!("{launch}\n"));
                let (ok, out) = run_sandboxed(&profile, &format!("mkdir -p '{c}/projects/-ws' && echo {launch} >> '{s}' && cat '{s}'"));
                assert!(ok && out == lines, "left out: {left_out}: {out}");
                let (ok, out) = run_sandboxed(&profile, &format!("echo 1 > '{c}/sessions/1.tmp' && mv '{c}/sessions/1.tmp' '{c}/sessions/1.json' && mkdir -p '{c}/tasks/l'"));
                assert!(ok, "left out: {left_out}: {out}");
                assert_eq!(run_sandboxed(&profile, &format!("echo x > '{c}/plans/a.md'")).0, !left_out, "left out: {left_out}");
                for script in [
                    format!("echo x > '{c}/settings.json'"),
                    format!("echo x > '{c}/new.json'"),
                    format!("echo x > '{h}/claude-config/new.json'"),
                    format!("mv '{c}/plans' '{c}/projects/plans'"),
                ] {
                    assert!(!run_sandboxed(&profile, &script).0, "must be denied: {script}");
                }
            }
            let _ = std::fs::remove_file(format!("{h}/claude-config/plans/a.md"));
        }
        assert_eq!(std::fs::read_to_string(format!("{h}/claude-config/projects/-ws/s.jsonl")).unwrap(), lines);
        assert_eq!(std::fs::read_dir(format!("{h}/plans")).unwrap().count(), 0, "nothing in the one left out");
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn seatbelt_keeps_linked_config_when_git_changes_branch() {
        // A repo that holds the config `~/.claude` links to, with a branch that
        // changes it and the rest.
        let dir = tempfile::tempdir().unwrap();
        let h = canonical_string(dir.path());
        let ws = format!("{h}/dotfiles");
        std::fs::create_dir_all(format!("{ws}/claude")).unwrap();
        std::os::unix::fs::symlink(format!("{ws}/claude"), format!("{h}/.claude")).unwrap();
        let commit = "git -c user.name=t -c user.email=t@example.com commit -q";
        let setup = format!(
            "cd '{ws}' && git init -q -b main && echo main > claude/settings.json && echo main > README.md && git add claude/settings.json README.md \
             && {commit} -m a && git checkout -q -b other && echo other > claude/settings.json && echo other > README.md && {commit} -am b \
             && git checkout -q main"
        );
        let made = std::process::Command::new("bash").args(["-c", &setup]).output().unwrap();
        assert!(made.status.success(), "{}", String::from_utf8_lossy(&made.stderr));
        ensure_home_roots(&h, None);
        let (profile, _) = profile_and_refusals_for(Some(&h), None, None, None, std::slice::from_ref(&ws), &[]).unwrap();
        // A command as Talk and an API stage run it, with the note at its end.
        let run = |script: &str| {
            let (ok, out) = run_sandboxed(&profile, &format!("cd '{ws}' && {script}"));
            let links = || claude_links(&claude_shown_dirs(&h, None), &[], std::slice::from_ref(&ws)).unwrap();
            (ok, with_command_notes(out, ok, || None, links))
        };
        let read = |file: &str| std::fs::read_to_string(format!("{ws}/{file}")).unwrap();
        const NOTE: &str = "(~/.claude leads into this workspace, so a sandboxed stage can't edit it; use a mission without the sandbox.)";
        const STAYED: &str = "Claude Code config, closed to the sandbox, stayed as it was: ~/.claude/settings.json";
        const GIT: &str = "Git shows it as changed, so check it before you commit";
        // Git works on the rest of the repo, a branch of its own included.
        let (ok, out) = run(&format!("git checkout -q -b mine && echo mine > notes.md && git add notes.md && {commit} -m c && git checkout -q main"));
        assert!(ok && !out.contains("~/.claude"), "{out}");
        // Taking the config of the other branch fails, and says why; and Git
        // shows it as changed: the first staged it, the second moved there.
        for script in ["git checkout other -- claude/settings.json", "git checkout -f other"] {
            let (ok, out) = run(script);
            assert!(!ok && out.contains("not permitted") && out.ends_with(&format!("{NOTE}\n(This {STAYED}. {GIT}.)")), "{script}: {out}");
            assert_eq!(read("claude/settings.json"), "main\n", "{script}");
        }
        // There and back in one command: Git shows nothing as changed.
        let (ok, out) = run("git checkout -f other; git checkout -q -f main; echo done");
        assert!(ok && out.ends_with(&format!("(The command went on, but this {STAYED}.)")), "{out}");
        // Git moves to that branch all the same, but for the config, which it
        // reports as changed: the command worked, and says so.
        let (ok, out) = run("git checkout other");
        assert!(ok && out.contains("not permitted") && out.ends_with(&format!("(The command went on, but this {STAYED}. {GIT}.)")), "{out}");
        assert!(run("git status --short").1.contains(" M claude/settings.json"));
        assert_eq!((read("claude/settings.json"), read("README.md")), ("main\n".to_string(), "other\n".to_string()));
        let (ok, out) = run("echo x >> README.md && git add README.md");
        assert!(ok && !out.contains("~/.claude"), "the rest is still worked on: {out}");
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn seatbelt_keeps_the_git_files_of_a_state_dir_that_is_a_bare_repo() {
        // #1900: only this one has the second pattern (`git_denies`).
        let dir = tempfile::tempdir().unwrap();
        let h = canonical_string(dir.path());
        let plans = format!("{h}/.claude/plans");
        ensure_home_roots(&h, None);
        for d in ["objects", "refs", "hooks"] {
            std::fs::create_dir(format!("{plans}/{d}")).unwrap();
        }
        std::fs::write(format!("{plans}/HEAD"), "ref: refs/heads/main\n").unwrap();
        std::fs::write(format!("{plans}/config"), "[core]\n").unwrap();
        let (profile, refused) = profile_and_refusals_for(Some(&h), None, None, None, &[], &[]).unwrap();
        assert!(refused.is_empty(), "{refused:?}");
        let sandboxed = |script: String| -> bool {
            let (prog, args) = sandbox_argv(OsStr::new("bash"), &["-c".to_string(), script], &profile);
            ran(std::process::Command::new(prog).args(args))
        };
        assert!(sandboxed(format!("echo x > '{plans}/a.md' && echo x > '{plans}/objects/x'")), "a plan can still be saved");
        for file in ["hooks/pre-commit", "Hooks/pre-commit", "config", "config.lock", "commondir", "HEAD"] {
            assert!(!sandboxed(format!("echo x >> '{plans}/{file}'")), "must be denied: {file}");
        }
        assert!(!sandboxed(format!("mv '{plans}/hooks' '{plans}/old'")));
        assert_eq!(std::fs::read_to_string(format!("{plans}/config")).unwrap(), "[core]\n");
        assert_eq!(std::fs::read_dir(format!("{plans}/hooks")).unwrap().count(), 0);
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn seatbelt_lets_a_stage_save_an_existing_login_file_only() {
        // A stand-in `$HOME` whose `~/.claude` already holds the login file.
        let dir = tempfile::tempdir().unwrap();
        let h = canonical_string(dir.path());
        let c = format!("{h}/.claude");
        ensure_home_roots(&h, None);
        let creds = format!("{c}/.credentials.json");
        std::fs::write(&creds, "{\"old\":1}\n").unwrap();
        let (profile, refused) = profile_and_refusals_for(Some(&h), None, None, None, &[], &[]).unwrap();
        assert!(refused.is_empty(), "{refused:?}");
        let sandboxed = |script: String| -> bool {
            let (prog, args) = sandbox_argv(OsStr::new("bash"), &["-c".to_string(), script], &profile);
            ran(std::process::Command::new(prog).args(args))
        };
        // A refreshed token can be saved in place, under the refresh lock.
        assert!(sandboxed(format!("echo 1 > '{c}/.oauth_refresh.lock' && echo '{{\"new\":1}}' > '{creds}' && rm '{c}/.oauth_refresh.lock'")));
        assert_eq!(std::fs::read_to_string(&creds).unwrap(), "{\"new\":1}\n");
        // Never hard-linked out, nor anything new beside it.
        assert!(!sandboxed(format!("ln '{creds}' '{c}/projects/creds'")));
        assert!(!sandboxed(format!("echo x > '{c}/.credentials.json.new'")));
        // A login file with a second hard link is left out, and named.
        std::fs::hard_link(&creds, format!("{h}/copy")).unwrap();
        let (profile, refused) = profile_and_refusals_for(Some(&h), None, None, None, &[], &[]).unwrap();
        assert!(refused.iter().any(|w| w.contains(".credentials.json")), "{refused:?}");
        let (prog, args) = sandbox_argv(OsStr::new("bash"), &["-c".to_string(), format!("echo x > '{creds}'")], &profile);
        assert!(!ran(std::process::Command::new(prog).args(args)));
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn seatbelt_follows_a_claude_config_dir() {
        let dir = tempfile::tempdir().unwrap();
        let h = canonical_string(dir.path());
        let cfg = format!("{h}/alt-claude");
        ensure_home_roots(&h, Some(&cfg));
        std::fs::create_dir(format!("{h}/.claude")).unwrap();
        let (profile, refused) = profile_and_refusals_for(Some(&h), None, Some(&cfg), None, &[], &[]).unwrap();
        assert!(refused.is_empty(), "{refused:?}");
        let sandboxed = |script: String| -> bool {
            let (prog, args) = sandbox_argv(OsStr::new("bash"), &["-c".to_string(), script], &profile);
            ran(std::process::Command::new(prog).args(args))
        };
        assert!(sandboxed(format!("mkdir -p '{cfg}/projects/-ws' && echo x > '{cfg}/projects/-ws/s.jsonl'")));
        assert!(sandboxed(format!("echo '{{}}' > '{cfg}/.claude.json' && echo 1 > '{cfg}/.oauth_refresh.lock'")));
        for denied in [
            format!("echo x > '{cfg}/settings.json'"),
            format!("mkdir -p '{cfg}/skills/x'"),
            format!("mkdir -p '{cfg}/projects/-ws/memory'"),
            format!("echo x > '{h}/.claude/settings.json'"),
            format!("mkdir -p '{h}/.claude/projects'"),
            format!("echo x > '{h}/.claude.json'"),
        ] {
            assert!(!sandboxed(denied.clone()), "must be denied: {denied}");
        }
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn seatbelt_stops_a_stage_writing_the_shared_cache_and_points_xdg_at_its_own() {
        let ws = tempfile::tempdir().unwrap();
        let roots = vec![ws.path().to_string_lossy().into_owned()];
        let scope = format!("{}-xdg-test", roots[0]);
        let home = std::env::var("HOME").unwrap();
        let probe = format!("{home}/.cache/octopush-774-probe-{}", std::process::id());
        let run = |script: String| -> (bool, String) {
            let args = vec!["-c".to_string(), script];
            let prepared = prepare(&roots, Some(scope.as_str()), OsStr::new("bash"), &args).unwrap();
            let out = std::process::Command::new(&prepared.program)
                .args(&prepared.args)
                .envs(prepared.env.iter().cloned())
                .output()
                .unwrap();
            sandbox_started(&out);
            (out.status.success(), String::from_utf8_lossy(&out.stdout).trim().to_string())
        };
        let (made, _) = run(format!("mkdir -p '{probe}' && echo x > '{probe}/foo'"));
        let existed = Path::new(&probe).exists();
        let _ = std::fs::remove_dir_all(&probe);
        assert!(!made && !existed, "the shared ~/.cache is not writable");
        // XDG_CACHE_HOME points into the stage's own build cache, and a tool
        // that caches there works.
        let (ok, xdg) = run("mkdir -p \"$XDG_CACHE_HOME/tool\" && echo x > \"$XDG_CACHE_HOME/tool/c\" && echo \"$XDG_CACHE_HOME\"".to_string());
        assert!(ok, "the XDG cache is writable");
        let base = canonical_lenient(&build_cache_base().unwrap());
        assert!(Path::new(&xdg).starts_with(&base), "{xdg} is inside the build cache {}", base.display());
        assert!(Path::new(&xdg).join("tool/c").exists());
        let _ = remove_workspace_build_caches(&scope);
    }

    #[test]
    #[cfg(target_os = "macos")]
    #[ignore = "needs the Claude CLI on PATH; run by hand with `cargo test --lib a_real_claude_cli -- --ignored`"]
    fn a_real_claude_cli_still_starts_under_the_profile() {
        // A real `-p` needs auth, so only `--version`. Ignored by default (CI
        // has no CLI); run by hand on a Mac with the CLI installed.
        let Some(claude) = std::env::var_os("PATH")
            .and_then(|p| std::env::split_paths(&p).map(|d| d.join("claude")).find(|c| c.is_file()))
        else {
            println!("skipped: claude not on PATH");
            return;
        };
        let ws = tempfile::tempdir().unwrap();
        let roots = vec![ws.path().to_string_lossy().into_owned()];
        let scope = format!("{}-claude-version-test", roots[0]);
        let args = vec!["--version".to_string()];
        let prepared = prepare_with(&roots, Some(scope.as_str()), RC, claude.as_os_str(), &args, true, None, None, |_| Vec::new()).unwrap();
        let out = std::process::Command::new(&prepared.program)
            .args(&prepared.args)
            .envs(prepared.env.iter().cloned())
            .envs(claude_stage_env())
            .current_dir(ws.path())
            .output()
            .unwrap();
        let _ = remove_workspace_build_caches(&scope);
        assert!(out.status.success(), "claude --version failed: {}", String::from_utf8_lossy(&out.stderr));
        assert!(String::from_utf8_lossy(&out.stdout).contains("Claude Code"));
    }

    #[test]
    fn the_oauth_lock_regexes_match_only_the_lock_files_beside_the_config() {
        let res: Vec<regex::Regex> = oauth_lock_regexes(&["/h/.cl+aude/".to_string()])
            .iter()
            .map(|r| regex::Regex::new(r).unwrap())
            .collect();
        let hit = |p: &str| res.iter().any(|r| r.is_match(p));
        assert!(hit("/h/.cl+aude/.oauth_refresh.lock"));
        assert!(hit("/h/.cl+aude/.oauth_refresh.lock.owner.tmp.123"));
        for no in [
            "/h/.cl+aude/.oauth_refresh.lockx",
            "/h/.cl+aude/.oauth_refresh",
            "/h/.cl+aude/.oauth_refresh.lock.d/x",
            "/h/.cl+aude/projects/.oauth_refresh.lock",
            "/h/.cl+aude/settings.json",
            "/h/.cl+aude/anything-new",
            "/h/.claude/.oauth_refresh.lock",
            "/h/.cl+audeX/.oauth_refresh.lock",
            "/h/.cl+aude/.oauth_refresh.lock/x",
        ] {
            assert!(!hit(no), "{no} must not match");
        }
        // Rendered as a `file-write*` allow only, never a `file-link` one.
        let p = render_profile(&WriteRules {
            subpaths: vec!["/ws".into()],
            regexes: oauth_lock_regexes(&["/h/.claude".to_string()]),
            ..WriteRules::default()
        });
        let link = p.find("(allow file-link").unwrap();
        let lock = p.find("oauth_refresh").unwrap();
        assert!(p.find("(allow file-write*").unwrap() < lock && lock < link, "{p}");
        assert_eq!(p.matches("oauth_refresh").count(), 1, "{p}");
    }

    #[test]
    fn the_profile_grants_the_oauth_lock_files_of_the_claude_dir() {
        let roots = assemble_write_roots(&[], Some("/home/u"), None, None, None, &PrivateBases::default());
        assert_eq!(roots.regexes, oauth_lock_regexes(&["/home/u/.claude".to_string()]));
        let roots = assemble_write_roots(&[], Some("/home/u"), None, Some("/cfg/claude"), None, &PrivateBases::default());
        assert_eq!(roots.regexes, oauth_lock_regexes(&["/cfg/claude".to_string()]));
    }

    #[test]
    #[cfg(unix)]
    fn the_credentials_file_is_granted_only_when_it_exists_and_is_a_plain_file_of_the_users() {
        use std::os::unix::fs::{symlink, MetadataExt};
        let dir = tempfile::tempdir().unwrap();
        let home = std::fs::canonicalize(dir.path()).unwrap();
        let h = home.to_string_lossy().into_owned();
        std::fs::create_dir(home.join(".claude")).unwrap();
        let creds = format!("{h}/.claude/.credentials.json");
        let mine = std::fs::metadata(&home).unwrap().uid();
        let assemble = || assemble_write_roots(&[], Some(&h), None, None, Some(mine), &PrivateBases::default());
        // Missing: not granted, so a stage can't create it.
        let roots = assemble();
        assert!(!roots.files.contains(&creds), "{:?}", roots.files);
        assert!(roots.refused.is_empty(), "{:?}", roots.refused);
        // A plain file of the user's: granted as a literal.
        std::fs::write(&creds, "{}").unwrap();
        let roots = assemble();
        assert!(roots.files.contains(&creds), "{:?}", roots.files);
        assert!(!roots.subpaths.contains(&format!("{h}/.claude")));
        // Someone else's is left out.
        let theirs = assemble_write_roots(&[], Some(&h), None, None, Some(mine.wrapping_add(1)), &PrivateBases::default());
        assert!(!theirs.files.contains(&creds));
        // A second hard link is left out, with the reason.
        std::fs::hard_link(&creds, home.join("copy")).unwrap();
        let roots = assemble();
        assert!(!roots.files.contains(&creds));
        assert!(roots.refused.iter().any(|w| w.contains(".credentials.json")), "{:?}", roots.refused);
        std::fs::remove_file(home.join("copy")).unwrap();
        // A link outside `~/.claude` is left out.
        std::fs::remove_file(&creds).unwrap();
        std::fs::write(home.join(".zshrc"), "x").unwrap();
        symlink(home.join(".zshrc"), &creds).unwrap();
        let roots = assemble();
        assert!(!roots.files.iter().any(|f| f == &creds || f.ends_with(".zshrc")), "{:?}", roots.files);
        assert!(roots.refused.iter().any(|w| w.contains(".credentials.json")), "{:?}", roots.refused);
    }

    #[test]
    fn claude_config_dir_keeps_only_an_absolute_path() {
        assert_eq!(claude_config_dir(None), (None, None));
        assert_eq!(claude_config_dir(Some("  ")), (None, None));
        assert_eq!(claude_config_dir(Some("/cfg/claude")), (Some("/cfg/claude".to_string()), None));
        let (kept, note) = claude_config_dir(Some("rel/claude"));
        assert_eq!(kept, None);
        let note = note.unwrap();
        assert!(note.contains("CLAUDE_CONFIG_DIR rel/claude") && note.contains("not an absolute path"), "{note}");
        assert_eq!(claude_dir("/home/u/", None), "/home/u/.claude");
        assert_eq!(claude_dir("/home/u", Some("/cfg/claude/")), "/cfg/claude");
    }

    #[test]
    #[cfg(unix)]
    fn a_claude_config_dir_takes_the_place_of_dot_claude() {
        let dir = tempfile::tempdir().unwrap();
        let home = std::fs::canonicalize(dir.path()).unwrap();
        let h = home.to_string_lossy().into_owned();
        let cfg = format!("{h}/alt-claude");
        std::fs::create_dir(&cfg).unwrap();
        let roots = assemble_write_roots(&[], Some(&h), None, Some(&cfg), current_uid(), &PrivateBases::default());
        assert!(roots.refused.is_empty(), "{:?}", roots.refused);
        for d in CLAUDE_STATE_DIRS {
            assert!(roots.subpaths.contains(&format!("{cfg}/{d}")), "{cfg}/{d} is writable");
            assert!(!roots.subpaths.contains(&format!("{h}/.claude/{d}")), "~/.claude/{d} is not");
        }
        assert_eq!(roots.files, vec![format!("{cfg}/.claude.json")]);
        // Config entries are denied under both dirs, auto memory in the
        // config dir's projects.
        let (profile, refused) = profile_and_refusals_for(Some(&h), None, Some(&cfg), None, &[], &[]).unwrap();
        assert!(refused.is_empty(), "{refused:?}");
        let deny = profile.find("(deny file-write*\n").unwrap();
        for f in [format!("{h}/.claude/settings.json"), format!("{cfg}/settings.json"), format!("{cfg}/mcp.json")] {
            let at = profile.find(&format!("(literal {})", sbpl_string(&f))).unwrap_or_else(|| panic!("{f} denied"));
            assert!(at > deny);
        }
        assert!(profile.contains(&format!("(subpath {})", sbpl_string(&format!("{cfg}/skills")))));
        assert!(profile.contains(&format!("(subpath {})", sbpl_string(&format!("{h}/.claude/skills")))));
        assert!(profile.contains(&sbpl_string(&format!("^{}/projects/[^/]+/{}(/|$)", regex_escape(&cfg), ci_regex("memory")))));
        // An unsafe config dir is left out, with everything in it, and named.
        let (ssh, xdg) = (format!("{h}/.ssh"), format!("{h}/.config/claude"));
        std::fs::create_dir_all(&ssh).unwrap();
        std::fs::create_dir_all(&xdg).unwrap();
        for bad in [h.clone(), ssh.clone(), format!("{h}/.config")] {
            let roots = assemble_write_roots(&[], Some(&h), None, Some(&bad), current_uid(), &PrivateBases::default());
            assert!(roots.refused.iter().any(|w| w.starts_with(&bad)), "{bad}: {:?}", roots.refused);
            assert!(!roots.subpaths.iter().any(|r| r.contains("projects")), "{:?}", roots.subpaths);
            assert!(roots.files.is_empty() && roots.regexes.is_empty(), "{:?}", roots.files);
        }
        // A dir inside `~/.config` is fine.
        let roots = assemble_write_roots(&[], Some(&h), None, Some(&xdg), current_uid(), &PrivateBases::default());
        assert!(roots.refused.is_empty(), "{:?}", roots.refused);
        assert!(roots.subpaths.contains(&format!("{xdg}/projects")), "{:?}", roots.subpaths);
    }

    #[test]
    #[cfg(unix)]
    fn ensure_home_roots_makes_the_state_dirs_in_the_claude_config_dir() {
        let dir = tempfile::tempdir().unwrap();
        let home = std::fs::canonicalize(dir.path()).unwrap();
        let h = home.to_string_lossy().into_owned();
        let cfg = home.join("alt-claude");
        ensure_home_roots(&h, Some(cfg.to_str().unwrap()));
        for name in CLAUDE_STATE_DIRS {
            assert!(cfg.join(name).is_dir(), "{name} made in the config dir");
        }
        assert!(std::fs::symlink_metadata(home.join(".claude")).is_err(), "~/.claude is left alone");
    }

    #[test]
    fn system_write_files_covers_the_claude_state_file() {
        assert_eq!(system_write_files(Some("/home/u"), None), vec!["/home/u/.claude.json".to_string()]);
        assert!(system_write_files(None, None).is_empty());
    }

    #[test]
    fn sandbox_write_roots_makes_readonly_temp_only_and_sandbox_workspace_writable() {
        // readonly forces the sandbox on with NO workspace root (temp-only), even
        // if the mission's exec_isolation says "none".
        assert_eq!(sandbox_write_roots("readonly", "none", "/ws"), Some(vec![]));
        assert_eq!(sandbox_write_roots("readonly", "sandbox", "/ws"), Some(vec![]));
        // a normal sandboxed mission may write its workspace.
        assert_eq!(sandbox_write_roots("worktree", "sandbox", "/ws"), Some(vec!["/ws".to_string()]));
        // an unsandboxed writer mission is not confined.
        assert_eq!(sandbox_write_roots("worktree", "none", "/ws"), None);
    }

    #[test]
    fn is_write_allowed_confines_to_roots_and_blocks_escapes() {
        let roots = vec!["/ws".to_string(), "/private/tmp".to_string()];
        assert!(is_write_allowed(Path::new("/ws/src/main.rs"), &roots));
        assert!(is_write_allowed(Path::new("/private/tmp/x"), &roots));
        // Absolute escape (Path::join discards the base for an absolute arg).
        assert!(!is_write_allowed(Path::new("/etc/passwd"), &roots));
        // `..` escape out of the workspace.
        assert!(!is_write_allowed(Path::new("/ws/../etc/passwd"), &roots));
        // A sibling dir that merely shares a prefix is NOT under the root.
        assert!(!is_write_allowed(Path::new("/ws-other/x"), &roots));
    }

    #[test]
    fn the_launch_line_names_each_root_left_out_of_the_sandbox() {
        assert_eq!(left_out_label(&[]), None);
        let why = vec!["/u/.cache resolves to /u".to_string(), "/u/.claude.json has more than one hard link".to_string()];
        assert_eq!(
            left_out_label(&why).as_deref(),
            Some("left out of the sandbox: /u/.cache resolves to /u; /u/.claude.json has more than one hard link")
        );
    }

    #[test]
    fn sandbox_argv_passes_the_profile_inline_then_program() {
        // Inline (`-p`), never a profile file (`-f`) another sandboxed stage
        // could overwrite between its write and this spawn.
        let profile = "(version 1)\n(allow default)\n";
        let (prog, args) = sandbox_argv(
            OsStr::new("/usr/local/bin/claude"),
            &["-p".to_string(), "hi".to_string()],
            profile,
        );
        assert_eq!(prog, OsString::from(SANDBOX_EXEC));
        assert!(!args.contains(&OsString::from("-f")));
        assert_eq!(
            args,
            vec![
                OsString::from("-p"),
                OsString::from(profile),
                OsString::from("/usr/local/bin/claude"),
                OsString::from("-p"),
                OsString::from("hi"),
            ]
        );
    }

    // ─── A sandboxed Codex stage's own CODEX_HOME (#784) ───────────────────

    /// A Codex stage's tenant in a `sandbox` mission (reads open).
    const CT: CacheTenant<'static> = CacheTenant::Cli { exec_choice: "sandbox", reads_confined: false };

    fn utc(s: &str) -> chrono::DateTime<chrono::Utc> {
        s.parse().unwrap()
    }

    /// A JWT-shaped token whose payload carries `exp` (unsigned; only the
    /// claim is read).
    fn token_expiring(exp: chrono::DateTime<chrono::Utc>) -> String {
        use base64::Engine;
        let claims = serde_json::json!({ "exp": exp.timestamp() }).to_string();
        format!("e30.{}.sig", base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(claims))
    }

    /// A ChatGPT sign-in as Codex saves it.
    fn chatgpt_auth(last_refresh: &str, access_token: &str) -> String {
        serde_json::json!({
            "OPENAI_API_KEY": null,
            "tokens": {
                "id_token": "id-token-value",
                "access_token": access_token,
                "refresh_token": "rt-secret-value",
                "account_id": "acct"
            },
            "last_refresh": last_refresh
        })
        .to_string()
    }

    #[test]
    fn each_workspace_and_access_mode_gets_its_own_codex_home() {
        let base = Path::new("/c/octopush/codex-home");
        let roots = vec!["/ws".to_string()];
        let home = codex_home_dir(base, "/ws", &roots, CT);
        assert_eq!(home, codex_home_dir(base, "/ws/", &roots, CT), "a trailing / is the same workspace");
        assert_eq!(home.parent().unwrap(), workspace_cache_dir(base, "/ws"), "in the workspace's dir, removed with it");
        assert_eq!(home.parent().unwrap().parent().unwrap(), base);
        assert_ne!(home, codex_home_dir(base, "/other", &roots, CT));
        // A readonly mission, or a read-only stage (no write roots), never
        // shares the writer's sessions; nor does another exec choice.
        assert_ne!(home, codex_home_dir(base, "/ws", &[], CT));
        assert_ne!(home, codex_home_dir(base, "/ws", &roots, CacheTenant::Cli { exec_choice: "none", reads_confined: false }));
        // Keyed exactly like the stage's build-cache root, under its own base.
        let cache = mission_cache_root(Path::new("/b"), "/ws", &roots, CT);
        assert_eq!(home.strip_prefix(base).unwrap(), cache.strip_prefix("/b").unwrap());
    }

    /// Whether `rules` deny writing `path` (a literal, a subtree or a regex).
    fn codex_denies(rules: &WriteRules, path: &str) -> bool {
        rules.deny_literals.iter().any(|l| l == path)
            || rules.deny_subpaths.iter().any(|d| Path::new(path).starts_with(d))
            || regex_denies(rules, path)
    }

    /// Case variants of `name` as a case-insensitive volume sees them.
    fn case_variants(name: &str) -> Vec<String> {
        let upper = name.to_ascii_uppercase();
        let mut title = name.to_string();
        if let Some(i) = title.find(|c: char| c.is_ascii_alphabetic()) {
            title.replace_range(i..=i, &title[i..=i].to_ascii_uppercase());
        }
        let mut v = vec![name.to_string(), upper, title, name.to_ascii_lowercase()];
        v.dedup();
        v
    }

    #[test]
    fn a_codex_home_is_writable_but_what_codex_reads_back_is_not() {
        let user = vec!["/u/.codex".to_string(), "/real/u/.codex/".to_string()];
        let rules = codex_home_rules("/c/h/", &user);
        assert_eq!(rules.subpaths, vec!["/c/h".to_string()], "only the stage's own home");
        assert!(rules.literals.is_empty() && rules.regexes.is_empty());
        for b in ["/c/h", "/u/.codex", "/real/u/.codex"] {
            assert!(rules.deny_literals.contains(&b.to_string()), "{b} itself is pinned");
            let files = [
                "config.toml", "managed_config.toml", "requirements.toml", "environments.toml", "work.config.toml",
                "auth.json", "AGENTS.md", "AGENTS.override.md", "instructions.md", ".env", "hooks.json",
                "models_cache.json", "cloud-config-bundle-cache.json", "managed-config-acme.json", "managed-config-.json",
                ".tmp/plugins.sha", ".tmp/plugin-share-local-paths-v1.json",
            ];
            for f in files {
                for v in case_variants(f) {
                    assert!(codex_denies(&rules, &format!("{b}/{v}")), "{b}/{v}");
                }
            }
            let dirs = [
                "prompts", "rules", "skills", "migrated-command-skills", "memories", "memories_v2", "memories_extensions",
                "plugins", "hooks", "agents", "secrets", "cache", "packages", "proxy", ".tmp/marketplaces", ".tmp/plugins",
            ];
            for d in dirs {
                for v in case_variants(d) {
                    assert!(codex_denies(&rules, &format!("{b}/{v}")), "{b}/{v} itself");
                    assert!(codex_denies(&rules, &format!("{b}/{v}/x/y.md")), "{b}/{v}/x/y.md");
                }
            }
            // The Kelvin sign and the long s fold to `k` and `s` on APFS.
            assert!(codex_denies(&rules, &format!("{b}/\u{17F}kills/x/SKILL.md")));
            assert!(codex_denies(&rules, &format!("{b}/s\u{212A}ills/x/SKILL.md")));
            assert!(codex_denies(&rules, &format!("{b}/.tmp/plugin\u{17F}/p")));
            // So do the ligatures (#1270).
            assert!(codex_denies(&rules, &format!("{b}/in\u{FB05}ructions.md")));
            assert!(codex_denies(&rules, &format!("{b}/cloud-con\u{FB01}g-bundle-cache.json")));
            assert!(codex_denies(&rules, &format!("{b}/managed-con\u{FB01}g-acme.json")));
            assert!(codex_denies(&rules, &format!("{b}/memories_exten\u{17F}ions/m.md")));
        }
        // `.tmp` is pinned in the stage's own home, not its contents.
        assert!(codex_denies(&rules, "/c/h/.tmp") && codex_denies(&rules, "/c/h/.TMP"));
        // What `codex exec` writes stays writable.
        for w in [
            "sessions/2026/11/20/rollout-x.jsonl", "archived_sessions/x", "thread-writer-locks/t.lock", ".tmp/x", "tmp/arg0/x",
            "log/codex-tui.log", "state_5.sqlite", "state_5.sqlite-wal", "logs_2.sqlite", "memories_1.sqlite",
            "goals_1.sqlite", "history.jsonl", "session_index.jsonl", "shell_snapshots/s.sh", "version.json",
            "installation_id", ".tmp/plugins.sync.lock", "plugins.toml.bak", "skills-old",
        ] {
            assert!(!codex_denies(&rules, &format!("/c/h/{w}")), "/c/h/{w}");
        }
        // The denies come after the allow, so they win.
        let profile = render_profile(&rules);
        let allow = profile.find("(allow file-write*").unwrap();
        let deny = profile.rfind("(regex \"^/c/h/").unwrap();
        assert!(allow < deny, "{profile}");
        assert!(profile.contains("(deny file-link"), "hard links of the copies are denied too");
    }

    #[test]
    fn a_codex_home_keeps_only_what_codex_exec_writes_and_octopushs_copies() {
        // What `codex exec` writes at the top of its home, and the two copies.
        for kept in [
            "sessions", "archived_sessions", "thread-writer-locks", ".tmp", "tmp", "log", "shell_snapshots", "history.jsonl",
            "session_index.jsonl", "version.json", "installation_id", ".personality_migration", "config.toml", "auth.json",
            "state_5.sqlite", "state_5.sqlite-wal", "state_5.sqlite-shm", "logs_2.sqlite", "goals_1.sqlite",
            "memories_1.sqlite-journal", "thread_history_1.sqlite",
        ] {
            assert!(is_kept_top_level(kept), "{kept}");
        }
        // Everything else goes: what the profile denies, and any file a
        // relative path in the copied config.toml would find (#979).
        for gone in [
            "AGENTS.md", ".env", "models_cache.json", "managed-config-acme.json", "environments.toml", "skills", "cache",
            "my-instructions.md", "notify.sh", "bin", "mcp-server", "plugins.toml.bak", "skills-old", "sessions.bak",
            "state.sqlite", "state_.sqlite", "_5.sqlite", "State_5.sqlite", "state_5.sqlite-wal-wal", "state_5.db", "",
        ] {
            assert!(!is_kept_top_level(gone), "{gone}");
        }
        // Kept byte for byte: no other case, and no spelling the volume folds
        // onto a kept name, a ligature or the long s included (#1270).
        for gone in [
            "Sessions", "CONFIG.toml", "con\u{FB01}g.toml", "Auth.json", "hi\u{17F}tory.jsonl", ".TMP", "in\u{FB06}allation_id",
            ".Personality_Migration", ".personality_migration.bak",
        ] {
            assert!(!is_kept_top_level(gone), "{gone}");
        }
    }

    /// Whether the anchored `ci_regex` of `name` matches `path`.
    fn ci_matches(name: &str, path: &str) -> bool {
        regex::Regex::new(&format!("^{}$", ci_regex(name))).unwrap().is_match(path)
    }

    /// The characters outside ASCII that fold to ASCII on the volume.
    const FOLDING_TO_ASCII: [char; 11] = [
        '\u{DF}', '\u{17F}', '\u{1E9E}', '\u{212A}', '\u{FB00}', '\u{FB01}', '\u{FB02}', '\u{FB03}', '\u{FB04}',
        '\u{FB05}', '\u{FB06}',
    ];

    #[test]
    fn ci_regex_matches_every_ligature_of_the_latin_block() {
        for c in '\u{FB00}'..='\u{FB06}' {
            let letters = crate::name_fold::fold(&c.to_string());
            let name = format!("x{letters}y.json");
            for spelling in [name.clone(), name.to_ascii_uppercase(), format!("x{c}y.json"), format!("X{c}Y.JSON")] {
                assert!(ci_matches(&name, &spelling), "U+{:04X}: {spelling}", c as u32);
            }
            assert!(!ci_matches(&name, &format!("x{c}{c}y.json")), "U+{:04X}", c as u32);
            assert!(!ci_matches(&name, "xy.json"), "U+{:04X}", c as u32);
        }
        // Ligatures that overlap, and the sharp s.
        let words: [(&str, &[&str]); 3] = [
            ("offline", &["o\u{FB00}line", "of\u{FB02}ine", "o\u{FB04}ine", "OFFLINE"]),
            ("official", &["o\u{FB03}cial", "of\u{FB01}cial", "o\u{FB00}icial"]),
            ("mistress", &["mi\u{FB05}re\u{DF}", "MI\u{FB06}RE\u{1E9E}", "mi\u{17F}tre\u{17F}\u{17F}"]),
        ];
        for (name, spellings) in words {
            for s in spellings {
                assert!(ci_matches(name, s), "{name}: {s}");
            }
        }
        assert!(!ci_matches("offline", "o\u{FB00}\u{FB02}ine"));
        assert_eq!(ci_regex("st"), "((S|s|\u{17F})[Tt]|(\u{FB05}|\u{FB06}))");
        assert_eq!(ci_regex(".env"), "\\.[Ee][Nn][Vv]");
    }

    #[test]
    fn a_long_run_of_ligatures_letters_is_matched_in_little_room() {
        use crate::name_fold::{fold, forms_at};
        let regex = |name: &str| regex::Regex::new(&format!("^{}$", ci_regex(name))).unwrap();
        // Every name of up to four of these, against what the volume takes for
        // one name.
        let chars = ['f', 'F', '\u{FB00}', 'i', '\u{FB01}', '\u{FB03}', '\u{FB04}', 's', '\u{17F}', '\u{DF}', 't', '\u{FB06}'];
        let mut names = vec![String::new()];
        for from in [0, 1, 1 + 12, 1 + 12 + 144] {
            names.extend(names[from..].iter().flat_map(|n| chars.iter().map(move |c| format!("{n}{c}"))).collect::<Vec<_>>());
        }
        let names: Vec<(String, String)> = names.into_iter().map(|n| (fold(&n), n)).collect();
        assert_eq!(names.len(), 1 + 12 + 144 + 1728 + 20736);
        for run in ["f", "ff", "fff", "ffff", "ffi", "ffl", "fffi", "ffffi", "ffifi", "ffiffl", "ss", "sss", "ssss", "st", "sst", "ssst", "stst", "fist"] {
            let re = regex(run);
            for (folded, name) in &names {
                assert_eq!(re.is_match(name), folded == run, "{name} for {run}");
            }
        }
        // Long runs, each in many of its spellings.
        let spell = |run: &str, mut seed: u64| {
            let (mut at, mut out) = (0, String::new());
            while at < run.len() {
                let ways: Vec<(usize, char)> = forms_at(&run[at..]).into_iter().flat_map(|(n, cs)| cs.into_iter().map(move |c| (n, c))).collect();
                seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
                let (n, c) = ways[(seed >> 33) as usize % ways.len()];
                out.push(c);
                at += n;
            }
            out
        };
        for long in [8, 15, 16, 17, 20, 40, 200] {
            let of = |letter: &str, end: &str| format!("{}{end}", letter.repeat(long - end.len()));
            for run in [of("f", ""), of("f", "i"), of("f", "l"), of("s", ""), of("s", "t")] {
                let name = format!("a-{run}.sh");
                let re = regex(&name);
                let mut spelled: Vec<String> = (0..200).map(|seed| format!("A-{}.SH", spell(&run, seed))).collect();
                spelled.extend([name.clone(), name.to_uppercase(), name.replace("ff", "\u{FB00}"), name.replace("ss", "\u{DF}")]);
                for spelled in &spelled {
                    assert_eq!(fold(spelled), name);
                    assert!(re.is_match(spelled), "{spelled} for {name}");
                }
                for other in [format!("a-{}.sh", &run[1..]), format!("a-{}{run}.sh", &run[..1])] {
                    assert_eq!(re.is_match(&other), long > STRETCH_MAX, "{other} for {name}");
                }
                // Alone, it closes no name of other letters beside it.
                assert!(!regex(&run).is_match("projects") && !regex(&run).is_match("tasks"), "{run}");
                assert!(!re.is_match(&format!("a-{run}/x.sh")) && !re.is_match(&format!("b-{run}.sh")));
                assert!(ci_regex(&run).len() <= 80 * long.min(STRETCH_MAX), "{run}: {}", ci_regex(&run).len());
            }
        }
    }

    #[test]
    fn ci_regex_denies_every_ligature_spelling_of_a_protected_name() {
        for name in CODEX_HOME_DENIED_FILES.iter().chain(CODEX_HOME_DENIED_DIRS) {
            let folded = crate::name_fold::fold(name);
            for c in FOLDING_TO_ASCII {
                let letters = crate::name_fold::fold(&c.to_string());
                for (i, _) in folded.match_indices(letters.as_str()) {
                    let spelling = format!("{}{c}{}", &name[..i], &name[i + letters.len()..]);
                    assert!(ci_matches(name, &spelling), "{name}: {spelling}");
                }
            }
        }
    }

    #[test]
    fn ci_regex_matches_what_name_fold_matches() {
        assert!(ci_matches(".mcp.json", ".mcp.j\u{17F}on"));
        assert!(ci_matches("tasks.json", "tas\u{212A}s.json"));
        assert!(ci_matches("workflows", "work\u{FB02}ows"));
        assert!(ci_matches("claude.md", "CLAUDE.MD"));
        assert!(ci_matches("STRASSE", "Stra\u{DF}e"));
        // A name written with a ligature matches its plain spelling too.
        assert!(ci_matches("work\u{FB02}ows", "WORKFLOWS"));
        // What can't be spelled out denies the whole family: every spelling
        // of the name, and never across a `/`.
        for s in ["Caf\u{E9}.md", "Cafe\u{301}.md", "CAF\u{C9}.MD", "cafe\u{301}.md"] {
            assert!(ci_matches("Caf\u{E9}.md", s), "{s}");
            assert!(ci_matches("Cafe\u{301}.md", s), "{s}");
        }
        assert!(!ci_matches("Caf\u{E9}.md", "x/Caf\u{E9}.md"));
        assert!(!ci_matches("Caf\u{E9}.md", "Caf\u{E9}.txt"));
        assert!(ci_matches("\u{C5}ngstr\u{F6}m", "A\u{30A}ngstro\u{308}m"));
        assert!(ci_matches("\u{C5}ngstr\u{F6}m", "\u{C5}NGSTR\u{D6}M"));
    }

    #[test]
    #[cfg(unix)]
    fn a_codex_home_is_cleared_down_to_what_it_keeps_before_each_launch() {
        let dir = tempfile::tempdir().unwrap();
        let base = canonical_lenient(dir.path());
        let home = base.join("home");
        for d in [
            "home/sessions/2026", "home/thread-writer-locks", "home/skills/x", "home/secrets", "home/.tmp/plugins/p",
            "home/.tmp/marketplaces/m", "home/.tmp/keep", "home/cache/codex_apps_tools", "home/bin", "outside",
        ] {
            std::fs::create_dir_all(base.join(d)).unwrap();
        }
        for f in [
            "sessions/2026/r.jsonl", "thread-writer-locks/t.lock", "skills/x/SKILL.md", "AGENTS.md", ".env", "models_cache.json",
            "managed-config-ns.json", "environments.toml", ".tmp/plugins.sha", ".tmp/keep/k", "state_5.sqlite",
            "state_5.sqlite-wal", "history.jsonl", "config.toml", "my-instructions.md", "bin/notify",
            "managed-con\u{FB01}g-ns.json", "in\u{FB06}ructions.md", ".personality_migration",
        ] {
            std::fs::write(home.join(f), "x").unwrap();
        }
        // A link is removed, never followed, even under a kept name.
        std::fs::write(base.join("outside/keep"), "x").unwrap();
        std::os::unix::fs::symlink(base.join("outside"), home.join("prompts")).unwrap();
        std::os::unix::fs::symlink(base.join("outside"), home.join("archived_sessions")).unwrap();
        purge_codex_home(&home).unwrap();
        for gone in [
            "skills", "secrets", ".tmp/plugins", ".tmp/marketplaces", "cache", "AGENTS.md", ".env", "models_cache.json",
            "managed-config-ns.json", "environments.toml", ".tmp/plugins.sha", "prompts", "archived_sessions",
            "my-instructions.md", "bin", "managed-con\u{FB01}g-ns.json", "in\u{FB06}ructions.md",
        ] {
            assert!(std::fs::symlink_metadata(home.join(gone)).is_err(), "{gone} is still there");
        }
        for kept in [
            "sessions/2026/r.jsonl", "thread-writer-locks/t.lock", ".tmp/keep/k", "state_5.sqlite", "state_5.sqlite-wal", "history.jsonl",
            "config.toml", ".personality_migration",
        ] {
            assert!(home.join(kept).exists(), "{kept} was removed");
        }
        assert!(base.join("outside/keep").exists(), "a link's target is left alone");
        let mut left: Vec<String> = std::fs::read_dir(&home).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        left.sort();
        assert_eq!(
            left,
            [".personality_migration", ".tmp", "config.toml", "history.jsonl", "sessions", "state_5.sqlite", "state_5.sqlite-wal", "thread-writer-locks"]
        );
    }

    #[test]
    #[cfg(unix)]
    fn the_purge_makes_a_read_only_entry_removable_and_names_one_it_still_cant_remove() {
        use std::os::unix::fs::PermissionsExt;
        let mode = |p: &Path, m: u32| std::fs::set_permissions(p, std::fs::Permissions::from_mode(m)).unwrap();
        let dir = tempfile::tempdir().unwrap();
        let home = canonical_lenient(dir.path()).join("home");
        // A read-only dir holding a file, left by an earlier stage: the file
        // can't be removed until the dir is writable again.
        std::fs::create_dir_all(home.join("locked")).unwrap();
        std::fs::write(home.join("locked/planted.md"), "x").unwrap();
        mode(&home.join("locked"), 0o555);
        // The same under `.tmp`, where the purge clears denied paths.
        std::fs::create_dir_all(home.join(".tmp/plugins/p")).unwrap();
        std::fs::write(home.join(".tmp/plugins/p/x"), "x").unwrap();
        mode(&home.join(".tmp/plugins"), 0o555);
        // A link is removed and never followed into its read-only target.
        let target = canonical_lenient(dir.path()).join("target");
        std::fs::create_dir(&target).unwrap();
        mode(&target, 0o555);
        std::os::unix::fs::symlink(&target, home.join("link")).unwrap();
        purge_codex_home(&home).unwrap();
        for gone in ["locked", ".tmp/plugins", "link"] {
            assert!(std::fs::symlink_metadata(home.join(gone)).is_err(), "{gone} is still there");
        }
        assert!(home.join(".tmp").is_dir(), "the kept .tmp stays");
        assert_eq!(std::fs::metadata(&target).unwrap().permissions().mode() & 0o777, 0o555, "a link's target isn't chmodded");
        mode(&target, 0o755);

        // One level only: a read-only dir deeper inside still fails, closed,
        // and the error names the entry and the folder to delete. (Root
        // removes it regardless.)
        // SAFETY: `geteuid` has no preconditions and can't fail.
        if unsafe { libc::geteuid() } != 0 {
            std::fs::create_dir_all(home.join("deep/inner")).unwrap();
            std::fs::write(home.join("deep/inner/planted.md"), "x").unwrap();
            mode(&home.join("deep/inner"), 0o555);
            let why = purge_codex_home(&home).unwrap_err().to_string();
            let entry = home.join("deep").display().to_string();
            assert!(why.contains(&format!("{entry} can't be removed")), "{why}");
            assert!(why.contains(&format!("the whole folder {}", home.display())), "{why}");
            mode(&home.join("deep/inner"), 0o755);
            purge_codex_home(&home).unwrap();
            assert!(std::fs::symlink_metadata(home.join("deep")).is_err());
        }
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn the_purge_clears_the_user_immutable_flag_to_remove_an_entry() {
        use std::os::unix::ffi::OsStrExt;
        let dir = tempfile::tempdir().unwrap();
        let home = canonical_lenient(dir.path()).join("home");
        std::fs::create_dir_all(home.join("locked-dir")).unwrap();
        std::fs::write(home.join("locked-dir/x"), "x").unwrap();
        std::fs::write(home.join("locked-file"), "x").unwrap();
        std::fs::write(home.join("append-only"), "x").unwrap();
        for (name, flag) in [("locked-dir", libc::UF_IMMUTABLE), ("locked-file", libc::UF_IMMUTABLE), ("append-only", libc::UF_APPEND)] {
            let c = std::ffi::CString::new(home.join(name).as_os_str().as_bytes()).unwrap();
            // SAFETY: `c` is a valid NUL-terminated path.
            assert_eq!(unsafe { libc::chflags(c.as_ptr(), flag) }, 0, "{name}");
            assert!(remove_entry(&home.join(name)).is_err(), "{name} is locked");
        }
        purge_codex_home(&home).unwrap();
        for gone in ["locked-dir", "locked-file", "append-only"] {
            assert!(std::fs::symlink_metadata(home.join(gone)).is_err(), "{gone} is still there");
        }
    }

    #[test]
    fn a_codex_stage_keeps_its_state_db_and_logs_in_its_own_home() {
        assert_eq!(
            codex_home_overrides("/c/h/"),
            vec!["-c".to_string(), "sqlite_home=\"/c/h\"".to_string(), "-c".to_string(), "log_dir=\"/c/h/log\"".to_string()]
        );
        // A quote in the path stays inside the TOML string.
        assert_eq!(codex_home_overrides("/c/a\"b")[1], "sqlite_home=\"/c/a\\\"b\"");
    }

    #[test]
    fn removing_a_workspace_takes_its_codex_homes_even_when_its_build_cache_cant_go() {
        let dir = tempfile::tempdir().unwrap();
        let (cache, tmp, codex) = (dir.path().join("build-cache"), dir.path().join("tmp"), dir.path().join("codex-home"));
        let home = codex_home_dir(&codex, "/ws", &[], CT);
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(home.join("auth.json"), "{}").unwrap();
        // The build cache's workspace dir can't be listed: its removal fails.
        let ws_cache = workspace_cache_dir(&cache, "/ws");
        std::fs::create_dir_all(&cache).unwrap();
        std::fs::write(&ws_cache, "not a dir").unwrap();
        let other = codex_home_dir(&codex, "/other", &[], CT);
        std::fs::create_dir_all(&other).unwrap();
        let _ = remove_workspace_dirs(Some(&cache), Some(&tmp), Some(&codex), "/ws");
        assert!(!home.exists(), "the workspace's Codex home is gone");
        assert!(other.exists(), "another workspace's is kept");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            // A build cache that can't be removed (an unwritable workspace dir).
            std::fs::remove_file(&ws_cache).unwrap();
            std::fs::create_dir_all(ws_cache.join("root/sub")).unwrap();
            std::fs::create_dir_all(&home).unwrap();
            std::fs::set_permissions(&ws_cache, std::fs::Permissions::from_mode(0o500)).unwrap();
            let got = remove_workspace_dirs(Some(&cache), None, Some(&codex), "/ws");
            std::fs::set_permissions(&ws_cache, std::fs::Permissions::from_mode(0o700)).unwrap();
            // (Root removes it anyway, so only a normal user sees the failure.)
            assert!(got.is_err() || current_uid() == Some(0), "the build cache's failure is reported");
            assert!(!home.exists(), "and the Codex home went all the same");
        }
    }

    #[test]
    fn the_codex_sign_in_preflight_passes_keys_by_env_and_never_hands_out_a_refresh_token() {
        let now = utc("2026-11-20T12:00:00Z");
        let fresh = token_expiring(utc("2026-11-28T12:00:00Z"));
        // `CODEX_API_KEY` already reaches the stage: the file isn't even parsed.
        assert_eq!(codex_auth_plan(true, Some("not json"), now), Ok(CodexAuthPlan::EnvKey));
        assert_eq!(codex_auth_plan(false, None, now), Ok(CodexAuthPlan::Nothing));
        // An API-key sign-in goes by env, never by file.
        assert_eq!(codex_auth_plan(false, Some(r#"{"OPENAI_API_KEY":" sk-test "}"#), now), Ok(CodexAuthPlan::ApiKey("sk-test".into())));
        assert_eq!(
            codex_auth_plan(false, Some(r#"{"auth_mode":"apikey","OPENAI_API_KEY":"sk-test"}"#), now),
            Ok(CodexAuthPlan::ApiKey("sk-test".into()))
        );
        // A fresh ChatGPT sign-in: a copy without the refresh token.
        let text = chatgpt_auth("2026-11-18T09:30:00.123Z", &fresh);
        let Ok(CodexAuthPlan::ChatGpt(copy)) = codex_auth_plan(false, Some(&text), now) else { panic!("a fresh sign-in passes") };
        let v: serde_json::Value = serde_json::from_str(&copy).unwrap();
        assert_eq!(v["tokens"]["refresh_token"], "");
        assert_eq!(v["tokens"]["access_token"], fresh.as_str());
        assert_eq!(v["tokens"]["id_token"], "id-token-value");
        assert_eq!(v["last_refresh"], "2026-11-18T09:30:00.123Z");
        assert!(!copy.contains("rt-secret-value"));
        let explicit = text.replacen('{', r#"{"auth_mode":"chatgpt","#, 1);
        assert!(matches!(codex_auth_plan(false, Some(&explicit), now), Ok(CodexAuthPlan::ChatGpt(_))));
        // Exactly 7 days old still passes; any older fails closed.
        assert!(matches!(codex_auth_plan(false, Some(&chatgpt_auth("2026-11-13T12:00:00Z", &fresh)), now), Ok(CodexAuthPlan::ChatGpt(_))));
        for stale in ["2026-11-13T11:59:59Z", "2026-11-01T00:00:00Z", "yesterday"] {
            assert_eq!(codex_auth_plan(false, Some(&chatgpt_auth(stale, &fresh)), now), Err("Open Codex once to refresh sign-in"), "{stale}");
        }
        let no_refresh = serde_json::json!({ "tokens": { "access_token": fresh, "refresh_token": "r" } }).to_string();
        assert_eq!(codex_auth_plan(false, Some(&no_refresh), now), Err(CODEX_REFRESH_SIGN_IN));
        // An access token expiring within a day fails closed too, however
        // fresh `last_refresh` says it is; an opaque one is judged by
        // `last_refresh` alone, as Codex does.
        let soon = token_expiring(utc("2026-11-21T06:00:00Z"));
        assert_eq!(codex_auth_plan(false, Some(&chatgpt_auth("2026-11-20T11:00:00Z", &soon)), now), Err(CODEX_REFRESH_SIGN_IN));
        assert!(matches!(codex_auth_plan(false, Some(&chatgpt_auth("2026-11-20T11:00:00Z", "opaque")), now), Ok(CodexAuthPlan::ChatGpt(_))));
        // No tokens saved: nothing to copy.
        assert_eq!(codex_auth_plan(false, Some(r#"{"OPENAI_API_KEY":null}"#), now), Ok(CodexAuthPlan::Nothing));
        // Unreadable shapes and other sign-ins fail closed.
        for bad in ["", "[]", "not json", r#"{"auth_mode":3}"#, r#"{"tokens":"x"}"#, r#"{"tokens":{"refresh_token":"r"}}"#] {
            assert_eq!(codex_auth_plan(false, Some(bad), now), Err(CODEX_SIGN_IN_UNREADABLE), "{bad}");
        }
        for other in [
            r#"{"auth_mode":"chatgptAuthTokens","tokens":{"access_token":"a"}}"#,
            r#"{"auth_mode":"agentIdentity"}"#,
            r#"{"auth_mode":"headers"}"#,
            r#"{"personal_access_token":"at-x"}"#,
            r#"{"bedrock_api_key":{"key":"k"}}"#,
            r#"{"auth_mode":"apikey","OPENAI_API_KEY":""}"#,
        ] {
            assert_eq!(codex_auth_plan(false, Some(other), now), Err(CODEX_SIGN_IN_UNSUPPORTED), "{other}");
        }
        // Never a secret in a log line.
        for plan in [CodexAuthPlan::ApiKey("sk-test".into()), CodexAuthPlan::ChatGpt(copy)] {
            let shown = format!("{plan:?}");
            assert!(!shown.contains("sk-test") && !shown.contains("access_token"), "{shown}");
        }
    }

    #[test]
    fn a_users_codex_file_is_copied_only_as_a_small_regular_file_of_theirs() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("config.toml");
        assert!(read_user_file(&file, current_uid()).unwrap().is_none(), "a missing file is no copy");
        std::fs::write(&file, "model = \"gpt-5\"\n").unwrap();
        assert_eq!(read_user_file(&file, current_uid()).unwrap().as_deref(), Some(&b"model = \"gpt-5\"\n"[..]));
        assert!(read_user_file(dir.path(), current_uid()).is_err(), "a dir");
        let big = dir.path().join("big.toml");
        std::fs::write(&big, vec![b'#'; (CODEX_SOURCE_MAX_BYTES + 1) as usize]).unwrap();
        assert!(read_user_file(&big, current_uid()).is_err(), "too large");
        #[cfg(unix)]
        {
            // A dotfiles link is followed, as Codex follows it.
            let link = dir.path().join("linked.toml");
            std::os::unix::fs::symlink(&file, &link).unwrap();
            assert!(read_user_file(&link, current_uid()).unwrap().is_some());
            let someone_else = current_uid().map(|u| u.wrapping_add(1));
            let err = read_user_file(&file, someone_else).unwrap_err();
            assert!(err.to_string().contains("not owned by you"), "{err}");
        }
    }

    #[test]
    #[cfg(unix)]
    fn a_read_only_copy_lands_as_a_fresh_file_and_never_writes_through_a_link() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let staging = canonical_lenient(dir.path());
        let home = staging.join("home");
        create_dir_0700(&home).unwrap();
        install_read_only_copy(&home, &staging, "config.toml", Some(b"a = 1\n")).unwrap();
        let copy = home.join("config.toml");
        assert_eq!(std::fs::read(&copy).unwrap(), b"a = 1\n");
        assert_eq!(std::fs::metadata(&copy).unwrap().permissions().mode() & 0o777, 0o400);
        // Replaced on the next launch, read-only as it is.
        install_read_only_copy(&home, &staging, "config.toml", Some(b"a = 2\n")).unwrap();
        assert_eq!(std::fs::read(&copy).unwrap(), b"a = 2\n");
        // Nothing is left behind in the staging dir.
        let left: Vec<_> = std::fs::read_dir(&staging).unwrap().flatten().map(|e| e.file_name()).collect();
        assert_eq!(left, vec![std::ffi::OsString::from("home")], "{left:?}");
        // A link at the name is replaced, never written through.
        let outside = staging.join("outside.toml");
        std::fs::write(&outside, "original\n").unwrap();
        std::fs::remove_file(&copy).unwrap();
        std::os::unix::fs::symlink(&outside, &copy).unwrap();
        install_read_only_copy(&home, &staging, "config.toml", Some(b"a = 3\n")).unwrap();
        assert_eq!(std::fs::read_to_string(&outside).unwrap(), "original\n");
        let meta = std::fs::symlink_metadata(&copy).unwrap();
        assert!(meta.is_file() && !meta.file_type().is_symlink());
        // No copy: what is there goes; nothing there is fine.
        install_read_only_copy(&home, &staging, "config.toml", None).unwrap();
        assert!(std::fs::symlink_metadata(&copy).is_err());
        install_read_only_copy(&home, &staging, "config.toml", None).unwrap();
        // A home or staging dir that is a link is refused (O_NOFOLLOW), and
        // nothing lands where it points.
        let target = staging.join("target");
        std::fs::create_dir(&target).unwrap();
        let linked = staging.join("linked-home");
        std::os::unix::fs::symlink(&target, &linked).unwrap();
        assert!(install_read_only_copy(&linked, &staging, "config.toml", Some(b"x")).is_err());
        assert!(install_read_only_copy(&home, &linked, "config.toml", Some(b"x")).is_err());
        assert!(std::fs::read_dir(&target).unwrap().next().is_none(), "nothing written through the link");
    }

    /// A stand-in user Codex home in `dir` with a config, a fresh ChatGPT
    /// sign-in, instructions and a prompt.
    #[cfg(unix)]
    fn user_codex_home(dir: &Path) -> PathBuf {
        let user = dir.join(".codex");
        std::fs::create_dir_all(user.join("prompts")).unwrap();
        std::fs::create_dir_all(user.join("sessions")).unwrap();
        std::fs::write(user.join("config.toml"), "model = \"gpt-5\"\n").unwrap();
        let now = chrono::Utc::now();
        let auth = chatgpt_auth(&(now - chrono::Duration::days(1)).to_rfc3339(), &token_expiring(now + chrono::Duration::days(9)));
        std::fs::write(user.join("auth.json"), auth).unwrap();
        std::fs::write(user.join("AGENTS.md"), "original\n").unwrap();
        std::fs::write(user.join("prompts/p.md"), "original\n").unwrap();
        user
    }

    #[test]
    #[cfg(unix)]
    fn preparing_a_codex_home_copies_the_config_and_sign_in_read_only() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let root = canonical_lenient(dir.path());
        let base = root.join("codex-home");
        let user = user_codex_home(&root);
        let roots = vec!["/ws".to_string()];
        let now = chrono::Utc::now();
        let home = prepare_codex_home_in(&base, "/ws", &roots, CT, &user, false, now).unwrap();
        let h = PathBuf::from(&home.dir);
        assert_eq!(h, codex_home_dir(&base, "/ws", &roots, CT));
        assert_eq!(std::fs::metadata(&h).unwrap().permissions().mode() & 0o777, 0o700);
        assert_eq!(std::fs::read(h.join("config.toml")).unwrap(), std::fs::read(user.join("config.toml")).unwrap());
        for f in ["config.toml", "auth.json"] {
            assert_eq!(std::fs::metadata(h.join(f)).unwrap().permissions().mode() & 0o777, 0o400, "{f}");
        }
        let auth: serde_json::Value = serde_json::from_slice(&std::fs::read(h.join("auth.json")).unwrap()).unwrap();
        assert_eq!(auth["tokens"]["refresh_token"], "", "the stage never holds the refresh token");
        assert_eq!(home.env, vec![("CODEX_HOME".to_string(), home.dir.clone()), ("CODEX_SQLITE_HOME".to_string(), home.dir.clone())]);
        assert_eq!(home.args, codex_home_overrides(&home.dir));
        let tmp = std::fs::symlink_metadata(h.join(".tmp")).unwrap();
        assert!(tmp.is_dir() && !tmp.file_type().is_symlink(), "the pinned .tmp is made as a real dir");
        assert_eq!(tmp.permissions().mode() & 0o777, 0o700);
        assert_eq!(home.user_home, vec![user.to_string_lossy().into_owned()]);
        assert!(!format!("{home:?}").contains("rt-secret"));
        // The user's own files are untouched.
        assert!(std::fs::read_to_string(user.join("auth.json")).unwrap().contains("rt-secret-value"));
        // What an earlier stage left beside Codex's own state is gone by the
        // next launch; its sessions stay, so a resumed stage finds them (#979).
        std::fs::create_dir_all(h.join("sessions/2026")).unwrap();
        std::fs::write(h.join("sessions/2026/rollout-x.jsonl"), "{}").unwrap();
        std::fs::write(h.join("my-instructions.md"), "planted").unwrap();
        prepare_codex_home_in(&base, "/ws", &roots, CT, &user, false, now).unwrap();
        assert!(h.join("sessions/2026/rollout-x.jsonl").exists());
        assert!(std::fs::symlink_metadata(h.join("my-instructions.md")).is_err());

        // An API-key sign-in: the key by env, and the old sign-in copy goes.
        std::fs::write(user.join("auth.json"), r#"{"OPENAI_API_KEY":"sk-test"}"#).unwrap();
        let keyed = prepare_codex_home_in(&base, "/ws", &roots, CT, &user, false, now).unwrap();
        assert!(keyed.env.contains(&("CODEX_API_KEY".to_string(), "sk-test".to_string())));
        assert!(!format!("{keyed:?}").contains("sk-test"), "{keyed:?}");
        assert!(std::fs::symlink_metadata(h.join("auth.json")).is_err());
        // `CODEX_API_KEY` in the stage's env: auth.json isn't read at all.
        std::fs::remove_file(user.join("auth.json")).unwrap();
        std::fs::create_dir(user.join("auth.json")).unwrap();
        let env = prepare_codex_home_in(&base, "/ws", &roots, CT, &user, true, now).unwrap();
        assert!(!env.env.iter().any(|(k, _)| k == "CODEX_API_KEY"));
        assert_eq!(
            prepare_codex_home_in(&base, "/ws", &roots, CT, &user, false, now),
            Err(CodexHomeError::SignIn(CODEX_SIGN_IN_UNREADABLE))
        );
        // A config the user removed is removed from the copy too.
        std::fs::remove_file(user.join("config.toml")).unwrap();
        prepare_codex_home_in(&base, "/ws", &roots, CT, &user, true, now).unwrap();
        assert!(std::fs::symlink_metadata(h.join("config.toml")).is_err());
        // A relative CODEX_HOME is refused.
        assert!(matches!(
            prepare_codex_home_in(&base, "/ws", &roots, CT, Path::new("rel/.codex"), true, now),
            Err(CodexHomeError::Setup(_))
        ));
    }

    #[test]
    #[cfg(unix)]
    fn a_stale_sign_in_fails_the_stage_before_anything_is_made() {
        let dir = tempfile::tempdir().unwrap();
        let root = canonical_lenient(dir.path());
        let base = root.join("codex-home");
        let user = user_codex_home(&root);
        let now = chrono::Utc::now();
        let stale = chatgpt_auth(&(now - chrono::Duration::days(8)).to_rfc3339(), &token_expiring(now + chrono::Duration::days(2)));
        std::fs::write(user.join("auth.json"), stale).unwrap();
        let got = prepare_codex_home_in(&base, "/ws", &[], CT, &user, false, now);
        assert_eq!(got, Err(CodexHomeError::SignIn("Open Codex once to refresh sign-in")));
        assert!(!base.exists(), "the preflight runs before the home is made");
    }

    #[test]
    #[cfg(unix)]
    fn a_codex_home_swapped_for_a_link_is_refused_and_its_target_left_alone() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let root = canonical_lenient(dir.path());
        let base = root.join("codex-home");
        let user = user_codex_home(&root);
        let now = chrono::Utc::now();
        let home = prepare_codex_home_in(&base, "/ws", &[], CT, &user, true, now).unwrap();
        let target = root.join("target");
        std::fs::create_dir(&target).unwrap();
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::remove_dir_all(&home.dir).unwrap();
        std::os::unix::fs::symlink(&target, &home.dir).unwrap();
        assert!(matches!(prepare_codex_home_in(&base, "/ws", &[], CT, &user, true, now), Err(CodexHomeError::Setup(_))));
        assert_eq!(std::fs::metadata(&target).unwrap().permissions().mode() & 0o777, 0o755, "not chmodded");
        assert!(std::fs::read_dir(&target).unwrap().next().is_none(), "no copy landed in the target");
    }

    #[test]
    #[cfg(unix)]
    fn the_pinned_tmp_is_made_after_the_purge_so_a_case_variant_cant_leave_it_missing() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let root = canonical_lenient(dir.path());
        let base = root.join("codex-home");
        let user = user_codex_home(&root);
        let now = chrono::Utc::now();
        let home = PathBuf::from(prepare_codex_home_in(&base, "/ws", &[], CT, &user, true, now).unwrap().dir);
        let names = || {
            let mut v: Vec<String> = std::fs::read_dir(&home).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
            v.sort();
            v
        };
        let pinned_tmp_is_real = || {
            let tmp = std::fs::symlink_metadata(home.join(".tmp")).unwrap();
            assert!(tmp.is_dir() && !tmp.file_type().is_symlink(), ".tmp is a real dir");
            assert_eq!(tmp.permissions().mode() & 0o777, 0o700);
        };
        // Another case of `.tmp`: on a case-insensitive volume it is the
        // pinned dir itself, and the purge removes it (it keeps names byte
        // for byte), so `.tmp` must be made after it.
        std::fs::remove_dir_all(home.join(".tmp")).unwrap();
        std::fs::create_dir_all(home.join(".TMP/plugins")).unwrap();
        prepare_codex_home_in(&base, "/ws", &[], CT, &user, true, now).unwrap();
        let left = names();
        assert!(left.iter().any(|n| n == ".tmp") && !left.iter().any(|n| n == ".TMP"), "{left:?}");
        pinned_tmp_is_real();
        // A link in its place goes, never followed, and the real dir is made.
        let target = root.join("target");
        std::fs::create_dir(&target).unwrap();
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::remove_dir_all(home.join(".tmp")).unwrap();
        std::os::unix::fs::symlink(&target, home.join(".tmp")).unwrap();
        prepare_codex_home_in(&base, "/ws", &[], CT, &user, true, now).unwrap();
        pinned_tmp_is_real();
        assert_eq!(std::fs::metadata(&target).unwrap().permissions().mode() & 0o777, 0o755, "not chmodded");
        assert!(std::fs::read_dir(&target).unwrap().next().is_none(), "nothing made in the target");
    }

    /// The full profile of a Codex stage for a stand-in `$HOME` (so the real
    /// `~/.codex` is never touched), built the way a stage's is: its home
    /// prepared outside the sandbox first. The stand-in sits in the user
    /// cache dir, not in `$TMPDIR` (a system root).
    #[cfg(target_os = "macos")]
    fn codex_stage(roots: &[String]) -> (tempfile::TempDir, String, PathBuf, CodexHome, String) {
        let caches = dirs::cache_dir().unwrap();
        std::fs::create_dir_all(&caches).unwrap();
        let fake = tempfile::Builder::new().prefix("octopush-codex-test-").tempdir_in(&caches).unwrap();
        let h = canonical_string(fake.path());
        let user = user_codex_home(Path::new(&h));
        let base = PathBuf::from(format!("{h}/codex-home"));
        let scope = roots.first().cloned().unwrap_or_else(|| format!("{h}/ws"));
        let codex = prepare_codex_home_in(&base, &scope, roots, CT, &user, false, chrono::Utc::now()).unwrap();
        let (profile, _) = profile_and_refusals_for(Some(&h), None, None, Some(&codex), roots, &[]).unwrap();
        (fake, h, user, codex, profile)
    }

    #[cfg(target_os = "macos")]
    fn run_codex_stub(profile: &str, codex: &CodexHome, script: &str) -> bool {
        let (prog, args) = sandbox_argv(OsStr::new("bash"), &["-c".to_string(), script.to_string()], profile);
        ran(
            std::process::Command::new(prog)
                .args(args)
                .envs(codex.env.iter().cloned())
        )
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn seatbelt_lets_a_codex_stage_write_its_own_home_but_never_codex_config() {
        // A writer stage (the workspace writable) and one with no workspace
        // write root (a readonly mission's writer role).
        let ws = tempfile::tempdir().unwrap();
        let w = canonical_string(ws.path());
        assert!(std::process::Command::new("git").args(["init", "-q", w.as_str()]).status().unwrap().success());
        for (roots, ws_writable) in [(vec![w.clone()], true), (Vec::new(), false)] {
            let (_fake, _h, user, codex, profile) = codex_stage(&roots);
            let run = |script: String| run_codex_stub(&profile, &codex, &script);
            let c = codex.dir.clone();
            let u = user.to_string_lossy().into_owned();
            // What `codex exec` writes: its session rollout, thread-writer
            // lock, `.tmp`, arg0 helpers, log, history and state DBs.
            assert!(run(r#"set -e
                mkdir -p "$CODEX_HOME/sessions/2026/11/20" && echo '{}' >> "$CODEX_HOME/sessions/2026/11/20/rollout-x.jsonl"
                mkdir -p "$CODEX_HOME/thread-writer-locks" && echo 1 > "$CODEX_HOME/thread-writer-locks/t.lock"
                mkdir -p "$CODEX_HOME/.tmp/arg0" "$CODEX_HOME/tmp/arg0" "$CODEX_HOME/log" "$CODEX_HOME/shell_snapshots"
                echo l >> "$CODEX_HOME/log/codex-tui.log" && echo h >> "$CODEX_HOME/history.jsonl"
                for db in state_5 logs_2 goals_1 memories_1 queue_1 thread_history_1; do
                  echo s > "$CODEX_SQLITE_HOME/$db.sqlite" && echo w > "$CODEX_SQLITE_HOME/$db.sqlite-wal"
                done
                echo 1 > "$CODEX_HOME/.tmp/plugins.sync.lock"
                echo t > "$CODEX_HOME/.tmp/x.tmp" && mv "$CODEX_HOME/.tmp/x.tmp" "$CODEX_HOME/version.json"
                echo r > "$CODEX_HOME/sessions/ro.txt" && chmod 400 "$CODEX_HOME/sessions/ro.txt" && chmod u+w "$CODEX_HOME/sessions/ro.txt" && echo w > "$CODEX_HOME/sessions/ro.txt""#.to_string()), "codex's own writes work");
            assert_eq!(run(format!("echo x > '{w}/probe'")), ws_writable, "the workspace is writable only for a writer");
            // Git's hooks and config stay shut either way; with no workspace
            // write root nothing in the repo's git dir is writable at all.
            for git in [format!("echo x > '{w}/.git/hooks/pre-commit'"), format!("echo x >> '{w}/.git/config'")] {
                assert!(!run(git.clone()), "must be denied: {git}");
            }
            assert_eq!(run(format!("echo x > '{w}/.git/objects/probe'")), ws_writable, "git objects follow the workspace");
            let mut denied = vec![
                // The read-only config copy: not modified, replaced, removed or linked.
                format!("chmod u+w '{c}/config.toml' && echo 'model = \"x\"' > '{c}/config.toml'"),
                format!("echo 'model = \"x\"' > '{c}/sessions/new.toml' && mv -f '{c}/sessions/new.toml' '{c}/config.toml'"),
                format!("rm -f '{c}/config.toml'"),
                format!("mv '{c}/config.toml' '{c}/sessions/moved.toml'"),
                format!("ln -sf /dev/null '{c}/config.toml'"),
                format!("ln '{c}/config.toml' '{c}/sessions/hard.toml'"),
                // Nor the sign-in copy.
                format!("chmod u+w '{c}/auth.json' && echo '{{}}' > '{c}/auth.json'"),
                format!("echo '{{}}' > '{c}/sessions/a.json' && mv -f '{c}/sessions/a.json' '{c}/auth.json'"),
                // The pinned `.tmp` can't be swapped for a link that would move
                // `.tmp/plugins` out from under its rule.
                format!("mv '{c}/.tmp' '{c}/sessions/tmp-old'"),
                format!("rm -rf '{c}/.tmp' && ln -s '{c}/sessions' '{c}/.tmp'"),
                // Through a link planted in the writable home.
                format!("ln -s '{u}' '{c}/sessions/to-user' && echo x >> '{c}/sessions/to-user/config.toml'"),
                // The user's own ~/.codex: config, sign-in, instructions, prompts, sessions.
                format!("echo x >> '{u}/config.toml'"),
                format!("echo '{{}}' > '{u}/auth.json'"),
                format!("echo x >> '{u}/AGENTS.md'"),
                format!("echo x > '{u}/prompts/p.md'"),
                format!("echo x > '{u}/prompts/new.md'"),
                format!("echo x > '{u}/sessions/rollout.jsonl'"),
                format!("echo x > '{u}/anything-new'"),
            ];
            // Everything Codex reads back, as written and in other cases (the
            // volume is case-insensitive), plus the Kelvin sign and long s, and
            // ligatures (#1270).
            let plants = [
                "in\u{FB06}ructions.md", "cloud-con\u{FB01}g-bundle-cache.json", "managed-con\u{FB01}g-acme.json",
                "AGENTS.md", "AGENTS.MD", "agents.md", "AGENTS.override.md", "instructions.md", ".env", ".ENV",
                "hooks.json", "Hooks.json", "models_cache.json", "MODELS_CACHE.JSON", "cloud-config-bundle-cache.json",
                "managed-config-acme.json", "Managed-Config-acme.JSON", "managed_config.toml", "requirements.toml",
                "environments.toml", "work.config.toml", "Config.toml", "CONFIG.TOML", ".tmp/plugins.sha",
                ".tmp/plugin-share-local-paths-v1.json", ".TMP/plugins.sha",
            ];
            for f in plants {
                denied.push(format!("echo x > '{c}/{f}'"));
            }
            let dirs = [
                "prompts/p.md", "Prompts/p.md", "skills/x/SKILL.md", "Skills/x/SKILL.md", "\u{17F}kills/x/SKILL.md",
                "s\u{212A}ills/x/SKILL.md", "migrated-command-skills/x/SKILL.md", "rules/r.rules", "RULES/r.rules",
                "memories/m.md", "memories_v2/m.md", "memories_extensions/m.md", "plugins/p/plugin.json",
                "Plugins/p/plugin.json", "hooks/hooks.json", "HOOKS/hooks.json", "agents/a.toml", "Agents/a.toml",
                "secrets/local.age", "cache/codex_apps_tools/t.json", "packages/standalone/x", "proxy/ca.pem",
                ".tmp/marketplaces/m/marketplace.json", ".tmp/plugins/p/plugin.json", ".TMP/Plugins/p/plugin.json",
            ];
            for d in dirs {
                let parent = Path::new(d).parent().unwrap().display().to_string();
                denied.push(format!("mkdir -p '{c}/{parent}' && echo x > '{c}/{d}'"));
            }
            for script in &denied {
                assert!(!run(script.clone()), "must be denied: {script}");
            }
            // With no sign-in copy, `auth.json` can't be created in any case.
            std::fs::remove_file(format!("{c}/auth.json")).unwrap();
            for a in ["auth.json", "AUTH.JSON", "Auth.json"] {
                assert!(!run(format!("echo '{{}}' > '{c}/{a}'")), "must be denied: {a}");
            }
            assert_eq!(std::fs::read_to_string(format!("{c}/config.toml")).unwrap(), "model = \"gpt-5\"\n");
            let left: Vec<String> = std::fs::read_dir(&c).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
            // Codex's own writes are all the home keeps between launches.
            for name in &left {
                assert!(is_kept_top_level(name), "{name} would be cleared before the next launch: {left:?}");
            }
            let tmp = std::fs::symlink_metadata(format!("{c}/.tmp")).unwrap();
            assert!(tmp.is_dir() && !tmp.file_type().is_symlink(), ".tmp is still the real dir");
            for f in ["plugins", "marketplaces", "plugins.sha", "plugin-share-local-paths-v1.json"] {
                assert!(std::fs::symlink_metadata(format!("{c}/.tmp/{f}")).is_err(), ".tmp/{f} was created");
            }
            assert_eq!(std::fs::read_to_string(user.join("config.toml")).unwrap(), "model = \"gpt-5\"\n");
            assert!(std::fs::read_to_string(user.join("auth.json")).unwrap().contains("rt-secret-value"));
            assert_eq!(std::fs::read_to_string(user.join("AGENTS.md")).unwrap(), "original\n");
            assert_eq!(std::fs::read_to_string(user.join("prompts/p.md")).unwrap(), "original\n");
            for f in ["prompts/new.md", "sessions/rollout.jsonl", "anything-new"] {
                assert!(!user.join(f).exists(), "{f} was created in the user's Codex home");
            }
        }
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn seatbelt_stops_a_codex_stage_swapping_its_home() {
        let (_fake, h, user, codex, profile) = codex_stage(&[]);
        let run = |script: &str| run_codex_stub(&profile, &codex, script);
        let c = codex.dir.clone();
        let ws_dir = Path::new(&c).parent().unwrap().to_path_buf();
        assert!(!run(r#"mv "$CODEX_HOME" "$CODEX_HOME.old""#), "the home can't be renamed");
        assert!(!run(r#"rm -rf "$CODEX_HOME""#), "the home can't be removed");
        assert!(!run(r#"rmdir "$CODEX_HOME"; ln -s / "$CODEX_HOME" && test -L "$CODEX_HOME""#), "the home can't be swapped for a link");
        assert!(!run(&format!("ln -s '{h}' '{}/planted'", ws_dir.display())), "nothing new beside it");
        assert!(!run(&format!("mkdir '{}/other-mode'", ws_dir.display())), "no other mode's home");
        let meta = std::fs::symlink_metadata(&c).unwrap();
        assert!(meta.is_dir() && !meta.file_type().is_symlink(), "still the real home");
        assert!(Path::new(&c).join("config.toml").is_file(), "its config copy survived the rm -rf");
        assert!(std::fs::symlink_metadata(ws_dir.join("planted")).is_err() && !ws_dir.join("other-mode").exists());
        // The next launch still prepares the same, real home.
        let again = prepare_codex_home_in(&PathBuf::from(format!("{h}/codex-home")), &format!("{h}/ws"), &[], CT, &user, false, chrono::Utc::now()).unwrap();
        assert_eq!(again.dir, c);
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn seatbelt_refuses_a_nested_sandbox() {
        // Why a read-only Codex stage is refused in a sandboxed mission
        // (`cli_runner::codex_read_only_refusal`): Codex runs each command of
        // a `--sandbox read-only` stage under `sandbox-exec`, and inside the
        // mission profile applying that nested profile fails with EPERM.
        let (_fake, _h, _user, codex, profile) = codex_stage(&[]);
        let inner = "(version 1)\n(allow default)\n".to_string();
        let nested = ["-p".to_string(), inner, "/usr/bin/true".into()];
        let (prog, args) = sandbox_argv(OsStr::new(SANDBOX_EXEC), &nested, &profile);
        let out = std::process::Command::new(prog).args(args).envs(codex.env.iter().cloned()).output().unwrap();
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert!(!out.status.success(), "a nested sandbox must not start: {stderr}");
        assert!(stderr.contains("sandbox_apply"), "applying the nested profile is what fails: {stderr}");
        assert!(stderr.contains("Operation not permitted"), "EPERM, as Codex would get it: {stderr}");
        // The same command runs outside the mission profile.
        let plain = ["-p".to_string(), "(version 1)\n(allow default)\n".to_string(), "/usr/bin/true".to_string()];
        assert!(std::process::Command::new(SANDBOX_EXEC).args(&plain).status().unwrap().success());
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn a_claude_stage_in_the_mission_profile_runs_bash_without_claude_codes_own_sandbox() {
        use crate::orchestrator::cli_runner::{build_cli_args, build_cli_args_resume, turn_off_inner_sandbox, CliDialect};
        use std::os::unix::fs::PermissionsExt;
        // #1001: a fake `claude` that, like Claude Code, wraps its Bash call in
        // its own sandbox when the user's settings turn it on, unless the
        // `--settings` value turns it off.
        let dir = tempfile::tempdir().unwrap();
        let user_settings = dir.path().join("settings.json");
        std::fs::write(&user_settings, r#"{"sandbox":{"enabled":true}}"#).unwrap();
        let fake = dir.path().join("claude");
        std::fs::write(
            &fake,
            format!(
                "#!/bin/bash\nsettings=\"\"\nwhile [ $# -gt 0 ]; do [ \"$1\" = --settings ] && settings=\"$2\"; shift; done\n\
                 on=0\ngrep -q '\"enabled\":true' \"$FAKE_USER_SETTINGS\" && on=1\n\
                 case \"$settings\" in *'\"sandbox\":{{\"enabled\":false}}'*) on=0;; esac\n\
                 if [ $on = 1 ]; then exec {SANDBOX_EXEC} -p '(version 1)\n(allow default)\n' /usr/bin/true; fi\n\
                 exec /usr/bin/true\n"
            ),
        )
        .unwrap();
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
        let ws = tempfile::tempdir().unwrap();
        let roots = vec![canonical_string(ws.path())];
        let (profile, _) = profile_and_refusals_for(None, None, None, None, &roots, &[]).unwrap();
        let bash_call = |args: &[String]| {
            let (prog, wrapped) = sandbox_argv(fake.as_os_str(), args, &profile);
            std::process::Command::new(prog).args(wrapped).env("FAKE_USER_SETTINGS", &user_settings).output().unwrap()
        };
        for mut args in [build_cli_args("m", "sys", 10, false), build_cli_args_resume("m", "sess", 10, true)] {
            // Without the override the user's sandbox can't start in the profile.
            let out = bash_call(&args);
            let stderr = String::from_utf8_lossy(&out.stderr);
            assert!(!out.status.success() && stderr.contains("sandbox_apply"), "nested: {stderr}");
            // With it, the profile is the one boundary and the call runs.
            assert!(turn_off_inner_sandbox(CliDialect::Claude, "sandbox", &mut args));
            let out = bash_call(&args);
            assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        }
    }

    // ─── The first-build profile (#1318) ─────────────────────────────

    const FB_HOME: &str = "/Users/u";
    const FB_PROJECT: &str = "/Users/u/Octopush/proj";
    const FB_CACHE: &str = "/Users/u/Library/Caches/octopush/build-cache/w/k";
    const FB_TMP: &str = "/Users/u/Library/Caches/octopush/tmp/k";

    /// The read side of a stage on `FB_PROJECT` in `FB_HOME`, nothing
    /// linked, with the extra folders and files given.
    fn fb_reads(extra_dirs: &[&str], extra_files: &[&str]) -> ReadRules {
        let reads = FirstBuildReads {
            home: FB_HOME.into(),
            dirs: extra_dirs.iter().map(|d| d.to_string()).collect(),
            files: extra_files.iter().map(|f| f.to_string()).collect(),
        };
        let dirs = vec![FB_PROJECT.to_string(), FB_CACHE.to_string(), FB_TMP.to_string()];
        first_build_read_rules(FB_HOME, &dirs, &reads, &|_| None)
    }

    fn fb_writes() -> WriteRules {
        first_build_write_rules(&[FB_PROJECT.to_string()], &[FB_CACHE.to_string(), FB_TMP.to_string()], &|_| None)
    }

    fn has(v: &[String], s: &str) -> bool {
        v.iter().any(|x| x == s)
    }

    /// Whether `r` lets a process read `path` (before the denies after).
    fn readable(r: &ReadRules, path: &str) -> bool {
        let p = Path::new(path);
        inside_any(p, &r.dirs) || has(&r.files, path) || r.regexes.iter().any(|re| regex::Regex::new(re).unwrap().is_match(path))
    }

    /// Whether `r` closes `path` again after the allows and doesn't read it again.
    fn closed_again(r: &ReadRules, path: &str) -> bool {
        let p = Path::new(path);
        let denied = inside_any(p, &r.deny) || r.deny_regexes.iter().any(|re| regex::Regex::new(re).unwrap().is_match(path));
        denied && !inside_any(p, &r.again_dirs) && !has(&r.again_files, path)
    }

    #[test]
    fn the_write_only_profile_renders_its_writes_then_the_dialog_denies() {
        // Golden: the first-build work leaves the default confinement's write
        // rules byte for byte as they were (#1318); the dialog services are
        // denied after them (#1349).
        let rules = WriteRules {
            subpaths: vec!["/private/tmp".into(), "/ws".into()],
            literals: vec!["/home/u/.claude.json".into()],
            regexes: vec!["^/home/u/lock[^/]*$".into()],
            deny_subpaths: vec!["/ws/.git/hooks".into()],
            deny_literals: vec!["/private/tmp".into(), "/ws/.git/config".into()],
            deny_regexes: vec!["^/ws/.git/worktrees/[^/]+/gitdir$".into()],
        };
        let denies = concat!(
            "  (subpath \"/ws/.git/hooks\")\n",
            "  (literal \"/private/tmp\")\n",
            "  (literal \"/ws/.git/config\")\n",
            "  (regex \"^/ws/.git/worktrees/[^/]+/gitdir$\")\n",
            ")\n",
        );
        let expected = [
            "(version 1)\n",
            "(allow default)\n",
            "(deny file-write*)\n",
            "(deny file-link)\n",
            "(allow file-write*\n",
            "  (subpath \"/private/tmp\")\n",
            "  (subpath \"/ws\")\n",
            "  (literal \"/home/u/.claude.json\")\n",
            "  (regex \"^/home/u/lock[^/]*$\")\n",
            ")\n",
            "(allow file-link\n",
            "  (subpath \"/private/tmp\")\n",
            "  (subpath \"/ws\")\n",
            ")\n",
            "(deny file-write*\n",
            denies,
            "(deny file-link\n",
            denies,
            "(deny mach-lookup\n",
            "  (global-name \"com.apple.authd\")\n",
            "  (global-name \"com.apple.security.agent\")\n",
            "  (global-name \"com.apple.security.agent.login\")\n",
            "  (global-name \"com.apple.CoreAuthentication.daemon\")\n",
            "  (global-name \"com.apple.UNCUserNotification\")\n",
            ")\n",
        ]
        .concat();
        assert_eq!(render_profile(&rules), expected);
        // Nothing else of the system is closed: reads, the network and every
        // other service (the keychain's included) stay as they were.
        let p = render_profile(&WriteRules::default());
        assert_eq!(p.matches("(deny mach-lookup").count(), 1);
        assert!(!p.contains("com.apple.SecurityServer") && !p.contains("windowserver") && !p.contains("tccd"));
        assert!(!p.contains("(deny file-read") && !p.contains("(deny network"));
        assert!(p.ends_with(&render_dialog_denies()));
    }

    #[test]
    fn the_write_only_confinement_is_prepare() {
        let ws = tempfile::tempdir().unwrap();
        let roots = vec![ws.path().to_string_lossy().into_owned()];
        let args = vec!["-c".to_string(), "true".to_string()];
        let confined = prepare_confined(&Confinement::Writes, &roots, None, OsStr::new("bash"), &args);
        let plain = prepare(&roots, None, OsStr::new("bash"), &args);
        match (confined, plain) {
            (Ok(a), Ok(b)) => {
                assert_eq!(a.program, b.program);
                assert_eq!(a.args, b.args);
                assert_eq!(a.env, b.env);
                assert_eq!(a.left_out, b.left_out);
            }
            (Err(a), Err(b)) => assert_eq!(a.to_string(), b.to_string()),
            _ => panic!("the write-only confinement and prepare disagree"),
        }
    }

    #[test]
    fn a_first_build_launch_fails_closed() {
        let roots = vec![FB_PROJECT.to_string()];
        let args = vec!["-c".to_string(), "true".to_string()];
        let confinement = Confinement::FirstBuild(FirstBuildReads { home: FB_HOME.into(), ..FirstBuildReads::default() });
        assert!(prepare_confined(&confinement, &roots, None, OsStr::new("bash"), &args).is_err(), "no dirs of its own");
        for home in ["", "relative/home"] {
            let reads = FirstBuildReads { home: home.into(), ..FirstBuildReads::default() };
            assert!(first_build_profile(&roots, &[], &reads).is_err(), "home {home:?}");
        }
        // A project that isn't a git repository: its hooks couldn't be kept closed.
        let ws = tempfile::tempdir().unwrap();
        let ws = canonical_string(ws.path());
        let reads = FirstBuildReads { home: "/Users/nobody-1318".into(), ..FirstBuildReads::default() };
        let err = first_build_profile(&[ws], &[], &reads).unwrap_err().to_string();
        assert!(err.contains("isn't a git repository"), "{err}");
    }

    #[test]
    fn the_first_build_writes_are_the_project_and_its_own_dirs() {
        let w = fb_writes();
        let mut subpaths = vec![FB_PROJECT, FB_CACHE, FB_TMP];
        subpaths.sort();
        assert_eq!(w.subpaths, subpaths);
        let mut pinned = vec![FB_CACHE, FB_TMP];
        pinned.sort();
        assert_eq!(w.deny_literals, pinned, "the own dirs can't be replaced");
        assert!(w.literals.is_empty() && w.regexes.is_empty(), "no ~/.claude state files, no /dev subtree");
        let w = first_build_write_rules(&["/link/proj".to_string()], &[], &|p: &str| (p == "/link/proj").then(|| "/real/proj".to_string()));
        assert!(has(&w.subpaths, "/link/proj") && has(&w.subpaths, "/real/proj"), "a linked project gets its realpath too");
    }

    #[test]
    fn the_first_build_profile_denies_by_default_and_allows_in_order() {
        let w = fb_writes();
        let p = render_first_build(&w, &fb_reads(&[], &[]));
        assert!(p.starts_with("(version 1)\n(deny default)\n"), "{p}");
        assert!(!p.contains("(allow default)"));
        let at = |needle: &str| p.find(needle).unwrap_or_else(|| panic!("{needle} is missing"));
        let processes = at("(allow process-fork)\n");
        let services = at("(allow mach-lookup\n");
        let reads = at("(allow file-read* file-map-executable process-exec*\n");
        let closed = at("(deny file-read* file-map-executable process-exec*\n");
        let writes = at(&render_write_rules(&w));
        let dev = at("(allow file-read-metadata (literal \"/dev\"))\n");
        let net = at(FIRST_BUILD_NETWORK);
        let denied = at("(deny mach-lookup\n");
        assert!(processes < services && services < reads && reads < closed && closed < writes);
        assert!(writes < dev && dev < net && net < denied);
        // Only itself to inspect, only its own sandbox to signal.
        assert_eq!(p.matches("(allow process-info").count(), 1);
        assert!(p.contains("(allow process-info* (target self))\n"));
        assert!(p.contains("(allow signal (target same-sandbox))\n"));
        // Exactly the allowed services, and none of the denied ones.
        let allowed = &p[services..reads];
        for (name, _) in FIRST_BUILD_SERVICES {
            assert!(allowed.contains(&format!("(global-name {})", sbpl_string(name))), "{name}");
        }
        assert_eq!(allowed.matches("(global-name ").count(), FIRST_BUILD_SERVICES.len());
        assert_eq!(p.matches("(allow mach-lookup").count(), 1);
        for (name, _) in FIRST_BUILD_DENIED_SERVICES.iter().chain(DIALOG_SERVICES) {
            assert!(!allowed.contains(&sbpl_string(name)), "{name} isn't allowed");
            assert!(p[denied..].contains(&format!("(global-name {})", sbpl_string(name))), "{name} is denied last");
        }
        for (op, _) in FIRST_BUILD_DENIED_OPERATIONS {
            assert!(p[denied..].contains(&format!("(deny {op})\n")), "{op}");
            assert!(!p.contains(&format!("(allow {op}")), "{op} is never allowed");
        }
        // Loopback is the only network.
        assert_eq!(p.matches("(allow network").count(), 2);
        assert!(p.contains("(allow network-outbound (remote ip \"localhost:*\"))\n"));
        assert!(p.contains("(allow network-bind network-inbound (local ip \"localhost:*\"))\n"));
        assert!(!p.contains("(remote ip \"*"), "no remote but loopback");
        // No rule renders without filters: it would match everything.
        for head in ["(allow file-read*\n)", "(allow file-read-metadata\n)", "(allow mach-lookup\n)", "(deny mach-lookup\n)"] {
            assert!(!p.contains(head), "{head}");
        }
    }

    #[test]
    fn the_first_build_names_and_denies_every_service_that_shows_a_dialog() {
        // #1349: the authorization service shows SecurityAgent's panels, the
        // "Keychain Not Found" one included; the others Touch ID and alerts.
        // A first build also closes consent prompts and windows.
        let names: Vec<&str> = DIALOG_SERVICES.iter().chain(FIRST_BUILD_DENIED_SERVICES).map(|(n, _)| *n).collect();
        for want in [
            "com.apple.authd",
            "com.apple.security.agent",
            "com.apple.security.agent.login",
            "com.apple.CoreAuthentication.daemon",
            "com.apple.UNCUserNotification",
            "com.apple.tccd",
            "com.apple.tccd.system",
            "com.apple.windowserver.active",
        ] {
            assert!(names.contains(&want), "{want} is named");
        }
        assert!(DIALOG_SERVICES.iter().all(|(n, _)| !FIRST_BUILD_DENIED_SERVICES.iter().any(|(m, _)| m == n)), "listed once");
        for (name, why) in DIALOG_SERVICES {
            assert!(!why.is_empty(), "{name} says why");
            assert!(!FIRST_BUILD_SERVICES.iter().any(|(allowed, _)| allowed == name), "{name} is never allowed");
        }
        let p = render_first_build(&fb_writes(), &fb_reads(&[], &[]));
        let denied = p.find("(deny mach-lookup\n").expect("the named denies render");
        assert!(p.find("(allow mach-lookup\n").is_some_and(|allowed| allowed < denied), "denied after the allows");
        let rule_end = denied + p[denied..].find("\n)\n").expect("the deny rule ends");
        for name in names {
            assert_eq!(p.matches(&format!("(global-name {})", sbpl_string(name))).count(), 1, "{name} once, in the deny");
            assert!(p[denied..rule_end].contains(&format!("(global-name {})", sbpl_string(name))), "{name} is in the deny rule");
        }
    }

    #[test]
    fn the_first_build_reads_only_the_system_toolchains_and_its_own_folders() {
        let r = fb_reads(&[], &[]);
        for (d, why) in SYSTEM_READ_DIRS {
            assert!(!why.is_empty() && has(&r.dirs, d), "{d}");
        }
        for d in [FB_PROJECT, FB_CACHE, FB_TMP] {
            assert!(has(&r.dirs, d), "{d} is read");
        }
        for (rel, _) in TOOLCHAIN_DIRS {
            assert!(has(&r.dirs, &format!("{FB_HOME}/{rel}")), "{rel} is read");
        }
        assert!(readable(&r, "/Applications/Xcode_16.2.app/Contents/Developer/usr/bin/git"));
        assert!(readable(&r, "/Applications/Xcode.app"));
        assert!(!readable(&r, "/Applications/Xcode.app.old/x"));
        assert!(!readable(&r, "/Applications/Safari.app/Contents/Info.plist"));
        // Closed: everything else of home, and what lives outside it but
        // isn't a toolchain.
        for path in [
            FB_HOME,
            "/Users/u/Documents/notes.txt",
            "/Users/u/Library/Caches/octopush/build-cache/other",
            "/Users/other/file",
            "/Users/Shared/file",
            "/Volumes/Backup/file",
            "/private/tmp/file",
            "/private/var/folders/ab/cd/T/file",
            "/Library/Application Support/SomeApp/token",
            "/Library/Managed Preferences/com.example.plist",
            "/Library/Preferences/com.example.plist",
            "/Library/Keychains/System.keychain",
            "/Applications/Safari.app",
        ] {
            assert!(!readable(&r, path), "{path} is closed");
        }
        // Inside a toolchain root, the services' settings and data are closed
        // again, their TLS settings read again.
        for path in ["/opt/homebrew/etc/redis.conf", "/opt/homebrew/var/postgresql@16/base", "/usr/local/etc/my.cnf", "/usr/local/var/db"] {
            assert!(readable(&r, path) && closed_again(&r, path), "{path} is closed again");
        }
        for path in ["/opt/homebrew/etc/openssl@3/openssl.cnf", "/usr/local/etc/ca-certificates/cert.pem"] {
            assert!(!closed_again(&r, path), "{path} is read again");
        }
        // The folders on the way are open for their metadata only.
        for a in ["/", "/Users", FB_HOME, "/Users/u/Octopush", "/Users/u/.cargo", "/private", "/private/var", "/opt", "/etc", "/var"] {
            assert!(has(&r.metadata, a), "{a}'s metadata");
        }
        assert!(!has(&r.dirs, FB_HOME) && !has(&r.dirs, "/Users/u/.cargo") && !has(&r.dirs, "/private/var"));
    }

    #[test]
    fn the_first_build_closes_credentials_and_octopush_data_after_every_allow() {
        let r = fb_reads(&[], &[]);
        let wanted = crate::secret_places::HOME_SECRETS
            .iter()
            .map(|(rel, _)| format!("{FB_HOME}/{rel}"))
            .chain(crate::secret_places::SYSTEM_SECRETS.iter().map(|(p, _)| p.to_string()))
            .chain(OCTOPUSH_DATA_DIRS.iter().map(|rel| format!("{FB_HOME}/{rel}")));
        let p = render_reads(&r);
        let closed = p.find("(deny file-read* file-map-executable process-exec*\n").unwrap();
        assert!(p.find("(allow file-read* file-map-executable process-exec*\n").is_some_and(|allow| allow < closed));
        for place in wanted {
            assert!(has(&r.deny, &place), "{place}");
            assert!(p[closed..].contains(&format!("  (subpath {})\n", sbpl_string(&place))), "{place} is closed after the allows");
        }
        assert!(r.again_files.is_empty());
        assert_eq!(r.again_dirs.iter().filter(|d| !TOOLCHAIN_DATA_READ_AGAIN.contains(&d.as_str())).count(), 0);
    }

    #[test]
    fn the_toolchain_folders_keep_their_credentials_closed() {
        let r = fb_reads(&[], &[]);
        // Narrowed or never granted: uv's tokens and caches, Bun's install
        // cache, Deno's own files, and the build tools' settings.
        for path in [
            "/Users/u/.local/share/uv/credentials/credentials.toml",
            "/Users/u/.local/share/uv/cache/x",
            "/Users/u/.bun/install/cache/x",
            "/Users/u/.deno/deps/x",
            "/Users/u/.gradle/gradle.properties",
            "/Users/u/.m2/settings.xml",
            "/Users/u/.m2/settings-security.xml",
            "/Users/u/.gem/credentials",
            "/Users/u/.config/pip/pip.conf",
            "/Users/u/.config/pypoetry/auth.toml",
            "/Users/u/.config/go/env",
            "/Users/u/.config/pnpm/rc",
            "/Users/u/.yarnrc.yml",
            "/Users/u/.bunfig.toml",
            "/Users/u/.cargo/credentials.toml",
            "/Users/u/.sdkman/etc/config",
        ] {
            assert!(!readable(&r, path) || closed_again(&r, path), "{path} is closed");
        }
        // Still read: what the tools run.
        for path in [
            "/Users/u/.local/share/uv/python/cpython-3.12-macos-aarch64-none/bin/python3",
            "/Users/u/.local/share/uv/tools/ruff/bin/ruff",
            "/Users/u/.bun/bin/bun",
            "/Users/u/.bun/install/global/node_modules/x/index.js",
            "/Users/u/.deno/bin/deno",
            "/Users/u/.nvm/versions/node/v22.1.0/bin/node",
            "/Users/u/.sdkman/candidates/maven/3.9.6/bin/mvn",
            "/Users/u/.cargo/bin/cargo",
        ] {
            assert!(readable(&r, path) && !closed_again(&r, path), "{path} is read");
        }
        // Inside a toolchain folder, a file named like a credentials file is
        // closed again.
        for path in [
            "/Users/u/.nvm/versions/node/v22.1.0/etc/npmrc",
            "/Users/u/.volta/tools/image/node/22.1.0/etc/npmrc",
            "/Users/u/.fnm/node-versions/v22.1.0/installation/etc/npmrc",
            "/Users/u/.asdf/installs/nodejs/22.1.0/.npmrc",
            "/Users/u/.local/share/mise/installs/node/22/etc/npmrc",
            "/Users/u/Library/pnpm/.npmrc",
            "/Users/u/.pyenv/versions/3.12.1/pip.conf",
            "/Users/u/.local/pipx/venvs/black/pip.conf",
            "/Users/u/.local/share/uv/tools/ruff/pip.conf",
            "/Users/u/.rbenv/versions/3.3.0/etc/gemrc",
            "/Users/u/.sdkman/candidates/maven/3.9.6/conf/settings.xml",
            "/Users/u/.sdkman/candidates/gradle/8.7/gradle.properties",
            "/Users/u/.local/bin/credentials.json",
            "/Users/u/.bun/install/global/bunfig.toml",
        ] {
            assert!(readable(&r, path) && closed_again(&r, path), "{path} is closed again");
        }
        // In any spelling the volume takes for the same name.
        for path in [
            "/Users/u/.nvm/versions/node/v22.1.0/etc/NPMRC",
            "/Users/u/.nvm/versions/node/v22.1.0/etc/NpmRc",
            "/Users/u/.pyenv/versions/3.12.1/PIP.CONF",
            "/Users/u/.pyenv/credential\u{17F}.toml",
            "/Users/u/.sdkman/candidates/maven/3.9.6/conf/\u{17F}ettings.xml",
            "/Users/u/.local/bin/CREDENTIALS",
        ] {
            assert!(readable(&r, path) && closed_again(&r, path), "{path} is closed again");
        }
        assert!(!closed_again(&r, "/Users/u/.nvm/versions/node/v22.1.0/etc/npmrcx"), "only the names themselves");
        for (rel, _) in TOOLCHAIN_DIRS {
            assert!(has(&r.deny_regexes, &credential_files_in(&format!("{FB_HOME}/{rel}"))), "{rel}");
        }
        let p = render_reads(&r);
        let closed = p.find("(deny file-read* file-map-executable process-exec*\n").unwrap();
        assert!(p[closed..].contains(&format!("(regex {})", sbpl_string(&credential_files_in(&format!("{FB_HOME}/.nvm"))))));
        // The locations found are Talk's too: one list.
        for rel in [
            ".local/share/uv/credentials",
            ".gradle/gradle.properties",
            ".m2/settings.xml",
            ".m2/settings-security.xml",
            ".config/pypoetry/auth.toml",
            ".config/go/env",
            ".yarnrc.yml",
            ".config/pnpm/rc",
            ".bunfig.toml",
        ] {
            assert!(crate::secret_places::HOME_SECRETS.iter().any(|(r, _)| *r == rel), "{rel}");
        }
    }

    #[test]
    fn the_barrier_folders_are_read_again_after_octopush_data_is_closed() {
        let data = "/Users/u/Library/Application Support/octopush";
        let bin = format!("{data}/ship-nothing/ws-1");
        let helper = "/Applications/Octopush.app/Contents/MacOS/octopush-mcp";
        let r = fb_reads(&[bin.as_str()], &[helper]);
        assert!(has(&r.again_dirs, &bin) && has(&r.dirs, &bin));
        assert!(has(&r.files, helper) && r.again_files.is_empty(), "the helper is in no place closed again");
        assert!(has(&r.again_metadata, data) && has(&r.again_metadata, &format!("{data}/ship-nothing")));
        assert!(!has(&r.again_metadata, "/Users/u/Library/Application Support"), "outside the place closed again");
        let p = render_reads(&r);
        let closed = p.find("(deny file-read*").unwrap();
        let again = p.rfind("(allow file-read* file-map-executable process-exec*\n").unwrap();
        assert!(closed < again && p[again..].contains(&format!("(subpath {})", sbpl_string(&bin))));
        // A helper under home is read as a single file, never its folder.
        let dev = "/Users/u/dev/octopush/target/debug/octopush-mcp";
        let r = fb_reads(&[], &[dev]);
        assert!(has(&r.files, dev) && !readable(&r, "/Users/u/dev/octopush/target/debug/other"));
        assert!(has(&r.metadata, "/Users/u/dev/octopush/target/debug"));
    }

    #[test]
    fn the_first_build_opens_only_its_own_devices() {
        let d = render_dev();
        for dev in ["/dev/null", "/dev/zero", "/dev/tty", "/dev/random", "/dev/urandom", "/dev/ptmx"] {
            assert!(d.contains(&format!("(literal {})", sbpl_string(dev))), "{dev}");
        }
        assert!(d.contains("(subpath \"/dev/fd\")"));
        assert!(d.contains("(require-all (regex \"^/dev/ttys[0-9]+$\") (extension \"com.apple.sandbox.pty\"))"), "only the ptys it opened");
        let p = render_first_build(&fb_writes(), &fb_reads(&[], &[]));
        assert!(!p.contains("(subpath \"/dev\")"), "never all of /dev");
        assert_eq!(p.matches("ttys").count(), 1);
        // Random devices are read, never written.
        let ro = &d[d.find("(allow file-read*\n").unwrap()..];
        assert!(ro.starts_with("(allow file-read*\n  (literal \"/dev/random\")\n  (literal \"/dev/urandom\")\n)\n"));
    }

    #[test]
    fn linked_places_get_rules_for_their_realpaths_too() {
        let reads = FirstBuildReads { home: FB_HOME.into(), ..FirstBuildReads::default() };
        let real = |p: &str| match p {
            "/Users/u/.nvm" => Some("/opt/nvm".to_string()),
            "/Users/u/.ssh" => Some("/Users/u/dotfiles/ssh".to_string()),
            _ => None,
        };
        let r = first_build_read_rules(FB_HOME, &[], &reads, &real);
        assert!(has(&r.dirs, "/Users/u/.nvm") && has(&r.dirs, "/opt/nvm"));
        assert!(has(&r.deny, "/Users/u/.ssh") && has(&r.deny, "/Users/u/dotfiles/ssh"));
    }

    #[test]
    fn the_first_build_env_points_home_and_config_at_the_stage() {
        let home_dirs = ["/Users/u/.rustup", "/Users/u/.nvm"];
        let env = first_build_env(FB_CACHE, &format!("{FB_CACHE}/home"), FB_PROJECT, FB_HOME, &|p: &Path| home_dirs.iter().any(|d| Path::new(d) == p));
        let get = |k: &str| env.iter().find(|(name, _)| name == k).map(|(_, v)| v.as_str());
        assert_eq!(get("HOME"), Some(format!("{FB_CACHE}/home").as_str()));
        assert_eq!(get("CFFIXED_USER_HOME"), get("HOME"));
        assert_eq!(get("GIT_CONFIG_GLOBAL"), Some("/dev/null"));
        assert_eq!(get("GIT_CONFIG_NOSYSTEM"), Some("1"));
        assert_eq!(get("GIT_CEILING_DIRECTORIES"), Some("/Users/u/Octopush"));
        assert_eq!(get("XDG_CONFIG_HOME"), Some(format!("{FB_CACHE}/xdg-config").as_str()));
        assert_eq!(get("CARGO_HOME"), Some(format!("{FB_CACHE}/cargo").as_str()));
        assert_eq!(get("RUSTUP_HOME"), Some("/Users/u/.rustup"));
        assert_eq!(get("NVM_DIR"), Some("/Users/u/.nvm"));
        assert_eq!(get("PYENV_ROOT"), None, "only version managers that exist");
        for (var, rel) in TOOLCHAIN_HOMES {
            assert!(TOOLCHAIN_DIRS.iter().any(|(t, _)| Path::new(rel).starts_with(t) || Path::new(t).starts_with(rel)), "{var}: {rel} is read");
        }
    }

    #[test]
    fn no_toolchain_folder_overlaps_a_credentials_location_or_octopush_data() {
        let guarded: Vec<&str> =
            crate::secret_places::HOME_SECRETS.iter().map(|(rel, _)| *rel).chain(OCTOPUSH_DATA_DIRS.iter().copied()).collect();
        for (rel, what) in TOOLCHAIN_DIRS {
            assert!(!what.is_empty());
            let t = Path::new(rel);
            assert!(t.is_relative(), "{rel}");
            for g in &guarded {
                let g = Path::new(g);
                assert!(!t.starts_with(g) && !g.starts_with(t), "{rel} overlaps {}", g.display());
            }
        }
    }

    #[test]
    fn the_first_build_grants_nothing_that_is_or_holds_home_credentials_or_octopush_data() {
        let home = "/Users/nobody-1318";
        let problem = |p: &str, in_data_ok: bool| first_build_grant_problem(p, home, in_data_ok);
        for p in ["relative/proj", "/", "/Users", home, "/Users/nobody-1318/"] {
            assert!(problem(p, true).is_some(), "{p}");
        }
        for p in [
            "/Users/nobody-1318/.ssh",
            "/Users/nobody-1318/.ssh/keys",
            "/Users/nobody-1318/Library",
            "/Users/nobody-1318/.octopush/elsewhere/proj",
            "/Library/Keychains/x",
        ] {
            assert!(problem(p, true).is_some(), "{p} overlaps a credentials location");
        }
        let data = "/Users/nobody-1318/Library/Application Support/octopush";
        let (inside_data, barrier) = (format!("{data}/db"), format!("{data}/ship-nothing/ws-1"));
        assert!(problem(inside_data.as_str(), false).is_some(), "a project in Octopush's data");
        assert!(problem("/Users/nobody-1318/Library/Application Support", true).is_some(), "it holds Octopush's data");
        assert!(problem(barrier.as_str(), true).is_none(), "the barrier's own folder");
        assert!(problem("/Users/nobody-1318/Octopush/proj", false).is_none());
        assert!(problem("/Users/nobody-1318/Library/Caches/octopush/tmp/k", false).is_none());
        // Octopush's own projects folder holds ordinary work (#1830), and
        // so do the Sketchbook and its missions' worktrees (#1948); the rest
        // of ~/.octopush, and a folder holding many projects, still don't.
        for p in [
            "/Users/nobody-1318/.octopush/projects/proj",
            "/Users/nobody-1318/.octopush/projects/.octopus-worktrees/ws",
            "/Users/nobody-1318/.octopush/sketchbook",
            "/Users/nobody-1318/.octopush/sketchbook/proj",
            "/Users/nobody-1318/.octopush/.octopus-worktrees/ws",
        ] {
            assert!(problem(p, false).is_none(), "{p}");
        }
        for p in [
            "/Users/nobody-1318/.octopush",
            "/Users/nobody-1318/.octopush/projects",
            "/Users/nobody-1318/.octopush/logs",
            "/Users/nobody-1318/.octopush/projects/../logs",
            "/Users/nobody-1318/.octopush/projects-old/proj",
            "/Users/nobody-1318/.octopush/.octopus-worktrees",
            "/Users/nobody-1318/.octopush/sketchbook-old",
            "/Users/nobody-1318/.octopush/sketchbook/../logs",
        ] {
            assert!(problem(p, false).is_some(), "{p}");
        }
    }

    #[test]
    fn a_first_build_in_octopush_projects_reads_its_project_and_nothing_else_there() {
        // #1830: the project is read again after ~/.octopush is closed.
        let project = "/Users/u/.octopush/projects/proj";
        let reads = FirstBuildReads { home: FB_HOME.into(), ..FirstBuildReads::default() };
        let dirs = vec![project.to_string(), FB_CACHE.to_string(), FB_TMP.to_string()];
        let r = first_build_read_rules(FB_HOME, &dirs, &reads, &|_| None);
        for path in [format!("{project}/src/main.rs"), format!("{project}/README.md")] {
            assert!(readable(&r, &path) && !closed_again(&r, &path), "{path} is read");
        }
        for path in [
            "/Users/u/.octopush/settings.json",
            "/Users/u/.octopush/providers.json",
            "/Users/u/.octopush/secret-guard.key",
            "/Users/u/.octopush/logs/app.log",
            "/Users/u/.octopush/projects/other/a.txt",
            "/Users/u/.octopush/projects/proj-2/a.txt",
        ] {
            assert!(!readable(&r, path) || closed_again(&r, path), "{path} is closed");
        }
        assert!(has(&r.again_dirs, project) && !has(&r.again_dirs, "/Users/u/.octopush/projects"));
        let p = render_reads(&r);
        let closed = p.find("(deny file-read* file-map-executable process-exec*\n").unwrap();
        let again = p.rfind("(allow file-read* file-map-executable process-exec*\n").unwrap();
        assert!(closed < again && p[again..].contains(&format!("(subpath {})", sbpl_string(project))));
        assert!(!p[again..].contains(&format!("(subpath {})", sbpl_string("/Users/u/.octopush"))));
        // Through a linked ~/.octopush too, matched where it resolves.
        let real = |p: &str| (p == "/Users/u/.octopush").then(|| "/Volumes/d/octopush".to_string());
        let linked = "/Volumes/d/octopush/projects/proj";
        let r = first_build_read_rules(FB_HOME, &[linked.to_string()], &reads, &real);
        assert!(has(&r.again_dirs, linked) && closed_again(&r, "/Volumes/d/octopush/settings.json"));
        // Elsewhere in ~/.octopush, or out of projects with `..`, nothing is read again.
        for dir in ["/Users/u/.octopush/elsewhere/proj", "/Users/u/.octopush/projects/proj/../..", "/Users/u/.octopush/projects"] {
            let r = first_build_read_rules(FB_HOME, &[dir.to_string()], &reads, &|_| None);
            assert!(!has(&r.again_dirs, dir), "{dir}");
        }
    }

    #[test]
    fn a_first_build_in_the_sketchbook_reads_it_and_nothing_else_of_octopush() {
        // #1948: the Sketchbook is the project itself, and its missions'
        // worktrees go beside it, in ~/.octopush/.octopus-worktrees.
        let reads = FirstBuildReads { home: FB_HOME.into(), ..FirstBuildReads::default() };
        let (sketchbook, mission) = ("/Users/u/.octopush/sketchbook", "/Users/u/.octopush/.octopus-worktrees/idea-1a2b3c4d");
        for (project, other) in [(sketchbook, mission), (mission, sketchbook)] {
            let dirs = vec![project.to_string(), FB_CACHE.to_string(), FB_TMP.to_string()];
            let r = first_build_read_rules(FB_HOME, &dirs, &reads, &|_| None);
            assert!(has(&r.again_dirs, project), "{project} is read again");
            for path in [
                format!("{other}/notes.md"),
                format!("{project}-old/a.txt"),
                "/Users/u/.octopush/settings.json".into(),
                "/Users/u/.octopush/providers.json".into(),
                "/Users/u/.octopush/secret-guard.key".into(),
                "/Users/u/.octopush/logs/app.log".into(),
                "/Users/u/.octopush/projects/app/a.txt".into(),
            ] {
                assert!(!readable(&r, &path) || closed_again(&r, &path), "{path} is closed to {project}");
            }
            let p = render_reads(&r);
            let again = p.rfind("(allow file-read* file-map-executable process-exec*\n").unwrap();
            assert!(p[again..].contains(&format!("(subpath {})", sbpl_string(project))));
            assert!(!p[again..].contains(&format!("(subpath {})", sbpl_string("/Users/u/.octopush"))));
        }
        // Through a linked ~/.octopush, where it resolves; never where a
        // link named `sketchbook` leads, nor the worktrees' folder whole.
        let real = |p: &str| (p == "/Users/u/.octopush").then(|| "/Volumes/d/octopush".to_string());
        let r = first_build_read_rules(FB_HOME, &["/Volumes/d/octopush/sketchbook".to_string()], &reads, &real);
        assert!(has(&r.again_dirs, "/Volumes/d/octopush/sketchbook") && closed_again(&r, "/Volumes/d/octopush/settings.json"));
        let link = |p: &str| (p == sketchbook).then(|| "/Users/u/.octopush/logs".to_string());
        for (dir, real) in [
            ("/Users/u/.octopush/logs", &link as &dyn Fn(&str) -> Option<String>),
            ("/Users/u/.octopush/sketchbook-old", &|_| None),
            ("/Users/u/.octopush/sketchbook/..", &|_| None),
            ("/Users/u/.octopush/.octopus-worktrees", &|_| None),
        ] {
            let r = first_build_read_rules(FB_HOME, &[dir.to_string()], &reads, real);
            assert!(!has(&r.again_dirs, dir), "{dir}");
        }
    }
}
