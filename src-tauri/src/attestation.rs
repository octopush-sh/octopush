//! Provenance you can verify (#1425): a settled crew run as an in-toto
//! Statement (v1), the open attestation format supply-chain tools read.
//!
//! The Statement binds what Octopush recorded about a run to the commits the
//! run's own stages made. `subject` lists those commits (`gitCommit`
//! digests). `predicate` (type [`PREDICATE_TYPE`]) holds the crew, every
//! stage (role, substrate, the model it ran on, effort, status, gate, loop
//! count, verdict, tokens and cost, unpriced kept unpriced), every decision
//! the director made with its time, and every time HEAD moved while stages
//! ran. It never holds a prompt, the brief, an artifact, feedback, code or a
//! file's contents.
//!
//! [`gather`] reads the facts from the database; [`run_attestation`] is pure.
//! Nothing is signed or uploaded: the user saves the file where they choose.

use crate::db::{Db, DirectorDecision, RunEventRow, RunStageRow, StageCommits, StageRef};
use crate::error::{AppError, AppResult};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet};

/// The in-toto Statement type, v1.
pub const STATEMENT_TYPE: &str = "https://in-toto.io/Statement/v1";
/// The predicate type of a crew run, versioned: a later change to the
/// predicate's meaning gets a new version.
pub const PREDICATE_TYPE: &str = "https://octopush.sh/attestation/crew-run/v1";

/// Everything the builder reads about one run, as recorded.
#[derive(Clone, Debug, PartialEq)]
pub struct RunFacts {
    pub run_id: String,
    /// The crew's name; `None` when its pipeline was deleted since.
    pub crew: Option<String>,
    pub status: String,
    pub created_at: String,
    pub finished_at: Option<String>,
    /// The run's spend, earlier attempts included (`runs.cost_usd`).
    pub cost_usd: f64,
    pub stages: Vec<StageFacts>,
    pub decisions: Vec<RunEventRow<DirectorDecision>>,
    pub commits: Vec<RunEventRow<StageCommits>>,
    /// The Octopush version that wrote the Statement.
    pub octopush_version: String,
}

/// One stage of the run, as recorded.
#[derive(Clone, Debug, PartialEq)]
pub struct StageFacts {
    pub position: i64,
    pub role: String,
    /// `api` or `cli`.
    pub substrate: String,
    /// The model it ran on.
    pub model: String,
    pub effort: Option<String>,
    pub escalated: bool,
    pub status: String,
    /// A checkpoint gate was set on it.
    pub gate: bool,
    pub loop_iterations: i64,
    /// `pass` or `changes_requested`, for a review stage that gave one.
    pub verdict: Option<&'static str>,
    pub cost: StageCost,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub started_at: Option<String>,
    pub finished_at: Option<String>,
}

/// What a stage's latest attempt cost. Unpriced is never written as `$0`:
/// a stage that used tokens and cost `$0` is priced only when its model is
/// explicitly free (see [`gather`]).
#[derive(Clone, Debug, PartialEq)]
pub enum StageCost {
    Priced(f64),
    /// The model it ran on has no price in the catalog.
    NoPrice,
    /// Its CLI stopped before it reported usage.
    UsageNotReported,
}

/// Whether `sha` reads as a git commit id: 40 (SHA-1) or 64 (SHA-256)
/// lowercase hex characters, what in-toto's `gitCommit` digest takes.
fn is_commit_id(sha: &str) -> bool {
    matches!(sha.len(), 40 | 64) && sha.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// The commits the run's stages made, as in-toto subjects: on each branch,
/// the run's final tip, when a batch of its stages wrote it (`newTip`),
/// named by the branch (no name when HEAD was detached). A commit's id binds
/// its whole history, so the final one on a branch covers the earlier ones
/// there. A branch the run left on a commit it didn't write (a later reset,
/// checkout or fast-forward) names nothing, even if the run wrote a commit
/// there before; so does an id that isn't a commit id. Sorted by branch.
pub fn subjects(commits: &[RunEventRow<StageCommits>]) -> Vec<Value> {
    let mut last: BTreeMap<Option<String>, &StageCommits> = BTreeMap::new();
    for c in commits {
        last.insert(c.payload.branch.clone(), &c.payload);
    }
    last.into_iter()
        .filter(|(_, c)| c.new_tip && is_commit_id(&c.after))
        .map(|(branch, c)| {
            let mut s = Map::new();
            if let Some(b) = branch {
                s.insert("name".into(), Value::String(b));
            }
            s.insert("digest".into(), json!({ "gitCommit": c.after }));
            Value::Object(s)
        })
        .collect()
}

/// Why this run can't be exported yet, or `Ok`. A Statement needs a run
/// that has settled, and at least one subject (tools that read in-toto
/// refuse a Statement with none).
pub fn exportable(facts: &RunFacts) -> Result<(), &'static str> {
    if !matches!(facts.status.as_str(), "completed" | "aborted" | "failed") {
        return Err("This run hasn't settled yet. Export its provenance once it has.");
    }
    if subjects(&facts.commits).is_empty() {
        return Err("This run's stages made no commits, so a provenance statement has nothing to name.");
    }
    Ok(())
}

