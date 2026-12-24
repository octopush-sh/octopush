//! What GitHub says of merges, kept on the missions (#1869): when each one's
//! pull request first merged, and when it was last asked about. Everything is
//! asked through `gh`, one command at a time (`Ask`).

use super::epoch_ms;
use crate::db::Db;
use parking_lot::Mutex;
use serde_json::Value;
use std::collections::HashMap;
use std::future::Future;
use std::path::Path;
use std::pin::Pin;

/// How many merged pull requests one read of a repository asks for.
pub const RECENT_LIMIT: usize = 300;
/// How many missions that read doesn't reach are asked about by branch, each
/// time the Logbook reads.
pub const BRANCHES_PER_READ: usize = 20;
/// How many merged pull requests of one branch are asked for.
const BRANCH_LIMIT: usize = 30;

/// A merged pull request, as far as dating a mission's merge needs.
#[derive(Clone, Debug, PartialEq)]
pub struct MergedPr {
    pub branch: String,
    pub head: String,
    pub merged_at: i64,
    pub from_fork: bool,
}

/// One answer of `gh pr list --state merged`.
#[derive(Clone, Debug, PartialEq)]
pub struct MergedRead {
    pub prs: Vec<MergedPr>,
    pub read_at: i64,
    /// The answer holds every pull request opened from here on. `gh` lists by
    /// creation, newest first, so a full answer says nothing of one opened
    /// before its oldest.
    pub covers_from: i64,
}

impl MergedRead {
    /// The answer to a read asked at `read_at` for at most `limit` pull
    /// requests. An entry with no branch or no merge time is skipped.
    pub fn parse(values: &[Value], read_at: i64, limit: usize) -> Self {
        let text = |v: &Value, key: &str| v[key].as_str().unwrap_or_default().to_string();
        let time = |v: &Value, key: &str| v[key].as_str().and_then(epoch_ms);
        let prs = values
            .iter()
            .filter_map(|v| {
                Some(MergedPr {
                    branch: Some(text(v, "headRefName")).filter(|b| !b.is_empty())?,
                    head: text(v, "headRefOid"),
                    merged_at: time(v, "mergedAt")?,
                    from_fork: v["isCrossRepository"].as_bool().unwrap_or(false),
                })
            })
            .collect();
        let covers_from = if values.len() < limit {
            i64::MIN
        } else {
            values.iter().filter_map(|v| time(v, "createdAt")).min().unwrap_or(i64::MAX)
        };
        MergedRead { prs, read_at, covers_from }
    }
}

/// A mission as a read meets it.
#[derive(Clone, Debug)]
pub struct BranchMission {
    pub id: String,
    pub workspace_id: String,
    pub branch: String,
    pub created_at: i64,
    pub merged: bool,
    /// Octopush made the branch for this mission, so its pull request can't be
    /// older than the mission.
    pub new_branch: bool,
}

/// What a read says of one mission.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Verdict {
    /// Its first merge.
    Merged(i64),
    NotMerged,
    /// The answer doesn't reach it, or only a fork's pull request of the same
    /// branch name merged, from a commit this repository doesn't hold.
    CantTell,
}

/// What `read` says of each mission with no merge recorded: the first pull
/// request of its branch merged after it started and before the workspace's
/// next mission did. A fork can use any branch name, so its pull request
/// counts only when its head commit is in this repository (`is_local`).
/// `missions` come by workspace, oldest first.
pub fn verdicts(missions: &[BranchMission], read: &MergedRead, is_local: &dyn Fn(&str) -> bool) -> Vec<(String, Verdict)> {
    let mut by_branch: HashMap<&str, Vec<&MergedPr>> = HashMap::new();
    for pr in &read.prs {
        by_branch.entry(&pr.branch).or_default().push(pr);
    }
    let same_workspace = |i: usize, j: Option<usize>| {
        j.and_then(|j| missions.get(j)).filter(|n| n.workspace_id == missions[i].workspace_id)
    };
    let mut out = Vec::new();
    for (i, m) in missions.iter().enumerate().filter(|(_, m)| !m.merged) {
        let until = same_workspace(i, Some(i + 1)).map_or(i64::MAX, |n| n.created_at);
        let of_branch: Vec<&MergedPr> = by_branch
            .get(m.branch.as_str())
            .into_iter()
            .flatten()
            .filter(|pr| pr.merged_at >= m.created_at && pr.merged_at < until)
            .copied()
            .collect();
        let ours = of_branch.iter().filter(|pr| !pr.from_fork || is_local(&pr.head)).map(|pr| pr.merged_at).min();
        let opened_here = m.new_branch && same_workspace(i, i.checked_sub(1)).is_none();
        let covered = read.covers_from == i64::MIN || (opened_here && m.created_at >= read.covers_from);
        let verdict = match ours {
            Some(at) => Verdict::Merged(at),
            None if of_branch.is_empty() && covered => Verdict::NotMerged,
            None => Verdict::CantTell,
        };
        out.push((m.id.clone(), verdict));
    }
    out
}

