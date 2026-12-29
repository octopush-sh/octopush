//! Git operations for project and workspace management.

use crate::error::{AppError, AppResult};
use git2::{Repository, StatusOptions, WorktreeAddOptions};
use serde::Serialize;
use std::path::{Path, PathBuf};

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct GitStatus {
    pub branch: Option<String>,
    pub changed_files: Vec<FileChange>,
    pub ahead: usize,
    pub behind: usize,
    /// Whether the current branch has an upstream tracking branch configured.
    /// `false` means the branch has never been pushed — Publish needs to
    /// `--set-upstream` to create it.
    pub has_upstream: bool,
    /// Count of files with an unresolved merge conflict.
    pub conflicted: usize,
    /// False when ahead/behind couldn't be computed in time (huge-graph timeout);
    /// the Review Companion shows "—" rather than a misleading "Up to date".
    pub ahead_behind_known: bool,
    /// The in-progress multi-step operation, if any: "merge" or "rebase".
    /// None when the repo is in its normal state.
    pub operation: Option<String>,
    /// The commit HEAD points at, as a hex oid. None on an unborn branch.
    /// A commit, reset, merge or cherry-pick moves it even when the branch
    /// has no upstream and the tree ends up clean again.
    pub head: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct FileChange {
    pub path: String,
    pub status: String,
    /// The file has changes in the index (staged for commit).
    pub staged: bool,
    /// The file has unstaged worktree modifications.
    pub unstaged: bool,
    /// The file is in an unresolved merge-conflict (unmerged index) state.
    pub conflicted: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PullOutcome { pub kind: PullKind, pub output: String }

#[derive(Serialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub enum PullKind { Ok, Diverged, Conflict, Error }

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContinueOutcome { pub kind: ContinueKind, pub output: String }

#[derive(Serialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub enum ContinueKind { Ok, MoreConflicts, Error }

/// Classify a `git merge|rebase --continue` result from its exit success +
/// combined output. Pure. MoreConflicts = the next step of a multi-commit
/// rebase hit conflicts (the resolution section should persist).
pub fn classify_continue(success: bool, combined: &str) -> ContinueKind {
    let s = combined.to_lowercase();
    if success {
        ContinueKind::Ok
    } else if s.contains("conflict") || s.contains("could not apply") {
        ContinueKind::MoreConflicts
    } else {
        ContinueKind::Error
    }
}

/// Classify a `git pull` result from its exit success + combined output. Pure.
pub fn classify_pull(success: bool, combined: &str) -> PullKind {
    let s = combined.to_lowercase();
    if success {
        PullKind::Ok
    } else if s.contains("not possible to fast-forward") || s.contains("divergent") || s.contains("have diverged") {
        PullKind::Diverged
    } else if s.contains("conflict") || s.contains("automatic merge failed") || s.contains("could not apply") {
        PullKind::Conflict
    } else {
        PullKind::Error
    }
}

/// Map a libgit2 repository state to the operation name the UI cares about.
/// `cherry-pick` slots into the same continue/abort machinery: both
/// `git cherry-pick --continue` and `--abort` are valid verbs.
fn state_to_operation(state: git2::RepositoryState) -> Option<&'static str> {
    match state {
        git2::RepositoryState::Merge => Some("merge"),
        git2::RepositoryState::Rebase
        | git2::RepositoryState::RebaseInteractive
        | git2::RepositoryState::RebaseMerge => Some("rebase"),
        git2::RepositoryState::CherryPick
        | git2::RepositoryState::CherryPickSequence => Some("cherry-pick"),
        _ => None,
    }
}

/// The in-progress multi-step operation ("merge" or "rebase"), if any.
/// Cheap: `repo.state()` is a flag read (checks for MERGE_HEAD / rebase
/// directories) — no graph walk.
pub fn operation_state(path: &Path) -> AppResult<Option<&'static str>> {
    let repo = open_repo(path)?;
    Ok(state_to_operation(repo.state()))
}

pub fn init_repo(path: &Path) -> AppResult<()> {
    Repository::init(path).map_err(|e| AppError::Other(format!("git init: {e}")))?;
    Ok(())
}

/// Is `name` a legal local git branch name (e.g. `feat/Foo`, `JIRA-123`)? Used
/// to validate an explicit branch from the MCP before we use it verbatim, so we
/// reject nonsense without silently mangling valid mixed-case / slashed names.
pub fn is_valid_branch_name(name: &str) -> bool {
    let name = name.trim();
    if name.is_empty() {
        return false;
    }
    // Reject control bytes (incl. NUL) up front: git2's `is_valid_name` builds a
    // CString and PANICS on an interior NUL, which would take down the whole
    // (single-threaded) octopush-mcp process.
    if name.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return false;
    }
    git2::Reference::is_valid_name(&format!("refs/heads/{name}"))
}

/// A filesystem-safe, single-component name derived from a branch, used for BOTH
/// the libgit2 metadata slot (`.git/worktrees/<name>`) and the working-tree
/// directory basename (`.octopus-worktrees/<name>`). Neither may contain path
/// separators — otherwise a slashed branch like `feat/Foo` would nest dirs
/// (`.git/worktrees/feat/Foo`, `.octopus-worktrees/feat/foo`), which both fails
/// to `mkdir` and lets a later `feat` workspace `rm -rf` the nested checkout. The
/// name is purely an internal id (the real branch is attached via the ref), so
/// we flatten it: keep ASCII alphanumerics, `-`, `_`, `.`; turn anything else
/// (slashes, spaces, …) into `-`; collapse and trim.
pub fn slot_name_for(branch: &str) -> String {
    let mut out = String::with_capacity(branch.len());
    let mut prev_dash = false;
    for ch in branch.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '.' {
            out.push(ch);
            prev_dash = false;
        } else if !prev_dash {
            out.push('-');
            prev_dash = true;
        }
    }
    let trimmed = out.trim_matches('-');
    // A leading '.' is illegal for a git worktree name; fall back if we emptied it.
    let trimmed = trimmed.trim_start_matches('.');
    if trimmed.is_empty() { "workspace".to_string() } else { trimmed.to_string() }
}

pub fn open_repo(path: &Path) -> AppResult<Repository> {
    Repository::open(path).map_err(|e| AppError::Other(format!("git open: {e}")))
}

pub fn current_branch(repo: &Repository) -> Option<String> {
    repo.head().ok()?.shorthand().ok().map(String::from)
}

pub fn is_git_repo(path: &Path) -> bool {
    Repository::open(path).is_ok()
}

/// Return the name of the default branch, or None if the repo has no commits.
pub fn default_branch(path: &Path) -> AppResult<Option<String>> {
    let repo = open_repo(path)?;
    let result = match repo.head() {
        Ok(head) => head.shorthand().ok().map(String::from),
        Err(_) => None, // Empty repo — no HEAD
    };
    Ok(result)
}

/// The repository's real default branch — what pull requests target — as
/// opposed to `default_branch`, which is only the checked-out HEAD. Read from
/// `origin/HEAD`; without one, a local or origin `main`, then `master`.
/// `None` when none of these exist.
pub fn repo_default_branch(path: &Path) -> Option<String> {
    let repo = open_repo(path).ok()?;
    if let Ok(r) = repo.find_reference("refs/remotes/origin/HEAD") {
        if let Some(name) = r.symbolic_target().ok().flatten().and_then(|t| t.strip_prefix("refs/remotes/origin/")) {
            return Some(name.to_string());
        }
    }
    ["main", "master"]
        .iter()
        .find(|n| {
            repo.find_branch(n, git2::BranchType::Local).is_ok()
                || repo.find_reference(&format!("refs/remotes/origin/{n}")).is_ok()
        })
        .map(|n| n.to_string())
}

/// Local branch names: the repo's default (HEAD) branch first, the rest
/// alphabetical (case-insensitive). Used by the workspace creator's base picker.
pub fn list_branches(path: &Path) -> AppResult<Vec<String>> {
    let repo = open_repo(path)?;
    let default = default_branch(path)?;
    let mut names: Vec<String> = repo
        .branches(Some(git2::BranchType::Local))
        .map_err(|e| AppError::Other(format!("list branches: {e}")))?
        .filter_map(|b| b.ok())
        .filter_map(|(b, _)| b.name().ok().flatten().map(String::from))
        .collect();
    names.sort_by_key(|n| n.to_lowercase());
    // Promote the default branch only if it's a real local branch — a detached
    // HEAD reports "HEAD" as the default, which must not become a phantom entry.
    if let Some(def) = default {
        if names.iter().any(|n| n == &def) {
            names.retain(|n| n != &def);
            names.insert(0, def);
        }
    }
    Ok(names)
}

/// Remote-tracking branch names, alphabetical (case-insensitive). Names come
/// fully qualified after the `refs/remotes/` prefix — `origin/dev`, not `dev` —
/// so they can be passed straight to `create_branch` as a base. Symbolic
/// `*/HEAD` entries are excluded: they duplicate the remote's default branch.
pub fn list_remote_branches(path: &Path) -> AppResult<Vec<String>> {
    let repo = open_repo(path)?;
    let mut names: Vec<String> = repo
        .branches(Some(git2::BranchType::Remote))
        .map_err(|e| AppError::Other(format!("list remote branches: {e}")))?
        .filter_map(|b| b.ok())
        .filter_map(|(b, _)| b.name().ok().flatten().map(String::from))
        .filter(|n| !n.ends_with("/HEAD"))
        .collect();
    names.sort_by_key(|n| n.to_lowercase());
    Ok(names)
}

/// Resolve the base branch for a new workspace: an explicit non-blank choice
/// wins; otherwise the repo's default branch; empty repos with no choice error.
pub fn resolve_base(from_branch: &str, default: Option<String>) -> AppResult<String> {
    let explicit = from_branch.trim();
    if !explicit.is_empty() {
        return Ok(explicit.to_string());
    }
    default.ok_or_else(|| AppError::Other("repository has no branches yet".into()))
}

/// Stage `paths` (relative to the repository at `path`, matched literally)
/// even when an ignore rule matches them, the user's global one included, as
/// `git add -f` does. Genesis stages a template's seed files this way before
/// the baseline commit (#1318), so the baseline always holds them.
pub fn stage_forced(path: &Path, paths: &[&str]) -> AppResult<()> {
    if paths.is_empty() {
        return Ok(());
    }
    let repo = open_repo(path)?;
    let mut index = repo.index().map_err(|e| AppError::Other(format!("open index: {e}")))?;
    // `add_path` (libgit2's `git_index_add_bypath`) adds the file without
    // looking at ignore rules; `add_all` with FORCE doesn't descend into an
    // ignored folder.
    for p in paths {
        index.add_path(Path::new(p)).map_err(|e| AppError::Other(format!("add {p}: {e}")))?;
    }
    index.write().map_err(|e| AppError::Other(format!("write index: {e}")))?;
    Ok(())
}

/// Ensure the repo has at least one commit AND that commit captures whatever
/// files live in the working tree. Handles three scenarios:
///   (a) No HEAD yet → stage everything, create the initial commit.
///   (b) HEAD exists but its tree is empty (e.g. left over from an older
///       Octopush bug that ran an empty initial commit on `open_project`)
///       AND files are sitting on disk → amend the HEAD commit so it
///       contains those files. Worktrees branched off `main` then inherit
///       them.
///   (c) HEAD exists with a non-empty tree → do nothing. We never touch a
///       real codebase's history.
pub fn ensure_initial_commit(path: &Path) -> AppResult<()> {
    let repo = open_repo(path)?;

    // Decide whether we need to write/amend an initial commit.
    enum Action {
        Skip,
        FreshCommit,
        AmendEmptyHead,
    }
    let action = match repo.head() {
        Err(_) => Action::FreshCommit,
        Ok(head_ref) => {
            let head_commit = head_ref
                .peel_to_commit()
                .map_err(|e| AppError::Other(format!("peel HEAD: {e}")))?;
            let head_tree = head_commit
                .tree()
                .map_err(|e| AppError::Other(format!("HEAD tree: {e}")))?;
            if head_tree.len() == 0 {
                Action::AmendEmptyHead
            } else {
                Action::Skip
            }
        }
    };
    if matches!(action, Action::Skip) {
        return Ok(());
    }

    let sig = repo
        .signature()
        .or_else(|_| git2::Signature::now("Octopush", "octopush@localhost"))
        .map_err(|e| AppError::Other(format!("git signature: {e}")))?;

    // Stage any existing files. add_all with "*" respects .gitignore but
    // sweeps everything else into the index.
    let mut index = repo
        .index()
        .map_err(|e| AppError::Other(format!("open index: {e}")))?;
    index
        .add_all(["*"].iter(), git2::IndexAddOption::DEFAULT, None)
        .map_err(|e| AppError::Other(format!("add_all: {e}")))?;
    index
        .write()
        .map_err(|e| AppError::Other(format!("write index: {e}")))?;
    let tree_id = index
        .write_tree()
        .map_err(|e| AppError::Other(format!("write tree: {e}")))?;
    let tree = repo
        .find_tree(tree_id)
        .map_err(|e| AppError::Other(format!("find tree: {e}")))?;

    match action {
        Action::FreshCommit => {
            repo.commit(Some("HEAD"), &sig, &sig, "Initial commit", &tree, &[])
                .map_err(|e| AppError::Other(format!("initial commit: {e}")))?;
        }
        Action::AmendEmptyHead => {
            let head = repo
                .head()
                .map_err(|e| AppError::Other(format!("head: {e}")))?;
            let head_commit = head
                .peel_to_commit()
                .map_err(|e| AppError::Other(format!("peel HEAD: {e}")))?;
            head_commit
                .amend(
                    Some("HEAD"),
                    Some(&sig),
                    Some(&sig),
                    None,
                    Some("Initial commit"),
                    Some(&tree),
                )
                .map_err(|e| AppError::Other(format!("amend HEAD: {e}")))?;
        }
        Action::Skip => unreachable!(),
    }

    Ok(())
}

/// Branch + changed files (incl. conflict flag) + cheap has_upstream. Does NOT do the
/// (potentially slow) ahead/behind graph walk — that's `ahead_behind`, timed at the
/// command layer.
pub fn status_files(path: &Path) -> AppResult<GitStatus> {
    let repo = open_repo(path)?;
    let branch = current_branch(&repo);
    let mut opts = StatusOptions::new();
    opts.include_untracked(true);
    let statuses = repo.statuses(Some(&mut opts))
        .map_err(|e| AppError::Other(format!("git status: {e}")))?;
    let changed_files: Vec<FileChange> = statuses.iter().map(|entry| {
        let path = entry.path().unwrap_or("").to_string();
        let st = entry.status();
        let conflicted = st.is_conflicted();
        let staged =
            st.is_index_new() || st.is_index_modified() || st.is_index_deleted()
            || st.is_index_renamed() || st.is_index_typechange();
        let unstaged =
            st.is_wt_new() || st.is_wt_modified() || st.is_wt_deleted()
            || st.is_wt_renamed() || st.is_wt_typechange();
        let status = if conflicted { "conflicted" }
            else if st.is_index_new() || st.is_wt_new() { "new" }
            else if st.is_index_modified() || st.is_wt_modified() { "modified" }
            else if st.is_index_deleted() || st.is_wt_deleted() { "deleted" }
            else if st.is_index_renamed() || st.is_wt_renamed() { "renamed" }
            else { "unknown" };
        FileChange { path, status: status.to_string(), staged, unstaged, conflicted }
    }).collect();
    let conflicted = changed_files.iter().filter(|f| f.conflicted).count();
    let has_upstream = repo
        .head().ok()
        .and_then(|h| h.shorthand().ok().map(|s| s.to_string()))
        .and_then(|name| repo.find_branch(&name, git2::BranchType::Local).ok())
        .map(|b| b.upstream().is_ok())
        .unwrap_or(false);
    let operation = state_to_operation(repo.state()).map(String::from);
    let head = repo.head().ok().and_then(|h| h.target()).map(|oid| oid.to_string());
    Ok(GitStatus {
        branch, changed_files, ahead: 0, behind: 0, has_upstream, conflicted,
        ahead_behind_known: false, operation, head,
    })
}

