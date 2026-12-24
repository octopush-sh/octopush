//! Production metrics (#1869): is the line getting faster, cheaper and better?
//! Throughput, lead time and cost per shipped change, over the missions that
//! deliver, from rows this Mac stores. The one query is `Db::production_rows`,
//! what GitHub says of merges is kept by [`merges`], and everything here is
//! pure. What each figure means, in plain words: docs/FEATURES.md, "Production
//! metrics".

pub mod merges;

use crate::orchestrator::cost::percentile;
use chrono::{DateTime, Utc};
use std::collections::{BTreeMap, BTreeSet, HashMap};

/// An RFC 3339 instant as epoch milliseconds, whatever its offset: GitHub
/// writes `Z`, the app `+00:00`, and as text they don't compare.
pub fn epoch_ms(s: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(s).ok().map(|d| d.timestamp_millis())
}

/// Epoch milliseconds as the app stores an instant.
pub fn rfc3339(ms: i64) -> Option<String> {
    DateTime::<Utc>::from_timestamp_millis(ms).map(|d| d.to_rfc3339())
}

/// What the ledger holds of a mission, or of the chosen crew's part of it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Spend {
    /// `None` when nothing was recorded, or when part of it is unknown (no
    /// price, or a stage that stopped before reporting its usage): an unknown
    /// cost is never $0.
    pub usd: Option<f64>,
    /// Priced calls that ended early, whose output count may be an estimate.
    pub estimated_calls: i64,
}

/// What the database holds of one delivering mission.
#[derive(Clone, Debug, Default)]
pub struct MissionOutcome {
    pub project: String,
    pub created_at: i64,
    pub archived_at: Option<i64>,
    /// Its first merge, by GitHub's clock.
    pub merged_at: Option<i64>,
    /// The last read that would have shown its merge.
    pub checked_at: Option<i64>,
    pub spend: Spend,
    /// The crews that ran in it (`runs.pipeline_id`, drafts left out).
    pub crews: Vec<String>,
}

impl MissionOutcome {
    /// Whether nothing stored says if its pull request merged. Archived: no
    /// read since. Still open: the project's latest read (`read_at`) didn't
    /// cover it, so a merge since the one before would show as none.
    fn unchecked(&self, read_at: Option<i64>) -> bool {
        self.merged_at.is_none()
            && match self.checked_at {
                None => true,
                Some(checked) => checked < self.archived_at.or(read_at).unwrap_or(i64::MIN),
            }
    }
}

/// A project the missions belong to.
#[derive(Clone, Debug, Default)]
pub struct MissionProject {
    pub name: String,
    pub path: String,
    pub closed: bool,
    /// Its latest read of merged pull requests.
    pub read_at: Option<i64>,
}

/// What `Db::production_rows` reads: the missions that touch either period,
/// and the names and projects they refer to, by id.
#[derive(Clone, Debug, Default)]
pub struct ProductionRows {
    pub missions: Vec<MissionOutcome>,
    pub projects: HashMap<String, MissionProject>,
    pub crew_names: HashMap<String, String>,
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
    /// Of `missions`, those with no recorded merge: any may have merged since
    /// GitHub was last read.
    pub without_merge: usize,
    /// Of those, the ones nothing stored says shipped or not.
    pub unchecked: usize,
    /// Left out of all the above: unchecked, in a project that is closed or
    /// isn't on GitHub, where no read will tell.
    pub out_of_reach: usize,
    pub lead_median_secs: Option<i64>,
    /// The shortest lead time that nine in ten of them took at most.
    pub lead_p90_secs: Option<i64>,
    /// Shipped missions whose whole cost is known, and their spend.
    pub shipped_priced: usize,
    pub shipped_usd: f64,
    pub shipped_estimated_calls: i64,
    pub unmerged_priced: usize,
    pub unmerged_usd: f64,
    pub unmerged_estimated_calls: i64,
}

/// A mission beside what its project says of it.
struct Judged<'a> {
    mission: &'a MissionOutcome,
    unchecked: bool,
    out_of_reach: bool,
}

/// What of the mission falls in `[from, to)`: opened, shipped, archived with
/// no merge known.
fn events(m: &MissionOutcome, from: i64, to: i64) -> (bool, bool, bool) {
    let within = |t: Option<i64>| t.is_some_and(|t| (from..to).contains(&t));
    (within(Some(m.created_at)), within(m.merged_at), m.merged_at.is_none() && within(m.archived_at))
}

