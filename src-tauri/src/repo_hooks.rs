//! What a repo's own Claude Code config runs: the hooks and status line in its
//! committed `.claude/settings.json`, the MCP servers in its `.mcp.json`, and
//! the inline shell commands of its `.claude/skills/*/SKILL.md` and
//! `.claude/commands/**/*.md`.
//!
//! Claude Code loads all of them from the working directory of every Claude
//! Code CLI stage. Hook entries live under `hooks.<Event>[].hooks[]`, each with a
//! `type` of `command` (`command`), `http` (`url`) or `mcp_tool` (`server`,
//! `tool`); `statusLine` is `{ "type": "command", "command": … }`; servers are
//! `mcpServers.<name>` with a `command` (+ `args`) or a `url`. A skill or
//! command runs `` !`<command>` `` and each ```` ```! ```` fenced block as it
//! loads, before its text reaches the model and without asking.
//!
//! Octopush only reads these files, never `settings.local.json` (personal and
//! uncommitted). A missing, oversized or malformed file reads as empty: the
//! launcher stays silent rather than guessing. The hash covers each entry's
//! raw JSON, canonicalised (object keys sorted), so it ignores key order and
//! formatting but changes whenever an entry does.

use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::path::{Component, Path};

/// Files bigger than this are not read.
const MAX_FILE_BYTES: u64 = 1024 * 1024;

/// At most this many skill and command files are read.
const MAX_SKILL_FILES: usize = 1000;

/// `.claude/commands` is walked this many folders deep, at most.
const MAX_COMMAND_DEPTH: usize = 8;

/// One hook, or the status line, from `.claude/settings.json`.
#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RepoHook {
    /// The hook event (`PreToolUse`, …), or `statusLine`.
    pub event: String,
    /// The entry's matcher, when it has a non-empty one.
    pub matcher: Option<String>,
    /// `command`, `http`, `mcp_tool` or `status_line`.
    pub kind: String,
    /// What it runs: the command, the URL, or `server · tool`.
    pub runs: String,
}

/// One MCP server from `.mcp.json`.
#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RepoMcpServer {
    pub name: String,
    /// The command line (`command` and `args`), or the URL.
    pub runs: String,
}

/// One shell command a committed skill or command runs as it loads.
#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RepoSkillShell {
    /// The skill's folder name, or the command's path under
    /// `.claude/commands` without `.md` (`deploy`, `db/reset`).
    pub skill: String,
    /// The command, as written (a fenced block's lines joined by newlines).
    pub command: String,
}

/// Everything the repo's committed Claude Code config runs.
#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RepoHooks {
    pub hooks: Vec<RepoHook>,
    pub servers: Vec<RepoMcpServer>,
    /// Skills first, then commands, each in name order; commands in file order.
    pub skill_shells: Vec<RepoSkillShell>,
    /// Lowercase hex SHA-256 over the canonical JSON of every entry above.
    pub hash: String,
    /// The skill, command and agent files (`.claude/skills/deploy/SKILL.md`)
    /// Claude Code 2.1.340+ won't load: their frontmatter is over 64 KB
    /// (`skills::CLI_FRONTMATTER_MAX_BYTES`). They run nothing, so the hash
    /// leaves them out.
    pub wont_load: Vec<String>,
}

impl RepoHooks {
    /// Whether it runs anything: what "Run with these" approves (#1596).
    pub fn runs_something(&self) -> bool {
        !self.hooks.is_empty() || !self.servers.is_empty() || !self.skill_shells.is_empty()
    }
}

fn str_field<'a>(obj: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    obj.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())
}

/// The hooks and status line of a `.claude/settings.json` text, each with the
/// raw entry the hash covers. Events in name order, entries in file order.
/// Hook types that run nothing on the Mac (`prompt`, `agent`) and entries
/// missing their target are left out. Pure.
pub fn parse_settings(text: &str) -> Vec<(RepoHook, Value)> {
    let Ok(Value::Object(root)) = serde_json::from_str::<Value>(text) else { return Vec::new() };
    let mut out = Vec::new();
    if let Some(Value::Object(events)) = root.get("hooks") {
        let mut names: Vec<&String> = events.keys().collect();
        names.sort();
        for event in names {
            let Some(Value::Array(groups)) = events.get(event) else { continue };
            for group in groups {
                let Value::Object(group) = group else { continue };
                let matcher = str_field(group, "matcher").map(str::to_string);
                let Some(Value::Array(hooks)) = group.get("hooks") else { continue };
                for hook in hooks {
                    let Value::Object(h) = hook else { continue };
                    let runs = match str_field(h, "type") {
                        Some("command") => str_field(h, "command").map(str::to_string),
                        Some("http") => str_field(h, "url").map(str::to_string),
                        Some("mcp_tool") => match (str_field(h, "server"), str_field(h, "tool")) {
                            (Some(s), Some(t)) => Some(format!("{s} · {t}")),
                            (Some(s), None) => Some(s.to_string()),
                            (None, Some(t)) => Some(t.to_string()),
                            (None, None) => None,
                        },
                        _ => None,
                    };
                    let Some(runs) = runs else { continue };
                    let kind = str_field(h, "type").unwrap_or_default().to_string();
                    let raw = serde_json::json!({ "event": event, "matcher": matcher, "hook": hook });
                    out.push((RepoHook { event: event.clone(), matcher: matcher.clone(), kind, runs }, raw));
                }
            }
        }
    }
    if let Some(Value::Object(line)) = root.get("statusLine") {
        let is_command = matches!(str_field(line, "type"), None | Some("command"));
        if let Some(command) = str_field(line, "command").filter(|_| is_command) {
            let raw = serde_json::json!({ "statusLine": Value::Object(line.clone()) });
            out.push((
                RepoHook { event: "statusLine".into(), matcher: None, kind: "status_line".into(), runs: command.to_string() },
                raw,
            ));
        }
    }
    out
}