fn stage_ref(s: &StageRef) -> Value {
    json!({ "position": s.position, "role": s.role })
}

fn stage_cost(c: &StageCost) -> Value {
    match c {
        StageCost::Priced(usd) => json!({ "usd": usd, "priced": true }),
        StageCost::NoPrice => json!({ "usd": null, "priced": false, "unpriced": "no_price" }),
        StageCost::UsageNotReported => json!({ "usd": null, "priced": false, "unpriced": "usage_not_reported" }),
    }
}

/// The run as an in-toto Statement v1. Pure: the same facts give the same
/// Statement.
pub fn run_attestation(facts: &RunFacts) -> Value {
    let stages: Vec<Value> = facts
        .stages
        .iter()
        .map(|s| {
            // Usage its CLI never reported is unknown, not zero.
            let tokens = if matches!(s.cost, StageCost::UsageNotReported) {
                Value::Null
            } else {
                json!({ "input": s.input_tokens, "output": s.output_tokens })
            };
            json!({
                "position": s.position,
                "role": s.role,
                "substrate": s.substrate,
                "model": s.model,
                "effort": s.effort,
                "escalated": s.escalated,
                "status": s.status,
                "gate": s.gate,
                "loopIterations": s.loop_iterations,
                "verdict": s.verdict,
                "tokens": tokens,
                "cost": stage_cost(&s.cost),
                "startedAt": s.started_at,
                "finishedAt": s.finished_at,
            })
        })
        .collect();
    let unpriced_stages = facts.stages.iter().filter(|s| !matches!(s.cost, StageCost::Priced(_))).count();
    let decisions: Vec<Value> = facts
        .decisions
        .iter()
        .map(|d| {
            json!({
                "decision": d.payload.decision,
                "stage": d.payload.stage.as_ref().map(stage_ref),
                "waitingOn": d.payload.waiting_on,
                "at": d.at,
            })
        })
        .collect();
    let commits: Vec<Value> = facts
        .commits
        .iter()
        .map(|c| {
            json!({
                "stages": c.payload.stages.iter().map(stage_ref).collect::<Vec<_>>(),
                "branch": c.payload.branch,
                "before": c.payload.before,
                "after": c.payload.after,
                "madeByStages": c.payload.new_tip,
                "at": c.at,
            })
        })
        .collect();
    json!({
        "_type": STATEMENT_TYPE,
        "subject": subjects(&facts.commits),
        "predicateType": PREDICATE_TYPE,
        "predicate": {
            "crew": { "name": facts.crew },
            "run": {
                "id": facts.run_id,
                "status": facts.status,
                "createdAt": facts.created_at,
                "finishedAt": facts.finished_at,
                // Priced spend only, earlier attempts included; the stages
                // whose cost is unknown are counted, never added as $0.
                "cost": { "pricedUsd": facts.cost_usd, "unpricedStages": unpriced_stages },
            },
            "stages": stages,
            "decisions": decisions,
            "commits": commits,
            "exporter": { "name": "Octopush", "version": facts.octopush_version },
        },
    })
}

/// The Statement as the file's text: pretty JSON and a final newline.
pub fn to_text(statement: &Value) -> AppResult<String> {
    let mut text = serde_json::to_string_pretty(statement)?;
    text.push('\n');
    Ok(text)
}

/// The Statement's file text for a run that can be exported, or the reason
/// it can't: no such run, not settled, or nothing to name
/// ([`exportable`]). What `save_run_attestation` writes, before its dialog.
pub fn statement_text(db: &Db, run_id: &str, free: &dyn Fn(&str) -> bool) -> AppResult<String> {
    let facts = gather(db, run_id, free)?.ok_or_else(|| AppError::Other("run not found".into()))?;
    exportable(&facts).map_err(|why| AppError::Other(why.into()))?;
    to_text(&run_attestation(&facts))
}

/// The file name the save dialog suggests.
pub fn file_name(run_id: &str) -> String {
    let short: String = run_id.chars().filter(|c| c.is_ascii_alphanumeric()).take(8).collect();
    format!("octopush-run-{short}.intoto.json")
}

