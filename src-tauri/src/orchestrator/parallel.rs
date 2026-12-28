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
//!
//! The promise is checked when a batch ends ([`check_same_files`]): two of
//! its stages whose edit tools report the same file broke it. What a command
//! wrote is nobody's report, so it is said to be unknown, never guessed.

use super::evidence;
use crate::db::{Db, RunStageRow, StageDraft};
use crate::error::AppResult;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashSet};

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
        Self { stage_id: s.id.clone(), position: s.position, name: name(s.custom_name.as_deref(), &s.role), beside }
    }
}

/// A stage's custom name, else its role. It goes in a sibling's prompt: a
/// line break must not start a new one.
fn name(custom: Option<&str>, role: &str) -> String {
    let custom = custom.unwrap_or("").split_whitespace().collect::<Vec<_>>().join(" ");
    if custom.is_empty() { role.replace('_', " ") } else { custom }
}

/// Whether `s` can't change the worktree: [`super::stage_read_only`] on its
/// EFFECTIVE model (escalation applied), the one `Orchestrator::is_codex_cli`
/// uses, so an escalated stage isn't classed on a dialect it no longer runs.
/// `mcp` is the registry its MCP servers would run in ([`mcp_reads`]).
pub(crate) fn read_only(db: &Db, s: &RunStageRow, mcp: Option<&crate::mcp::McpRegistry>) -> bool {
    use super::cli_runner::{dialect_for_model, CliDialect};
    let model = super::Orchestrator::effective_model(s);
    // The role matters only for a Codex CLI stage; skip the lookup otherwise.
    let needs_role = s.substrate == "cli" && dialect_for_model(model) == CliDialect::Codex;
    let role = if needs_role { db.get_role(&s.role).ok().flatten() } else { None };
    // Only an API stage gets its servers' tools.
    let reads = s.substrate != "api" || mcp_reads(db, &s.id, mcp);
    super::stage_read_only(&s.substrate, model, s.tools.as_deref(), role.as_ref(), reads)
}

