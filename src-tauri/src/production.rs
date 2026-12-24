//! Production metrics (#1869): is the line getting faster, cheaper and better?
//! Throughput, lead time, first pass, rework and cost per shipped change, over
//! the missions that deliver, from rows this Mac stores. The one query is
//! `Db::production_metrics`; everything here is pure. What each figure means,
//! in plain words: docs/FEATURES.md, "Production metrics".

use crate::orchestrator::cost::percentile;
use chrono::{DateTime, Utc};
use std::collections::{BTreeSet, HashMap};

/// How many merged pull requests one read of a repository asks `gh` for.
pub const MERGED_READ_LIMIT: usize = 300;

/// An RFC 3339 instant as epoch milliseconds, whatever its offset: GitHub
/// writes `Z`, the app `+00:00`, and as text they don't compare.
pub fn epoch_ms(s: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(s).ok().map(|d| d.timestamp_millis())
}

/// Epoch milliseconds as the app stores an instant.
pub fn rfc3339(ms: i64) -> Option<String> {
    DateTime::<Utc>::from_timestamp_millis(ms).map(|d| d.to_rfc3339())
}

/// A merged pull request, as far as dating a mission's merge needs.
#[derive(Clone, Debug, PartialEq)]
pub struct MergedPr {
    pub branch: String,
    pub head: String,
    pub merged_at: i64,
    pub from_fork: bool,
}

/// One read of a repository's merged pull requests.
#[derive(Clone, Debug, PartialEq)]
pub struct MergedRead {
    pub prs: Vec<MergedPr>,
    pub read_at: i64,
    /// Missions started from here on have every merge of theirs in `prs`. `gh`
    /// lists by creation, newest first, so a full answer says nothing of a
    /// pull request opened before its oldest.
    pub covers_from: i64,
}

impl MergedRead {
    /// `gh pr list --state merged --json …` as read at `read_at`. An entry
    /// with no branch or no merge time is skipped.
    pub fn parse(values: &[serde_json::Value], read_at: i64) -> Self {
        let text = |v: &serde_json::Value, key: &str| v[key].as_str().unwrap_or_default().to_string();
        let time = |v: &serde_json::Value, key: &str| v[key].as_str().and_then(epoch_ms);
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
        let covers_from = if values.len() < MERGED_READ_LIMIT {
            i64::MIN
        } else {
            values.iter().filter_map(|v| time(v, "createdAt")).min().unwrap_or(i64::MAX)
        };
        MergedRead { prs, read_at, covers_from }
    }
}

/// A mission whose merge may be recorded.
#[derive(Clone, Debug)]
pub struct BranchMission {
    pub id: String,
    pub workspace_id: String,
    pub branch: String,
    pub created_at: i64,
    pub merged: bool,
}

/// The merge that shipped each mission with none recorded: the first pull
/// request of its branch merged after it started and before the workspace's
/// next mission did. A fork's pull request can carry any branch name, so it
/// counts only when its head commit is in this repository (`is_local`).
/// `missions` come by workspace, oldest first.
pub fn first_merges(missions: &[BranchMission], read: &MergedRead, is_local: &dyn Fn(&str) -> bool) -> Vec<(String, i64)> {
    let mut by_branch: HashMap<&str, Vec<&MergedPr>> = HashMap::new();
    for pr in &read.prs {
        by_branch.entry(&pr.branch).or_default().push(pr);
    }
    let mut out = Vec::new();
    for (i, m) in missions.iter().enumerate().filter(|(_, m)| !m.merged) {
        let next = missions.get(i + 1).filter(|n| n.workspace_id == m.workspace_id).map_or(i64::MAX, |n| n.created_at);
        let first = by_branch
            .get(m.branch.as_str())
            .into_iter()
            .flatten()
            .filter(|pr| pr.merged_at >= m.created_at && pr.merged_at < next)
            .filter(|pr| !pr.from_fork || is_local(&pr.head))
            .map(|pr| pr.merged_at)
            .min();
        if let Some(at) = first {
            out.push((m.id.clone(), at));
        }
    }
    out
}

/// What the database holds of one delivering mission.
#[derive(Clone, Debug, Default)]
pub struct MissionOutcome {
    pub created_at: i64,
    pub archived_at: Option<i64>,
    /// Its first merge, by GitHub's clock.
    pub merged_at: Option<i64>,
    /// The last read that would have shown its merge.
    pub checked_at: Option<i64>,
    /// The project's last read of merged pull requests.
    pub read_at: Option<i64>,
    /// Everything the ledger booked to it. `None` when nothing was, or when
    /// part of it has no price: an unknown cost is never $0.
    pub spend_usd: Option<f64>,
    /// The crews that ran in it (`runs.pipeline_id`, drafts left out).
    pub crews: Vec<String>,
    /// Times a review, or the director, sent finished work back with notes.
    pub send_backs: i64,
}