/// A review stage's verdict from its latest attempt: the verdict notice an
/// API stage journals, else the `VERDICT:` line in its hand-off text (what a
/// CLI stage's verdict is read from). The text is read, never kept. The
/// caller asks only for a review stage (a role that can loop, or a stage
/// with a loop target): another stage's text may hold such a line by chance.
pub fn stage_verdict(journal: &[String], artifact: Option<&str>) -> Option<&'static str> {
    use crate::orchestrator::runner::{parse_verdict, VERDICT_CHANGES_NOTICE, VERDICT_PASSED_NOTICE};
    use crate::orchestrator::types::ReviewVerdict;
    let mut noticed = None;
    for entry in journal {
        let Ok(v) = serde_json::from_str::<Value>(entry) else { continue };
        match v.get("kind").and_then(|k| k.as_str()) {
            // A reset starts a fresh attempt: an older verdict isn't this one's.
            Some("reset") => noticed = None,
            Some("notice") => match v.get("text").and_then(|t| t.as_str()) {
                Some(t) if t == VERDICT_PASSED_NOTICE => noticed = Some("pass"),
                Some(t) if t == VERDICT_CHANGES_NOTICE => noticed = Some("changes_requested"),
                _ => {}
            },
            _ => {}
        }
    }
    noticed.or_else(|| {
        let text = artifact
            .and_then(|j| serde_json::from_str::<Value>(j).ok())
            .and_then(|v| v.get("text").and_then(|t| t.as_str()).map(str::to_string))?;
        parse_verdict(&text).map(|v| match v {
            ReviewVerdict::Pass => "pass",
            ReviewVerdict::ChangesRequested => "changes_requested",
        })
    })
}

/// The model a stage ran on: what it reported (`ran_model`), else the
/// escalation model once escalated, else the one it was given.
fn model_of(s: &RunStageRow, ran: &HashMap<String, String>) -> String {
    if let Some(m) = ran.get(&s.id) {
        return m.clone();
    }
    match (&s.escalate_model, s.escalated) {
        (Some(m), true) => m.clone(),
        _ => s.agent_model.clone(),
    }
}

/// Read one run's facts from the database. `free` says whether a model is
/// explicitly free in the catalog (a local model, or one priced at `$0`).
/// A stage's cost is what it recorded: more than `$0` is priced, even if its
/// model has left the catalog since; `$0` is priced only when it used no
/// tokens or its model is free, and otherwise unpriced (the ledger booked it
/// at `$0` for want of a price, and a price added later doesn't reprice the
/// stage). `None` when there is no such run.
pub fn gather(db: &Db, run_id: &str, free: &dyn Fn(&str) -> bool) -> AppResult<Option<RunFacts>> {
    let Some(run) = db.get_run(run_id)? else { return Ok(None) };
    let rows = db.list_run_stages(run_id)?;
    let ran = db.ran_models(run_id)?;
    let unreported: HashSet<String> = db.usage_unreported_stage_ids(run_id)?;
    let mut stages = Vec::with_capacity(rows.len());
    for s in &rows {
        let model = model_of(s, &ran);
        let cost = if unreported.contains(&s.id) {
            StageCost::UsageNotReported
        } else if s.cost_usd > 0.0 || s.input_tokens + s.output_tokens == 0 || free(&model) {
            StageCost::Priced(s.cost_usd)
        } else {
            StageCost::NoPrice
        };
        let reviews = s.loop_target_position.is_some()
            || db.get_role(&s.role).ok().flatten().is_some_and(|r| r.can_loop);
        let verdict = if reviews {
            stage_verdict(&db.stage_log_notices(&s.id)?, s.artifact.as_deref())
        } else {
            None
        };
        let effort = match (s.escalated, s.escalate_effort, s.effort) {
            (true, Some(e), _) => Some(e),
            (_, _, e) => e,
        };
        stages.push(StageFacts {
            position: s.position,
            role: s.role.clone(),
            substrate: s.substrate.clone(),
            model,
            effort: effort.map(|e| e.as_str().to_string()),
            escalated: s.escalated,
            status: s.status.clone(),
            gate: s.checkpoint,
            loop_iterations: s.loop_iterations,
            verdict,
            cost,
            input_tokens: s.input_tokens,
            output_tokens: s.output_tokens,
            started_at: s.started_at.clone(),
            finished_at: s.finished_at.clone(),
        });
    }
    Ok(Some(RunFacts {
        run_id: run.id.clone(),
        crew: db.pipeline_name(&run.pipeline_id)?,
        status: run.status.clone(),
        created_at: run.created_at.clone(),
        finished_at: run.finished_at.clone(),
        cost_usd: run.cost_usd,
        stages,
        decisions: db.list_director_decisions(run_id)?,
        commits: db.list_stage_commits(run_id)?,
        octopush_version: env!("CARGO_PKG_VERSION").to_string(),
    }))
}
