//! Stages of one run at work in its worktree at the same time (#1944): which
//! may start together, and what that leaves to say about each.
//!
//! Every stage of a run shares one worktree. A batch holds every ready
//! read-only stage, every ready stage whose author marked it `parallel_safe`
//! ("what it writes doesn't clash with its siblings"), and at most one
//! ordinary writer. The mark is a promise about files, so it doesn't cover:
//! - an Action stage, which commits or ships the whole worktree: nothing else
//!   that can write starts beside it, marked or not;
//! - two Codex writers, which would share a Codex home that each launch
//!   clears in a sandboxed mission (`sandbox::prepare_codex_home`).
//!
//! What overlapped is recorded on each stage's row ([`CoWriter`]) as the
//! batch starts, never worked out from the graph afterwards: a stage may have
//! been edited, re-run or escalated onto another model since. Only a halted
//! stage from before the record was kept goes by its times ([`by_time`]).

use crate::db::{Db, RunStageRow};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

/// Another stage that could write in the worktree since a stage's attempt
/// began.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CoWriter {
    pub stage_id: String,
    pub position: i64,
    /// Its custom name on one line, else its role.
    pub name: String,
    /// It ran at the same time. False: it ran after the attempt had ended.
    pub beside: bool,
}

impl CoWriter {
    pub fn new(s: &RunStageRow, beside: bool) -> Self {
        // It goes in a sibling's prompt: a line break must not start a new one.
        let custom = s.custom_name.as_deref().unwrap_or("").split_whitespace().collect::<Vec<_>>().join(" ");
        let name = if custom.is_empty() { s.role.replace('_', " ") } else { custom };
        Self { stage_id: s.id.clone(), position: s.position, name, beside }
    }
}

/// Whether `s` can't change the worktree: [`super::stage_read_only`] on its
/// EFFECTIVE model (escalation applied), the one `Orchestrator::is_codex_cli`
/// uses, so an escalated stage isn't classed on a dialect it no longer runs.
pub(crate) fn read_only(db: &Db, s: &RunStageRow) -> bool {
    use super::cli_runner::{dialect_for_model, CliDialect};
    let model = super::Orchestrator::effective_model(s);
    // The role matters only for a Codex CLI stage; skip the lookup otherwise.
    let needs_role = s.substrate == "cli" && dialect_for_model(model) == CliDialect::Codex;
    let role = if needs_role { db.get_role(&s.role).ok().flatten() } else { None };
    super::stage_read_only(&s.substrate, model, s.tools.as_deref(), role.as_ref())
}

/// The co-writers of `s`, whose row is from before they were recorded: every
/// other of the run's `stages` that can write and was still at work after `s`
/// started, by the times on the rows. One reset since goes by when its last
/// attempt was archived.
pub(crate) fn by_time(db: &Db, stages: &[RunStageRow], s: &RunStageRow) -> Vec<CoWriter> {
    let Some(began) = s.started_at.as_deref() else { return Vec::new() };
    let after = |end: &str| end > began;
    stages
        .iter()
        .filter(|w| w.id != s.id && !read_only(db, w))
        .filter(|w| match (&w.started_at, &w.finished_at) {
            (Some(_), end) => end.as_deref().is_none_or(after),
            (None, _) => db.last_attempt_archived_at(&w.id).as_deref().is_some_and(after),
        })
        .map(|w| {
            let overlapped = |start: &str| s.finished_at.as_deref().is_none_or(|end| start < end);
            CoWriter::new(w, w.started_at.as_deref().is_some_and(overlapped))
        })
        .collect()
}

/// How a ready stage may share the worktree.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Lane {
    /// It can't change the worktree (`stage_read_only`).
    ReadOnly,
    /// It can, and its author says it doesn't clash with its siblings.
    Marked,
    /// It can.
    Writer,
    /// An Action role, or a role that can't be read.
    Ships,
}

/// Which of the `ready` stages, in position order, start together: their
/// indexes. Each is its [`Lane`] and whether it is a Codex writer. Without a
/// marked stage this is every read-only stage plus the first other one. Pure.
pub fn batch(ready: &[(Lane, bool)]) -> Vec<usize> {
    let (mut ordinary, mut writes, mut ships, mut codex) = (false, false, false, false);
    let mut out = Vec::new();
    for (i, (lane, is_codex)) in ready.iter().enumerate() {
        let joins = match lane {
            Lane::ReadOnly => true,
            Lane::Ships => !writes,
            Lane::Marked => !ships && !(codex && *is_codex),
            Lane::Writer => !ships && !ordinary && !(codex && *is_codex),
        };
        if !joins {
            continue;
        }
        out.push(i);
        if *lane != Lane::ReadOnly {
            writes = true;
            ordinary |= *lane == Lane::Writer;
            ships |= *lane == Lane::Ships;
            codex |= *is_codex;
        }
    }
    out
}