/// The figures of `[from, to)`, epoch milliseconds.
fn figures<'a>(missions: impl Iterator<Item = &'a Judged<'a>>, from: i64, to: i64) -> ProductionFigures {
    let mut f = ProductionFigures::default();
    let mut leads = Vec::new();
    for Judged { mission: m, unchecked, out_of_reach } in missions {
        let (opened, shipped, archived) = events(m, from, to);
        if !(opened || shipped || archived) {
            continue;
        }
        if *out_of_reach {
            f.out_of_reach += 1;
            continue;
        }
        f.missions += 1;
        f.opened += opened as usize;
        f.without_merge += m.merged_at.is_none() as usize;
        let (usd, calls) = (m.spend.usd, m.spend.estimated_calls);
        if *unchecked {
            f.unchecked += 1;
        } else if archived {
            f.unmerged += 1;
            if let Some(usd) = usd {
                f.unmerged_priced += 1;
                f.unmerged_usd += usd;
                f.unmerged_estimated_calls += calls;
            }
        } else if let Some(merged_at) = m.merged_at.filter(|_| shipped) {
            f.shipped += 1;
            leads.push((merged_at - m.created_at) as f64 / 1000.0);
            if let Some(usd) = usd {
                f.shipped_priced += 1;
                f.shipped_usd += usd;
                f.shipped_estimated_calls += calls;
            }
        }
    }
    if !leads.is_empty() {
        leads.sort_by(f64::total_cmp);
        f.lead_median_secs = Some(percentile(&leads, 0.5).round() as i64);
        f.lead_p90_secs = Some(leads[(leads.len() * 9).div_ceil(10) - 1].round() as i64);
    }
    f
}

/// A crew or a project, by name.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct Named {
    pub id: String,
    pub name: String,
}

fn by_name(ids: impl Iterator<Item = (String, String)>) -> Vec<Named> {
    let mut out: Vec<Named> = ids.map(|(id, name)| Named { id, name }).collect();
    out.sort_by_key(|n| n.name.to_lowercase());
    out
}

#[derive(Clone, Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProductionMetrics {
    /// The crews that ran in these missions, by name: what the crew filter
    /// offers, whichever is chosen.
    pub crews: Vec<Named>,
    /// The projects a read of GitHub could still change: open, on GitHub, and
    /// with a mission in either period that has no recorded merge.
    pub to_read: Vec<Named>,
    pub current: ProductionFigures,
    /// The period just before, as long; `None` for all time.
    pub previous: Option<ProductionFigures>,
}

impl ProductionRows {
    /// The period `[from, to]`, the one before it from `previous_from`, and
    /// the crews. With `crew`, only the missions that crew ran in. A project
    /// is out of reach when it is closed, or `on_github` says no of its folder
    /// and nothing was ever read of it.
    pub fn metrics(
        &self,
        crew: Option<&str>,
        (from, to): (i64, i64),
        previous_from: Option<i64>,
        on_github: &dyn Fn(&str) -> bool,
    ) -> ProductionMetrics {
        let to = to.saturating_add(1);
        let reach: BTreeMap<&str, bool> = self
            .projects
            .iter()
            .map(|(id, p)| (id.as_str(), !p.closed && (p.read_at.is_some() || on_github(&p.path))))
            .collect();
        let judged: Vec<Judged> = self
            .missions
            .iter()
            .map(|m| {
                let unchecked = m.unchecked(self.projects.get(&m.project).and_then(|p| p.read_at));
                let reached = reach.get(m.project.as_str()).copied().unwrap_or(false);
                Judged { mission: m, unchecked, out_of_reach: unchecked && !reached }
            })
            .collect();
        let start = previous_from.unwrap_or(from);
        let to_read: BTreeSet<&str> = self
            .missions
            .iter()
            .filter(|m| m.merged_at.is_none() && events(m, start, to) != (false, false, false))
            .map(|m| m.project.as_str())
            .filter(|p| reach.get(p).copied().unwrap_or(false))
            .collect();
        let crews: BTreeSet<&str> = self.missions.iter().flat_map(|m| m.crews.iter().map(String::as_str)).chain(crew).collect();
        let counted = || judged.iter().filter(|j| crew.is_none_or(|c| j.mission.crews.iter().any(|id| id == c)));
        ProductionMetrics {
            crews: by_name(crews.into_iter().map(|id| {
                (id.to_string(), self.crew_names.get(id).cloned().unwrap_or_else(|| "Deleted crew".into()))
            })),
            to_read: by_name(to_read.into_iter().map(|id| (id.to_string(), self.projects[id].name.clone()))),
            current: figures(counted(), from, to),
            previous: previous_from.map(|start| figures(counted(), start, from)),
        }
    }
}

#[cfg(test)]
mod tests;