/// Whether every MCP tool run stage `stage_id` may call is marked read-only
/// (#1956): true with no servers; with some, only when `mcp` runs each on
/// its pinned config and every tool it listed is marked read-only. Starts
/// nothing, so a server not started yet counts as one that may write.
pub(crate) fn mcp_reads(db: &Db, stage_id: &str, mcp: Option<&crate::mcp::McpRegistry>) -> bool {
    let Ok(servers) = db.get_stage_mcp_servers(stage_id) else { return false };
    if servers.is_empty() {
        return true;
    }
    let (Some(registry), Ok(pinned)) = (mcp, db.get_stage_mcp_pinned(stage_id)) else { return false };
    registry.known_read_only(&pinned, &servers)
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
        .filter(|w| w.id != s.id && !read_only(db, w, None))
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

/// A stage's [`Lane`], and whether it is a Codex writer. `reads` is
/// [`super::stage_read_only`]'s verdict on it. An Action role ignores its
/// mark, whenever it became one.
pub(crate) fn lane(db: &Db, reads: bool, role: &str, marked: bool, codex: bool) -> (Lane, bool) {
    if reads {
        return (Lane::ReadOnly, false);
    }
    let lane = match db.get_role(role).ok().flatten() {
        Some(role) if !role.ships() && marked => Lane::Marked,
        Some(role) if !role.ships() => Lane::Writer,
        _ => Lane::Ships,
    };
    (lane, codex)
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

/// Stages a crew draws side by side that won't run at the same time.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Turns {
    /// The positions of those that wait for another.
    pub waits: Vec<i64>,
    /// Who waits for whom, why, and what to turn on, when that changes it.
    pub text: String,
    /// The mark ([`Lane::Marked`]) on those that wait changes it. Never on
    /// one that ships.
    pub mark: bool,
}

/// The turns the stages of a crew will take, by the rule the drive follows
/// ([`batch`]) when every stage ends well and no review sends work back. A
/// loop is no reason of its own: a review that can write waits as any writer.
pub fn turns(db: &Db, crew: &[StageDraft]) -> Vec<Turns> {
    use super::cli_runner::{dialect_for_model, CliDialect};
    // With no parent recorded the crew is a chain.
    if crew.iter().all(|s| s.parents.is_empty()) {
        return Vec::new();
    }
    let roles: Vec<_> = crew.iter().map(|s| db.get_role(&s.role).ok().flatten()).collect();
    let lanes: Vec<(Lane, bool)> = crew
        .iter()
        .zip(&roles)
        .map(|(s, role)| {
            // Before a run nothing says what its MCP servers' tools are.
            let reads =
                super::stage_read_only(&s.substrate, &s.agent_model, s.tools.as_deref(), role.as_ref(), s.mcp_servers.is_empty());
            lane(db, reads, &s.role, s.parallel_safe, s.substrate == "cli" && dialect_for_model(&s.agent_model) == CliDialect::Codex)
        })
        .collect();
    let labels: Vec<String> =
        crew.iter().zip(&roles).map(|(s, role)| name(s.custom_name.as_deref(), role.as_ref().map_or(&s.role, |r| &r.label))).collect();
    // By name; with its number only when another stage has the same one.
    let named = |of: &[usize]| {
        let twice = |i: usize| labels.iter().filter(|l| **l == labels[i]).count() > 1;
        list(of.iter().map(|i| if twice(*i) { format!("{} (stage {})", labels[*i], i + 1) } else { labels[*i].clone() }).collect())
    };
    let claude_review =
        |i: &usize| crew[*i].substrate == "cli" && roles[*i].as_ref().is_some_and(|r| r.artifact_kind == super::types::ArtifactKind::Review);
    let (mut done, mut told, mut out) = (HashSet::new(), HashSet::new(), Vec::new());
    loop {
        let fed = |i: &usize| crew[*i].parents.iter().all(|p| done.contains(&(*p as usize)));
        let ready: Vec<usize> = (0..crew.len()).filter(|i| !done.contains(i) && fed(i)).collect();
        let starts: Vec<usize> = batch(&ready.iter().map(|i| lanes[*i]).collect::<Vec<_>>()).into_iter().map(|k| ready[k]).collect();
        if starts.is_empty() {
            return out;
        }
        let writers: Vec<usize> = starts.iter().copied().filter(|i| lanes[*i].0 != Lane::ReadOnly).collect();
        let ships = |i: &usize| lanes[*i].0 == Lane::Ships;
        // Those left out, by what keeps them out, first what no mark lifts.
        let left: Vec<usize> = ready.into_iter().filter(|i| !starts.contains(i)).collect();
        let (shipping, rest): (Vec<usize>, Vec<usize>) = left.into_iter().partition(|i| ships(i) || writers.iter().any(ships));
        let (codex, unmarked): (Vec<usize>, Vec<usize>) = rest.into_iter().partition(|i| lanes[*i].1 && writers.iter().any(|w| lanes[*w].1));
        for (why, mut waits) in [shipping, codex, unmarked].into_iter().enumerate() {
            // Each is told once for each reason.
            waits.retain(|i| told.insert((*i, why)));
            if waits.is_empty() {
                continue;
            }
            let with: Vec<usize> = writers.iter().copied().filter(|i| [true, lanes[*i].1, lanes[*i].0 == Lane::Writer][why]).collect();
            let (who, others) = (named(&waits), if waits.len() > 1 && why > 0 { " and for each other" } else { "" });
            let because = match why {
                0 => "a stage that commits or ships never runs while another can change files.".to_string(),
                1 => "two stages that write on Codex never run at the same time.".to_string(),
                _ => format!(
                    "{} can change files{}. If they won't touch the same ones, turn on Side by side for {who}.",
                    if waits.len() == 1 { "both" } else { "each" },
                    if waits.iter().chain(&with).any(claude_review) { " (a review on Claude Code can too)" } else { "" },
                ),
            };
            let text = format!("{who} will wait for {}{others}: {because}", named(&with));
            out.push(Turns { waits: waits.iter().map(|i| *i as i64).collect(), text, mark: why == 2 });
        }
        done.extend(starts);
    }
}

/// Stages that ran side by side and changed the same files, as the run's
/// event log keeps it (`db::RUN_EVENT_SAME_FILES`).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SameFiles {
    /// In position order.
    pub stages: Vec<CoWriter>,
    /// By their paths from the worktree's root, at most
    /// [`evidence::FILES_KEPT`]. None: a list was cut, so whether they
    /// changed the same ones can't be told.
    pub files: Vec<String>,
    /// There may be more.
    #[serde(default)]
    pub cut: bool,
}

