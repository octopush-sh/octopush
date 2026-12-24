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
//! been edited, re-run or escalated onto another model since.

use crate::db::RunStageRow;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

/// Another stage that could write in the worktree since a stage's attempt
/// began.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CoWriter {
    pub stage_id: String,
    pub position: i64,
    /// Its custom name, else its role.
    pub name: String,
    /// It ran at the same time. False: it ran after the attempt had ended.
    pub beside: bool,
}

impl CoWriter {
    pub fn new(s: &RunStageRow, beside: bool) -> Self {
        let custom = s.custom_name.as_deref().map(str::trim).filter(|n| !n.is_empty());
        Self {
            stage_id: s.id.clone(),
            position: s.position,
            name: custom.map(str::to_string).unwrap_or_else(|| s.role.replace('_', " ")),
            beside,
        }
    }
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
/// alone, in an authored graph: the stages that feed the review from beside
/// the target's branch, when the target or one of them is marked. Their
/// author said they don't depend on each other, so sending one back never
/// restarts the other. Empty without a mark. Pure.
pub fn spared_by_loop(stages: &[RunStageRow], target: i64, review: i64) -> HashSet<i64> {
    let feeds = super::ancestors_of(stages, review);
    let branch: HashSet<i64> = super::downstream_of(stages, target).iter().map(|s| s.position).collect();
    let marked = |p: i64| stages.iter().any(|s| s.position == p && s.parallel_safe);
    let apart: HashSet<i64> = feeds.into_iter().filter(|p| *p > target && !branch.contains(p)).collect();
    if marked(target) || apart.iter().any(|p| marked(*p)) {
        apart
    } else {
        HashSet::new()
    }
}

#[cfg(test)]
mod tests;