/// Ahead/behind vs the upstream (the slow graph walk). None if no upstream / can't compute.
pub fn ahead_behind(path: &Path) -> Option<(usize, usize)> {
    let repo = open_repo(path).ok()?;
    upstream_ahead_behind(&repo)
}

/// Fully-computed status (files + ahead/behind), synchronous. Convenience for tests/non-command callers.
pub fn get_status(path: &Path) -> AppResult<GitStatus> {
    let mut s = status_files(path)?;
    if let Some((a, b)) = ahead_behind(path) {
        s.ahead = a; s.behind = b;
    }
    s.ahead_behind_known = true;
    Ok(s)
}

/// Compact git signal for the rail: `(dirty, ahead, behind)`.
/// `dirty` is true when the worktree has any staged/unstaged/untracked change.
/// Thin wrapper over [`get_status`]; lives here so it can be unit-tested
/// against a temp repo without the Tauri command/DB layer.
pub fn dirty_ahead_behind(path: &Path) -> AppResult<(bool, usize, usize)> {
    let dirty = is_dirty(path)?;
    let repo = open_repo(path)?;
    let (ahead, behind) = upstream_ahead_behind(&repo).unwrap_or((0, 0));
    Ok((dirty, ahead, behind))
}

/// Fast "has any uncommitted change?" check. Unlike `get_status`, this does
/// NOT recurse into untracked directories — an untracked folder counts as a
/// single entry — so a directory of hundreds of untracked files costs one
/// stat instead of hundreds. Used for the rail's dirty indicator where only
/// the boolean matters.
pub fn is_dirty(path: &Path) -> AppResult<bool> {
    let repo = open_repo(path)?;
    let mut opts = StatusOptions::new();
    opts.include_untracked(true).recurse_untracked_dirs(false);
    let statuses = repo
        .statuses(Some(&mut opts))
        .map_err(|e| AppError::Other(format!("git status: {e}")))?;
    Ok(!statuses.is_empty())
}

/// Folders the project's own tooling rebuilds (dependencies, build output,
/// caches): an ignored path inside one is not the user's work.
const REBUILDABLE_DIRS: &[&str] = &[
    "node_modules", ".venv", "venv", "dist", "build", "target", ".next", ".cache", "__pycache__",
    ".pytest_cache", ".mypy_cache", ".ruff_cache", ".turbo", ".parcel-cache", ".gradle",
];

/// Whether an ignored path (libgit2 lists an ignored folder once, as `dir/`)
/// is rebuildable: inside or named like a `REBUILDABLE_DIRS` folder, or
/// Finder's `.DS_Store`. Pure.
pub fn is_rebuildable_ignored(path: &str) -> bool {
    let path = path.trim_end_matches('/');
    path.rsplit('/').next() == Some(".DS_Store") || path.split('/').any(|part| REBUILDABLE_DIRS.contains(&part))
}

/// Whether `rel` is the Claude Code settings file Octopush writes into its
/// worktrees (`claude_hooks::EXCLUDE_LINE`) and it holds nothing but
/// Octopush's own hooks, which restore writes again. Anything more in it
/// (Claude Code's "don't ask again" choices, say) makes it a local file, and
/// so does a file that can't be read or parsed.
pub fn is_hooks_only_settings(root: &Path, rel: &str) -> bool {
    if rel != crate::claude_hooks::EXCLUDE_LINE.trim_start_matches('/') {
        return false;
    }
    let Ok(text) = std::fs::read_to_string(root.join(rel)) else { return false };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(&text) else { return false };
    crate::agent_adapter::strip_claude_hooks(value).as_object().is_some_and(|o| o.is_empty())
}

/// The git-ignored paths in the worktree at `path` that archiving would
/// delete for good (a local env file, a local database): everything ignored
/// but `is_rebuildable_ignored` and `is_hooks_only_settings`. An ignored
/// folder counts once, as `dir/`, and only while it holds such a file
/// (`folder_holds_local_files`). Untracked folders are examined too: one
/// holding only ignored files (say `db/dev.sqlite` under `*.sqlite`) is
/// listed as `db/`, where skipping untracked folders would miss it. So a
/// `.claude/` folder holding nothing but Octopush's hooks is not listed, nor
/// is an empty folder (libgit2 reports both as ignored).
pub fn local_ignored_files(path: &Path) -> AppResult<Vec<String>> {
    let repo = open_repo(path)?;
    let mut opts = StatusOptions::new();
    opts.include_untracked(true)
        .recurse_untracked_dirs(false)
        .include_ignored(true)
        .recurse_ignored_dirs(false);
    let statuses = repo
        .statuses(Some(&mut opts))
        .map_err(|e| AppError::Other(format!("git status: {e}")))?;
    Ok(statuses
        .iter()
        .filter(|e| e.status().is_ignored())
        .filter_map(|e| e.path().ok().map(str::to_string))
        .filter(|p| !is_rebuildable_ignored(p) && !is_hooks_only_settings(path, p))
        .filter(|p| !p.ends_with('/') || folder_holds_local_files(path, p))
        .collect())
}

/// Entries `folder_holds_local_files` looks at before it gives up and says
/// the folder holds local files.
pub const LOCAL_FILES_WALK_CAP: usize = 2_000;

/// Whether the folder `rel` of the worktree at `root` holds a file, at any
/// depth, that is neither `is_rebuildable_ignored` nor
/// `is_hooks_only_settings`. Stops at the first one. Dependency and build
/// folders inside are skipped whole, not walked; a folder it can't read, or
/// with more than `LOCAL_FILES_WALK_CAP` other entries, counts as holding
/// one. Symlinks are not followed (they count as files).
fn folder_holds_local_files(root: &Path, rel: &str) -> bool {
    let mut stack = vec![root.join(rel)];
    let mut budget = LOCAL_FILES_WALK_CAP;
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else { return true };
        for entry in entries {
            let Ok(entry) = entry else { return true };
            let Ok(kind) = entry.file_type() else { return true };
            let path = entry.path();
            let inside = path.strip_prefix(root).ok().and_then(|p| p.to_str()).unwrap_or_default().to_string();
            if is_rebuildable_ignored(&inside) {
                continue;
            }
            if !kind.is_dir() && !is_hooks_only_settings(root, &inside) {
                return true;
            }
            if budget == 0 {
                return true;
            }
            budget -= 1;
            if kind.is_dir() {
                stack.push(path);
            }
        }
    }
    false
}

/// Return (ahead, behind) commits relative to the configured upstream of
/// HEAD. Returns None if no upstream is configured (e.g. a branch that has
/// never been pushed) or the comparison cannot be computed.
fn upstream_ahead_behind(repo: &Repository) -> Option<(usize, usize)> {
    let head = repo.head().ok()?;
    let branch_name = head.shorthand().ok()?;
    let branch = repo
        .find_branch(branch_name, git2::BranchType::Local)
        .ok()?;
    let upstream = branch.upstream().ok()?;
    let local_oid = head.target()?;
    let upstream_oid = upstream.get().target()?;
    repo.graph_ahead_behind(local_oid, upstream_oid).ok()
}

/// What [`freshest_branch`] found.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FreshBranch {
    pub branch: String,
    /// Whether it has the commit asked about; `None` when none was.
    pub has_commit: Option<bool>,
    /// The first of the others that has commits it doesn't: the two went
    /// separate ways.
    pub apart: Option<ApartBranch>,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApartBranch {
    pub branch: String,
    pub has_commit: Option<bool>,
}

/// The first of `branches` (local, or remote-tracking as `origin/x`), or a
/// later one that has all its commits and more. Of two that went separate ways
/// the earlier stays, and the other is named (`apart`). Also whether each has
/// `commit`; one that isn't in this repository is one it doesn't have. Local
/// reads only.
pub fn freshest_branch(path: &Path, branches: &[String], commit: Option<&str>) -> AppResult<FreshBranch> {
    let repo = open_repo(path)?;
    let tip = |name: &str| {
        repo.find_branch(name, git2::BranchType::Local)
            .or_else(|_| repo.find_branch(name, git2::BranchType::Remote))
            .and_then(|b| b.get().peel_to_commit())
            .map(|c| c.id())
            .map_err(|e| AppError::Other(format!("read branch '{name}': {e}")))
    };
    let ahead = |a: git2::Oid, of: git2::Oid| a != of && repo.graph_descendant_of(a, of).unwrap_or(false);
    let mut names = branches.iter();
    let first = names.next().ok_or_else(|| AppError::Other("no branch to read".into()))?;
    let mut best = (first, tip(first)?);
    let others: Vec<(&String, git2::Oid)> = names.filter_map(|n| Some((n, tip(n).ok()?))).collect();
    for (name, id) in &others {
        if ahead(*id, best.1) {
            best = (name, *id);
        }
    }
    let has = |tip: git2::Oid| commit.map(|c| git2::Oid::from_str(c).is_ok_and(|c| c == tip || ahead(tip, c)));
    let apart = others.iter().find(|(_, id)| *id != best.1 && !ahead(best.1, *id));
    Ok(FreshBranch {
        branch: best.0.clone(),
        has_commit: has(best.1),
        apart: apart.map(|(name, id)| ApartBranch { branch: name.to_string(), has_commit: has(*id) }),
    })
}

/// The commit at the first of `refs`, each a whole ref, that is there.
pub(crate) fn commit_at<'r>(repo: &'r Repository, refs: &[String]) -> Option<git2::Commit<'r>> {
    refs.iter().find_map(|r| repo.find_reference(r).ok()?.peel_to_commit().ok())
}

/// Whether a branch may be called `name` and mean only itself: one git can
/// have, and not the short form of a ref of another kind in `repo`.
pub fn is_plain_branch_name(repo: &Repository, name: &str) -> bool {
    let qualified = |prefix: &str| name.strip_prefix(prefix).is_some_and(|rest| rest.starts_with('/'));
    let remotes = repo.remotes().map(|r| r.iter().filter_map(|n| n.ok().flatten()).map(String::from).collect::<Vec<_>>());
    is_git_ref_arg(name)
        && !(is_hex_sha(name) && name.len() >= 40)
        && !(name.ends_with("HEAD") && name.bytes().all(|b| b.is_ascii_uppercase() || b == b'_'))
        && !["refs", "heads", "tags", "remotes"].iter().any(|p| qualified(p))
        && !remotes.unwrap_or_default().iter().any(|r| qualified(r) || r == name)
        && !["", "refs/", "refs/tags/"].iter().any(|p| repo.find_reference(&format!("{p}{name}")).is_ok())
}

/// Create `branch_name` from `from`, idempotently. Returns `true` if it created a
/// NEW branch, `false` if the branch already existed and was reused. Callers use
/// this to record whether Octopush owns the branch — so deleting the workspace
/// never deletes a branch a teammate (or an earlier checkout) already had.
pub fn create_branch(path: &Path, branch_name: &str, from: &str) -> AppResult<bool> {
    let repo = open_repo(path)?;
    // If branch already exists, reuse it (idempotent).
    if repo.find_reference(&format!("refs/heads/{branch_name}")).is_ok() {
        return Ok(false);
    }
    // A local branch wins; otherwise accept a remote-tracking base like
    // `origin/dev` so workspaces can branch off unfetched-locally work.
    let from_ref = repo.find_reference(&format!("refs/heads/{from}"))
        .or_else(|_| repo.find_reference(&format!("refs/remotes/{from}")))
        .map_err(|e| AppError::Other(format!(
            "base branch '{from}' not found (tried refs/heads/{from} and refs/remotes/{from}): {e}"
        )))?;
    let commit = from_ref.peel_to_commit()
        .map_err(|e| AppError::Other(format!("peel: {e}")))?;
    repo.branch(branch_name, &commit, false)
        .map_err(|e| AppError::Other(format!("create branch: {e}")))?;
    Ok(true)
}

/// Resolve `p` to a comparable absolute form. If `p` itself can't be
/// canonicalized because its leaf doesn't exist (e.g. a worktree whose directory
/// was already removed), canonicalize the PARENT and re-append the leaf so that
/// symlinked prefixes (macOS `/var` → `/private/var`) still compare equal.
fn canonical(p: &Path) -> PathBuf {
    if let Ok(c) = std::fs::canonicalize(p) {
        return c;
    }
    match (p.parent(), p.file_name()) {
        (Some(parent), Some(leaf)) if !parent.as_os_str().is_empty() => std::fs::canonicalize(parent)
            .map(|pc| pc.join(leaf))
            .unwrap_or_else(|_| p.to_path_buf()),
        _ => p.to_path_buf(),
    }
}

/// Is `path` currently a *valid, registered* worktree of `repo` (or the repo's
/// own main worktree)? Used so we never delete a real checkout — or the project
/// root — while clearing leftover directories.
fn is_live_worktree_at(repo: &Repository, path: &Path) -> bool {
    let target = canonical(path);
    if repo.workdir().is_some_and(|wd| canonical(wd) == target) {
        return true; // the main worktree (never listed by worktrees())
    }
    let Ok(names) = repo.worktrees() else { return false };
    names.iter().filter_map(|n| n.ok().flatten()).any(|name| {
        repo.find_worktree(name)
            .ok()
            .is_some_and(|wt| wt.validate().is_ok() && canonical(wt.path()) == target)
    })
}

/// If `branch` is checked out in a live worktree (incl. the main one), return
/// that worktree's path. Git allows a branch in only one worktree, so this is
/// how we detect "already in use" before trying — and failing — to make a second
/// checkout. Reuse of an *existing workspace* is handled one layer up (by branch
/// in the DB); this is purely the git-level guard.
pub fn live_worktree_on_branch(repo: &Repository, branch: &str) -> Option<PathBuf> {
    let on_branch = |dir: &Path| -> bool {
        let Ok(sub) = Repository::open(dir) else { return false };
        let Ok(head) = sub.head() else { return false };
        head.is_branch() && head.shorthand().ok() == Some(branch)
    };
    if let Some(wd) = repo.workdir() {
        if repo.head().ok().is_some_and(|h| h.is_branch() && h.shorthand().ok() == Some(branch)) {
            return Some(canonical(wd));
        }
    }
    let names = repo.worktrees().ok()?;
    for name in names.iter().filter_map(|n| n.ok().flatten()) {
        if let Ok(wt) = repo.find_worktree(name) {
            if wt.validate().is_ok() && on_branch(wt.path()) {
                return Some(canonical(wt.path()));
            }
        }
    }
    None
}