/// What the app, `octopush-mcp` and the journal say of one [`SameFiles`].
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SameFilesLine {
    pub stage_ids: Vec<String>,
    pub text: String,
    /// It is about one file, and no more.
    pub one: bool,
    /// The director let the run go on since: the app shows the line beside
    /// every decision, so they knew.
    pub seen: bool,
}

/// `a.rs, b.rs and 2 more files`.
fn some_files(files: &[String]) -> String {
    match files {
        [a, b, rest @ ..] if rest.len() > 1 => list(vec![a.clone(), b.clone(), format!("{} more files", rest.len())]),
        _ => list(files.to_vec()),
    }
}

fn same_files_line(r: &SameFiles) -> SameFilesLine {
    let who = names(&r.stages.iter().collect::<Vec<_>>());
    let one = r.files.len() == 1 && !r.cut;
    let text = if r.files.is_empty() {
        format!(
            "{who} ran side by side and changed too many files to compare them all, so it can't be told whether two changed the \
             same one. Check their changes before they ship."
        )
    } else {
        let all = if r.stages.len() == 2 { "both " } else { "" };
        let (was, it, ships) = if one { ("was", "it", "it ships") } else { ("were", "them", "they ship") };
        let more = if r.cut { ", and maybe more," } else { "" };
        format!(
            "{}{more} {was} changed by {all}{who}, which ran side by side. One may have written over the other: check {it} before {ships}.",
            some_files(&r.files)
        )
    };
    SameFilesLine { stage_ids: r.stages.iter().map(|s| s.stage_id.clone()).collect(), text, one, seen: false }
}

fn records(db: &Db, run_id: &str) -> AppResult<Vec<(SameFiles, bool)>> {
    let records = db.list_same_files(run_id)?;
    if records.is_empty() {
        return Ok(Vec::new());
    }
    let went_on = |decision: &str| matches!(decision, "approve" | "edit" | "accept");
    let last = db.list_director_decisions(run_id)?.iter().rev().find(|d| went_on(&d.payload.decision)).map_or(0, |d| d.id);
    Ok(records.into_iter().map(|r| (r.payload, r.id < last)).collect())
}

/// The files that stages of the run changed side by side, in words.
pub fn same_files(db: &Db, run_id: &str) -> AppResult<Vec<SameFilesLine>> {
    Ok(records(db, run_id)?.iter().map(|(r, seen)| SameFilesLine { seen: *seen, ..same_files_line(r) }).collect())
}

/// What [`check_same_files`] found, for the journal.
#[derive(Default, Debug)]
pub(crate) struct Checked {
    /// A stage's id and what to say on it.
    pub notices: Vec<(String, String)>,
    /// The files the stages report having changed, by [`file_key`], when each
    /// of them says them all.
    pub reported: Option<HashSet<String>>,
}

/// A file's name as a Mac's volume compares it (`name_fold::fold`): two
/// names that differ only in case or in Unicode form are one file there.
pub(crate) fn file_key(file: &str) -> String {
    crate::name_fold::fold(file)
}

