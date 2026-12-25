//! What GitHub says of merges, for the production metrics (#1869): when each
//! mission's pull request first merged, which is stored, and the time whose
//! merges were read whole, which only this session remembers. Everything is
//! asked through `gh`, one command at a time (`Ask`).

use super::{epoch_ms, Span};
use crate::db::Db;
use crate::error::AppResult;
use chrono::{DateTime, Datelike, Months, NaiveTime, Utc};
use parking_lot::Mutex;
use serde_json::Value;
use std::collections::HashMap;
use std::future::Future;
use std::path::Path;
use std::pin::Pin;

/// How many merged pull requests the read of the recent ones asks for.
pub const RECENT_LIMIT: usize = 300;
/// The most one search answers with (GitHub's limit).
pub const SEARCH_LIMIT: usize = 1000;
/// How many searches one read makes at most: a year, month by month.
pub const SEARCHES_PER_READ: usize = 12;
/// A whole read this recent is not made again.
const FRESH_MS: i64 = 60_000;

/// A merged pull request of one of the project's own remotes.
#[derive(Clone, Debug, PartialEq)]
pub struct MergedPr {
    pub branch: String,
    pub merged_at: i64,
}

/// The merged pull requests in an answer of `gh pr list` that may be a
/// mission's: from the repository itself, or from a fork whose owner is one of
/// `owners` (the repo's remotes). Anybody's fork can use any branch name.
pub fn parse(values: &[Value], owners: &[String]) -> Vec<MergedPr> {
    let ours = |v: &Value| {
        let owner = v["headRepositoryOwner"]["login"].as_str().unwrap_or_default();
        v["isCrossRepository"] != true || owners.iter().any(|o| o.eq_ignore_ascii_case(owner))
    };
    let one = |v: &Value| {
        let branch = v["headRefName"].as_str().filter(|b| !b.is_empty())?.to_string();
        Some(MergedPr { branch, merged_at: epoch_ms(v["mergedAt"].as_str()?)? })
    };
    values.iter().filter(|v| ours(v)).filter_map(one).collect()
}

/// A mission as a read meets it.
#[derive(Clone, Debug)]
pub struct BranchMission {
    pub id: String,
    pub workspace_id: String,
    pub branch: String,
    pub created_at: i64,
}

/// The first merge in `prs` of each mission that has one: of its branch, after
/// it started and before the workspace's next mission did. `missions` come by
/// workspace, oldest first.
pub fn first_merges(missions: &[BranchMission], prs: &[MergedPr]) -> Vec<(String, i64)> {
    let mut by_branch: HashMap<&str, Vec<i64>> = HashMap::new();
    for pr in prs {
        by_branch.entry(&pr.branch).or_default().push(pr.merged_at);
    }
    let first = |(i, m): (usize, &BranchMission)| {
        let next = missions.get(i + 1).filter(|n| n.workspace_id == m.workspace_id);
        let life = m.created_at..next.map_or(i64::MAX, |n| n.created_at);
        let at = by_branch.get(m.branch.as_str())?.iter().copied().filter(|at| life.contains(at)).min()?;
        Some((m.id.clone(), at))
    };
    missions.iter().enumerate().filter_map(first).collect()
}

/// `[from, to]` cut at the first instant of each UTC month, oldest first.
pub fn months(from: i64, to: i64) -> Vec<Span> {
    let next_month = |ms: i64| -> Option<i64> {
        let first = DateTime::<Utc>::from_timestamp_millis(ms)?.date_naive().with_day(1)?;
        Some((first + Months::new(1)).and_time(NaiveTime::MIN).and_utc().timestamp_millis())
    };
    let mut out = Vec::new();
    let mut at = from;
    while at < to {
        let end = next_month(at).unwrap_or(to).min(to);
        out.push(Span { from: at, to: end });
        at = end;
    }
    out
}

