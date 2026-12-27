//! "Starts after", slice 3 (#960, #1595): a mission waiting on another
//! mission's run can start from that mission's branch. Fast-forward only: the
//! waiting branch moves to the prerequisite's tip when it is clean and has no
//! commits of its own; otherwise nothing changes and the reason comes back.
//! Never a rebase, a reset or a discard: commits someone may have reviewed are
//! never rewritten.

use crate::db::Db;
use crate::error::{AppError, AppResult};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::path::Path;

/// `app_meta` key prefix of the record of a start: `started_from:<workspace id>`.
pub const META_PREFIX: &str = "started_from:";

/// What a mission started from: the prerequisite's name, its branch, and the
/// commit the waiting branch moved to.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct StartedFrom {
    pub workspace: String,
    pub branch: String,
    pub sha: String,
}

/// The answer of [`run`]: the record when the mission now starts from the
/// prerequisite's branch, or why it doesn't.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StartOutcome {
    pub started_from: Option<StartedFrom>,
    pub reason: Option<String>,
}

/// Both missions as the database knows them; nothing comes from the caller.
#[derive(Debug, Clone)]
pub struct Target {
    pub worktree: String,
    branch: String,
    name: String,
    /// The branch it stays on when it can't move: its base, else its own.
    base: String,
    after_name: String,
    after_branch: String,
}

fn refuse(message: impl Into<String>) -> AppError {
    AppError::Other(message.into())
}

/// Read the waiting mission and its prerequisite. Refuses a mission with no
/// `run_finished` link that branches from its prerequisite, a missing or
/// archived prerequisite, one of another project, and a mission with no
/// worktree of its own.
pub fn resolve(db: &Db, workspace_id: &str) -> AppResult<Target> {
    let ws = db.get_workspace(workspace_id)?.ok_or_else(|| refuse("Mission not found."))?;
    let link = db
        .get_workspace_prerequisite(workspace_id)?
        .ok_or_else(|| refuse(format!("{} doesn't wait on another mission.", ws.name)))?;
    if link.after_condition != "run_finished" || !link.branch_from_prerequisite {
        return Err(refuse(format!("{} doesn't start from its prerequisite's branch.", ws.name)));
    }
    let after = db
        .get_workspace(&link.after_workspace_id)?
        .filter(|a| a.status != "archived")
        .ok_or_else(|| refuse("The mission it waits on was not found."))?;
    if after.project_id != ws.project_id {
        return Err(refuse("A mission can only start from a mission of its own project."));
    }
    let worktree = ws
        .worktree_path
        .filter(|p| !p.trim().is_empty())
        .map(|p| crate::commands::expand_tilde(&p))
        .ok_or_else(|| refuse(format!("{} has no worktree of its own.", ws.name)))?;
    let base = ws
        .from_branch
        .filter(|b| !b.trim().is_empty() && *b != ws.branch)
        .unwrap_or_else(|| ws.branch.clone());
    Ok(Target {
        worktree,
        branch: ws.branch,
        name: ws.name,
        base,
        after_name: after.name,
        after_branch: after.branch,
    })
}

/// Move the waiting branch to the prerequisite's tip with
/// `git merge --ff-only`: `Ok(sha)` once it points there, `Err(reason)` when
/// it was left as it was. The caller holds the worktree's git lock. Behind
/// `barrier` when the waiting mission ships nothing (#1853), so no hook runs.
fn fast_forward(t: &Target, barrier: Option<&crate::ship_barrier::Barrier>) -> AppResult<Result<String, String>> {
    let path = Path::new(&t.worktree);
    let stays = format!("so it stays on {}.", t.base);
    if crate::git_ops::head_branch(path).as_deref() != Some(t.branch.as_str()) {
        return Ok(Err(format!("{} isn't on its branch {}, so it stays as it is.", t.name, t.branch)));
    }
    let repo = crate::git_ops::open_repo(path)?;
    let tip = Some(&t.after_branch)
        .filter(|b| crate::git_ops::is_git_ref_arg(b))
        .and_then(|b| repo.find_branch(b, git2::BranchType::Local).ok())
        .and_then(|b| b.get().peel_to_commit().ok())
        .map(|c| c.id());
    let Some(tip) = tip else {
        return Ok(Err(format!("{}'s branch {} wasn't found, {stays}", t.after_name, t.after_branch)));
    };
    let head = repo
        .head()
        .and_then(|h| h.peel_to_commit())
        .map_err(|e| refuse(format!("git head: {e}")))?
        .id();
    if head == tip {
        return Ok(Ok(tip.to_string())); // Already there: nothing to move.
    }
    let behind = repo.graph_descendant_of(tip, head).map_err(|e| refuse(format!("git graph: {e}")))?;
    if !behind {
        return Ok(Err(format!("{} has commits of its own, {stays}", t.name)));
    }
    if crate::git_ops::is_dirty(path)? {
        return Ok(Err(format!("{} has uncommitted changes, {stays}", t.name)));
    }
    let mut merge = match barrier {
        Some(barrier) => barrier.git_line(&format!(
            "git merge --ff-only {}",
            crate::git_ops::quote_git_ref(&format!("refs/heads/{}", t.after_branch))
        )),
        None => {
            let mut git = crate::own_git::moves_branch(path);
            git.args(["merge", "--ff-only"]).arg(format!("refs/heads/{}", t.after_branch));
            git
        }
    };
    let out = merge
        .current_dir(path)
        .output()
        .map_err(|e| refuse(format!("failed to run git merge: {e}")))?;
    if !out.status.success() || crate::git_ops::head_sha(path) != Some(tip.to_string()) {
        return Ok(Err(format!("{} couldn't fast-forward to {}'s branch, {stays}", t.name, t.after_name)));
    }
    Ok(Ok(tip.to_string()))
}