/// Compare the files that the stages of `batch`, just ended, report having
/// changed with those of every stage that ran beside them, and record each
/// set of stages that changed the same ones, or may have. A stage that
/// resumed after a halt is compared with the one that ran beside it before.
/// What is already recorded and nobody has seen yet isn't recorded again.
pub(crate) fn check_same_files(db: &Db, run_id: &str, batch: &[String]) -> AppResult<Checked> {
    let stages = db.list_run_stages(run_id)?;
    let lists = |a: &RunStageRow, b: &RunStageRow| a.co_writers.iter().any(|c| c.beside && c.stage_id == b.id);
    let near = |a: &RunStageRow, b: &RunStageRow| (batch.contains(&a.id) || batch.contains(&b.id)) && (lists(a, b) || lists(b, a));
    let group: Vec<&RunStageRow> = stages.iter().filter(|s| stages.iter().any(|o| near(s, o))).collect();
    let mut out = Checked { reported: Some(HashSet::new()), ..Default::default() };
    // Each file by its [`file_key`], as first written, with who changed it.
    let mut changed: BTreeMap<String, (String, Vec<usize>)> = BTreeMap::new();
    let (mut resumed, mut cut, mut idle) = (Vec::new(), Vec::new(), Vec::new());
    // A review's loop-back can go on with the session of an attempt that was
    // done: what a stage changed up to its last one was compared then.
    let since: Vec<Option<String>> = group.iter().map(|s| db.last_done_archived_at(&s.id)).collect();
    for (i, s) in group.iter().enumerate() {
        let mut entries = evidence::current_attempt(&db.list_stage_log(&s.id)?);
        let done = since[i].as_deref().and_then(|at| chrono::DateTime::parse_from_rfc3339(at).ok());
        let done = done.map_or(i64::MIN, |at| at.timestamp_millis());
        // That attempt's entries are before the marker of a start that went
        // on with its session: never past the last one, so a pass whose
        // clock was set back since isn't taken for it.
        let carried = entries.iter().rposition(|e| e["kind"] == "reset").unwrap_or(0);
        if let Some(last) = entries[..carried].iter().rposition(|e| e["at"].as_i64().is_some_and(|at| at <= done)) {
            entries.drain(..=last);
        }
        resumed.push(entries.iter().any(|e| e["kind"] == "reset" && e["resumed"] == true));
        let files = evidence::files_changed(&entries);
        cut.push(files.as_ref().is_some_and(|(_, cut)| *cut));
        idle.push(files.as_ref().is_some_and(|(files, cut)| files.is_empty() && !cut));
        if files.is_none() || cut[i] {
            out.reported = None;
        }
        for file in files.unwrap_or_default().0.into_iter().collect::<BTreeSet<_>>() {
            let key = file_key(&file);
            if let Some(reported) = &mut out.reported {
                reported.insert(key.clone());
            }
            // A stage can name one file in two ways: it is named once.
            let by = &mut changed.entry(key).or_insert_with(|| (file, Vec::new())).1;
            if !by.contains(&i) {
                by.push(i);
            }
        }
    }
    // Both list each other, or the one that doesn't went on with the session
    // that ran beside the other. One that ended before the other was sent back
    // ran beside an earlier attempt of it; two of the batch just ended ran
    // together, whatever the clock said in between.
    let ended = |i: usize| batch.contains(&group[i].id);
    let beside = |i: usize, j: usize| {
        lists(group[i], group[j]) && ((ended(i) && ended(j)) || group[i].finished_at.is_none() || group[i].finished_at >= since[j])
    };
    let together = |i: usize, j: usize| {
        let (ij, ji) = (beside(i, j), beside(j, i));
        i != j && (ij || ji) && (ij || resumed[i]) && (ji || resumed[j])
    };
    let mut clashes: BTreeMap<Vec<usize>, Vec<String>> = BTreeMap::new();
    for (file, by) in changed.into_values() {
        let who: Vec<usize> = by.iter().copied().filter(|i| by.iter().any(|j| together(*i, *j))).collect();
        if !who.is_empty() {
            clashes.entry(who).or_default().push(file);
        }
    }
    // One whose list was cut can't be called clean, beside one that changed
    // something.
    for i in (0..group.len()).filter(|i| cut[*i]) {
        let who: Vec<usize> = (0..group.len()).filter(|j| *j == i || (together(i, *j) && !idle[*j])).collect();
        if who.len() > 1 && !clashes.keys().any(|k| who.iter().all(|w| k.contains(w))) {
            clashes.insert(who, Vec::new());
        }
    }
    let unseen: Vec<SameFiles> = records(db, run_id)?.into_iter().filter(|(_, seen)| !seen).map(|(r, _)| r).collect();
    for (who, mut files) in clashes {
        let stages: Vec<CoWriter> = who.iter().map(|i| CoWriter::new(group[*i], true)).collect();
        let ids = |of: &[CoWriter]| of.iter().map(|s| s.stage_id.clone()).collect::<Vec<_>>();
        let said: Vec<&SameFiles> = unseen.iter().filter(|r| ids(&r.stages) == ids(&stages)).collect();
        let cut = files.len() > evidence::FILES_KEPT || who.iter().any(|i| cut[*i]);
        files.retain(|f| !said.iter().any(|r| r.files.iter().any(|s| file_key(s) == file_key(f))));
        if said.iter().any(|r| r.cut) || (files.is_empty() && !cut) {
            continue;
        }
        files.truncate(evidence::FILES_KEPT);
        let record = SameFiles { stages, files, cut };
        db.record_same_files(run_id, &record)?;
        let text = format!("⚠ {}", same_files_line(&record).text);
        out.notices.extend(record.stages.into_iter().map(|s| (s.stage_id, text.clone())));
    }
    Ok(out)
}