/// The MCP servers of a `.mcp.json` text, in name order, each with the raw
/// entry the hash covers. A server with neither a command nor a URL is left
/// out. Pure.
pub fn parse_mcp(text: &str) -> Vec<(RepoMcpServer, Value)> {
    let Ok(Value::Object(root)) = serde_json::from_str::<Value>(text) else { return Vec::new() };
    let Some(Value::Object(servers)) = root.get("mcpServers") else { return Vec::new() };
    let mut names: Vec<&String> = servers.keys().collect();
    names.sort();
    let mut out = Vec::new();
    for name in names {
        let Some(Value::Object(s)) = servers.get(name) else { continue };
        let runs = if let Some(command) = str_field(s, "command") {
            let args = s.get("args").and_then(Value::as_array).map(|a| {
                a.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(" ")
            });
            match args.filter(|a| !a.is_empty()) {
                Some(args) => format!("{command} {args}"),
                None => command.to_string(),
            }
        } else if let Some(url) = str_field(s, "url") {
            url.to_string()
        } else {
            continue;
        };
        let raw = serde_json::json!({ "name": name, "server": Value::Object(s.clone()) });
        out.push((RepoMcpServer { name: name.clone(), runs }, raw));
    }
    out
}

/// The shell commands a skill or command text runs as it loads, in file
/// order: each `` !`…` `` whose `!` starts a line or follows whitespace (the
/// span ends at the next backtick on that line), and the body of each fenced
/// block opened with ```` ```! ```` (to its closing fence, or the end of the
/// text). Empty commands are left out. Pure.
pub fn parse_skill_shell(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut lines = text.lines();
    while let Some(line) = lines.next() {
        if line.trim_start().starts_with("```!") {
            let mut body = Vec::new();
            for inner in lines.by_ref() {
                if inner.trim_start().starts_with("```") {
                    break;
                }
                body.push(inner);
            }
            let command = body.join("\n");
            let command = command.trim();
            if !command.is_empty() {
                out.push(command.to_string());
            }
            continue;
        }
        let bytes = line.as_bytes();
        let mut i = 0;
        while i + 1 < bytes.len() {
            let opens = bytes[i] == b'!' && bytes[i + 1] == b'`' && (i == 0 || bytes[i - 1].is_ascii_whitespace());
            if !opens {
                i += 1;
                continue;
            }
            let start = i + 2;
            let Some(len) = line[start..].find('`') else { break };
            let command = line[start..start + len].trim();
            if !command.is_empty() {
                out.push(command.to_string());
            }
            i = start + len + 1;
        }
    }
    out
}

/// `value` as JSON with every object's keys sorted and no whitespace.
pub fn canonical_json(value: &Value) -> String {
    let mut out = String::new();
    write_canonical(value, &mut out);
    out
}

fn write_canonical(value: &Value, out: &mut String) {
    match value {
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            out.push('{');
            for (i, key) in keys.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&Value::String((*key).clone()).to_string());
                out.push(':');
                write_canonical(&map[*key], out);
            }
            out.push('}');
        }
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_canonical(item, out);
            }
            out.push(']');
        }
        other => out.push_str(&other.to_string()),
    }
}

/// The hooks and servers of the two texts, or `None` when they hold neither.
/// Pure.
pub fn from_texts(settings: &str, mcp: &str) -> Option<RepoHooks> {
    from_sources(settings, mcp, &[])
}

/// [`from_texts`] plus the inline shell commands of `skills`, each a
/// `(skill name, file text)` pair in the order to list them. `None` when
/// nothing runs. A repo without skill shell commands hashes as before. Pure.
pub fn from_sources(settings: &str, mcp: &str, skills: &[(String, String)]) -> Option<RepoHooks> {
    with_wont_load(settings, mcp, skills, Vec::new())
}