/// The stages that ran at the same time, of `co`.
pub fn beside(co: &[CoWriter]) -> Vec<&CoWriter> {
    co.iter().filter(|c| c.beside).collect()
}

/// `Build the API (stage 2) and implement (stage 3)`.
fn names(co: &[&CoWriter]) -> String {
    let each: Vec<String> = co.iter().map(|c| format!("{} (stage {})", c.name, c.position + 1)).collect();
    match each.split_last() {
        Some((last, [])) => last.clone(),
        Some((last, rest)) => format!("{} and {last}", rest.join(", ")),
        None => String::new(),
    }
}

/// Why the changes of `s` can't be discarded, `None` when they can: Discard
/// puts the whole worktree back to the stage's baseline, which would take
/// with it what every co-writer wrote. A stage that didn't start since its
/// last reset only has an earlier attempt's baseline, older still.
pub fn discard_refusal(s: &RunStageRow) -> Option<String> {
    if s.started_at.is_none() {
        return Some("Nothing was discarded: this attempt stopped before it started, so it changed nothing.".into());
    }
    (!s.co_writers.is_empty()).then(|| {
        format!(
            "Nothing was discarded: {} worked in the same worktree since this stage started. Discard puts the whole \
             worktree back to how it was then, so it would delete that work too. Undo what you don't want in Review.",
            names(&s.co_writers.iter().collect::<Vec<_>>())
        )
    })
}

/// The journal line of a stage that starts beside other writers.
pub fn start_notice(co: &[&CoWriter]) -> String {
    format!(
        "runs side by side with {}, in the same worktree: this stage's diff, commits and checks may include that work, \
         and its changes can't be discarded on their own",
        names(co)
    )
}

/// What a stage that starts beside other writers is told in its input.
pub fn prompt_note(co: &[&CoWriter]) -> String {
    format!(
        "Note: you share this worktree right now with {}, at work on files that aren't yours. Files you didn't touch \
         may appear, change or be half-written while you work: leave them alone, and never revert, format or clean \
         them up. Don't run anything that acts on the whole worktree, such as git add -A, stash, reset, checkout, \
         restore or clean.",
        names(co)
    )
}

/// The journal line of a worktree stage during which HEAD moved. With
/// `co` at work beside it, whose commits they are can't be told.
pub fn commit_notice(before: &str, after: &str, co: &[&CoWriter]) -> String {
    let short = |sha: &str| sha.chars().take(8).collect::<String>();
    let (b, a) = (short(before), short(after));
    if co.is_empty() {
        return format!(
            "⚠ this stage created git commit(s) ({b}…{a}) — pipeline stages should leave work uncommitted; the committed changes remain part of the run's diff"
        );
    }
    format!(
        "⚠ git commit(s) appeared while this stage ran side by side with {} ({b}…{a}), so which of them made each can't be told; the committed changes remain part of the run's diff",
        names(co)
    )
}

/// The positions a loop-back from the review at `review` to `target` leaves
/// alone, in an authored graph: of the stages that feed the review from
/// beside the target's branch, each one whose author, or the target's, said
/// that the two don't clash. `marked` holds the positions in [`Lane::Marked`],
/// so a mark on any other stage counts for nothing. One that is fed by a
/// stage that restarts restarts with it: its input changed. Pure.
pub fn spared_by_loop(stages: &[RunStageRow], target: i64, review: i64, marked: &HashSet<i64>) -> HashSet<i64> {
    let branch: HashSet<i64> = super::downstream_of(stages, target).iter().map(|s| s.position).collect();
    let mut apart: Vec<i64> =
        super::ancestors_of(stages, review).into_iter().filter(|p| *p > target && !branch.contains(p)).collect();
    apart.sort_unstable();
    let (mut spared, mut restarts) = (HashSet::new(), HashSet::new());
    for p in apart {
        let fed_anew = !super::ancestors_of(stages, p).is_disjoint(&restarts);
        let kept = !fed_anew && (marked.contains(&target) || marked.contains(&p));
        let set = if kept { &mut spared } else { &mut restarts };
        set.insert(p);
    }
    spared
}

#[cfg(test)]
mod tests;