impl MissionOutcome {
    /// Whether nothing stored says if its pull request merged: no read since
    /// it was archived, or none at all since it started.
    fn unchecked(&self) -> bool {
        if self.merged_at.is_some() {
            return false;
        }
        match self.archived_at {
            Some(at) => self.checked_at.is_none_or(|checked| checked < at),
            None => self.checked_at.is_none() && self.read_at.is_none_or(|read| self.created_at < read),
        }
    }
}

/// What a period's missions came to. Counts and sums only: the surface
/// divides them, and shows none that rests on too few missions.
#[derive(Clone, Debug, Default, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProductionFigures {
    /// Missions opened, shipped or archived in the period, each once.
    pub missions: usize,
    pub opened: usize,
    pub shipped: usize,
    /// Archived with no merged pull request.
    pub unmerged: usize,
    /// Of `missions`, those nothing stored says shipped or not.
    pub unchecked: usize,
    pub lead_median_secs: Option<i64>,
    pub lead_p90_secs: Option<i64>,
    /// Shipped missions a crew worked on, and of those the ones nothing was
    /// sent back in.
    pub crewed: usize,
    pub first_pass: usize,
    pub send_backs: i64,
    /// Shipped missions whose whole cost is known, and their spend.
    pub shipped_priced: usize,
    pub shipped_usd: f64,
    pub unmerged_priced: usize,
    pub unmerged_usd: f64,
}

/// The figures of `[from, to)`, epoch milliseconds.
pub fn figures<'a>(missions: impl IntoIterator<Item = &'a MissionOutcome>, from: i64, to: i64) -> ProductionFigures {
    let within = |t: Option<i64>| t.is_some_and(|t| (from..to).contains(&t));
    let mut f = ProductionFigures::default();
    let mut leads = Vec::new();
    for m in missions {
        let (opened, shipped) = (within(Some(m.created_at)), within(m.merged_at));
        let archived = m.merged_at.is_none() && within(m.archived_at);
        if !(opened || shipped || archived) {
            continue;
        }
        f.missions += 1;
        f.opened += opened as usize;
        if m.unchecked() {
            f.unchecked += 1;
        } else if archived {
            f.unmerged += 1;
            f.unmerged_priced += m.spend_usd.is_some() as usize;
            f.unmerged_usd += m.spend_usd.unwrap_or(0.0);
        } else if let Some(merged_at) = m.merged_at.filter(|_| shipped) {
            f.shipped += 1;
            leads.push((merged_at - m.created_at) as f64 / 1000.0);
            f.shipped_priced += m.spend_usd.is_some() as usize;
            f.shipped_usd += m.spend_usd.unwrap_or(0.0);
            if !m.crews.is_empty() {
                f.crewed += 1;
                f.first_pass += (m.send_backs == 0) as usize;
                f.send_backs += m.send_backs;
            }
        }
    }
    if !leads.is_empty() {
        leads.sort_by(f64::total_cmp);
        f.lead_median_secs = Some(percentile(&leads, 0.5).round() as i64);
        f.lead_p90_secs = Some(percentile(&leads, 0.9).round() as i64);
    }
    f
}

#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct ProductionCrew {
    pub id: String,
    pub name: String,
}

#[derive(Clone, Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProductionMetrics {
    /// The crews that ran in these missions, by name: what the crew filter
    /// offers, whichever is chosen.
    pub crews: Vec<ProductionCrew>,
    pub current: ProductionFigures,
    /// The period just before, as long; `None` for all time.
    pub previous: Option<ProductionFigures>,
}

/// The period `[from, to]`, the one before it from `previous_from`, and the
/// crews. With `crew`, only the missions that crew ran in.
pub fn metrics(
    missions: &[MissionOutcome],
    crew_names: &HashMap<String, String>,
    crew: Option<&str>,
    (from, to): (i64, i64),
    previous_from: Option<i64>,
) -> ProductionMetrics {
    let ids: BTreeSet<&str> = missions.iter().flat_map(|m| m.crews.iter().map(String::as_str)).chain(crew).collect();
    let mut crews: Vec<ProductionCrew> = ids
        .into_iter()
        .map(|id| ProductionCrew { id: id.into(), name: crew_names.get(id).cloned().unwrap_or_else(|| "Deleted crew".into()) })
        .collect();
    crews.sort_by_key(|c| c.name.to_lowercase());
    let counted = || missions.iter().filter(|m| crew.is_none_or(|c| m.crews.iter().any(|id| id == c)));
    ProductionMetrics {
        crews,
        current: figures(counted(), from, to.saturating_add(1)),
        previous: previous_from.map(|start| figures(counted(), start, from)),
    }
}

#[cfg(test)]
mod tests;