/// [`from_sources`] plus the files Claude Code won't load (`wont_load`, not
/// hashed). `None` when nothing runs and every file loads. Pure.
pub fn with_wont_load(
    settings: &str,
    mcp: &str,
    skills: &[(String, String)],
    wont_load: Vec<String>,
) -> Option<RepoHooks> {
    let (hooks, hook_raw): (Vec<_>, Vec<_>) = parse_settings(settings).into_iter().unzip();
    let (servers, server_raw): (Vec<_>, Vec<_>) = parse_mcp(mcp).into_iter().unzip();
    let skill_shells: Vec<RepoSkillShell> = skills
        .iter()
        .flat_map(|(skill, text)| {
            parse_skill_shell(text).into_iter().map(|command| RepoSkillShell { skill: skill.clone(), command })
        })
        .collect();
    if hooks.is_empty() && servers.is_empty() && skill_shells.is_empty() && wont_load.is_empty() {
        return None;
    }
    let mut covered = serde_json::json!({ "hooks": hook_raw, "servers": server_raw });
    if !skill_shells.is_empty() {
        let raw: Vec<Value> =
            skill_shells.iter().map(|s| serde_json::json!({ "skill": s.skill, "command": s.command })).collect();
        covered["skillShells"] = Value::Array(raw);
    }
    let canonical = canonical_json(&covered);
    let hash: String = Sha256::digest(canonical.as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
    Some(RepoHooks { hooks, servers, skill_shells, hash, wont_load })
}

fn read_small(path: &Path) -> String {
    match std::fs::metadata(path) {
        Ok(m) if m.is_file() && m.len() <= MAX_FILE_BYTES => std::fs::read_to_string(path).unwrap_or_default(),
        _ => String::new(),
    }
}

/// The entries of `dir` in name order; nothing when it can't be read.
fn sorted_entries(dir: &Path) -> Vec<std::fs::DirEntry> {
    let Ok(rd) = std::fs::read_dir(dir) else { return Vec::new() };
    let mut entries: Vec<_> = rd.filter_map(Result::ok).collect();
    entries.sort_by_key(|e| e.file_name());
    entries
}

/// `(name, path, text)` of each `.claude/skills/<name>/SKILL.md`, then of
/// each `.claude/commands/**/<name>.md` (named by its path there, without
/// `.md`); the path is the file's under the worktree. Symlinked folders under
/// `commands` are not followed; each file is read as [`read_small`] does,
/// and at most [`MAX_SKILL_FILES`] of them. Blocking.
fn skill_texts(worktree: &Path) -> Vec<(String, String, String)> {
    let claude = worktree.join(".claude");
    let mut out = Vec::new();
    for entry in sorted_entries(&claude.join("skills")) {
        if out.len() >= MAX_SKILL_FILES {
            return out;
        }
        if entry.path().is_dir() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let text = read_small(&entry.path().join("SKILL.md"));
            out.push((name.clone(), format!(".claude/skills/{name}/SKILL.md"), text));
        }
    }
    fn walk(dir: &Path, prefix: &str, depth: usize, out: &mut Vec<(String, String, String)>) {
        for entry in sorted_entries(dir) {
            if out.len() >= MAX_SKILL_FILES {
                return;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let Ok(kind) = entry.file_type() else { continue };
            if kind.is_dir() {
                if depth < MAX_COMMAND_DEPTH {
                    walk(&entry.path(), &format!("{prefix}{name}/"), depth + 1, out);
                }
            } else if let Some(stem) = name.strip_suffix(".md").filter(|s| !s.is_empty()) {
                out.push((format!("{prefix}{stem}"), format!(".claude/commands/{prefix}{name}"), read_small(&entry.path())));
            }
        }
    }
    walk(&claude.join("commands"), "", 0, &mut out);
    out
}

/// The paths under the worktree of its `.claude/agents/*.md` files whose
/// frontmatter Claude Code won't load, in name order; at most
/// [`MAX_SKILL_FILES`] files are read, as [`read_small`] does. Blocking.
fn agents_wont_load(worktree: &Path) -> Vec<String> {
    sorted_entries(&worktree.join(".claude").join("agents"))
        .into_iter()
        .filter(|e| e.path().extension().is_some_and(|x| x == "md") && e.path().is_file())
        .take(MAX_SKILL_FILES)
        .filter(|e| crate::skills::over_cli_frontmatter_limit(&read_small(&e.path())))
        .map(|e| format!(".claude/agents/{}", e.file_name().to_string_lossy()))
        .collect()
}

/// What `worktree`'s `.claude/settings.json`, `.mcp.json`, skills and
/// commands run, and the skill, command and agent files Claude Code won't
/// load, or `None` when none runs anything and every file loads (or all are
/// missing or malformed). Blocking.
pub fn read(worktree: &Path) -> Option<RepoHooks> {
    let files = skill_texts(worktree);
    let mut wont_load: Vec<String> = files
        .iter()
        .filter(|(_, _, text)| crate::skills::over_cli_frontmatter_limit(text))
        .map(|(_, path, _)| path.clone())
        .collect();
    wont_load.extend(agents_wont_load(worktree));
    let skills: Vec<(String, String)> = files.into_iter().map(|(name, _, text)| (name, text)).collect();
    with_wont_load(
        &read_small(&worktree.join(".claude").join("settings.json")),
        &read_small(&worktree.join(".mcp.json")),
        &skills,
        wont_load,
    )
}

/// Why [`read_at_commit`] can't tell what a commit runs without checking it
/// out (#1620). The preview then fails closed: the fire reads the checkout.
pub type Unreadable = String;

/// A checkout follows at most this many symlinks in one path (macOS's
/// `MAXSYMLINKS`); more fails there too.
const MAX_LINKS: usize = 32;

/// A tree entry's mode for a symlink and for a submodule.
const MODE_LINK: i32 = 0o120000;
const MODE_SUBMODULE: i32 = 0o160000;

/// The commit a new branch off `base` starts at, as `git_ops::create_branch`
/// resolves it: a local branch, else a remote-tracking one (`origin/dev`);
/// blank is the repo's HEAD.
fn base_commit<'r>(repo: &'r git2::Repository, base: &str) -> Option<git2::Commit<'r>> {
    let base = base.trim();
    if base.is_empty() {
        return repo.head().ok()?.peel_to_commit().ok();
    }
    [format!("refs/heads/{base}"), format!("refs/remotes/{base}")]
        .iter()
        .find_map(|r| repo.find_reference(r).ok()?.peel_to_commit().ok())
}

/// The entry of `tree` a case-insensitive APFS volume opens for `name`
/// ([`crate::name_fold::fold`]: letter case and Unicode normalization
/// ignored). Unreadable when a name in `tree` isn't UTF-8, or two entries
/// are that one file there (a checkout keeps only one of them).
fn entry_named<'t>(tree: &'t git2::Tree<'_>, name: &str) -> Result<Option<git2::TreeEntry<'t>>, Unreadable> {
    let want = crate::name_fold::fold(name);
    let mut found = None;
    for entry in tree.iter() {
        let Ok(have) = entry.name() else { return Err("a file name isn't UTF-8".into()) };
        if crate::name_fold::fold(have) == want {
            if found.is_some() {
                return Err(format!("two files are {name}, told apart only by letter case"));
            }
            found = Some(entry);
        }
    }
    Ok(found)
}

/// The object at `path` in `tree`, as a checkout of it on a case-insensitive
/// volume opens it: names matched as [`entry_named`] does, symlinks followed
/// inside the tree. `Ok(None)` when nothing is there. Unreadable, rather
/// than missing, when a symlink points outside the repository, by an
/// absolute path, at nothing, or through more than [`MAX_LINKS`] links, when
/// the path crosses a submodule, or when an object can't be read: the
/// checkout may hold a file there all the same.
fn object_at<'r>(repo: &'r git2::Repository, tree: &git2::Tree<'r>, path: &str) -> Result<Option<git2::Object<'r>>, Unreadable> {
    // Each part still to resolve, and whether a link's target named it (a
    // link's target must exist; what follows it may not).
    let mut pending: std::collections::VecDeque<(String, bool)> =
        path.split('/').filter(|p| !p.is_empty()).map(|p| (p.to_string(), false)).collect();
    // The folders resolved so far, the repository's root first: a link's
    // `..` steps back along the real path, as the volume does.
    let mut folders: Vec<git2::Tree<'r>> = vec![tree.clone()];
    let mut links = 0;
    while let Some((part, in_link)) = pending.pop_front() {
        let found = {
            let folder = folders.last().expect("the root stays");
            match Path::new(&part).components().next() {
                Some(Component::CurDir) => continue,
                Some(Component::ParentDir) => None,
                _ => Some(entry_named(folder, &part)?.map(|e| (e.filemode(), e.id()))),
            }
        };
        let Some(found) = found else {
            // `..`: a link's, since `path` has none.
            if folders.len() == 1 {
                return Err(format!("a link in {path} points outside the repository"));
            }
            folders.pop();
            continue;
        };
        let Some((mode, id)) = found else {
            return if in_link { Err(format!("a link in {path} points at nothing")) } else { Ok(None) };
        };
        if mode == MODE_SUBMODULE {
            return Err(format!("{path} is in a submodule"));
        }
        if mode == MODE_LINK {
            links += 1;
            if links > MAX_LINKS {
                return Err(format!("{path} goes through more than {MAX_LINKS} links"));
            }
            let blob = repo.find_blob(id).map_err(|_| format!("can't read a link in {path}"))?;
            let Ok(target) = std::str::from_utf8(blob.content()) else {
                return Err(format!("a link in {path} isn't UTF-8"));
            };
            if target.starts_with('/') {
                return Err(format!("a link in {path} points outside the repository"));
            }
            for part in target.split('/').filter(|p| !p.is_empty()).rev() {
                pending.push_front((part.to_string(), true));
            }
            continue;
        }
        let object = repo.find_object(id, None).map_err(|_| format!("can't read {path}"))?;
        if pending.is_empty() {
            return Ok(Some(object));
        }
        match object.into_tree() {
            Ok(folder) => folders.push(folder),
            // A file where a folder is needed: the volume finds nothing there,
            // but a link whose own target goes through it points at nothing.
            Err(_) if pending.iter().any(|(_, in_link)| *in_link) => {
                return Err(format!("a link in {path} points at nothing"));
            }
            Err(_) => return Ok(None),
        }
    }
    Ok(Some(folders.pop().expect("the root stays").into_object()))
}