/// Runs a shell command in the project's folder and gives its output, or
/// `None` when it failed. Tests answer in its place.
pub type Ask<'a> = &'a (dyn Fn(String) -> Pin<Box<dyn Future<Output = Option<Vec<u8>>> + Send + 'a>> + Send + Sync);

const FIELDS: &str = "number,title,url,state,isDraft,headRefName,headRefOid,createdAt,mergedAt,isCrossRepository";

pub fn recent_command() -> String {
    format!("gh pr list --state merged --json {FIELDS} --limit {RECENT_LIMIT}")
}

/// One line that asks for each branch in turn, printing one JSON value for
/// each: its merged pull requests, or `null` when that one failed. No loop, so
/// it reads the same in every login shell. The names passed `is_git_ref_arg`.
pub fn branches_command(branches: &[String]) -> String {
    let one = |b: &String| {
        let branch = crate::git_ops::quote_git_ref(b);
        format!("gh pr list --state merged --head {branch} --json {FIELDS} --limit {BRANCH_LIMIT} || echo null")
    };
    branches.iter().map(one).collect::<Vec<_>>().join("; ")
}

fn keep(db: &Mutex<Db>, project_id: &str, repo: &Path, read: &MergedRead, branch: Option<&str>) {
    let is_local = |head: &str| crate::git_ops::has_commit(repo, head);
    if let Err(e) = db.lock().record_merges(project_id, read, branch, &is_local) {
        tracing::warn!(project_id, error = %e, "could not keep when the missions' pull requests merged");
    }
}

/// The repo's most recent merged pull requests as `gh` lists them, kept on the
/// project's missions, and when they were asked for: before `gh` ran, since a
/// merge while it does may not be in its answer. `None` when it failed.
pub async fn read_recent(db: &Mutex<Db>, project_id: &str, repo: &Path, ask: Ask<'_>) -> Option<(Vec<Value>, i64)> {
    let read_at = chrono::Utc::now().timestamp_millis();
    let values: Vec<Value> = serde_json::from_slice(&ask(recent_command()).await?).ok()?;
    keep(db, project_id, repo, &MergedRead::parse(&values, read_at, RECENT_LIMIT), None);
    Some((values, read_at))
}

/// The Logbook's read: the recent ones, then by branch the missions they don't
/// reach, at most `BRANCHES_PER_READ`, the longest unchecked first. False when
/// GitHub couldn't be read.
pub async fn read_for_logbook(db: &Mutex<Db>, project_id: &str, repo: &Path, ask: Ask<'_>) -> bool {
    let Some((_, read_at)) = read_recent(db, project_id, repo, ask).await else { return false };
    let branches = db.lock().unread_branches(project_id, read_at, BRANCHES_PER_READ).unwrap_or_default();
    if branches.is_empty() {
        return true;
    }
    let Some(out) = ask(branches_command(&branches)).await else { return true };
    let answers = serde_json::Deserializer::from_slice(&out).into_iter::<Value>();
    for (branch, answer) in branches.iter().zip(answers) {
        let Ok(answer) = answer else { break };
        if let Some(values) = answer.as_array() {
            keep(db, project_id, repo, &MergedRead::parse(values, read_at, BRANCH_LIMIT), Some(branch));
        }
    }
    true
}