/// Create a worktree that checks out `branch` at `worktree_path`, and return that
/// path. `worktree_path` MUST be unique per workspace (callers derive it as
/// `.octopus-worktrees/<slug>-<id>`), so it can never collide with another
/// workspace's checkout — which is what lets this function stay simple and never
/// step aside onto, or delete, a directory that isn't this workspace's own.
///
/// libgit2 names the metadata slot `.git/worktrees/<name>`; we derive that name
/// from the (unique) path basename via `slot_name_for` so it's both filesystem-
/// safe (no `/`) and unique. A branch may be checked out in only one worktree, so
/// if it's already checked out elsewhere we return a clear error (the caller
/// handles reuse/adoption via the workspace DB before ever calling this).
pub fn create_worktree(repo_path: &Path, branch: &str, worktree_path: &Path) -> AppResult<PathBuf> {
    // Serialize worktree creation process-wide so two concurrent creates can't
    // race. Held only across the git work; never under the DB lock.
    static CREATE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _serialize = CREATE_LOCK.lock().unwrap_or_else(|e| e.into_inner());

    let repo = open_repo(repo_path)?;

    // Git constraint: the branch can live in only one worktree. If it's already
    // checked out, refuse clearly instead of producing a cryptic libgit2 error.
    if let Some(existing) = live_worktree_on_branch(&repo, branch) {
        return Err(AppError::Other(friendly_switch_error(
            branch,
            &format!("'{branch}' is already checked out at {}", existing.display()),
        )));
    }

    // The path is unique to this workspace. If it pre-exists it's this workspace's
    // own leftover from a failed attempt (the branch isn't checked out — see the
    // guard above — so it can't be a live checkout of it); clear it. We never
    // touch a path that isn't this workspace's.
    if worktree_path.exists() && !is_live_worktree_at(&repo, worktree_path) {
        let _ = std::fs::remove_dir_all(worktree_path);
    }

    // The slot name is derived from the unique path basename, so it's unique too.
    // Any pre-existing slot of that name is this workspace's stale leftover —
    // prune + remove it so libgit2 can claim the name.
    let slot_name = slot_name_for(
        worktree_path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(branch),
    );
    let slot = repo.path().join("worktrees").join(&slot_name);
    if slot.exists() {
        if let Ok(wt) = repo.find_worktree(&slot_name) {
            // Mirror the path guard above: never prune a slot that still backs a
            // LIVE worktree at a *different* path. Our path (and thus slot name) is
            // unique to this workspace, so this can only happen under an
            // astronomically unlikely id8 collision — but if it ever does, that's
            // another workspace's tree; refuse rather than delete its work.
            if wt.validate().is_ok()
                && wt.path().exists()
                && canonical(wt.path()) != canonical(worktree_path)
            {
                return Err(AppError::Other(format!(
                    "worktree slot '{slot_name}' already backs a live worktree at {} — refusing to overwrite it",
                    wt.path().display()
                )));
            }
            let mut prune_opts = git2::WorktreePruneOptions::new();
            prune_opts.valid(true);
            prune_opts.locked(true);
            prune_opts.working_tree(true);
            let _ = wt.prune(Some(&mut prune_opts));
        }
        let _ = std::fs::remove_dir_all(&slot);
    }

    std::fs::create_dir_all(worktree_path.parent().unwrap_or(worktree_path))?;

    // Attach the EXISTING branch ref so git2 doesn't try to create a new
    // refs/heads/<name> from the worktree slot name.
    let branch_ref = repo
        .find_reference(&format!("refs/heads/{branch}"))
        .map_err(|e| AppError::Other(format!("branch '{branch}' not found: {e}")))?;

    let mut opts = WorktreeAddOptions::new();
    opts.reference(Some(&branch_ref));

    let wt = repo.worktree(&slot_name, worktree_path, Some(&opts)).map_err(|e| {
        let msg = e.to_string();
        if msg.contains("already checked out") || msg.contains("already used by worktree") {
            AppError::Other(friendly_switch_error(branch, &msg))
        } else {
            AppError::Other(format!("create worktree: {msg}"))
        }
    })?;

    // Lock it, so `git worktree prune`/`remove` (and any tool going through git)
    // leave a crew's uncommitted work alone. Best-effort: an unlocked workspace
    // still works, and the launch sweep tries again.
    if let Err(e) = wt.lock(Some(&worktree_lock_reason(branch))) {
        tracing::warn!(error = %e, "could not lock the new worktree");
    }

    Ok(worktree_path.to_path_buf())
}

/// The reason git shows for a workspace's lock (`git worktree list --verbose`,
/// and the refusal of `git worktree remove`).
pub fn worktree_lock_reason(name: &str) -> String {
    format!("Octopush workspace {name}; archive it in Octopush to release")
}

/// Lock the linked worktree at `worktree_path` unless it is locked already;
/// `true` when this call locked it. Only linked worktrees are listed, so the
/// repo's own checkout is never locked; a slot whose directory is gone is left
/// unlocked, so git can still prune it.
pub fn lock_worktree(repo_path: &Path, worktree_path: &Path, name: &str) -> AppResult<bool> {
    let repo = open_repo(repo_path)?;
    let target = canonical(worktree_path);
    let Ok(names) = repo.worktrees() else { return Ok(false) };
    for slot in names.iter().filter_map(|n| n.ok().flatten()) {
        let Ok(wt) = repo.find_worktree(slot) else { continue };
        if canonical(wt.path()) != target || wt.validate().is_err() {
            continue;
        }
        if matches!(wt.is_locked(), Ok(git2::WorktreeLockStatus::Unlocked)) {
            wt.lock(Some(&worktree_lock_reason(name)))
                .map_err(|e| AppError::Other(format!("lock worktree: {e}")))?;
            return Ok(true);
        }
        return Ok(false);
    }
    Ok(false)
}

/// Prune the registry slot for the worktree living at `worktree_path`. We match
/// by PATH, not by name, because slot names are no longer guaranteed to equal
/// the branch (see `create_worktree`) — a previous name-based lookup would miss
/// a suffixed slot and leak it.
pub fn delete_worktree(repo_path: &Path, worktree_path: &Path) -> AppResult<()> {
    let repo = open_repo(repo_path)?;
    let target = canonical(worktree_path);
    let Ok(names) = repo.worktrees() else { return Ok(()) };
    for name in names.iter().filter_map(|n| n.ok().flatten()) {
        if let Ok(wt) = repo.find_worktree(name) {
            if canonical(wt.path()) == target {
                // Release Octopush's lock first, so a tree kept on disk after
                // an archive isn't left locked (the prune below would also
                // take a locked slot).
                let _ = wt.unlock();
                let mut opts = git2::WorktreePruneOptions::new();
                opts.valid(true);
                opts.locked(true);
                opts.working_tree(true);
                let _ = wt.prune(Some(&mut opts));
            }
        }
    }
    Ok(())
}

pub fn delete_branch(path: &Path, branch_name: &str) -> AppResult<()> {
    let repo = open_repo(path)?;
    if let Ok(mut branch) = repo.find_branch(branch_name, git2::BranchType::Local) {
        branch.delete().map_err(|e| AppError::Other(format!("delete branch: {e}")))?;
    }
    Ok(())
}

/// Past this a file isn't hashed for its id: libgit2 reads none that large
/// for a diff either.
const MAX_HASHED_BYTES: u64 = 512 * 1024 * 1024;

/// The git id of a file on disk, hashed again only once its size or its time
/// moved: Review reads the working diff every 3 s, and a folder of images is
/// a lot to hash each time.
fn disk_id(file: &Path) -> Option<git2::Oid> {
    type Seen = std::collections::HashMap<PathBuf, (u64, std::time::SystemTime, git2::Oid)>;
    static SEEN: std::sync::LazyLock<std::sync::Mutex<Seen>> = std::sync::LazyLock::new(Default::default);
    let meta = std::fs::symlink_metadata(file).ok()?;
    let (len, time) = (meta.len(), meta.modified().ok()?);
    if len > MAX_HASHED_BYTES {
        return None;
    }
    if let Some((l, t, id)) = SEEN.lock().ok()?.get(file) {
        if (*l, *t) == (len, time) {
            return Some(*id);
        }
    }
    let id = if meta.is_symlink() {
        // git keeps a link as its target's name.
        let target = std::fs::read_link(file).ok()?.into_os_string().into_encoded_bytes();
        git2::Oid::hash_object(git2::ObjectType::Blob, &target)
    } else if meta.is_file() {
        git2::Oid::hash_file(git2::ObjectType::Blob, file)
    } else {
        return None;
    }
    .ok()?;
    let mut seen = SEEN.lock().ok()?;
    if seen.len() >= 4096 {
        seen.clear();
    }
    seen.insert(file.to_path_buf(), (len, time, id));
    Some(id)
}

/// The header of a working-tree file that git's attributes call binary
/// (`*.png binary`, `*.lock -diff`), with the id of its new side. libgit2
/// doesn't read such a file, so it prints no id for it, and a new one's
/// header says a mode change instead. git itself names both, and Review tells
/// a binary's versions apart by those ids (#1890). `None` for any other
/// header, which stands as it is.
fn name_unread_binary(workdir: &Path, delta: &git2::DiffDelta, header: &[u8]) -> Option<Vec<u8>> {
    let new = delta.new_file();
    let changed = matches!(delta.status(), git2::Delta::Modified | git2::Delta::Untracked);
    if !changed || !delta.flags().is_binary() || !new.id().is_zero() {
        return None;
    }
    let id = disk_id(&workdir.join(new.path()?)).map(|id| id.to_string());
    let header = std::str::from_utf8(header).ok()?;
    if delta.status() == git2::Delta::Untracked {
        let names = header.lines().next()?;
        let index = id.map(|id| format!("index 0000000..{}\n", &id[..7])).unwrap_or_default();
        return Some(format!("{names}\nnew file mode {:o}\n{index}", u32::from(new.mode())).into());
    }
    let id = id?;
    let at = header.find("\nindex ")?;
    let zeros = at + header[at..].find("..0")? + 2;
    let end = zeros + header[zeros..].bytes().take_while(|b| *b == b'0').count();
    Some(format!("{}{}{}", &header[..zeros], id.get(..end - zeros)?, &header[end..]).into())
}

/// Shared diff-to-text printer. Converts any `git2::Diff` into a unified-
/// patch string, capped at 1 MiB to guard against enormous diffs stalling
/// the UI. `workdir` when the diff's new side is the files on disk.
fn diff_to_text(diff: &git2::Diff, workdir: Option<&Path>) -> AppResult<String> {
    const MAX_DIFF_BYTES: usize = 1_048_576;
    let mut buf = Vec::new();
    let mut truncated = false;
    let print_result = diff.print(git2::DiffFormat::Patch, |delta, _hunk, line| {
        if buf.len() >= MAX_DIFF_BYTES {
            truncated = true;
            return false; // abort generation — stops reading remaining file content
        }
        // libgit2 strips the leading `+`/`-`/` ` marker from `line.content()`
        // and exposes it separately as `line.origin()`. Re-emit the marker so
        // the resulting patch is a faithful unified diff that downstream
        // consumers (e.g., the Diffs counter) can parse line-by-line.
        let origin = line.origin();
        if matches!(origin, '+' | '-' | ' ') {
            buf.push(origin as u8);
        }
        // Bound the per-line append: a single newline-less line (minified
        // bundle, one-line JSON) would otherwise blow past the cap in one call.
        let remaining = MAX_DIFF_BYTES.saturating_sub(buf.len());
        let named = workdir
            .filter(|_| line.origin_value() == git2::DiffLineType::FileHeader)
            .and_then(|dir| name_unread_binary(dir, &delta, line.content()));
        let content = named.as_deref().unwrap_or(line.content());
        let take = remaining.min(content.len());
        buf.extend_from_slice(&content[..take]);
        if take < content.len() {
            truncated = true;
            return false; // stop: this line alone hit the cap
        }
        true
    });
    if let Err(e) = print_result {
        // A `false` return from our callback aborts with GIT_EUSER; that's the
        // intended truncation, not a real failure. Propagate any other error.
        if !truncated {
            return Err(AppError::Other(format!("diff print: {e}")));
        }
    }
    let mut out = String::from_utf8_lossy(&buf).to_string();
    if truncated {
        out.push_str("\n... diff truncated (too large to display fully) ...\n");
    }
    Ok(out)
}

pub fn get_diff_text(path: &Path, ignore_whitespace: bool) -> AppResult<String> {
    let repo = open_repo(path)?;
    // Include untracked files (treat each as a synthesized "new file" diff)
    // and recurse into untracked directories. Without these flags, brand-new
    // files in the worktree are invisible to the Review canvas — see the
    // "Nothing to review" bug on workspaces where every change is a new file.
    let mut opts = git2::DiffOptions::new();
    opts.include_untracked(true)
        .recurse_untracked_dirs(true)
        .show_untracked_content(true);
    if ignore_whitespace {
        opts.ignore_whitespace(true);
    }
    let diff = repo
        .diff_index_to_workdir(None, Some(&mut opts))
        .map_err(|e| AppError::Other(format!("diff: {e}")))?;
    diff_to_text(&diff, repo.workdir())
}

/// Staged diff: HEAD tree → index (what `git diff --cached` shows). "" when nothing
/// is staged. On an empty repo (no HEAD), diffs the empty tree → index.
pub fn get_staged_diff_text(path: &Path) -> AppResult<String> {
    let repo = open_repo(path)?;
    let head_tree = repo.head().ok().and_then(|h| h.peel_to_tree().ok());
    let mut opts = git2::DiffOptions::new();
    let diff = repo
        .diff_tree_to_index(head_tree.as_ref(), None, Some(&mut opts))
        .map_err(|e| AppError::Other(format!("staged diff: {e}")))?;
    diff_to_text(&diff, None)
}

/// Current HEAD commit sha, or `None` when the repo has no commits / isn't a
/// repo. Used by DIRECT to detect mid-pipeline commits a stage made despite
/// the never-commit preamble.
pub fn head_sha(path: &Path) -> Option<String> {
    let repo = open_repo(path).ok()?;
    let id = repo.head().ok()?.peel_to_commit().ok()?.id();
    Some(id.to_string())
}

/// The repo's remotes, those whose URL names a host and an owner.
pub fn remotes(path: &Path) -> Vec<crate::git_url::ParsedGitUrl> {
    let Ok(repo) = git2::Repository::discover(path) else { return Vec::new() };
    let Ok(names) = repo.remotes() else { return Vec::new() };
    let parsed = |name: &str| crate::git_url::parse_git_url(repo.find_remote(name).ok()?.url().ok()?);
    names.iter().filter_map(|n| n.ok().flatten()).filter_map(parsed).collect()
}

/// The branch HEAD is on (`feat/x`), or `None` when HEAD is detached or
/// unborn, or the path isn't a repo. Recorded with the commits a crew's
/// stages make (#1425).
pub fn head_branch(path: &Path) -> Option<String> {
    let repo = open_repo(path).ok()?;
    if repo.head_detached().ok()? {
        return None;
    }
    let head = repo.head().ok()?;
    let branch = head.shorthand().ok()?.to_string();
    Some(branch)
}

/// Whether HEAD's move to `after` wrote that commit (#1425), read from
/// HEAD's reflog: `true` when any entry since `since` (seconds since the
/// epoch) that moved HEAD to `after` made it ([`reflog_made`]), so a
/// `git stash`, `reset` or `checkout -b` onto the commit afterwards doesn't
/// hide it (#1524). `false` when those entries only moved HEAD to a commit
/// that already existed, when the commit was made before `since` (the move
/// wasn't this one), and when the reflog can't be read or has no such entry.
/// It can't tell who ran the command: a commit made in the same worktree by
/// another process in that time counts too.
pub fn head_commit_made_since(path: &Path, after: &str, since: i64) -> bool {
    let Ok(repo) = open_repo(path) else { return false };
    let Ok(oid) = git2::Oid::from_str(after) else { return false };
    let Ok(reflog) = repo.reflog("HEAD") else { return false };
    for entry in reflog.iter() {
        if entry.id_new() != oid {
            continue;
        }
        if entry.committer().when().seconds() < since {
            return false;
        }
        let message = entry.message_bytes().map(String::from_utf8_lossy).unwrap_or_default();
        if reflog_made(&message) == Some(true) {
            return true;
        }
    }
    false
}