/// Runs a shell command in the project's folder and gives its output, or
/// `None` when it failed. Tests answer in its place.
pub type Ask<'a> = &'a (dyn Fn(String) -> Pin<Box<dyn Future<Output = Option<Vec<u8>>> + Send + 'a>> + Send + Sync);

const LIST: &str = "gh pr list --state merged --json \
    number,title,url,state,isDraft,headRefName,headRefOid,mergedAt,isCrossRepository,headRepositoryOwner";

pub fn recent_command() -> String {
    format!("{LIST} --limit {RECENT_LIMIT}")
}

pub fn search_command(span: Span) -> String {
    let day = |ms: i64| DateTime::<Utc>::from_timestamp_millis(ms).unwrap_or_default().format("%Y-%m-%dT%H:%M:%SZ");
    format!("{LIST} --search 'merged:{}..{}' --limit {SEARCH_LIMIT}", day(span.from), day(span.to))
}

async fn list(ask: Ask<'_>, command: String) -> Option<Vec<Value>> {
    serde_json::from_slice(&ask(command).await?).ok()
}

fn keep(db: &Mutex<Db>, project_id: &str, repo: &Path, values: &[Value]) {
    let owners: Vec<String> = crate::git_ops::remotes(repo).into_iter().map(|r| r.owner).collect();
    if let Err(e) = db.lock().record_merges(project_id, &parse(values, &owners)) {
        tracing::warn!(project_id, error = %e, "could not keep when the missions' pull requests merged");
    }
}

/// The repo's most recent merged pull requests as `gh` lists them, kept for
/// the project's missions. Fewer than it asks for are all there are, up to the
/// moment before `gh` ran (a merge while it does may not be in its answer).
/// `None` when it failed.
pub async fn read_recent(db: &Mutex<Db>, project_id: &str, repo: &Path, ask: Ask<'_>) -> Option<Vec<Value>> {
    let asked_at = Utc::now().timestamp_millis();
    let values = list(ask, recent_command()).await?;
    keep(db, project_id, repo, &values);
    if values.len() < RECENT_LIMIT {
        db.lock().set_merges_read(project_id, Some(Span { from: 0, to: asked_at }));
    }
    Some(values)
}

/// The Logbook's read, for the periods from `since` to now: the recent ones,
/// and when those aren't all, every month its figures need. One at a time per
/// project, and none when one that held as much landed under a minute ago.
pub async fn read_for_logbook(db: &Mutex<Db>, project_id: &str, repo: &Path, since: i64, ask: Ask<'_>) -> AppResult<()> {
    let lock = crate::git_lock::lock_for(&format!("merges:{project_id}"));
    let _one_at_a_time = lock.lock().await;
    let now = Utc::now().timestamp_millis();
    let rows = db.lock().production_rows(Some(project_id), None, since)?;
    let Some(start) = rows.read_from(since) else { return Ok(()) };
    if rows.projects[project_id].read.is_some_and(|r| r.from <= start && now - r.to < FRESH_MS) {
        return Ok(());
    }
    let read = match read_recent(db, project_id, repo, ask).await {
        Some(all) if all.len() < RECENT_LIMIT => return Ok(()),
        Some(_) => read_months(db, project_id, repo, Span { from: start, to: now }, ask).await,
        None => None,
    };
    db.lock().set_merges_read(project_id, read);
    Ok(())
}

/// Reads the merges of `span` by their date, the newest month first, and gives
/// the part it read whole: a month with more than one search shows ends it, as
/// does `SEARCHES_PER_READ`. `None` when a search failed.
async fn read_months(db: &Mutex<Db>, project_id: &str, repo: &Path, span: Span, ask: Ask<'_>) -> Option<Span> {
    let mut read = Span { from: span.to, to: span.to };
    for month in months(span.from, span.to).into_iter().rev().take(SEARCHES_PER_READ) {
        let values = list(ask, search_command(month)).await?;
        keep(db, project_id, repo, &values);
        if values.len() >= SEARCH_LIMIT {
            break;
        }
        read.from = month.from;
    }
    Some(read)
}
