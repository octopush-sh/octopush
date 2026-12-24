//! What GitHub says of merges, kept for the production metrics (#1869): when
//! each mission's pull request first merged, and the stretch of time whose
//! merges were read whole. Everything is asked through `gh`, one command at a
//! time (`Ask`).

use super::{epoch_ms, rfc3339, Span};
use crate::db::Db;
use chrono::{DateTime, Datelike, Months, NaiveTime, Utc};
use parking_lot::Mutex;
use serde_json::Value;
use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::path::Path;
use std::pin::Pin;

/// How many merged pull requests the read of the recent ones asks for.
pub const RECENT_LIMIT: usize = 300;
/// The most one search answers with (GitHub's limit).
pub const SEARCH_LIMIT: usize = 1000;
/// How many searches one read makes at most: a year, month by month. The next
/// read goes on from there.
pub const SEARCHES_PER_READ: usize = 12;
/// The search index lags a little: the last days are always asked again.
const LAG_MS: i64 = 3 * 86_400_000;
/// A read this recent is not made again.
const FRESH_MS: i64 = 60_000;
/// A search this short is not split again.
const SHORTEST_MS: i64 = 3_600_000;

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
fn months(from: i64, to: i64) -> VecDeque<Span> {
    let next_month = |ms: i64| -> Option<i64> {
        let first = DateTime::<Utc>::from_timestamp_millis(ms)?.date_naive().with_day(1)?;
        Some((first + Months::new(1)).and_time(NaiveTime::MIN).and_utc().timestamp_millis())
    };
    let mut out = VecDeque::new();
    let mut at = from;
    while at < to {
        let end = next_month(at).unwrap_or(to).min(to);
        out.push_back(Span { from: at, to: end });
        at = end;
    }
    out
}

/// The searches that make `read` hold every merge from `start` to `now`: first
/// on from where it ends, less the lag, upward; then what is missing before
/// it, downward. Each touches what is already read, so stopping anywhere
/// leaves one unbroken stretch. True for upward.
pub fn missing(read: Option<Span>, start: i64, now: i64) -> VecDeque<(Span, bool)> {
    let read = read.filter(|r| r.to >= start);
    let newer = read.filter(|r| now - r.to >= FRESH_MS).map_or_else(VecDeque::new, |r| months(r.to - LAG_MS, now));
    let older = months(start, read.map_or(now, |r| r.from));
    newer.into_iter().map(|s| (s, true)).chain(older.into_iter().rev().map(|s| (s, false))).collect()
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

fn keep(db: &Mutex<Db>, project_id: &str, repo: &Path, values: &[Value], whole: Option<Span>) {
    let owners: Vec<String> = crate::git_ops::remotes(repo).into_iter().map(|r| r.owner).collect();
    if let Err(e) = db.lock().record_merges(project_id, &parse(values, &owners), whole) {
        tracing::warn!(project_id, error = %e, "could not keep when the missions' pull requests merged");
    }
}

/// The repo's most recent merged pull requests as `gh` lists them, kept for
/// the project's missions. Fewer than it asks for are all there are, up to the
/// moment before `gh` ran (a merge while it does may not be in its answer);
/// `RECENT_LIMIT` of them say nothing of what is missing. `None` when it
/// failed.
pub async fn read_recent(db: &Mutex<Db>, project_id: &str, repo: &Path, ask: Ask<'_>) -> Option<Vec<Value>> {
    let asked_at = Utc::now().timestamp_millis();
    let values = list(ask, recent_command()).await?;
    let whole = (values.len() < RECENT_LIMIT).then_some(Span { from: 0, to: asked_at });
    keep(db, project_id, repo, &values, whole);
    Some(values)
}

/// The Logbook's read, for the periods from `since` to now: the recent ones,
/// then by merge date whatever was never read whole. One at a time per
/// project, and none when one landed under a minute ago. False when GitHub
/// couldn't be read up to now.
pub async fn read_for_logbook(db: &Mutex<Db>, project_id: &str, repo: &Path, since: i64, ask: Ask<'_>) -> bool {
    let lock = crate::git_lock::lock_for(&format!("merges:{project_id}"));
    let _one_at_a_time = lock.lock().await;
    let now = Utc::now().timestamp_millis();
    let read = || db.lock().merges_read(project_id).ok().flatten();
    let Ok(Some(start)) = db.lock().merges_needed_from(project_id, since) else { return true };
    if read().is_none_or(|r| now - r.to >= FRESH_MS) && read_recent(db, project_id, repo, ask).await.is_none() {
        return false;
    }
    let mut searches = missing(read(), start, now);
    for _ in 0..SEARCHES_PER_READ {
        let Some((span, upward)) = searches.pop_front() else { break };
        let Some(values) = list(ask, search_command(span)).await else { return false };
        if values.len() < SEARCH_LIMIT {
            keep(db, project_id, repo, &values, Some(span));
            continue;
        }
        // More merged than one search shows: by halves, or not at all.
        if span.to - span.from < SHORTEST_MS {
            break;
        }
        let half = (span.from + (span.to - span.from) / 2) / 1000 * 1000;
        let (low, high) = (Span { from: span.from, to: half }, Span { from: half, to: span.to });
        let (first, second) = if upward { (low, high) } else { (high, low) };
        searches.push_front((second, upward));
        searches.push_front((first, upward));
    }
    // What was read before but not on to now misses the newest merges.
    read().is_none_or(|r| now - r.to < FRESH_MS)
}

impl Span {
    /// Both together when they touch, else the later one: what was read whole
    /// stays one unbroken stretch.
    pub fn joined(self, other: Span) -> Span {
        if self.from <= other.to && other.from <= self.to {
            Span { from: self.from.min(other.from), to: self.to.max(other.to) }
        } else if self.to > other.to {
            self
        } else {
            other
        }
    }

    pub(crate) fn stored(self) -> (Option<String>, Option<String>) {
        (rfc3339(self.from), rfc3339(self.to))
    }
}