/// Start `workspace_id` from its prerequisite's branch, and record it in
/// `app_meta`. The caller holds the waiting worktree's git lock; the database
/// lock is not held while git runs.
pub fn run(db: &Mutex<Db>, workspace_id: &str) -> AppResult<StartOutcome> {
    let target = resolve(&db.lock(), workspace_id)?;
    let barrier = crate::ship_barrier::barrier_for(db, workspace_id)
        .map_err(|why| refuse(crate::ship_barrier::git_refusal(&why)))?;
    match fast_forward(&target, barrier.as_ref())? {
        Ok(sha) => {
            let record = StartedFrom { workspace: target.after_name, branch: target.after_branch, sha };
            let json = serde_json::to_string(&record).map_err(|e| refuse(e.to_string()))?;
            let db = db.lock();
            db.meta_set(&format!("{META_PREFIX}{workspace_id}"), &json)?;
            db.meta_delete(&format!("{LANDED_PREFIX}{workspace_id}"))?;
            Ok(StartOutcome { started_from: Some(record), reason: None })
        }
        Err(reason) => Ok(StartOutcome { started_from: None, reason: Some(reason) }),
    }
}

/// The record of `workspace_id`'s start, if it started from another
/// mission's branch.
pub fn read(db: &Db, workspace_id: &str) -> AppResult<Option<StartedFrom>> {
    Ok(db
        .meta_get(&format!("{META_PREFIX}{workspace_id}"))?
        .and_then(|v| serde_json::from_str(&v).ok()))
}

/// `app_meta` key prefix of a stack whose lower layer's PR merged (#1767):
/// `stack_landed:<workspace id>`. A new start clears it.
pub const LANDED_PREFIX: &str = "stack_landed:";

/// The branch a stacked mission diffs and opens its PR against (#1767): the
/// prerequisite it started from, while that one is live and unmerged.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StackBase {
    pub workspace: String,
    pub workspace_id: String,
    pub branch: String,
}

/// A mission that started from another's branch, for the frontend: the
/// mission it is stacked on now (`None` once that PR merged or the mission is
/// gone), whether it ended because that PR merged (`landed`; false when the
/// mission was only archived or deleted), the branch it started from, and the
/// base it falls back to.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Stack {
    pub on: Option<StackBase>,
    pub landed: bool,
    pub started_from: String,
    pub own_base: Option<String>,
}

/// `workspace_id`'s stack base among `rows` (its project's live missions, as
/// `Db::list_workspaces` gives them: archived ones left out). `None` with no
/// start record, once the lower layer's PR merged, or when no other live
/// mission is on the recorded branch (archived, deleted or renamed).
fn stack_among(db: &Db, workspace_id: &str, rows: &[crate::db::WorkspaceRow]) -> AppResult<Option<StackBase>> {
    let Some(record) = read(db, workspace_id)? else { return Ok(None) };
    if landed(db, workspace_id)? {
        return Ok(None);
    }
    Ok(rows
        .iter()
        .find(|r| r.id != workspace_id && r.branch == record.branch)
        .map(|r| StackBase { workspace: r.name.clone(), workspace_id: r.id.clone(), branch: r.branch.clone() }))
}

/// `workspace_id`'s stack base, if it has one (see [`stack_among`]).
pub fn stack_base(db: &Db, workspace_id: &str) -> AppResult<Option<StackBase>> {
    let Some(ws) = db.get_workspace(workspace_id)? else { return Ok(None) };
    stack_among(db, workspace_id, &db.list_workspaces(&ws.project_id)?)
}

/// The stacked branch of each of `rows` that has one, by workspace id; the
/// collision radar's per-row base.
pub fn stack_branches(db: &Db, rows: &[crate::db::WorkspaceRow]) -> std::collections::HashMap<String, String> {
    rows.iter()
        .filter_map(|r| Some((r.id.clone(), stack_among(db, &r.id, rows).ok()??.branch)))
        .collect()
}

/// Whether the PR of the mission `workspace_id` was stacked on merged
/// ([`mark_landed`] since its last start).
pub fn landed(db: &Db, workspace_id: &str) -> AppResult<bool> {
    Ok(db.meta_get(&format!("{LANDED_PREFIX}{workspace_id}"))?.is_some())
}

/// The lower layer's PR merged: `workspace_id` goes back to its own base.
/// A no-op for a mission that didn't start from another's branch.
pub fn mark_landed(db: &Db, workspace_id: &str) -> AppResult<()> {
    if read(db, workspace_id)?.is_some() {
        db.meta_set(&format!("{LANDED_PREFIX}{workspace_id}"), "1")?;
    }
    Ok(())
}
