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

/// A stretch of time, epoch milliseconds.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Span {
    pub from: i64,
    pub to: i64,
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
    pub spend: Spend,
    /// The crews that ran in it (`runs.pipeline_id`, drafts left out).
    pub crews: Vec<String>,
}

impl MissionOutcome {
    /// Open, with no recorded merge.
    fn still_unmerged(&self) -> bool {
        self.merged_at.is_none() && self.archived_at.is_none()
    }

    /// Whether `read` holds every merge the mission can have had: from its
    /// start to when it was archived, or to that read while it is open. One
    /// that is archived and merges later still is found by the next read.
    fn covered(&self, read: Option<Span>) -> bool {
        read.is_some_and(|r| r.from <= self.created_at && r.to >= self.archived_at.unwrap_or(self.created_at))
    }
}

/// A project the missions belong to.
#[derive(Clone, Debug, Default)]
pub struct MissionProject {
    pub name: String,
    pub path: String,
    pub closed: bool,
    /// The time whose merges were read whole.
    pub read: Option<Span>,
}

/// What `Db::production_rows` reads: the missions that touch either period or
/// are still open with no recorded merge, and the names and projects they
/// refer to, by id.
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
    /// Of those, the ones whose merges were never read whole.
    pub unchecked: usize,
    /// Older missions still open with no recorded merge, which may have merged
    /// in the period: it wasn't read whole.
    pub older_unchecked: usize,
    /// Left out of all the above: no recorded merge, in a project that is
    /// closed or isn't on GitHub.
    pub out_of_reach: usize,
    /// Left out the same way, in a project whose read just failed.
    pub unread: usize,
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

/// What a mission's project says of it.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Standing {
    /// It merged, or a read says it didn't.
    Known,
    Unchecked,
    OutOfReach,
    Unread,
}

/// What of the mission falls in `[from, to)`: opened, shipped, archived with
/// no merge known.
fn events(m: &MissionOutcome, from: i64, to: i64) -> (bool, bool, bool) {
    let within = |t: Option<i64>| t.is_some_and(|t| (from..to).contains(&t));
    (within(Some(m.created_at)), within(m.merged_at), m.merged_at.is_none() && within(m.archived_at))
}

/// A mission, its standing and the time whose merges were read whole.
type Judged<'a> = (&'a MissionOutcome, Standing, Option<Span>);

/// The figures of `[from, to)`, epoch milliseconds.
fn figures<'a>(missions: impl Iterator<Item = &'a Judged<'a>>, from: i64, to: i64) -> ProductionFigures {
    let mut f = ProductionFigures::default();
    let mut leads = Vec::new();
    for (m, standing, read) in missions {
        let (opened, shipped, archived) = events(m, from, to);
        if !(opened || shipped || archived) {
            let read_whole = read.is_some_and(|r| r.from <= from && r.to >= from);
            let may_have = m.still_unmerged() && m.created_at < from && !read_whole;
            let settled = matches!(standing, Standing::OutOfReach | Standing::Unread);
            f.older_unchecked += (may_have && !settled) as usize;
            continue;
        }
        match standing {
            Standing::OutOfReach => f.out_of_reach += 1,
            Standing::Unread => f.unread += 1,
            Standing::Known | Standing::Unchecked => f.missions += 1,
        }
        if matches!(standing, Standing::OutOfReach | Standing::Unread) {
            continue;
        }
        f.opened += opened as usize;
        f.without_merge += m.merged_at.is_none() as usize;
        let (usd, calls) = (m.spend.usd, m.spend.estimated_calls);
        if *standing == Standing::Unchecked {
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

/// A period and the one just before it, as long.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct Compared {
    pub now: ProductionFigures,
    pub before: ProductionFigures,
}

#[derive(Clone, Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProductionMetrics {
    /// The crews that ran in these missions, by name: what the crew filter
    /// offers, whichever is chosen.
    pub crews: Vec<Named>,
    /// The projects a read of GitHub could still change: open, on GitHub, and
    /// with a mission that has no recorded merge, in either period or still
    /// open since before, or whose first one may be earlier than what was read.
    pub to_read: Vec<Named>,
    pub current: ProductionFigures,
    /// What the change is told from: both periods, without the projects whose
    /// read just failed, whose newest merges are the ones missing. `None` for
    /// all time.
    pub compared: Option<Compared>,
}

/// What to work out of the rows.
#[derive(Clone, Copy, Debug)]
pub struct Question<'a> {
    pub from: i64,
    pub to: i64,
    /// Where the period before starts; `None` for all time.
    pub previous_from: Option<i64>,
    /// Only the missions this crew ran in.
    pub crew: Option<&'a str>,
    /// The projects whose read just failed.
    pub unread: &'a [String],
}

impl ProductionRows {
    /// The answer to `q`. A project is out of reach when it is closed, or
    /// `on_github` says no of its folder and nothing was ever read of it.
    pub fn metrics(&self, q: Question, on_github: &dyn Fn(&str) -> bool) -> ProductionMetrics {
        let to = q.to.saturating_add(1);
        let reach: BTreeMap<&str, bool> = self
            .projects
            .iter()
            .map(|(id, p)| (id.as_str(), !p.closed && (p.read.is_some() || on_github(&p.path))))
            .collect();
        let reached = |m: &MissionOutcome| reach.get(m.project.as_str()).copied().unwrap_or(false);
        let read = |m: &MissionOutcome| self.projects.get(&m.project).and_then(|p| p.read);
        let standing = |m: &MissionOutcome| {
            if m.merged_at.is_some() {
                Standing::Known
            } else if !reached(m) {
                Standing::OutOfReach
            } else if q.unread.contains(&m.project) {
                Standing::Unread
            } else if m.covered(read(m)) {
                Standing::Known
            } else {
                Standing::Unchecked
            }
        };
        let ran = |m: &&MissionOutcome| q.crew.is_none_or(|c| m.crews.iter().any(|id| id == c));
        let judged: Vec<Judged> = self.missions.iter().filter(ran).map(|m| (m, standing(m), read(m))).collect();
        let start = q.previous_from.unwrap_or(q.from);
        let to_read: BTreeSet<&str> = self
            .missions
            .iter()
            .filter(|m| reached(m) && (m.still_unmerged() || events(m, start, to) != (false, false, false)))
            .filter(|m| m.merged_at.is_none() || read(m).is_none_or(|r| r.from > m.created_at))
            .map(|m| m.project.as_str())
            .collect();
        let crews: BTreeSet<&str> = self.missions.iter().flat_map(|m| m.crews.iter().map(String::as_str)).chain(q.crew).collect();
        let compared = |before: i64| {
            let of = |from, to| figures(judged.iter().filter(|(m, ..)| !q.unread.contains(&m.project)), from, to);
            Compared { now: of(q.from, to), before: of(before, q.from) }
        };
        ProductionMetrics {
            crews: by_name(crews.into_iter().map(|id| {
                (id.to_string(), self.crew_names.get(id).cloned().unwrap_or_else(|| "Deleted crew".into()))
            })),
            to_read: by_name(to_read.into_iter().map(|id| (id.to_string(), self.projects[id].name.clone()))),
            current: figures(judged.iter(), q.from, to),
            compared: q.previous_from.map(compared),
        }
    }
}

#[cfg(test)]
mod tests;