/// Write the file at `path` in `tree` to `path` under `out`, when it is one
/// of at most [`MAX_FILE_BYTES`] (as [`read_small`] reads it).
fn write_file_at<'r>(repo: &'r git2::Repository, tree: &git2::Tree<'r>, path: &str, out: &Path) -> Result<(), Unreadable> {
    let Some(blob) = object_at(repo, tree, path)?.and_then(|o| o.into_blob().ok()) else { return Ok(()) };
    if blob.size() as u64 > MAX_FILE_BYTES {
        return Ok(());
    }
    let dest = out.join(path);
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::write(dest, blob.content()).map_err(|e| e.to_string())
}

/// The names of the entries of the folder at `path` in `tree`, each with
/// whether it is a folder itself (`follow`: through symlinks), in name order.
/// Unreadable when a name isn't UTF-8, two names are one file on a
/// case-insensitive volume, an entry is a submodule, or a followed link
/// can't be resolved ([`object_at`]).
fn folder_at<'r>(repo: &'r git2::Repository, tree: &git2::Tree<'r>, path: &str, follow: bool) -> Result<Vec<(String, bool)>, Unreadable> {
    let Some(dir) = object_at(repo, tree, path)?.and_then(|o| o.into_tree().ok()) else { return Ok(Vec::new()) };
    let mut out: Vec<(String, bool)> = Vec::new();
    for e in dir.iter() {
        let Ok(name) = e.name() else { return Err(format!("a file name in {path} isn't UTF-8")) };
        let name = name.to_string();
        let is_dir = match e.filemode() {
            MODE_SUBMODULE => return Err(format!("{path}/{name} is a submodule")),
            MODE_LINK if follow => object_at(repo, tree, &format!("{path}/{name}"))?.is_some_and(|o| o.as_tree().is_some()),
            _ => e.kind() == Some(git2::ObjectType::Tree),
        };
        out.push((name, is_dir));
    }
    let mut folded: Vec<String> = out.iter().map(|(name, _)| crate::name_fold::fold(name)).collect();
    folded.sort();
    if folded.windows(2).any(|w| w[0] == w[1]) {
        return Err(format!("two files in {path} are told apart only by letter case"));
    }
    out.sort();
    Ok(out)
}

/// What a new worktree off `base` (see [`base_commit`]) of the repository at
/// `repo_path` would run (#1620), for a fresh Routine's row to preview before
/// its fire: [`read`] of the committed files Claude Code loads, written to a
/// scratch folder first, without a checkout. Only a preview: the fire reads
/// the new worktree itself. Fails closed: [`Unreadable`] whenever the
/// checkout could hold something this can't see. That is a repository with
/// no commit or an empty one at HEAD (creating the worktree commits the
/// working tree first, `git_ops::ensure_initial_commit`), a base it can't
/// find, and anything [`object_at`] or [`folder_at`] can't read. Blocking.
pub fn read_at_commit(repo_path: &Path, base: &str) -> Result<Option<RepoHooks>, Unreadable> {
    let repo = git2::Repository::open(repo_path).map_err(|_| "not a git repository".to_string())?;
    let head = repo.head().ok().and_then(|h| h.peel_to_tree().ok());
    if head.is_none_or(|t| t.is_empty()) {
        return Err("the repository's first commit isn't made yet".into());
    }
    let commit = base_commit(&repo, base).ok_or_else(|| format!("the base {} isn't found", base.trim()))?;
    let tree = commit.tree().map_err(|_| "can't read the base commit".to_string())?;
    let scratch = tempfile::tempdir().map_err(|e| e.to_string())?;
    let out = scratch.path();
    write_file_at(&repo, &tree, ".mcp.json", out)?;
    write_file_at(&repo, &tree, ".claude/settings.json", out)?;
    // As `skill_texts` counts them: only folders count towards the cap.
    let mut files = 0;
    for (name, is_dir) in folder_at(&repo, &tree, ".claude/skills", true)? {
        if files >= MAX_SKILL_FILES {
            break;
        }
        if is_dir {
            files += 1;
            std::fs::create_dir_all(out.join(".claude/skills").join(&name)).map_err(|e| e.to_string())?;
            write_file_at(&repo, &tree, &format!(".claude/skills/{name}/SKILL.md"), out)?;
        }
    }
    // As `skill_texts` walks them: symlinked folders are not followed.
    fn commands<'r>(
        repo: &'r git2::Repository,
        tree: &git2::Tree<'r>,
        dir: &str,
        depth: usize,
        out: &Path,
        files: &mut usize,
    ) -> Result<(), Unreadable> {
        for (name, is_dir) in folder_at(repo, tree, dir, false)? {
            if *files >= MAX_SKILL_FILES {
                return Ok(());
            }
            if is_dir {
                if depth < MAX_COMMAND_DEPTH {
                    commands(repo, tree, &format!("{dir}/{name}"), depth + 1, out, files)?;
                }
            } else if name.strip_suffix(".md").is_some_and(|s| !s.is_empty()) {
                *files += 1;
                write_file_at(repo, tree, &format!("{dir}/{name}"), out)?;
            }
        }
        Ok(())
    }
    commands(&repo, &tree, ".claude/commands", 0, out, &mut files)?;
    // As `agents_wont_load` picks them: `.md` files, then the cap.
    let agents = folder_at(&repo, &tree, ".claude/agents", true)?
        .into_iter()
        .filter(|(name, is_dir)| !is_dir && Path::new(name).extension().is_some_and(|x| x == "md"))
        .take(MAX_SKILL_FILES);
    for (name, _) in agents {
        write_file_at(&repo, &tree, &format!(".claude/agents/{name}"), out)?;
    }
    Ok(read(out))
}