/// Whether a HEAD reflog entry wrote the commit it moved HEAD to (#1425).
/// Made (`Some(true)`): a commit (`commit:`, `commit (amend):`,
/// `commit (initial):`, `commit (merge):`), `cherry-pick`, `revert`, a
/// rebase's replayed step (`rebase (pick)`, `(continue)`, `(squash)`…) and a
/// merge or pull that made a merge commit. Moved, not made (`Some(false)`):
/// a fast-forward merge or pull, `reset:`, `checkout:` and anything else.
/// `None` for a rebase's own `(start)` and `(finish)` entries, and the
/// older wording without those markers (`rebase: checkout …`,
/// `rebase finished: …`, #1524), which point HEAD at a commit an older entry
/// made, or at the upstream: the caller reads on. Pure.
pub fn reflog_made(message: &str) -> Option<bool> {
    let m = message.trim_start();
    if m.starts_with("rebase") || m.starts_with("pull --rebase") {
        let (action, subject) = m.split_once(": ").unwrap_or((m, ""));
        let bookkeeping = action.contains("(start)")
            || action.contains("(finish)")
            || action.ends_with(" finished")
            || (!action.contains('(') && subject.starts_with("checkout "));
        return if bookkeeping { None } else { Some(true) };
    }
    if m.starts_with("commit") || m.starts_with("cherry-pick") || m.starts_with("revert") {
        return Some(true);
    }
    if m.starts_with("merge ") || m.starts_with("pull") {
        return Some(!m.contains("Fast-forward"));
    }
    Some(false)
}

/// Unified diff between two commits' trees (`git diff from..to`). Empty when
/// the trees are identical; `Err` when either sha doesn't resolve.
pub fn range_diff_text(path: &Path, from: &str, to: &str) -> AppResult<String> {
    let repo = open_repo(path)?;
    let tree_of = |sha: &str| -> AppResult<git2::Tree<'_>> {
        repo.revparse_single(sha)
            .and_then(|o| o.peel_to_commit())
            .and_then(|c| c.tree())
            .map_err(|e| AppError::Other(format!("resolve {sha}: {e}")))
    };
    let from_tree = tree_of(from)?;
    let to_tree = tree_of(to)?;
    let diff = repo
        .diff_tree_to_tree(Some(&from_tree), Some(&to_tree), None)
        .map_err(|e| AppError::Other(format!("range diff: {e}")))?;
    diff_to_text(&diff, None)
}

/// Where a pull request from `head` onto a picked `base` goes, read from the
/// repo's remotes — so the draft's diff and `gh pr create` agree, on a fork
/// and after `gh repo set-default` too.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrTarget {
    /// The base branch on the base repo: `main`, never `upstream/main`.
    pub base_branch: String,
    /// The remote the base lives on: the one a qualified base names
    /// (`upstream/main`), else gh's default (`remote.<r>.gh-resolved = base`,
    /// what `gh repo set-default` writes), else `origin`. None with neither.
    pub base_remote: Option<String>,
    /// The remote `head` is pushed to: its upstream's, else `origin`.
    pub head_remote: Option<String>,
}

pub fn pr_target(repo: &Repository, base: &str, head: &str) -> PrTarget {
    let remotes: Vec<String> = repo
        .remotes()
        .map(|r| r.iter().filter_map(|n| n.ok().flatten()).map(String::from).collect())
        .unwrap_or_default();
    let config = repo.config().ok();
    let get = |key: String| config.as_ref().and_then(|c| c.get_string(&key).ok());
    let origin = remotes.iter().find(|r| *r == "origin").cloned();
    // A qualified base names its remote; the longest match wins, and only a
    // real remote-tracking ref counts (a local `upstream/x` branch stays whole).
    let qualified = remotes
        .iter()
        .filter(|r| {
            base.strip_prefix(r.as_str())
                .and_then(|rest| rest.strip_prefix('/'))
                .is_some_and(|b| !b.is_empty())
                && repo.find_reference(&format!("refs/remotes/{base}")).is_ok()
        })
        .max_by_key(|r| r.len());
    let (base_remote, base_branch) = match qualified {
        Some(r) => (Some(r.clone()), base[r.len() + 1..].to_string()),
        None => (
            remotes
                .iter()
                .find(|r| get(format!("remote.{r}.gh-resolved")).as_deref() == Some("base"))
                .cloned()
                .or_else(|| origin.clone()),
            base.to_string(),
        ),
    };
    let head_remote = get(format!("branch.{head}.remote"))
        .filter(|r| remotes.contains(r))
        .or(origin);
    PrTarget { base_branch, base_remote, head_remote }
}

/// A remote's parsed URL (host, owner, repo), for `gh --repo` and `owner:branch`.
pub fn remote_slug(repo: &Repository, remote: &str) -> Option<crate::git_url::ParsedGitUrl> {
    let r = repo.find_remote(remote).ok()?;
    crate::git_url::parse_git_url(r.url().ok()?)
}

/// What a pull request from HEAD onto `base` contains: the diff from their
/// merge base to HEAD (`git diff base...HEAD`) and the subjects of the commits
/// not on `base` (`git log base..HEAD`), newest first, at most 50. `base`
/// resolves to its ref on the PR's base remote first (`pr_target`: what the PR
/// is opened against), then to the name as given (a local branch).
pub fn branch_pr_context(path: &Path, base: &str) -> AppResult<(String, Vec<String>)> {
    let repo = open_repo(path)?;
    let head = repo
        .head()
        .and_then(|h| h.peel_to_commit())
        .map_err(|e| AppError::Other(format!("this branch has no commits yet: {e}")))?;
    let target = pr_target(&repo, base, current_branch(&repo).as_deref().unwrap_or(""));
    let mut refs: Vec<String> =
        target.base_remote.iter().map(|r| format!("refs/remotes/{r}/{}", target.base_branch)).collect();
    refs.push(format!("refs/heads/{}", target.base_branch));
    let base_commit = commit_at(&repo, &refs)
        .ok_or_else(|| AppError::Other(format!("base branch '{base}' not found")))?;
    let merge_base = repo
        .merge_base(base_commit.id(), head.id())
        .and_then(|oid| repo.find_commit(oid))
        .map_err(|e| AppError::Other(format!("no common history with '{base}': {e}")))?;
    let from_tree = merge_base.tree().map_err(|e| AppError::Other(format!("tree: {e}")))?;
    let to_tree = head.tree().map_err(|e| AppError::Other(format!("tree: {e}")))?;
    let diff = repo
        .diff_tree_to_tree(Some(&from_tree), Some(&to_tree), None)
        .map_err(|e| AppError::Other(format!("branch diff: {e}")))?;
    let text = diff_to_text(&diff, None)?;

    let mut walk = repo.revwalk().map_err(|e| AppError::Other(format!("revwalk: {e}")))?;
    walk.push(head.id()).map_err(|e| AppError::Other(format!("revwalk: {e}")))?;
    walk.hide(base_commit.id()).map_err(|e| AppError::Other(format!("revwalk: {e}")))?;
    let subjects = walk
        .filter_map(|o| o.ok())
        .take(50)
        .filter_map(|oid| repo.find_commit(oid).ok())
        .map(|c| c.summary().ok().flatten().unwrap_or("").to_string())
        .collect();
    Ok((text, subjects))
}

/// How much code a workspace holds for review: files changed and lines
/// added/removed from the merge base with `base` to the working tree —
/// committed work, staged and unstaged edits and untracked files together
/// (what a reviewer of the crew's branch reads). Renames are detected, so a
/// moved file counts its edits, not a whole delete plus add. `base` is `None`
/// when the workspace has no base branch or it no longer resolves: the size
/// is then the uncommitted changes against HEAD, and says so.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DiffSize {
    pub files: usize,
    pub added: usize,
    pub removed: usize,
    pub base: Option<String>,
    /// Untracked entries counted as files but not line-counted: a directory
    /// past [`crate::collisions::MAX_UNTRACKED_DIR_FILES`] files (one entry),
    /// a file past the [`MAX_UNTRACKED_LINE_FILES`] / [`MAX_UNTRACKED_LINE_BYTES`]
    /// budget, or one too large to read whole. `0` when every line counted.
    pub untracked_skipped: usize,
}

/// At most this many untracked files are read to count their lines.
pub const MAX_UNTRACKED_LINE_FILES: usize = 200;
/// At most this many bytes of untracked files are read in total.
pub const MAX_UNTRACKED_LINE_BYTES: u64 = 4 * 1024 * 1024;

/// Lines in an untracked file as `git diff --stat` counts them: a last line
/// without a newline still counts, a binary file (a NUL byte) counts none.
fn text_lines(bytes: &[u8]) -> usize {
    if bytes.is_empty() || bytes[..bytes.len().min(8000)].contains(&0) {
        return 0;
    }
    let nl = bytes.iter().filter(|&&b| b == b'\n').count();
    nl + usize::from(bytes.last() != Some(&b'\n'))
}

/// [`DiffSize`] for the worktree at `path`. The merge base resolves like the
/// collision radar's ([`crate::collisions::resolve_merge_base`]: the newest of
/// the merge bases with `origin/<base>` and `<base>`). Tracked changes are one
/// tree → index + working tree diff with rename detection; untracked files are
/// listed (an untracked directory with more than
/// [`crate::collisions::MAX_UNTRACKED_DIR_FILES`] files is one entry) and
/// their lines counted within a file-count and byte budget, so a stray
/// `node_modules/` never makes the measure read gigabytes.
pub fn diff_size(path: &Path, base: Option<&str>) -> AppResult<DiffSize> {
    use crate::collisions::{find_renames, resolve_merge_base, MAX_UNTRACKED_DIR_FILES};
    let repo = open_repo(path)?;
    let head = repo.head().ok().and_then(|h| h.peel_to_commit().ok());
    let merge_base = match (head.as_ref(), base.map(str::trim).filter(|b| !b.is_empty())) {
        (Some(h), Some(b)) => resolve_merge_base(&repo, h.id(), b)
            .and_then(|mb| repo.find_commit(mb).ok()?.tree().ok())
            .map(|t| (b.to_string(), t)),
        _ => None,
    };
    let (resolved, tree) = match merge_base {
        Some((b, t)) => (Some(b), Some(t)),
        None => (None, head.as_ref().and_then(|c| c.tree().ok())),
    };
    let err = |what: &str, e: git2::Error| AppError::Other(format!("{what}: {e}"));

    // Tracked: merge base → index + working tree, renames paired.
    let mut opts = git2::DiffOptions::new();
    opts.include_untracked(false);
    let mut diff = repo
        .diff_tree_to_workdir_with_index(tree.as_ref(), Some(&mut opts))
        .map_err(|e| err("diff", e))?;
    find_renames(&mut diff, false);
    let stats = diff.stats().map_err(|e| err("diff stats", e))?;
    let mut size = DiffSize {
        files: stats.files_changed(),
        added: stats.insertions(),
        removed: stats.deletions(),
        base: resolved,
        untracked_skipped: 0,
    };

    // Untracked: the directories as `git status` shows them (`dir/`), then
    // every file, each large directory folded into one entry.
    let untracked = |recurse: bool| -> Vec<String> {
        let mut o = git2::DiffOptions::new();
        o.include_untracked(true).recurse_untracked_dirs(recurse);
        let Ok(d) = repo.diff_index_to_workdir(None, Some(&mut o)) else { return Vec::new() };
        d.deltas()
            .filter(|x| x.status() == git2::Delta::Untracked)
            .filter_map(|x| x.new_file().path().and_then(|p| p.to_str()).map(str::to_string))
            .collect()
    };
    let dirs: Vec<String> = untracked(false).into_iter().filter(|p| p.ends_with('/')).collect();
    let files = untracked(true);
    let mut per_dir: std::collections::HashMap<&str, usize> = std::collections::HashMap::new();
    for f in &files {
        if let Some(d) = dirs.iter().find(|d| f.starts_with(d.as_str())) {
            *per_dir.entry(d.as_str()).or_default() += 1;
        }
    }
    let workdir = repo.workdir().map(Path::to_path_buf).unwrap_or_else(|| path.to_path_buf());
    let (mut read_files, mut read_bytes) = (0usize, 0u64);
    let big_dirs = per_dir.values().filter(|&&n| n > MAX_UNTRACKED_DIR_FILES).count();
    size.files += big_dirs;
    size.untracked_skipped += big_dirs;
    for f in &files {
        let big_dir = dirs
            .iter()
            .find(|d| f.starts_with(d.as_str()))
            .is_some_and(|d| per_dir.get(d.as_str()).copied().unwrap_or(0) > MAX_UNTRACKED_DIR_FILES);
        if big_dir {
            continue;
        }
        size.files += 1;
        let full = workdir.join(f);
        let len = std::fs::symlink_metadata(&full).map(|m| if m.is_file() { m.len() } else { 0 }).unwrap_or(0);
        if read_files >= MAX_UNTRACKED_LINE_FILES || read_bytes + len > MAX_UNTRACKED_LINE_BYTES {
            size.untracked_skipped += 1;
            continue;
        }
        read_files += 1;
        read_bytes += len;
        if len > 0 {
            match std::fs::read(&full) {
                Ok(bytes) => size.added += text_lines(&bytes),
                Err(_) => size.untracked_skipped += 1,
            }
        }
    }
    Ok(size)
}

/// At most this many commits are counted for [`CommittedDiff::commits`]; a
/// branch further ahead reports this number (the diff itself is unaffected).
pub const MAX_COMMITTED_COUNT: usize = 10_000;

/// What a workspace committed on top of its base: the merge base → HEAD tree
/// diff Review shows as "Since base" (#851). Working-tree and untracked
/// changes are never part of it — they are Review's working-tree view.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CommittedDiff {
    /// The base branch the merge base was resolved against.
    pub base: Option<String>,
    /// Short SHA of the merge base, when one resolved.
    pub merge_base: Option<String>,
    /// Short SHA of HEAD, when there is one: an amend or a rewrite that keeps
    /// the commit count and merge base still moves it (#820).
    pub head: Option<String>,
    /// Commits on HEAD since the merge base (capped at [`MAX_COMMITTED_COUNT`]).
    pub commits: usize,
    /// The unified diff, merge base tree → HEAD tree, renames paired. Empty
    /// when there are no commits ahead.
    pub diff: String,
}

type CommittedKey = (std::path::PathBuf, git2::Oid, git2::Oid, bool, String);

/// The last committed diff per worktree, keyed by (HEAD, merge base,
/// whitespace mode, base name): Review polls every 3 s, and committed history
/// only moves when HEAD or the base does, so a poll that finds both still
/// costs no patch. The base name is in the key because the answer carries it:
/// a workspace re-based onto another branch at the same merge base must not
/// keep the old `base` label (#903).
fn committed_cache() -> &'static std::sync::Mutex<std::collections::HashMap<std::path::PathBuf, (CommittedKey, CommittedDiff)>> {
    static CACHE: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<std::path::PathBuf, (CommittedKey, CommittedDiff)>>,
    > = std::sync::OnceLock::new();
    CACHE.get_or_init(Default::default)
}