/// The journal line for `files` that changed while stages ran side by side
/// and that none of them reports.
pub(crate) fn unreported_line(files: &[String]) -> String {
    let it = if files.len() == 1 { "it" } else { "them" };
    format!(
        "{} also changed while stages ran side by side, and none of them says so: a command changed {it}, or someone outside the run",
        some_files(files)
    )
}

/// The stages that ran at the same time, of `co`.
pub fn beside(co: &[CoWriter]) -> Vec<&CoWriter> {
    co.iter().filter(|c| c.beside).collect()
}

/// `Build the API (stage 2) and implement (stage 3)`.
fn names(co: &[&CoWriter]) -> String {
    list(co.iter().map(|c| format!("{} (stage {})", c.name, c.position + 1)).collect())
}

/// `a`, `a and b`, `a, b and c`.
fn list(each: Vec<String>) -> String {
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
/// so a mark on any other stage counts for nothing, and `ships` those in
/// [`Lane::Ships`]: one always runs again, or the target's new work would
/// never ship. One that is fed by a stage that restarts restarts with it:
/// its input changed. Pure.
pub fn spared_by_loop(stages: &[RunStageRow], target: i64, review: i64, marked: &HashSet<i64>, ships: &HashSet<i64>) -> HashSet<i64> {
    let branch: HashSet<i64> = super::downstream_of(stages, target).iter().map(|s| s.position).collect();
    let mut apart: Vec<i64> =
        super::ancestors_of(stages, review).into_iter().filter(|p| *p > target && !branch.contains(p)).collect();
    apart.sort_unstable();
    let (mut spared, mut restarts) = (HashSet::new(), HashSet::new());
    for p in apart {
        let fed_anew = !super::ancestors_of(stages, p).is_disjoint(&restarts);
        let kept = !fed_anew && !ships.contains(&p) && (marked.contains(&target) || marked.contains(&p));
        let set = if kept { &mut spared } else { &mut restarts };
        set.insert(p);
    }
    spared
}

#[cfg(test)]
mod tests;