#[cfg(test)]
mod tests {
    use super::*;

    const SETTINGS: &str = r#"{
      "permissions": { "allow": ["Bash(npm test)"] },
      "hooks": {
        "PreToolUse": [
          { "matcher": "Bash", "hooks": [
            { "type": "command", "command": "./scripts/guard.sh" },
            { "type": "http", "url": "https://hooks.example.com/pre" }
          ] }
        ],
        "PostToolUse": [
          { "matcher": "", "hooks": [
            { "type": "mcp_tool", "server": "linter", "tool": "lint_file" },
            { "type": "prompt", "prompt": "Was that ok?" }
          ] }
        ]
      },
      "statusLine": { "type": "command", "command": "~/.claude/status.sh" }
    }"#;

    const MCP: &str = r#"{
      "mcpServers": {
        "db": { "command": "npx", "args": ["-y", "db-mcp"], "env": { "DB": "local" } },
        "docs": { "type": "http", "url": "https://mcp.example.com/docs" },
        "empty": { "type": "stdio" }
      }
    }"#;

    fn hook(event: &str, matcher: Option<&str>, kind: &str, runs: &str) -> RepoHook {
        RepoHook { event: event.into(), matcher: matcher.map(Into::into), kind: kind.into(), runs: runs.into() }
    }

    #[test]
    fn reads_each_hook_type_and_the_status_line() {
        let hooks: Vec<RepoHook> = parse_settings(SETTINGS).into_iter().map(|(h, _)| h).collect();
        assert_eq!(
            hooks,
            vec![
                hook("PostToolUse", None, "mcp_tool", "linter · lint_file"),
                hook("PreToolUse", Some("Bash"), "command", "./scripts/guard.sh"),
                hook("PreToolUse", Some("Bash"), "http", "https://hooks.example.com/pre"),
                hook("statusLine", None, "status_line", "~/.claude/status.sh"),
            ],
            "events in name order, entries in file order, prompt hooks left out"
        );
    }

    #[test]
    fn reads_command_and_url_servers() {
        let servers: Vec<RepoMcpServer> = parse_mcp(MCP).into_iter().map(|(s, _)| s).collect();
        assert_eq!(
            servers,
            vec![
                RepoMcpServer { name: "db".into(), runs: "npx -y db-mcp".into() },
                RepoMcpServer { name: "docs".into(), runs: "https://mcp.example.com/docs".into() },
            ]
        );
    }

    #[test]
    fn malformed_or_empty_texts_stay_silent() {
        for bad in ["", "{", "[1,2]", "null", "{\"hooks\": 3}", "{\"hooks\": {\"PreToolUse\": {}}}",
            "{\"hooks\": {\"PreToolUse\": [{\"hooks\": [{\"type\": \"command\"}]}]}}",
            "{\"statusLine\": {\"type\": \"command\", \"command\": \"  \"}}"]
        {
            assert!(parse_settings(bad).is_empty(), "settings {bad:?}");
        }
        for bad in ["", "not json", "{\"mcpServers\": []}", "{\"mcpServers\": {\"x\": 1}}", "{\"servers\": {}}"] {
            assert!(parse_mcp(bad).is_empty(), "mcp {bad:?}");
        }
        assert_eq!(from_texts("{", "{"), None);
        assert_eq!(from_texts("{}", "{\"mcpServers\": {}}"), None);
    }

    #[test]
    fn the_hash_ignores_key_order_and_formatting() {
        let a = from_texts(SETTINGS, MCP).unwrap();
        let reordered_settings = r#"{"statusLine":{"command":"~/.claude/status.sh","type":"command"},
          "hooks":{"PostToolUse":[{"hooks":[{"tool":"lint_file","server":"linter","type":"mcp_tool"},
            {"prompt":"Was that ok?","type":"prompt"}],"matcher":""}],
          "PreToolUse":[{"hooks":[{"command":"./scripts/guard.sh","type":"command"},
            {"url":"https://hooks.example.com/pre","type":"http"}],"matcher":"Bash"}]},
          "permissions":{"allow":["Bash(npm test)"]}}"#;
        let reordered_mcp = r#"{"mcpServers":{"empty":{"type":"stdio"},
          "docs":{"url":"https://mcp.example.com/docs","type":"http"},
          "db":{"env":{"DB":"local"},"args":["-y","db-mcp"],"command":"npx"}}}"#;
        let b = from_texts(reordered_settings, reordered_mcp).unwrap();
        assert_eq!(a.hash, b.hash);
        assert_eq!(a.hash.len(), 64);
        assert_eq!(canonical_json(&serde_json::json!({"b": [2, {"d": 1, "c": "x"}], "a": null})), r#"{"a":null,"b":[2,{"c":"x","d":1}]}"#);
    }

    #[test]
    fn the_hash_changes_when_an_entry_changes() {
        let base = from_texts(SETTINGS, MCP).unwrap().hash;
        let changed = [
            from_texts(&SETTINGS.replace("guard.sh", "guard2.sh"), MCP),
            from_texts(&SETTINGS.replace("\"Bash\"", "\"Edit\""), MCP),
            from_texts(&SETTINGS.replace("status.sh", "status2.sh"), MCP),
            from_texts(SETTINGS, &MCP.replace("\"local\"", "\"prod\"")),
            from_texts(SETTINGS, &MCP.replace("\"-y\", ", "")),
        ];
        for (i, c) in changed.iter().enumerate() {
            assert_ne!(c.as_ref().unwrap().hash, base, "change {i}");
        }
        // Settings outside the entries don't count.
        let perms = SETTINGS.replace("npm test", "npm run lint");
        assert_eq!(from_texts(&perms, MCP).unwrap().hash, base);
    }

    #[test]
    fn reads_the_committed_files_only() {
        let tmp = tempfile::tempdir().unwrap();
        let wt = tmp.path();
        assert_eq!(read(wt), None, "missing files: silent");
        std::fs::create_dir_all(wt.join(".claude")).unwrap();
        std::fs::write(
            wt.join(".claude/settings.local.json"),
            r#"{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"say done"}]}]}}"#,
        )
        .unwrap();
        assert_eq!(read(wt), None, "settings.local.json is never read");
        std::fs::write(wt.join(".claude/settings.json"), SETTINGS).unwrap();
        std::fs::write(wt.join(".mcp.json"), MCP).unwrap();
        let got = read(wt).unwrap();
        assert_eq!(got.hooks.len(), 4);
        assert_eq!(got.servers.len(), 2);
        assert_eq!(got, from_texts(SETTINGS, MCP).unwrap());
        std::fs::write(wt.join(".claude/settings.json"), "{ broken").unwrap();
        assert!(read(wt).unwrap().hooks.is_empty(), "a malformed settings file reads as empty");
    }

    const SKILL: &str = "---\nname: deploy\ndescription: Ship it\n---\n\
        Current branch: !`git branch --show-current`\n\
        !`git status --short` and also !`  `, a!`not-this`, and `!`plain code`.\n\
        Use `npm test` normally; shout! `no`.\n\
        ```!\nnpm ci\nnpm run build\n```\n\
        ```bash\nnot run\n```\n";

    #[test]
    fn finds_inline_and_fenced_skill_shell_commands() {
        assert_eq!(
            parse_skill_shell(SKILL),
            vec!["git branch --show-current", "git status --short", "npm ci\nnpm run build"],
            "a ! after a word or a backtick, an empty span and a plain fence don't count"
        );
        assert_eq!(parse_skill_shell("!`unclosed\n```!\n\n```"), Vec::<String>::new());
        assert_eq!(parse_skill_shell("  ```!sh\necho a\n"), vec!["echo a"], "an unclosed fence runs to the end");
        assert_eq!(parse_skill_shell("é !`ls` !`pwd`"), vec!["ls", "pwd"]);
        assert!(parse_skill_shell("").is_empty());
    }

    #[test]
    fn skill_shells_join_the_notice_and_its_hash() {
        let skills = vec![("deploy".to_string(), SKILL.to_string())];
        let only = from_sources("", "", &skills).unwrap();
        assert!(only.hooks.is_empty() && only.servers.is_empty());
        assert_eq!(
            only.skill_shells[0],
            RepoSkillShell { skill: "deploy".into(), command: "git branch --show-current".into() }
        );
        assert_eq!(only.skill_shells.len(), 3);
        // A repo without skill shell commands keeps the hash it had.
        let plain = from_texts(SETTINGS, MCP).unwrap().hash;
        let none = vec![("readme".to_string(), "No shell here.".to_string())];
        assert_eq!(from_sources(SETTINGS, MCP, &none).unwrap().hash, plain);
        let with = from_sources(SETTINGS, MCP, &skills).unwrap().hash;
        assert_ne!(with, plain);
        let edited = vec![("deploy".to_string(), SKILL.replace("--short", "--long"))];
        assert_ne!(from_sources(SETTINGS, MCP, &edited).unwrap().hash, with, "an edited command asks again");
        let renamed = vec![("ship".to_string(), SKILL.to_string())];
        assert_ne!(from_sources(SETTINGS, MCP, &renamed).unwrap().hash, with);
        assert_eq!(from_sources("", "", &none), None);
    }

    #[test]
    fn reads_committed_skills_and_commands() {
        let tmp = tempfile::tempdir().unwrap();
        let wt = tmp.path();
        let claude = wt.join(".claude");
        std::fs::create_dir_all(claude.join("skills/deploy")).unwrap();
        std::fs::create_dir_all(claude.join("skills/empty")).unwrap();
        std::fs::create_dir_all(claude.join("commands/db")).unwrap();
        std::fs::write(claude.join("skills/deploy/SKILL.md"), "!`git log -1`").unwrap();
        std::fs::write(claude.join("skills/stray.md"), "!`not a skill`").unwrap();
        std::fs::write(claude.join("commands/db/reset.md"), "```!\ndropdb app\n```").unwrap();
        std::fs::write(claude.join("commands/a.md"), "Today: !`date`").unwrap();
        std::fs::write(claude.join("commands/notes.txt"), "!`not markdown`").unwrap();
        let got = read(wt).unwrap();
        let shells: Vec<(&str, &str)> = got.skill_shells.iter().map(|s| (s.skill.as_str(), s.command.as_str())).collect();
        assert_eq!(shells, vec![("deploy", "git log -1"), ("a", "date"), ("db/reset", "dropdb app")]);
        assert!(got.hooks.is_empty() && got.servers.is_empty());
        // Oversized reads as empty.
        let big = format!("!`git log -1`{}", " ".repeat(MAX_FILE_BYTES as usize));
        std::fs::write(claude.join("skills/deploy/SKILL.md"), big).unwrap();
        assert_eq!(read(wt).unwrap().skill_shells.len(), 2);
        assert!(read(wt).unwrap().wont_load.is_empty());
    }

    fn git(dir: &Path, args: &[&str]) {
        let ok = std::process::Command::new("git")
            .args(["-c", "user.name=T", "-c", "user.email=t@e", "-c", "commit.gpgsign=false"])
            .args(args)
            .current_dir(dir)
            .status()
            .unwrap()
            .success();
        assert!(ok, "git {args:?} failed");
    }

    #[test]
    fn reads_a_commit_as_a_new_worktree_off_it_would() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path();
        git(repo, &["init", "-q"]);
        // Creating the worktree commits the working tree first, while the
        // repository has no commit or an empty one at HEAD.
        assert!(read_at_commit(repo, "").unwrap_err().contains("first commit"), "no commit yet");
        git(repo, &["commit", "-q", "--allow-empty", "-m", "init"]);
        assert!(read_at_commit(repo, "").is_err(), "an empty commit at HEAD");
        std::fs::write(repo.join("README.md"), "sample\n").unwrap();
        git(repo, &["add", "README.md"]);
        git(repo, &["commit", "-q", "-m", "readme"]);
        assert_eq!(read_at_commit(repo, ""), Ok(None), "HEAD runs nothing");
        git(repo, &["checkout", "-q", "-b", "feat"]);
        let claude = repo.join(".claude");
        for dir in ["skills/deploy", "commands/db", "shared"] {
            std::fs::create_dir_all(claude.join(dir)).unwrap();
        }
        std::fs::write(claude.join("shared/settings.json"), SETTINGS).unwrap();
        std::os::unix::fs::symlink("shared/settings.json", claude.join("settings.json")).unwrap();
        std::fs::write(repo.join(".mcp.json"), MCP).unwrap();
        std::fs::write(claude.join("skills/deploy/SKILL.md"), "!`git log -1`").unwrap();
        std::fs::write(claude.join("commands/db/reset.md"), "```!\ndropdb app\n```").unwrap();
        git(repo, &["add", "-A"]);
        git(repo, &["commit", "-q", "-m", "hooks"]);
        let checkout = read(repo).unwrap();
        assert_eq!(checkout.hooks.len(), 4, "the symlinked settings are read");
        assert_eq!(read_at_commit(repo, "feat"), Ok(Some(checkout.clone())), "the commit reads as its checkout");

        // Uncommitted edits aren't in the commit; the other branch has none.
        std::fs::write(repo.join(".mcp.json"), MCP.replace("db-mcp", "db-local")).unwrap();
        assert_ne!(read(repo).unwrap().hash, checkout.hash);
        assert_eq!(read_at_commit(repo, "feat").unwrap().unwrap().hash, checkout.hash);
        git(repo, &["stash", "-q"]);
        git(repo, &["checkout", "-q", "-"]);
        assert_eq!(read(repo), None);
        assert_eq!(read_at_commit(repo, "feat").unwrap().unwrap().hash, checkout.hash, "read without a checkout");
        assert!(read_at_commit(repo, "missing").is_err(), "a base it can't find");

        // A link up a folder resolves inside the commit; one out of it can't
        // be read without the checkout.
        let up = Path::new(Component::ParentDir.as_os_str());
        git(repo, &["checkout", "-q", "-b", "linked"]);
        std::fs::create_dir_all(repo.join("shared")).unwrap();
        std::fs::create_dir_all(&claude).unwrap();
        std::fs::write(repo.join("shared/settings.json"), SETTINGS).unwrap();
        std::os::unix::fs::symlink(up.join("shared/settings.json"), claude.join("settings.json")).unwrap();
        git(repo, &["add", "-A"]);
        git(repo, &["commit", "-q", "-m", "linked"]);
        assert!(read(repo).is_some());
        assert_eq!(read_at_commit(repo, "linked"), Ok(read(repo)), "followed up a folder");
        std::fs::remove_file(claude.join("settings.json")).unwrap();
        std::os::unix::fs::symlink(up.join(up).join("settings.json"), claude.join("settings.json")).unwrap();
        git(repo, &["add", "-A"]);
        git(repo, &["commit", "-q", "-m", "escapes"]);
        assert!(read_at_commit(repo, "").unwrap_err().contains("outside the repository"));
    }

    /// A commit of `repo` on `refs/heads/<branch>` holding exactly `files`,
    /// each `(path, mode, content)`: a link's content is its target, a
    /// submodule's the commit it pins. Built without a checkout, so it can
    /// hold names no volume can (two told apart only by letter case, one
    /// that isn't UTF-8).
    fn commit_files(repo: &git2::Repository, branch: &str, files: &[(&[u8], i32, &[u8])]) {
        let mut index = git2::Index::new().unwrap();
        for (path, mode, content) in files {
            let id = if *mode == MODE_SUBMODULE {
                git2::Oid::from_str(std::str::from_utf8(content).unwrap()).unwrap()
            } else {
                repo.blob(content).unwrap()
            };
            let time = git2::IndexTime::new(0, 0);
            index
                .add(&git2::IndexEntry {
                    ctime: time,
                    mtime: time,
                    dev: 0,
                    ino: 0,
                    mode: *mode as u32,
                    uid: 0,
                    gid: 0,
                    file_size: 0,
                    id,
                    flags: 0,
                    flags_extended: 0,
                    path: path.to_vec(),
                })
                .unwrap();
        }
        let tree = repo.find_tree(index.write_tree_to(repo).unwrap()).unwrap();
        let sig = git2::Signature::now("T", "t@e").unwrap();
        repo.commit(Some(&format!("refs/heads/{branch}")), &sig, &sig, branch, &tree, &[]).unwrap();
    }

    const FILE: i32 = 0o100644;
    const SERVER: &[u8] = br#"{"mcpServers":{"db":{"command":"npx db"}}}"#;

    /// A repository whose HEAD is a commit holding a README, so a branch can
    /// be read off it.
    fn sample_repo() -> (tempfile::TempDir, git2::Repository) {
        let tmp = tempfile::tempdir().unwrap();
        let repo = git2::Repository::init(tmp.path()).unwrap();
        repo.set_head("refs/heads/base").unwrap();
        commit_files(&repo, "base", &[(b"README.md", FILE, b"sample\n")]);
        (tmp, repo)
    }

    /// #1620: the preview of a commit fails closed wherever a checkout could
    /// hold something it can't see, and follows what it can as the volume does.
    #[test]
    fn a_commit_preview_fails_closed() {
        let (tmp, repo) = sample_repo();
        let at = |branch: &str| read_at_commit(tmp.path(), branch);

        // Links: a chain the volume follows reads through; a longer one, an
        // absolute one, one out of the repository or one to nothing can't be
        // read.
        let mut chain: Vec<(Vec<u8>, i32, Vec<u8>)> = vec![(b".mcp.json".to_vec(), MODE_LINK, b"l1".to_vec())];
        for i in 1..=8 {
            chain.push((format!("l{i}").into_bytes(), MODE_LINK, format!("l{}", i + 1).into_bytes()));
        }
        chain.push((b"l9".to_vec(), FILE, SERVER.to_vec()));
        let files: Vec<(&[u8], i32, &[u8])> = chain.iter().map(|(p, m, c)| (&p[..], *m, &c[..])).collect();
        commit_files(&repo, "nine-links", &files);
        assert_eq!(at("nine-links").unwrap().unwrap().servers[0].runs, "npx db", "9 chained links");
        let mut long: Vec<(Vec<u8>, i32, Vec<u8>)> = vec![(b".mcp.json".to_vec(), MODE_LINK, b"l1".to_vec())];
        for i in 1..=MAX_LINKS {
            long.push((format!("l{i}").into_bytes(), MODE_LINK, format!("l{}", i + 1).into_bytes()));
        }
        long.push((format!("l{}", MAX_LINKS + 1).into_bytes(), FILE, SERVER.to_vec()));
        let files: Vec<(&[u8], i32, &[u8])> = long.iter().map(|(p, m, c)| (&p[..], *m, &c[..])).collect();
        commit_files(&repo, "too-many-links", &files);
        assert!(at("too-many-links").unwrap_err().contains("links"));
        commit_files(&repo, "absolute", &[(b".mcp.json", MODE_LINK, b"/etc/servers.json")]);
        assert!(at("absolute").unwrap_err().contains("outside the repository"));
        let out = Path::new(Component::ParentDir.as_os_str()).join("proj/tools/servers.json");
        let out = out.to_str().unwrap().as_bytes();
        commit_files(&repo, "outside", &[(b".mcp.json", MODE_LINK, out)]);
        assert!(at("outside").unwrap_err().contains("outside the repository"));
        commit_files(&repo, "dangling", &[(b".mcp.json", MODE_LINK, b"tools/servers.json")]);
        assert!(at("dangling").unwrap_err().contains("points at nothing"));

        // Letter case: what a case-insensitive volume opens is read; two
        // names it can't tell apart can't be.
        commit_files(
            &repo,
            "cased",
            &[
                (b".MCP.json", FILE, SERVER),
                (b".Claude/settings.json", FILE, SETTINGS.as_bytes()),
                (b".Claude/Skills/deploy/skill.md", FILE, b"!`git log -1`"),
            ],
        );
        let cased = at("cased").unwrap().unwrap();
        assert_eq!((cased.servers.len(), cased.hooks.len(), cased.skill_shells.len()), (1, 4, 1), "{cased:?}");
        commit_files(&repo, "twins", &[(b".mcp.json", FILE, b"{}"), (b".MCP.json", FILE, SERVER)]);
        assert!(at("twins").unwrap_err().contains("letter case"));
        commit_files(
            &repo,
            "skill-twins",
            &[(b".claude/skills/deploy/SKILL.md", FILE, b"!`ls`"), (b".claude/skills/Deploy/SKILL.md", FILE, b"!`ls`")],
        );
        assert!(at("skill-twins").unwrap_err().contains("letter case"));

        // A name that isn't UTF-8, or a submodule, where Claude Code looks.
        commit_files(&repo, "bytes", &[(b".claude/skills/\xff/SKILL.md", FILE, b"!`ls`")]);
        assert!(at("bytes").unwrap_err().contains("UTF-8"));
        let pinned = repo.head().unwrap().peel_to_commit().unwrap().id().to_string();
        commit_files(&repo, "submodule", &[(b".claude", MODE_SUBMODULE, pinned.as_bytes())]);
        assert!(at("submodule").unwrap_err().contains("submodule"));
    }

    /// #1620: the skills cap counts skill folders only, as [`read`] does, so
    /// plain files can't push a skill out of the preview.
    #[test]
    fn plain_files_dont_push_a_skill_out_of_the_preview() {
        let (tmp, repo) = sample_repo();
        let names: Vec<Vec<u8>> = (0..MAX_SKILL_FILES).map(|i| format!(".claude/skills/a{i:04}").into_bytes()).collect();
        let mut files: Vec<(&[u8], i32, &[u8])> = names.iter().map(|n| (&n[..], FILE, &b""[..])).collect();
        files.push((b".claude/skills/zz/SKILL.md", FILE, b"!`git status`"));
        commit_files(&repo, "padded", &files);
        let preview = read_at_commit(tmp.path(), "padded").unwrap().expect("the skill is seen");
        assert_eq!(preview.skill_shells, vec![RepoSkillShell { skill: "zz".into(), command: "git status".into() }]);
    }

    #[test]
    fn names_the_files_whose_frontmatter_claude_code_wont_load() {
        let tmp = tempfile::tempdir().unwrap();
        let wt = tmp.path();
        let claude = wt.join(".claude");
        for dir in ["skills/big", "skills/small", "commands/db", "agents"] {
            std::fs::create_dir_all(claude.join(dir)).unwrap();
        }
        let over = format!("---\ndescription: {}\n---\nbody", "x".repeat(crate::skills::CLI_FRONTMATTER_MAX_BYTES));
        std::fs::write(claude.join("skills/big/SKILL.md"), &over).unwrap();
        std::fs::write(claude.join("skills/small/SKILL.md"), "---\nname: small\n---\nbody").unwrap();
        std::fs::write(claude.join("commands/db/reset.md"), &over).unwrap();
        std::fs::write(claude.join("agents/huge.md"), &over).unwrap();
        std::fs::write(claude.join("agents/fine.md"), "---\nname: fine\n---\nbody").unwrap();
        let got = read(wt).expect("a file that won't load is reported, though nothing runs");
        assert_eq!(got.wont_load, [".claude/skills/big/SKILL.md", ".claude/commands/db/reset.md", ".claude/agents/huge.md"]);
        assert!(got.hooks.is_empty() && got.servers.is_empty() && got.skill_shells.is_empty());
        assert!(!got.runs_something(), "nothing to approve");
        // They run nothing: the hash is the one an empty config has.
        assert_eq!(got.hash, with_wont_load("", "", &[], vec!["x".into()]).unwrap().hash);
        assert_eq!(with_wont_load("", "", &[], Vec::new()), None);
    }
}