/// [`CommittedDiff`] for the worktree at `path` against `base`, with the merge
/// base resolved exactly like the collision radar's and Mission Control's
/// diff size ([`crate::collisions::resolve_merge_base`]). No base, no HEAD, a
/// base that doesn't resolve, or HEAD at the merge base: zero commits and an
/// empty diff.
pub fn committed_diff(path: &Path, base: Option<&str>, ignore_whitespace: bool) -> AppResult<CommittedDiff> {
    use crate::collisions::{find_renames, resolve_merge_base};
    let repo = open_repo(path)?;
    let base = base.map(str::trim).filter(|b| !b.is_empty()).map(str::to_string);
    let short = |o: git2::Oid| o.to_string()[..7].to_string();
    let empty = |base: Option<String>, mb: Option<git2::Oid>, head: Option<git2::Oid>| CommittedDiff {
        base,
        merge_base: mb.map(short),
        head: head.map(short),
        commits: 0,
        diff: String::new(),
    };
    let Some(head) = repo.head().ok().and_then(|h| h.peel_to_commit().ok()) else {
        return Ok(empty(base, None, None));
    };
    let Some(b) = base.as_deref() else { return Ok(empty(None, None, Some(head.id()))) };
    let Some(mb) = resolve_merge_base(&repo, head.id(), b) else {
        return Ok(empty(base, None, Some(head.id())));
    };
    if mb == head.id() {
        return Ok(empty(base, Some(mb), Some(head.id())));
    }
    let key: CommittedKey = (path.to_path_buf(), head.id(), mb, ignore_whitespace, b.to_string());
    if let Ok(cache) = committed_cache().lock() {
        if let Some((k, v)) = cache.get(path) {
            if *k == key {
                return Ok(v.clone());
            }
        }
    }
    let err = |what: &str, e: git2::Error| AppError::Other(format!("{what}: {e}"));

    let mut walk = repo.revwalk().map_err(|e| err("revwalk", e))?;
    walk.push(head.id()).map_err(|e| err("revwalk", e))?;
    walk.hide(mb).map_err(|e| err("revwalk", e))?;
    let commits = walk.take(MAX_COMMITTED_COUNT).filter(|c| c.is_ok()).count();

    let old_tree = repo.find_commit(mb).and_then(|c| c.tree()).map_err(|e| err("merge base tree", e))?;
    let new_tree = head.tree().map_err(|e| err("head tree", e))?;
    let mut opts = git2::DiffOptions::new();
    if ignore_whitespace {
        opts.ignore_whitespace(true);
    }
    let mut diff = repo
        .diff_tree_to_tree(Some(&old_tree), Some(&new_tree), Some(&mut opts))
        .map_err(|e| err("committed diff", e))?;
    find_renames(&mut diff, false);
    let out = CommittedDiff {
        base,
        merge_base: Some(short(mb)),
        head: Some(short(head.id())),
        commits,
        diff: diff_to_text(&diff, None)?,
    };
    if let Ok(mut cache) = committed_cache().lock() {
        // One entry per worktree; a stale worktree's entry is bounded by the
        // number of workspaces ever reviewed in this session.
        cache.insert(path.to_path_buf(), (key, out.clone()));
    }
    Ok(out)
}

/// The unified diff between the trees of two commits, renames not paired,
/// so each hunk reverses on its own path with `git apply -R`. Review's
/// "This turn" scope (#1152) reads a Talk turn's two checkpoints through it.
pub fn commits_diff(path: &Path, from: &str, to: &str, ignore_whitespace: bool) -> AppResult<String> {
    fn commit_tree<'r>(repo: &'r Repository, sha: &str) -> AppResult<git2::Tree<'r>> {
        let oid = git2::Oid::from_str(sha).map_err(|e| AppError::Other(format!("object id: {e}")))?;
        repo.find_commit(oid)
            .and_then(|c| c.tree())
            .map_err(|e| AppError::Other(format!("checkpoint tree: {e}")))
    }
    let repo = open_repo(path)?;
    let old_tree = commit_tree(&repo, from)?;
    let new_tree = commit_tree(&repo, to)?;
    let mut opts = git2::DiffOptions::new();
    if ignore_whitespace {
        opts.ignore_whitespace(true);
    }
    let diff = repo
        .diff_tree_to_tree(Some(&old_tree), Some(&new_tree), Some(&mut opts))
        .map_err(|e| AppError::Other(format!("turn diff: {e}")))?;
    diff_to_text(&diff, None)
}

/// (short_sha, subject, body) of HEAD, or None if the repo has no commits yet.
pub fn last_commit(path: &Path) -> AppResult<Option<(String, String, String)>> {
    let repo = open_repo(path)?;
    let commit = match repo.head().ok().and_then(|h| h.peel_to_commit().ok()) {
        Some(c) => c,
        None => return Ok(None),
    };
    let short_sha = commit.id().to_string()[..7].to_string();
    let msg = commit.message().unwrap_or("");
    let mut lines = msg.splitn(2, '\n');
    let subject = lines.next().unwrap_or("").trim().to_string();
    let body = lines.next().unwrap_or("").trim_start_matches('\n').trim_end().to_string();
    Ok(Some((short_sha, subject, body)))
}

// ─── G7 slice III: history + blame ─────────────────────────────────

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CommitInfo {
    pub sha: String,
    pub sha_short: String,
    pub summary: String,
    pub author_name: String,
    /// Author time in milliseconds since the epoch — the UI formats it
    /// relatively ("3h ago") so locales/clock-skew stay a frontend concern.
    pub timestamp_ms: i64,
    /// The whole message, trailers included: Review reads the provenance
    /// trailers of a crew's commits from it (#1477).
    pub message: String,
}

/// First-parent-ordered commit page from HEAD: newest first, `skip` commits
/// offset, at most `limit` entries. An empty repo (no HEAD) yields `[]`.
pub fn git_log(path: &Path, limit: usize, skip: usize) -> AppResult<Vec<CommitInfo>> {
    let repo = open_repo(path)?;
    if repo.head().is_err() {
        return Ok(Vec::new()); // no commits yet
    }
    let mut walk = repo
        .revwalk()
        .map_err(|e| AppError::Other(format!("revwalk: {e}")))?;
    walk.push_head()
        .map_err(|e| AppError::Other(format!("revwalk head: {e}")))?;
    let mut out = Vec::with_capacity(limit.min(256));
    for oid in walk.filter_map(|o| o.ok()).skip(skip).take(limit) {
        let Ok(commit) = repo.find_commit(oid) else { continue };
        out.push(commit_info(&commit));
    }
    Ok(out)
}

fn commit_info(commit: &git2::Commit) -> CommitInfo {
    let sha = commit.id().to_string();
    CommitInfo {
        sha_short: sha[..7].to_string(),
        sha,
        summary: commit.summary().ok().flatten().unwrap_or("").to_string(),
        author_name: commit.author().name().unwrap_or("").to_string(),
        timestamp_ms: commit.time().seconds() * 1000,
        message: commit.message().unwrap_or("").to_string(),
    }
}

/// Unified diff of one commit against its first parent (a root commit diffs
/// against the empty tree). Capped by the shared `diff_to_text` 1 MiB guard.
pub fn commit_diff_text(path: &Path, sha: &str) -> AppResult<String> {
    let repo = open_repo(path)?;
    let oid = git2::Oid::from_str(sha)
        .map_err(|e| AppError::Other(format!("bad commit sha '{sha}': {e}")))?;
    let commit = repo
        .find_commit(oid)
        .map_err(|e| AppError::Other(format!("commit {sha} not found: {e}")))?;
    let tree = commit
        .tree()
        .map_err(|e| AppError::Other(format!("commit tree: {e}")))?;
    // First parent, or None (empty tree) for a root commit.
    let parent_tree = match commit.parent(0) {
        Ok(parent) => Some(
            parent
                .tree()
                .map_err(|e| AppError::Other(format!("parent tree: {e}")))?,
        ),
        Err(_) => None,
    };
    let diff = repo
        .diff_tree_to_tree(parent_tree.as_ref(), Some(&tree), None)
        .map_err(|e| AppError::Other(format!("commit diff: {e}")))?;
    diff_to_text(&diff, None)
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BlameLine {
    /// 1-based line number in the committed (HEAD) version of the file.
    pub line: u32,
    pub sha_short: String,
    pub author_name: String,
    pub timestamp_ms: i64,
    pub summary: String,
}

/// Per-line blame of `file` (workdir-relative) against HEAD. Errors friendly
/// when the file has no committed history yet or is too large to blame.
pub fn blame_file(path: &Path, file: &str) -> AppResult<Vec<BlameLine>> {
    const MAX_BLAME_BYTES: usize = 1_048_576; // 1 MiB — keep the gutter snappy

    let repo = open_repo(path)?;
    let head_tree = repo
        .head()
        .and_then(|h| h.peel_to_tree())
        .map_err(|_| AppError::Other("this repository has no commits yet".into()))?;
    let entry = head_tree.get_path(Path::new(file)).map_err(|_| {
        AppError::Other(format!("'{file}' has no committed history yet"))
    })?;
    let blob = repo
        .find_blob(entry.id())
        .map_err(|_| AppError::Other(format!("'{file}' is not a blameable file")))?;
    if blob.size() > MAX_BLAME_BYTES {
        return Err(AppError::Other(format!(
            "'{file}' is too large to blame (over 1 MiB)"
        )));
    }

    let blame = repo
        .blame_file(Path::new(file), None)
        .map_err(|e| AppError::Other(format!("blame '{file}': {e}")))?;

    // Cache the summary per commit — hunks repeat commits constantly.
    let mut summaries: std::collections::HashMap<git2::Oid, String> =
        std::collections::HashMap::new();
    let mut out: Vec<BlameLine> = Vec::new();
    for hunk in blame.iter() {
        let oid = hunk.final_commit_id();
        let summary = summaries
            .entry(oid)
            .or_insert_with(|| {
                repo.find_commit(oid)
                    .ok()
                    .and_then(|c| c.summary().ok().flatten().map(String::from))
                    .unwrap_or_default()
            })
            .clone();
        // git2 0.21 returns None when libgit2 has no signature for the hunk
        // (it used to hand back a dangling pointer). Blank author, epoch time.
        let sig = hunk.final_signature();
        let author_name = sig.as_ref().and_then(|s| s.name().ok()).unwrap_or("").to_string();
        let timestamp_ms = sig.as_ref().map_or(0, |s| s.when().seconds() * 1000);
        let sha = oid.to_string();
        let sha_short = sha[..7].to_string();
        let start = hunk.final_start_line();
        for i in 0..hunk.lines_in_hunk() {
            out.push(BlameLine {
                line: (start + i) as u32,
                sha_short: sha_short.clone(),
                author_name: author_name.clone(),
                timestamp_ms,
                summary: summary.clone(),
            });
        }
    }
    out.sort_by_key(|l| l.line);
    Ok(out)
}

// ─── G7 slice IV: branch ops ───────────────────────────────────────

/// Friendly message for a failed `git switch`. Pure. The worktree-aware
/// case matters most here: workspaces ARE worktrees, so a branch that is
/// checked out in another workspace can never be checked out in this one —
/// git's raw "fatal: '<name>' is already used by worktree at <path>" gets
/// rephrased in product language.
pub fn friendly_switch_error(name: &str, combined: &str) -> String {
    let s = combined.to_lowercase();
    if s.contains("already checked out") || s.contains("already used by worktree") {
        format!(
            "'{name}' is checked out in another workspace — switch to that workspace instead, or create a new branch from it here."
        )
    } else if s.contains("would be overwritten by checkout") {
        format!(
            "Switching to '{name}' would overwrite local changes — commit or stash them first."
        )
    } else {
        combined.trim().to_string()
    }
}

/// `s` single-quoted for a login-shell command line, `'` written as `'\''`.
/// Only for refs and SHAs: git forbids a backslash in a ref name
/// (`git check-ref-format`) and a SHA is hex, and without one this quoting is
/// safe in sh, bash, zsh and fish alike. Anything else — messages, URLs,
/// paths — must travel through the environment (`commands::login_shell_output`):
/// fish treats `\'` inside single quotes as an escape, so a backslash would
/// end the quoted string early.
pub fn quote_git_ref(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// Is `s` a hex commit id (4–64 digits, abbreviated or full)?
pub fn is_hex_sha(s: &str) -> bool {
    (4..=64).contains(&s.len()) && s.chars().all(|c| c.is_ascii_hexdigit())
}

/// May `s` go through `quote_git_ref`? A hex commit id, or a name git
/// accepts as a branch (`feat/it's`, or a remote-tracking `origin/x`) that
/// doesn't start with `-`, so it can't be read as an option. git's ref-name
/// rules forbid backslashes, whitespace and control bytes.
pub fn is_git_ref_arg(s: &str) -> bool {
    is_hex_sha(s) || (s == s.trim() && !s.starts_with('-') && is_valid_branch_name(s))
}

/// `git switch <name>` via the user's login shell (gitconfig, hooks and
/// filters behave like the user's terminal). Returns the trimmed combined
/// output; failures come back as friendly errors via `friendly_switch_error`.
pub fn switch_branch(path: &Path, name: &str) -> AppResult<String> {
    switch_branch_behind(None, path, name)
}

/// [`switch_branch`], behind `barrier` when there is one (#1853,
/// `commands::git_shell_output`): then no hook runs.
pub fn switch_branch_behind(barrier: Option<&crate::ship_barrier::Barrier>, path: &Path, name: &str) -> AppResult<String> {
    if !is_git_ref_arg(name) {
        return Err(AppError::Other(format!("'{name}' isn't a valid branch name.")));
    }
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".into());
    let cmd = format!("git switch {} 2>&1", quote_git_ref(name));
    let output = crate::commands::git_shell_output(barrier, &shell, &path.to_string_lossy(), &cmd, &[])
        .map_err(|e| AppError::Other(format!("failed to spawn git switch: {e}")))?;
    let combined = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if !output.status.success() {
        return Err(AppError::Other(friendly_switch_error(name, &combined)));
    }
    Ok(combined)
}

/// Create `name` off `base` (idempotent, reuses `create_branch`) and switch
/// to it. The two steps share the caller's git_lock guard.
pub fn create_and_switch_branch(path: &Path, name: &str, base: &str) -> AppResult<String> {
    create_branch(path, name, base)?;
    switch_branch(path, name)
}

// ─── G7 slice IV: stash ────────────────────────────────────────────

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct StashInfo {
    /// Position in the stash stack — 0 is the most recent (`stash@{0}`).
    pub index: usize,
    /// Full stash message as git records it ("On main: …" / "WIP on main: …").
    pub message: String,
    /// Stash creation time, ms since epoch — formatted relatively in the UI.
    pub timestamp_ms: i64,
}

fn stash_signature(repo: &Repository) -> AppResult<git2::Signature<'static>> {
    repo.signature()
        .or_else(|_| git2::Signature::now("Octopush", "octopush@localhost"))
        .map_err(|e| AppError::Other(format!("git signature: {e}")))
}

/// `git stash push -u [-m <message>]` equivalent (untracked files included).
/// A clean tree errors friendly instead of with libgit2's raw ENOTFOUND.
pub fn stash_push(path: &Path, message: &str) -> AppResult<()> {
    let mut repo = open_repo(path)?;
    let sig = stash_signature(&repo)?;
    let msg = message.trim();
    let flags = git2::StashFlags::INCLUDE_UNTRACKED;
    repo.stash_save2(&sig, if msg.is_empty() { None } else { Some(msg) }, Some(flags))
        .map_err(|e| {
            if e.code() == git2::ErrorCode::NotFound {
                AppError::Other("Nothing to stash — the working tree is clean.".into())
            } else {
                AppError::Other(format!("git stash push: {e}"))
            }
        })?;
    Ok(())
}

/// The stash stack, most recent first (index 0 = `stash@{0}`).
pub fn stash_list(path: &Path) -> AppResult<Vec<StashInfo>> {
    let mut repo = open_repo(path)?;
    let mut raw: Vec<(usize, String, git2::Oid)> = Vec::new();
    repo.stash_foreach(|index, message, oid| {
        raw.push((index, message.to_string(), *oid));
        true
    })
    .map_err(|e| AppError::Other(format!("git stash list: {e}")))?;
    Ok(raw
        .into_iter()
        .map(|(index, message, oid)| {
            let timestamp_ms = repo
                .find_commit(oid)
                .map(|c| c.time().seconds() * 1000)
                .unwrap_or(0);
            StashInfo { index, message, timestamp_ms }
        })
        .collect())
}

/// `git stash pop stash@{index}` — apply then drop on success. Apply
/// conflicts surface as errors and leave the stash entry intact (git's
/// own pop semantics).
pub fn stash_pop(path: &Path, index: usize) -> AppResult<()> {
    let mut repo = open_repo(path)?;
    repo.stash_pop(index, None)
        .map_err(|e| AppError::Other(format!("git stash pop: {e}")))?;
    Ok(())
}

/// `git stash drop stash@{index}` — discard one stash entry.
pub fn stash_drop(path: &Path, index: usize) -> AppResult<()> {
    let mut repo = open_repo(path)?;
    repo.stash_drop(index)
        .map_err(|e| AppError::Other(format!("git stash drop: {e}")))?;
    Ok(())
}

// ─── G7 slice V: advanced ops ──────────────────────────────────────

/// `git reset --<mode> <target>`. `mode` ∈ soft|mixed|hard (validated);
/// `target` defaults to HEAD and is typically a SHA from the history
/// browser. Returns the trimmed combined output.
pub fn reset_head(path: &Path, mode: &str, target: Option<&str>) -> AppResult<String> {
    if !matches!(mode, "soft" | "mixed" | "hard") {
        return Err(AppError::Other(format!(
            "invalid reset mode '{mode}' — expected \"soft\", \"mixed\" or \"hard\""
        )));
    }
    let target = target.unwrap_or("HEAD");
    if target.starts_with('-') {
        return Err(AppError::Other(format!("invalid reset target '{target}'")));
    }
    let output = crate::own_git::with_hooks(path)
        .arg("reset")
        .arg(format!("--{mode}"))
        .arg(target)
        .output()
        .map_err(|e| AppError::Other(format!("failed to run git reset: {e}")))?;
    let combined = format!(
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr),
    )
    .trim()
    .to_string();
    if !output.status.success() {
        return Err(AppError::Other(format!("git reset failed: {combined}")));
    }
    Ok(combined)
}

/// `git clean -fd` — remove untracked files and directories. Returns the
/// removed paths (as git reports them, e.g. `docs/` for a directory).
pub fn clean_untracked(path: &Path) -> AppResult<Vec<String>> {
    let output = crate::own_git::on_index(path)
        .args(["clean", "-fd"])
        // The "Removing <path>" lines parsed below are localized; force C so
        // the parse works regardless of the user's git locale.
        .env("LC_ALL", "C")
        .output()
        .map_err(|e| AppError::Other(format!("failed to run git clean: {e}")))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(AppError::Other(format!("git clean failed: {}", stderr.trim())));
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    Ok(stdout
        .lines()
        .filter_map(|l| l.strip_prefix("Removing "))
        .map(String::from)
        .collect())
}

/// `git cherry-pick <sha>` via the user's login shell (the resulting commit
/// honours gitconfig identity/signing like a terminal run). Conflicts are a
/// tagged outcome, not an error — the repo enters the cherry-pick state and
/// the existing conflict section (resolve / continue / abort) takes over.
/// `classify_pull` is reused: cherry-pick output never matches its diverged
/// patterns, so the kinds collapse to Ok / Conflict / Error.
pub fn cherry_pick(path: &Path, sha: &str) -> AppResult<PullOutcome> {
    cherry_pick_behind(None, path, sha)
}

/// [`cherry_pick`], behind `barrier` when there is one (#1853,
/// `commands::git_shell_output`): then no hook runs.
pub fn cherry_pick_behind(barrier: Option<&crate::ship_barrier::Barrier>, path: &Path, sha: &str) -> AppResult<PullOutcome> {
    if !is_hex_sha(sha) {
        return Err(AppError::Other(format!("'{sha}' isn't a commit id.")));
    }
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".into());
    let cmd = format!("git {}cherry-pick {} 2>&1", crate::commands::no_editor(barrier), quote_git_ref(sha));
    let output = crate::commands::git_shell_output(barrier, &shell, &path.to_string_lossy(), &cmd, &[])
        .map_err(|e| AppError::Other(format!("failed to spawn git cherry-pick: {e}")))?;
    let combined = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let kind = classify_pull(output.status.success(), &combined);
    Ok(PullOutcome { kind, output: combined })
}

/// Create a lightweight tag `name` at `sha` (or HEAD when None).
pub fn create_tag(path: &Path, name: &str, sha: Option<&str>) -> AppResult<()> {
    let repo = open_repo(path)?;
    let oid = match sha {
        Some(s) => git2::Oid::from_str(s)
            .map_err(|e| AppError::Other(format!("bad commit sha '{s}': {e}")))?,
        None => repo
            .head()
            .ok()
            .and_then(|h| h.target())
            .ok_or_else(|| AppError::Other("this repository has no commits yet".into()))?,
    };
    let obj = repo
        .find_object(oid, None)
        .map_err(|e| AppError::Other(format!("commit {oid} not found: {e}")))?;
    repo.tag_lightweight(name, &obj, false).map_err(|e| {
        if e.code() == git2::ErrorCode::Exists {
            AppError::Other(format!("Tag '{name}' already exists."))
        } else {
            AppError::Other(format!("create tag: {e}"))
        }
    })?;
    Ok(())
}

/// All tag names, as git lists them (alphabetical).
pub fn list_tags(path: &Path) -> AppResult<Vec<String>> {
    let repo = open_repo(path)?;
    Ok(repo
        .tag_names(None)
        .map_err(|e| AppError::Other(format!("list tags: {e}")))?
        .iter()
        .filter_map(|t| t.ok().flatten().map(String::from))
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn dirty_ahead_behind_reports_clean_then_dirty() {
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();

        // Freshly initialized repo, no files → clean, no upstream → 0/0.
        let (dirty, ahead, behind) = dirty_ahead_behind(dir.path()).unwrap();
        assert!(!dirty, "empty repo should be clean");
        assert_eq!((ahead, behind), (0, 0));

        // An untracked file makes it dirty (get_status includes untracked).
        fs::write(dir.path().join("a.txt"), "hello").unwrap();
        let (dirty2, _, _) = dirty_ahead_behind(dir.path()).unwrap();
        assert!(dirty2, "untracked file should mark the worktree dirty");
    }

    #[test]
    fn is_dirty_detects_untracked_dir_without_recursing() {
        use std::fs;
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();
        assert!(!is_dirty(dir.path()).unwrap(), "fresh repo is clean");

        fs::create_dir(dir.path().join("docs")).unwrap();
        fs::write(dir.path().join("docs/a.md"), "x").unwrap();
        fs::write(dir.path().join("docs/b.md"), "y").unwrap();
        assert!(is_dirty(dir.path()).unwrap(), "untracked dir marks dirty");
        let (dirty, _, _) = dirty_ahead_behind(dir.path()).unwrap();
        assert!(dirty);
    }

    #[test]
    fn get_diff_text_caps_large_untracked_content() {
        use std::fs;
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();
        // 3 MiB of multi-line content. A real "large untracked folder" diff is
        // many lines; libgit2 invokes the print callback per line, so the cap
        // engages at a line boundary once the buffer fills.
        let line = "x".repeat(63);
        let big = format!("{line}\n").repeat(3 * 1024 * 1024 / 64);
        fs::write(dir.path().join("big.txt"), &big).unwrap();

        let diff = get_diff_text(dir.path(), false).unwrap();
        assert!(diff.len() < 1_300_000, "diff should be capped near 1 MiB, got {}", diff.len());
        assert!(diff.contains("diff truncated"), "should carry the truncation marker");
    }

    #[test]
    fn get_diff_text_caps_single_long_untracked_line() {
        use std::fs;
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();
        // 3 MiB on ONE line (no newlines) — e.g. a minified bundle.
        let big = "x".repeat(3 * 1024 * 1024);
        fs::write(dir.path().join("bundle.min.js"), &big).unwrap();

        let diff = get_diff_text(dir.path(), false).unwrap();
        assert!(diff.len() < 1_300_000, "single huge line must be capped, got {}", diff.len());
        assert!(diff.contains("diff truncated"));
    }

    // ── G4 helpers/tests ──────────────────────────────────────────
    fn commit_file(dir: &std::path::Path, name: &str, content: &str, msg: &str) -> git2::Oid {
        let repo = Repository::open(dir).unwrap();
        std::fs::write(dir.join(name), content).unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(std::path::Path::new(name)).unwrap();
        index.write().unwrap();
        let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
        let sig = git2::Signature::now("Test", "test@example.com").unwrap();
        let parent = repo.head().ok().and_then(|h| h.peel_to_commit().ok());
        let parents: Vec<&git2::Commit> = parent.iter().collect();
        repo.commit(Some("HEAD"), &sig, &sig, msg, &tree, &parents).unwrap()
    }

    #[test]
    fn staged_diff_shows_only_index_changes() {
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();
        commit_file(dir.path(), "a.txt", "one\n", "first");
        std::fs::write(dir.path().join("a.txt"), "two\n").unwrap();
        let repo = Repository::open(dir.path()).unwrap();
        let mut idx = repo.index().unwrap();
        idx.add_path(std::path::Path::new("a.txt")).unwrap();
        idx.write().unwrap();
        std::fs::write(dir.path().join("a.txt"), "three\n").unwrap();
        let staged = get_staged_diff_text(dir.path()).unwrap();
        assert!(staged.contains("+two"), "staged diff shows staged line: {staged}");
        assert!(!staged.contains("+three"), "staged diff must NOT include the unstaged line");
    }

    #[test]
    fn staged_diff_empty_when_nothing_staged() {
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();
        commit_file(dir.path(), "a.txt", "one\n", "first");
        assert_eq!(get_staged_diff_text(dir.path()).unwrap(), "");
    }

    #[test]
    fn last_commit_returns_subject_and_body() {
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();
        commit_file(dir.path(), "a.txt", "one\n", "feat: thing\n\nbody line 1\nbody line 2");
        let lc = last_commit(dir.path()).unwrap().expect("a commit exists");
        assert_eq!(lc.1, "feat: thing");
        assert!(lc.2.contains("body line 1"));
        assert_eq!(lc.0.len(), 7, "short sha is 7 chars: {}", lc.0);
    }

    #[test]
    fn last_commit_none_on_empty_repo() {
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();
        assert!(last_commit(dir.path()).unwrap().is_none());
    }

    // ── G7 slice III: log / commit diff ───────────────────────────

    #[test]
    fn git_log_returns_newest_first_and_paginates() {
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();
        commit_file(dir.path(), "a.txt", "one\n", "first");
        commit_file(dir.path(), "a.txt", "two\n", "second");
        commit_file(dir.path(), "a.txt", "three\n", "third");

        let all = git_log(dir.path(), 10, 0).unwrap();
        assert_eq!(all.len(), 3);
        assert_eq!(all[0].summary, "third");
        assert_eq!(all[1].summary, "second");
        assert_eq!(all[2].summary, "first");
        assert_eq!(all[0].sha_short.len(), 7);
        assert_eq!(all[0].sha.len(), 40);
        assert_eq!(all[0].author_name, "Test");
        assert!(all[0].timestamp_ms > 0);

        // Pagination: limit caps the page, skip offsets into the walk.
        let page1 = git_log(dir.path(), 2, 0).unwrap();
        assert_eq!(page1.len(), 2);
        assert_eq!(page1[0].summary, "third");
        let page2 = git_log(dir.path(), 2, 2).unwrap();
        assert_eq!(page2.len(), 1);
        assert_eq!(page2[0].summary, "first");
    }

    #[test]
    fn git_log_carries_the_whole_message_with_its_trailers() {
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();
        commit_file(dir.path(), "a.txt", "one\n", "Add a\n\nAssisted-by: claude-haiku-5-5 (Claude Code)\n");
        let all = git_log(dir.path(), 1, 0).unwrap();
        assert_eq!(all[0].summary, "Add a");
        assert!(all[0].message.contains("Assisted-by: claude-haiku-5-5 (Claude Code)"), "{}", all[0].message);
    }

    #[test]
    fn git_log_empty_repo_returns_empty() {
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();
        assert!(git_log(dir.path(), 10, 0).unwrap().is_empty());
    }

    #[test]
    fn commit_diff_shows_change_vs_first_parent() {
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();
        commit_file(dir.path(), "a.txt", "one\n", "first");
        let second = commit_file(dir.path(), "a.txt", "two\n", "second");
        let diff = commit_diff_text(dir.path(), &second.to_string()).unwrap();
        assert!(diff.contains("-one"), "diff shows removed line: {diff}");
        assert!(diff.contains("+two"), "diff shows added line: {diff}");
    }

    #[test]
    fn commit_diff_root_commit_diffs_against_empty_tree() {
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();
        let root = commit_file(dir.path(), "a.txt", "one\n", "first");
        let diff = commit_diff_text(dir.path(), &root.to_string()).unwrap();
        assert!(diff.contains("+one"), "root commit diffs vs empty tree: {diff}");
    }

    #[test]
    fn commit_diff_bad_sha_errors() {
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();
        commit_file(dir.path(), "a.txt", "one\n", "first");
        assert!(commit_diff_text(dir.path(), "not-a-sha").is_err());
    }

    // ── G7 slice III: blame ───────────────────────────────────────

    #[test]
    fn blame_file_attributes_lines_to_their_commits() {
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();
        commit_file(dir.path(), "a.txt", "one\n", "first");
        commit_file(dir.path(), "a.txt", "one\ntwo\n", "second");

        let lines = blame_file(dir.path(), "a.txt").unwrap();
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0].line, 1);
        assert_eq!(lines[0].summary, "first");
        assert_eq!(lines[1].line, 2);
        assert_eq!(lines[1].summary, "second");
        assert_ne!(lines[0].sha_short, lines[1].sha_short);
        assert_eq!(lines[0].sha_short.len(), 7);
        assert_eq!(lines[0].author_name, "Test");
        assert!(lines[0].timestamp_ms > 0);
    }

    #[test]
    fn blame_file_uncommitted_path_errors_friendly() {
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();
        commit_file(dir.path(), "a.txt", "one\n", "first");
        std::fs::write(dir.path().join("new.txt"), "x\n").unwrap();
        let err = blame_file(dir.path(), "new.txt").unwrap_err();
        assert!(
            err.to_string().contains("committed"),
            "friendly message about no committed history: {err}"
        );
    }

    #[test]
    fn blame_file_caps_huge_files() {
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();
        let big = "x".repeat(70).repeat(20_000); // ~1.4 MiB
        commit_file(dir.path(), "big.txt", &big, "huge");
        let err = blame_file(dir.path(), "big.txt").unwrap_err();
        assert!(err.to_string().contains("too large"), "friendly cap message: {err}");
    }

    // ── G7 slice IV: branch ops ───────────────────────────────────

    #[test]
    fn friendly_switch_error_rephrases_worktree_collisions() {
        let msg = friendly_switch_error(
            "feat/x",
            "fatal: 'feat/x' is already used by worktree at '/tmp/wt'",
        );
        assert!(msg.contains("another workspace"), "friendly: {msg}");
        let msg2 = friendly_switch_error(
            "main",
            "fatal: 'main' is already checked out at '/tmp/main'",
        );
        assert!(msg2.contains("another workspace"), "friendly: {msg2}");
        let msg3 = friendly_switch_error(
            "dev",
            "error: Your local changes to the following files would be overwritten by checkout:",
        );
        assert!(msg3.contains("stash"), "friendly dirty-tree: {msg3}");
        // Unrecognized output passes through trimmed.
        assert_eq!(
            friendly_switch_error("x", "  fatal: invalid reference: x\n"),
            "fatal: invalid reference: x",
        );
    }

    #[test]
    fn switch_branch_switches_and_reports_current() {
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();
        commit_file(dir.path(), "a.txt", "one\n", "first");
        let base = default_branch(dir.path()).unwrap().unwrap();
        create_branch(dir.path(), "side", &base).unwrap();

        switch_branch(dir.path(), "side").unwrap();
        let repo = Repository::open(dir.path()).unwrap();
        assert_eq!(current_branch(&repo).unwrap(), "side");

        switch_branch(dir.path(), &base).unwrap();
        let repo = Repository::open(dir.path()).unwrap();
        assert_eq!(current_branch(&repo).unwrap(), base);
    }

    #[test]
    fn switch_branch_to_unknown_errors() {
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();
        commit_file(dir.path(), "a.txt", "one\n", "first");
        assert!(switch_branch(dir.path(), "no-such-branch").is_err());
    }

    #[test]
    fn git_ref_args_accept_refs_and_shas_only() {
        let full_sha = "f".repeat(40);
        for ok in ["main", "feat/it's", "origin/x", "JIRA-123", "abc1234", full_sha.as_str()] {
            assert!(is_git_ref_arg(ok), "{ok:?} should be accepted");
        }
        for bad in [
            "", "a\\b", "-x", "--force", "a..b", "a b", " main", "main\n", "'; touch x",
            "a\\'; touch x", "x\0y", "a~1", "a:b",
        ] {
            assert!(!is_git_ref_arg(bad), "{bad:?} should be rejected");
        }
        assert!(is_hex_sha("abcd") && is_hex_sha(&"0".repeat(64)));
        assert!(!is_hex_sha("abc") && !is_hex_sha(&"0".repeat(65)) && !is_hex_sha("abcg"));
    }

    #[test]
    fn switch_branch_and_cherry_pick_refuse_a_hostile_arg_before_the_shell() {
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();
        commit_file(dir.path(), "a.txt", "one\n", "first");
        let err = switch_branch(dir.path(), "a\\'; touch PWNED; echo '").unwrap_err();
        assert!(err.to_string().contains("isn't a valid branch name"), "{err}");
        // `PullOutcome` isn't `Debug`, so no `unwrap_err` here.
        let err = cherry_pick(dir.path(), "main; touch PWNED").err().expect("cherry_pick should refuse");
        assert!(err.to_string().contains("isn't a commit id"), "{err}");
        assert!(!dir.path().join("PWNED").exists());
    }

    #[test]
    fn switch_branch_checked_out_in_worktree_errors_friendly() {
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();
        commit_file(dir.path(), "a.txt", "one\n", "first");
        let base = default_branch(dir.path()).unwrap().unwrap();
        create_branch(dir.path(), "wt-branch", &base).unwrap();
        let wt_dir = tempfile::tempdir().unwrap();
        let wt_path = wt_dir.path().join("wt-branch");
        create_worktree(dir.path(), "wt-branch", &wt_path).unwrap();

        let err = switch_branch(dir.path(), "wt-branch").unwrap_err();
        assert!(
            err.to_string().contains("another workspace"),
            "friendly worktree-collision message: {err}"
        );
    }

    #[test]
    fn create_and_switch_branch_lands_on_the_new_branch() {
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();
        commit_file(dir.path(), "a.txt", "one\n", "first");
        let base = default_branch(dir.path()).unwrap().unwrap();

        create_and_switch_branch(dir.path(), "feat/fresh", &base).unwrap();
        let repo = Repository::open(dir.path()).unwrap();
        assert_eq!(current_branch(&repo).unwrap(), "feat/fresh");
    }

    // ── G7 slice IV: stash ────────────────────────────────────────

    #[test]
    fn stash_push_list_pop_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();
        commit_file(dir.path(), "a.txt", "one\n", "first");

        // Dirty the tree: one tracked edit + one untracked file (-u behavior).
        fs::write(dir.path().join("a.txt"), "edited\n").unwrap();
        fs::write(dir.path().join("untracked.txt"), "new\n").unwrap();

        stash_push(dir.path(), "wip: experiment").unwrap();

        // Tree is clean again; the untracked file went into the stash too.
        assert!(!is_dirty(dir.path()).unwrap(), "stash -u leaves a clean tree");
        assert!(!dir.path().join("untracked.txt").exists());

        let list = stash_list(dir.path()).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].index, 0);
        assert!(list[0].message.contains("wip: experiment"), "msg: {}", list[0].message);
        assert!(list[0].timestamp_ms > 0);

        stash_pop(dir.path(), 0).unwrap();
        assert_eq!(fs::read_to_string(dir.path().join("a.txt")).unwrap(), "edited\n");
        assert!(dir.path().join("untracked.txt").exists(), "untracked file restored");
        assert!(stash_list(dir.path()).unwrap().is_empty(), "pop drops the entry");
    }

    #[test]
    fn stash_push_clean_tree_errors_friendly() {
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();
        commit_file(dir.path(), "a.txt", "one\n", "first");
        let err = stash_push(dir.path(), "").unwrap_err();
        assert!(err.to_string().contains("Nothing to stash"), "friendly: {err}");
    }

    #[test]
    fn stash_drop_discards_one_entry() {
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();
        commit_file(dir.path(), "a.txt", "one\n", "first");

        fs::write(dir.path().join("a.txt"), "two\n").unwrap();
        stash_push(dir.path(), "older").unwrap();
        fs::write(dir.path().join("a.txt"), "three\n").unwrap();
        stash_push(dir.path(), "newer").unwrap();

        let list = stash_list(dir.path()).unwrap();
        assert_eq!(list.len(), 2);
        assert!(list[0].message.contains("newer"), "stack is newest-first");

        stash_drop(dir.path(), 0).unwrap();
        let after = stash_list(dir.path()).unwrap();
        assert_eq!(after.len(), 1);
        assert!(after[0].message.contains("older"));
        // The dropped stash is gone — its changes are NOT in the tree.
        assert_eq!(fs::read_to_string(dir.path().join("a.txt")).unwrap(), "one\n");
    }

    // ── G7 slice V: advanced ops ──────────────────────────────────

    #[test]
    fn reset_soft_moves_head_but_keeps_changes_staged() {
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();
        let first = commit_file(dir.path(), "a.txt", "one\n", "first");
        commit_file(dir.path(), "a.txt", "two\n", "second");

        reset_head(dir.path(), "soft", Some(&first.to_string())).unwrap();

        let lc = last_commit(dir.path()).unwrap().unwrap();
        assert_eq!(lc.1, "first", "HEAD moved back to the first commit");
        // The second commit's content survives in the tree (staged).
        assert_eq!(fs::read_to_string(dir.path().join("a.txt")).unwrap(), "two\n");
        assert!(is_dirty(dir.path()).unwrap(), "soft reset leaves staged changes");
    }

    #[test]
    fn reset_hard_discards_changes() {
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();
        let first = commit_file(dir.path(), "a.txt", "one\n", "first");
        commit_file(dir.path(), "a.txt", "two\n", "second");
        fs::write(dir.path().join("a.txt"), "uncommitted\n").unwrap();

        reset_head(dir.path(), "hard", Some(&first.to_string())).unwrap();

        let lc = last_commit(dir.path()).unwrap().unwrap();
        assert_eq!(lc.1, "first");
        assert_eq!(fs::read_to_string(dir.path().join("a.txt")).unwrap(), "one\n");
        assert!(!is_dirty(dir.path()).unwrap(), "hard reset leaves a clean tree");
    }

    #[test]
    fn reset_validates_mode_and_target() {
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();
        commit_file(dir.path(), "a.txt", "one\n", "first");
        let err = reset_head(dir.path(), "yolo", None).unwrap_err();
        assert!(err.to_string().contains("invalid reset mode"), "{err}");
        assert!(reset_head(dir.path(), "hard", Some("--evil")).is_err());
    }

    #[test]
    fn clean_untracked_removes_untracked_only() {
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();
        commit_file(dir.path(), "a.txt", "one\n", "first");
        // A tracked edit must survive; untracked file + dir must go.
        fs::write(dir.path().join("a.txt"), "edited\n").unwrap();
        fs::write(dir.path().join("loose.txt"), "x\n").unwrap();
        fs::create_dir(dir.path().join("junk")).unwrap();
        fs::write(dir.path().join("junk/b.txt"), "y\n").unwrap();

        let removed = clean_untracked(dir.path()).unwrap();

        assert!(removed.iter().any(|p| p.contains("loose.txt")), "{removed:?}");
        assert!(removed.iter().any(|p| p.contains("junk")), "{removed:?}");
        assert!(!dir.path().join("loose.txt").exists());
        assert!(!dir.path().join("junk").exists());
        assert_eq!(
            fs::read_to_string(dir.path().join("a.txt")).unwrap(),
            "edited\n",
            "tracked modification untouched"
        );
    }

    #[test]
    fn cherry_pick_applies_a_clean_commit() {
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();
        commit_file(dir.path(), "a.txt", "one\n", "first");
        let base = default_branch(dir.path()).unwrap().unwrap();
        create_and_switch_branch(dir.path(), "side", &base).unwrap();
        let side_commit = commit_file(dir.path(), "b.txt", "side\n", "side: add b");
        switch_branch(dir.path(), &base).unwrap();
        assert!(!dir.path().join("b.txt").exists());

        let r = cherry_pick(dir.path(), &side_commit.to_string()).unwrap();
        assert_eq!(r.kind, PullKind::Ok, "output: {}", r.output);
        assert_eq!(fs::read_to_string(dir.path().join("b.txt")).unwrap(), "side\n");
        let lc = last_commit(dir.path()).unwrap().unwrap();
        assert_eq!(lc.1, "side: add b");
    }

    #[test]
    fn cherry_pick_conflict_is_classified_and_enters_the_operation_state() {
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();
        commit_file(dir.path(), "a.txt", "one\n", "first");
        let base = default_branch(dir.path()).unwrap().unwrap();
        create_and_switch_branch(dir.path(), "side", &base).unwrap();
        let side_commit = commit_file(dir.path(), "a.txt", "side\n", "side edit");
        switch_branch(dir.path(), &base).unwrap();
        commit_file(dir.path(), "a.txt", "main\n", "main edit");

        let r = cherry_pick(dir.path(), &side_commit.to_string()).unwrap();
        assert_eq!(r.kind, PullKind::Conflict, "output: {}", r.output);
        // The existing conflict machinery takes over: operation + conflicted files.
        assert_eq!(operation_state(dir.path()).unwrap(), Some("cherry-pick"));
        let status = get_status(dir.path()).unwrap();
        assert!(status.conflicted > 0, "conflicted files reported");
    }

    #[test]
    fn tag_create_and_list_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();
        let first = commit_file(dir.path(), "a.txt", "one\n", "first");
        commit_file(dir.path(), "a.txt", "two\n", "second");

        create_tag(dir.path(), "v0.1.0", None).unwrap();
        create_tag(dir.path(), "v0.0.1", Some(&first.to_string())).unwrap();

        let tags = list_tags(dir.path()).unwrap();
        assert_eq!(tags, vec!["v0.0.1".to_string(), "v0.1.0".to_string()]);

        let err = create_tag(dir.path(), "v0.1.0", None).unwrap_err();
        assert!(err.to_string().contains("already exists"), "friendly: {err}");
        let bad = create_tag(dir.path(), "vX", Some("not-a-sha")).unwrap_err();
        assert!(bad.to_string().contains("bad commit sha"), "{bad}");
    }

    #[test]
    fn classify_pull_distinguishes_outcomes() {
        use super::{classify_pull, PullKind};
        assert_eq!(classify_pull(true, "Already up to date."), PullKind::Ok);
        assert_eq!(classify_pull(false, "fatal: Not possible to fast-forward, aborting."), PullKind::Diverged);
        assert_eq!(classify_pull(false, "hint: You have divergent branches"), PullKind::Diverged);
        assert_eq!(classify_pull(false, "CONFLICT (content): Merge conflict in a.txt"), PullKind::Conflict);
        assert_eq!(classify_pull(false, "error: Automatic merge failed"), PullKind::Conflict);
        assert_eq!(classify_pull(false, "fatal: couldn't find remote ref"), PullKind::Error);
    }

    #[test]
    fn classify_continue_distinguishes_outcomes() {
        use super::{classify_continue, ContinueKind};
        assert_eq!(classify_continue(true, "[main 1a2b3c4] merge side"), ContinueKind::Ok);
        assert_eq!(classify_continue(true, ""), ContinueKind::Ok);
        assert_eq!(
            classify_continue(false, "CONFLICT (content): Merge conflict in a.txt"),
            ContinueKind::MoreConflicts,
        );
        assert_eq!(
            classify_continue(false, "error: could not apply f00ba4... next commit"),
            ContinueKind::MoreConflicts,
        );
        assert_eq!(
            classify_continue(false, "error: Committing is not possible because you have unmerged files."),
            ContinueKind::Error,
        );
        assert_eq!(classify_continue(false, "fatal: No rebase in progress?"), ContinueKind::Error);
    }

    // ── create_worktree: reuse an existing branch ─────────────────
    // Regression harness for the "branch exists — workspace will reuse it"
    // flow. Each scenario sets up a different pre-existing state and asserts
    // create_worktree still lands a usable worktree (or adopts the live one).

    #[test]
    fn reuse_branch_with_no_worktree_succeeds() {
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();
        commit_file(dir.path(), "a.txt", "one\n", "first");
        let base = default_branch(dir.path()).unwrap().unwrap();
        // Branch pre-exists, no worktree anywhere.
        create_branch(dir.path(), "reuse-me", &base).unwrap();

        let wt_dir = tempfile::tempdir().unwrap();
        let wt_path = wt_dir.path().join("reuse-me");
        create_worktree(dir.path(), "reuse-me", &wt_path).unwrap();
        assert!(wt_path.join("a.txt").exists(), "worktree checked out");
    }

    #[test]
    fn reuse_branch_with_incomplete_metadata_dir_succeeds() {
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();
        commit_file(dir.path(), "a.txt", "one\n", "first");
        let base = default_branch(dir.path()).unwrap().unwrap();
        create_branch(dir.path(), "reuse-me", &base).unwrap();

        // Simulate a previous attempt that crashed after libgit2 created
        // the metadata dir but before it finished initialising it.
        let repo = open_repo(dir.path()).unwrap();
        let meta = repo.path().join("worktrees").join("reuse-me");
        std::fs::create_dir_all(&meta).unwrap();
        drop(repo);

        let wt_dir = tempfile::tempdir().unwrap();
        let wt_path = wt_dir.path().join("reuse-me");
        create_worktree(dir.path(), "reuse-me", &wt_path).unwrap();
        assert!(wt_path.join("a.txt").exists(), "worktree checked out");
    }

    #[test]
    fn reuse_branch_worktree_dir_deleted_out_from_under() {
        // A previous workspace's working-tree directory was `rm -rf`'d (or
        // lived on an unmounted drive), leaving a registered-but-invalid
        // worktree whose `.git/worktrees/<name>` metadata survives.
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();
        commit_file(dir.path(), "a.txt", "one\n", "first");
        let base = default_branch(dir.path()).unwrap().unwrap();
        create_branch(dir.path(), "reuse-me", &base).unwrap();

        let old_dir = tempfile::tempdir().unwrap();
        let old_path = old_dir.path().join("reuse-me");
        create_worktree(dir.path(), "reuse-me", &old_path).unwrap();
        // Nuke just the working tree; metadata under .git/worktrees stays.
        std::fs::remove_dir_all(&old_path).unwrap();
        let repo = open_repo(dir.path()).unwrap();
        assert!(
            repo.path().join("worktrees").join("reuse-me").exists(),
            "metadata survives the rm -rf"
        );
        drop(repo);

        let wt_dir = tempfile::tempdir().unwrap();
        let wt_path = wt_dir.path().join("reuse-me");
        create_worktree(dir.path(), "reuse-me", &wt_path).unwrap();
        assert!(wt_path.join("a.txt").exists(), "worktree checked out");
    }

    #[test]
    fn reuse_branch_with_locked_stale_worktree_recovers() {
        // The exact reported failure: a stale slot that libgit2's prune
        // refuses to remove because it's locked, leaving a `.git/worktrees`
        // dir that collides with "directory exists". Before the fix this
        // panicked; now the self-heal force-removes the stale slot.
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();
        commit_file(dir.path(), "a.txt", "one\n", "first");
        let base = default_branch(dir.path()).unwrap().unwrap();
        create_branch(dir.path(), "reuse-me", &base).unwrap();

        let old_dir = tempfile::tempdir().unwrap();
        let old_path = old_dir.path().join("reuse-me");
        create_worktree(dir.path(), "reuse-me", &old_path).unwrap();
        // Lock it (a `locked` file is exactly what `git worktree lock` writes)
        // and remove the working tree so the slot is stale AND unprunable.
        let repo = open_repo(dir.path()).unwrap();
        let meta = repo.path().join("worktrees").join("reuse-me");
        std::fs::write(meta.join("locked"), "in use\n").unwrap();
        std::fs::remove_dir_all(&old_path).unwrap();
        drop(repo);

        let wt_dir = tempfile::tempdir().unwrap();
        let wt_path = wt_dir.path().join("reuse-me");
        create_worktree(dir.path(), "reuse-me", &wt_path).unwrap();
        assert!(wt_path.join("a.txt").exists(), "worktree checked out");
    }

    #[test]
    fn reuse_branch_live_worktree_errors_without_clobbering() {
        // The branch is checked out in a live, valid worktree elsewhere. Git
        // can't check a branch out twice, so we must NOT recycle that slot or
        // clobber its files — we surface a clear error and leave it intact.
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();
        commit_file(dir.path(), "a.txt", "one\n", "first");
        let base = default_branch(dir.path()).unwrap().unwrap();
        create_branch(dir.path(), "reuse-me", &base).unwrap();

        let other_dir = tempfile::tempdir().unwrap();
        let other_path = other_dir.path().join("reuse-me");
        create_worktree(dir.path(), "reuse-me", &other_path).unwrap();
        // A local edit proves the live worktree is never touched.
        std::fs::write(other_path.join("local.txt"), "mine\n").unwrap();

        let wt_dir = tempfile::tempdir().unwrap();
        let wt_path = wt_dir.path().join("reuse-me");
        let err = create_worktree(dir.path(), "reuse-me", &wt_path).unwrap_err();

        assert!(
            err.to_string().contains("another workspace"),
            "friendly 'in use' error: {err}"
        );
        assert!(other_path.join("local.txt").exists(), "live worktree untouched");
        assert!(
            dir.path().join(".git/worktrees/reuse-me").exists(),
            "the live worktree's slot survives"
        );
    }

    #[test]
    fn create_worktree_never_deletes_a_live_checkout_at_target() {
        // A live, valid worktree already sits at the exact target path (e.g. a
        // second Octopush project for the same repo, or a stale DB). Recreating
        // it must NOT remove_dir_all its files — surface an error instead.
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();
        commit_file(dir.path(), "a.txt", "one\n", "first");
        let base = default_branch(dir.path()).unwrap().unwrap();
        create_branch(dir.path(), "reuse-me", &base).unwrap();

        let wt_dir = tempfile::tempdir().unwrap();
        let wt_path = wt_dir.path().join("reuse-me");
        create_worktree(dir.path(), "reuse-me", &wt_path).unwrap();
        std::fs::write(wt_path.join("wip.txt"), "uncommitted\n").unwrap();

        // Same branch, same path, still live → must error, never delete wip.txt.
        let err = create_worktree(dir.path(), "reuse-me", &wt_path).unwrap_err();
        assert!(err.to_string().contains("another workspace"), "friendly: {err}");
        assert!(wt_path.join("wip.txt").exists(), "live checkout's WIP preserved");
    }

    #[test]
    fn slot_name_for_flattens_unsafe_chars() {
        assert_eq!(slot_name_for("feat/Foo"), "feat-Foo");
        assert_eq!(slot_name_for("release/2.0"), "release-2.0");
        assert_eq!(slot_name_for("JIRA-123"), "JIRA-123");
        assert_eq!(slot_name_for("a//b  c"), "a-b-c");
        assert_eq!(slot_name_for("///"), "workspace");
        assert_eq!(slot_name_for(".hidden"), "hidden");
    }

    #[test]
    fn is_valid_branch_name_accepts_slashes_rejects_control_bytes() {
        assert!(is_valid_branch_name("feat/Foo"));
        assert!(is_valid_branch_name("release/2.0"));
        assert!(is_valid_branch_name("JIRA-123"));
        assert!(!is_valid_branch_name("")); // empty
        assert!(!is_valid_branch_name("has space")); // git rejects spaces
        // A NUL byte must be rejected, NOT panic (git2 would CString::new().unwrap()).
        assert!(!is_valid_branch_name("feat\0x"));
    }

    #[test]
    fn create_worktree_supports_slash_branches() {
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();
        commit_file(dir.path(), "a.txt", "one\n", "first");
        let base = default_branch(dir.path()).unwrap().unwrap();
        create_branch(dir.path(), "feat/foo", &base).unwrap();

        let wt_dir = tempfile::tempdir().unwrap();
        let wt = wt_dir.path().join("feat-foo");
        create_worktree(dir.path(), "feat/foo", &wt).unwrap();
        assert!(wt.join("a.txt").exists(), "slash branch checked out");
        // The metadata slot is a single flattened dir — no nested `feat/`.
        assert!(dir.path().join(".git/worktrees/feat-foo").exists());
        assert!(!dir.path().join(".git/worktrees/feat/foo").exists());
        // And the worktree is really on the slashed branch.
        let sub = Repository::open(&wt).unwrap();
        assert_eq!(sub.head().unwrap().shorthand().ok(), Some("feat/foo"));
    }

    #[test]
    fn create_worktree_clears_a_stale_directory_at_its_own_path() {
        // THE reported "directory exists" bug, in the unique-dir world: a crashed
        // prior attempt left a plain directory at THIS workspace's own path, and
        // libgit2's mkdir failed with "directory exists". Because the path is
        // unique to this workspace, that leftover is unambiguously ours — clear it
        // and succeed instead of erroring.
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();
        commit_file(dir.path(), "a.txt", "one\n", "first");
        let base = default_branch(dir.path()).unwrap().unwrap();
        create_branch(dir.path(), "guide-x", &base).unwrap();

        let wt_dir = tempfile::tempdir().unwrap();
        let wt = wt_dir.path().join("guide-x-abcd1234");
        // A stale, non-worktree directory occupies the target path.
        std::fs::create_dir_all(&wt).unwrap();
        std::fs::write(wt.join("leftover.txt"), "junk\n").unwrap();

        let landed = create_worktree(dir.path(), "guide-x", &wt).unwrap();
        assert_eq!(landed, wt, "used the requested unique path");
        assert!(wt.join("a.txt").exists(), "branch checked out over the cleared leftover");
    }

    #[test]
    fn create_worktree_errors_when_branch_already_checked_out() {
        // A branch can live in only one worktree. Asking for a second checkout of a
        // branch that's already live must fail with a clear message — we no longer
        // step aside (unique dirs make that unnecessary; a live branch is a real
        // conflict the caller resolves by adopting the existing checkout). The
        // existing checkout and its files must be left completely untouched.
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();
        commit_file(dir.path(), "a.txt", "one\n", "first");
        let base = default_branch(dir.path()).unwrap().unwrap();
        create_branch(dir.path(), "live-x", &base).unwrap();

        let p1 = tempfile::tempdir().unwrap();
        let w1 = p1.path().join("live-x-1111aaaa");
        create_worktree(dir.path(), "live-x", &w1).unwrap();
        std::fs::write(w1.join("keep.txt"), "x\n").unwrap();

        let p2 = tempfile::tempdir().unwrap();
        let w2 = p2.path().join("live-x-2222bbbb");
        let err = create_worktree(dir.path(), "live-x", &w2).unwrap_err();
        assert!(
            format!("{err}").contains("checked out in another workspace"),
            "clear conflict error: {err}"
        );
        assert!(w1.join("keep.txt").exists(), "existing checkout untouched");
        assert!(!w2.exists(), "no second worktree directory created");
    }

    #[test]
    fn delete_worktree_prunes_by_path() {
        // Slot names are derived from the (unique) path basename, so delete must
        // match by PATH — a name-based lookup could prune the wrong slot or miss
        // one. Two distinct workspaces, delete one, the other's slot survives.
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();
        commit_file(dir.path(), "a.txt", "one\n", "first");
        let base = default_branch(dir.path()).unwrap().unwrap();
        create_branch(dir.path(), "guide-a", &base).unwrap();
        create_branch(dir.path(), "guide-b", &base).unwrap();

        let p = tempfile::tempdir().unwrap();
        let wa = p.path().join("guide-a-1111aaaa");
        let wb = p.path().join("guide-b-2222bbbb");
        create_worktree(dir.path(), "guide-a", &wa).unwrap();
        let landed_b = create_worktree(dir.path(), "guide-b", &wb).unwrap();

        // Delete only B by its path; A's slot must survive.
        delete_worktree(dir.path(), &landed_b).unwrap();
        let after: Vec<String> = open_repo(dir.path())
            .unwrap()
            .worktrees()
            .unwrap()
            .iter()
            .filter_map(|n| n.ok().flatten())
            .map(String::from)
            .collect();
        assert_eq!(
            after,
            vec![slot_name_for("guide-a-1111aaaa")],
            "only A's slot remains"
        );
    }

    fn lock_status(repo_path: &Path, worktree_path: &Path) -> git2::WorktreeLockStatus {
        let slot = slot_name_for(worktree_path.file_name().unwrap().to_str().unwrap());
        open_repo(repo_path).unwrap().find_worktree(&slot).unwrap().is_locked().unwrap()
    }

    #[test]
    fn a_new_worktree_is_locked_and_the_git_cli_refuses_to_remove_it() {
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();
        commit_file(dir.path(), "a.txt", "one\n", "first");
        let base = default_branch(dir.path()).unwrap().unwrap();
        create_branch(dir.path(), "feat/lock", &base).unwrap();

        let p = tempfile::tempdir().unwrap();
        let wt = p.path().join("feat-lock-1111aaaa");
        create_worktree(dir.path(), "feat/lock", &wt).unwrap();
        std::fs::write(wt.join("wip.txt"), "uncommitted\n").unwrap();
        match lock_status(dir.path(), &wt) {
            git2::WorktreeLockStatus::Locked(reason) => assert_eq!(
                reason.as_deref().map(str::trim_end),
                Some("Octopush workspace feat/lock; archive it in Octopush to release")
            ),
            other => panic!("not locked: {other:?}"),
        }

        // Another tool going through git can't take it (no `-f -f`).
        let git = |args: &[&str]| {
            std::process::Command::new("git").args(args).current_dir(dir.path()).output().unwrap()
        };
        let out = git(&["worktree", "remove", "--force", wt.to_str().unwrap()]);
        assert!(!out.status.success(), "a single --force must not remove a locked worktree");
        assert!(String::from_utf8_lossy(&out.stderr).contains("locked"), "{}", String::from_utf8_lossy(&out.stderr));
        assert!(wt.join("wip.txt").exists(), "the crew's work survives");

        // Octopush's own archive/delete still removes it.
        delete_worktree(dir.path(), &wt).unwrap();
        assert!(open_repo(dir.path()).unwrap().worktrees().unwrap().is_empty(), "slot pruned");
    }

    #[test]
    fn git_prune_keeps_a_locked_worktree_whose_directory_moved() {
        // `git worktree prune` only drops slots whose directory is gone, so
        // that's the case the lock protects: a tree moved (an unplugged drive,
        // a renamed folder) keeps its slot until Octopush releases it.
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();
        commit_file(dir.path(), "a.txt", "one\n", "first");
        let base = default_branch(dir.path()).unwrap().unwrap();
        create_branch(dir.path(), "feat/moved", &base).unwrap();
        let p = tempfile::tempdir().unwrap();
        let wt = p.path().join("feat-moved-1111aaaa");
        create_worktree(dir.path(), "feat/moved", &wt).unwrap();
        std::fs::rename(&wt, p.path().join("elsewhere")).unwrap();

        let prune = || {
            let out = std::process::Command::new("git")
                .args(["worktree", "prune"])
                .current_dir(dir.path())
                .output()
                .unwrap();
            assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        };
        let slot = dir.path().join(".git/worktrees/feat-moved-1111aaaa");
        prune();
        assert!(slot.exists(), "a locked slot survives prune");

        // Control: once unlocked, the same prune takes it.
        open_repo(dir.path()).unwrap().find_worktree("feat-moved-1111aaaa").unwrap().unlock().unwrap();
        prune();
        assert!(!slot.exists(), "an unlocked slot with no directory is pruned");
    }

    #[test]
    fn lock_worktree_locks_an_unlocked_workspace_once() {
        // The launch sweep's step: a workspace from before locking existed.
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();
        commit_file(dir.path(), "a.txt", "one\n", "first");
        let base = default_branch(dir.path()).unwrap().unwrap();
        create_branch(dir.path(), "keep", &base).unwrap();
        let p = tempfile::tempdir().unwrap();
        let wt = p.path().join("keep-1111aaaa");
        create_worktree(dir.path(), "keep", &wt).unwrap();

        let repo = open_repo(dir.path()).unwrap();
        let handle = repo.find_worktree("keep-1111aaaa").unwrap();
        handle.unlock().unwrap();
        assert!(matches!(handle.is_locked().unwrap(), git2::WorktreeLockStatus::Unlocked));
        // `lock_worktree` locks it again once, then reports it already locked.
        assert!(lock_worktree(dir.path(), &wt, "keep").unwrap());
        assert!(!lock_worktree(dir.path(), &wt, "keep").unwrap());
        assert!(matches!(lock_status(dir.path(), &wt), git2::WorktreeLockStatus::Locked(_)));
    }

    #[test]
    fn lock_worktree_never_locks_the_main_checkout_or_a_missing_tree() {
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();
        commit_file(dir.path(), "a.txt", "one\n", "first");
        assert!(!lock_worktree(dir.path(), dir.path(), "main").unwrap());

        // A slot whose directory is gone stays prunable by git.
        let base = default_branch(dir.path()).unwrap().unwrap();
        create_branch(dir.path(), "gone", &base).unwrap();
        let p = tempfile::tempdir().unwrap();
        let wt = p.path().join("gone-1111aaaa");
        create_worktree(dir.path(), "gone", &wt).unwrap();
        open_repo(dir.path()).unwrap().find_worktree("gone-1111aaaa").unwrap().unlock().unwrap();
        std::fs::remove_dir_all(&wt).unwrap();
        assert!(!lock_worktree(dir.path(), &wt, "gone").unwrap());
    }

    #[test]
    fn reuse_branch_checked_out_at_repo_root_errors() {
        // The default branch lives in the main worktree (the project root).
        // Creating a second checkout of it must fail cleanly, not corrupt root.
        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path()).unwrap();
        commit_file(dir.path(), "a.txt", "one\n", "first");
        let base = default_branch(dir.path()).unwrap().unwrap();

        let wt_dir = tempfile::tempdir().unwrap();
        let wt_path = wt_dir.path().join(&base);
        let err = create_worktree(dir.path(), &base, &wt_path).unwrap_err();
        assert!(
            err.to_string().contains("another workspace"),
            "friendly 'in use' error: {err}"
        );
        assert!(dir.path().join("a.txt").exists(), "project root untouched");
    }
}
