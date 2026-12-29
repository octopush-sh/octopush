//! The person's Stop, told apart from a failure (#1955).
//!
//! A stopped stage ends `failed`, like one that broke, so nothing that
//! restarts a stage by itself may read the difference from its row. It reads
//! the drive's stop flag instead: one fresh flag per drive, raised by Stop, by
//! Abort and by the posture watch. Once raised, whatever ended the stages in
//! flight, the drive starts nothing more: no escalation, no loop-back, no
//! automatic resume, no next stage. It ends with the run waiting for the
//! person, and the decision they take there begins a drive with its own flag.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use crate::db::RunStageRow;
use crate::error::AppResult;
use crate::orchestrator::types::{ReviewVerdict, RunStatus, StageStatus};
use crate::orchestrator::Orchestrator;

/// The journal line of a stage a stopped drive left waiting, not started.
pub const STOPPED_BEFORE_START: &str = "stopped by the director; this stage waits and starts when you approve it";

/// The same when its workspace's mission came to hold a Routine's run (#1275).
const TIGHTENED_BEFORE_START: &str = "paused: this Routine's run now ships nothing; approve this stage to start it with those checks";

/// How long [`Orchestrator::stop_run`] waits for a detached worker to take a
/// Stop. It polls every second, so a live one is well inside this.
const WORKER_TAKES_STOP: Duration = Duration::from_secs(3);

/// The stop of one drive.
#[derive(Default)]
pub(super) struct DriveStop {
    /// Raised to stop the drive; the runners poll it too.
    pub(super) flag: Arc<AtomicBool>,
    /// The posture watch raised it, not a person (`watch_posture`).
    pub(super) tightened: Arc<AtomicBool>,
}

impl Orchestrator {
    /// Stop what `run_id` has in flight, in this process: the runners halt at
    /// their next check and the drive ends. No-op when nothing drives it.
    pub fn stop_current_stage(&self, run_id: &str) -> AppResult<()> {
        if let Some(flag) = self.cancels.lock().get(run_id) {
            flag.store(true, Ordering::Relaxed);
        }
        Ok(())
    }

    /// The Stop button, wherever the run is driven. A detached run's worker
    /// is asked through its row, and this returns once the worker took the
    /// request, so that nothing starts after a Stop that answered. That
    /// includes a run its Claude plan parked just before: its scheduled resume
    /// is turned off, by the drive if there still is one, else here.
    pub async fn stop_run(&self, run_id: &str) -> AppResult<()> {
        self.stop_current_stage(run_id)?;
        let detached = self.db.lock().worker_lease_fresh(run_id)?;
        if detached {
            self.ask_worker_to_stop(run_id).await?;
        }
        self.cancel_plan_resume(run_id)
    }

    async fn ask_worker_to_stop(&self, run_id: &str) -> AppResult<()> {
        // Should the run now park at a stage not started, that is the
        // person's own hand: the bridge relays it silently, as after a Pause.
        self.note_director_pause(run_id);
        self.db.lock().set_stop_requested(run_id, true)?;
        let asked = std::time::Instant::now();
        while asked.elapsed() < WORKER_TAKES_STOP {
            tokio::time::sleep(Duration::from_millis(50)).await;
            let controls = self.db.lock().read_worker_controls(run_id)?;
            if !matches!(controls, Some((_, true, _))) {
                break;
            }
        }
        Ok(())
    }

    /// Whether the drive that holds `flag` was stopped. A detached drive reads
    /// the request on its row too, ahead of its worker's next poll.
    pub(super) fn stop_raised(&self, run_id: &str, flag: &AtomicBool) -> bool {
        if self.headless && !flag.load(Ordering::Relaxed) {
            let controls = self.db.lock().read_worker_controls(run_id);
            if matches!(controls, Ok(Some((status, stop, _))) if stop || status == "aborted") {
                flag.store(true, Ordering::Relaxed);
            }
        }
        flag.load(Ordering::Relaxed)
    }

    fn aborted(&self, run_id: &str) -> bool {
        matches!(self.db.lock().get_run(run_id), Ok(Some(r)) if r.status == "aborted")
    }

    /// Drive `run_id` until it pauses or ends, under a stop flag of its own.
    pub(super) async fn drive_inner(&self, run_id: &str, skip_budget_once: bool) -> AppResult<RunStatus> {
        let stop = DriveStop::default();
        self.cancels.lock().insert(run_id.to_string(), Arc::clone(&stop.flag));
        let result = self.drive_batches(run_id, skip_budget_once, &stop).await;
        self.cancels.lock().remove(run_id);
        self.drop_plan_resume_if_stopped(run_id, &stop);
        result
    }

    /// A stopped run waits for the person, whichever of its stages waited for
    /// the Claude plan: the scheduled resume is turned off, as by hand.
    pub(super) fn drop_plan_resume_if_stopped(&self, run_id: &str, stop: &DriveStop) {
        if !self.stop_raised(run_id, &stop.flag) || stop.tightened.load(Ordering::Relaxed) || self.aborted(run_id) {
            return;
        }
        if let Err(e) = self.cancel_plan_resume(run_id) {
            tracing::warn!(run_id = %run_id, error = %e, "turning off a stopped run's plan resume failed");
        }
    }

    /// Before a batch starts: when the drive was stopped since the last one,
    /// park `stage_id` (the next stage to start) as it stands, for the person
    /// to begin, as a Pause does. `None`: not stopped, go on.
    pub(super) fn park_if_stopped(&self, run_id: &str, stage_id: &str, stop: &DriveStop) -> AppResult<Option<RunStatus>> {
        if !self.stop_raised(run_id, &stop.flag) {
            return Ok(None);
        }
        // Abort raises the same flag, once the run is aborted: that stands.
        if self.aborted(run_id) {
            return Ok(Some(RunStatus::Aborted));
        }
        let (text, reason) = match stop.tightened.load(Ordering::Relaxed) {
            true => (TIGHTENED_BEFORE_START, "decision"),
            false => (STOPPED_BEFORE_START, "director"),
        };
        self.db.lock().set_run_stage_status(stage_id, "awaiting_checkpoint")?;
        self.db.lock().set_run_status(run_id, "paused", false)?;
        self.journal_notice(run_id, stage_id, text);
        self.emit_run_update(run_id);
        self.emit_checkpoint(run_id, stage_id, reason);
        Ok(Some(RunStatus::Paused))
    }

    /// `handle_stage_outcome` for a stopped drive: the stage keeps the outcome
    /// it ended with, and nothing it would set off by itself happens (an
    /// escalation, a First build's own resume, a loop-back). Returns whether
    /// it waits for the person.
    pub(super) fn handle_stopped_outcome(
        &self,
        run_id: &str,
        stage: &RunStageRow,
        status: StageStatus,
        verdict: Option<ReviewVerdict>,
    ) -> AppResult<bool> {
        let waits = match status {
            StageStatus::Failed | StageStatus::AwaitingCheckpoint => true,
            StageStatus::Done => {
                let sent_back = Self::stage_has_auto_loop(stage) && verdict != Some(ReviewVerdict::Pass);
                if sent_back {
                    self.journal_notice(
                        run_id,
                        &stage.id,
                        "auto loop: stopped by the director as this review ended, so nothing was sent back — pausing at a gate for your decision",
                    );
                }
                let gate = sent_back || stage.checkpoint || Self::stage_has_gated_loop(stage);
                if gate {
                    self.db.lock().set_run_stage_status(&stage.id, "awaiting_checkpoint")?;
                }
                gate
            }
            _ => false,
        };
        if waits {
            self.emit_checkpoint(run_id, &stage.id, "decision");
        }
        Ok(waits)
    }
}

#[cfg(test)]
pub(crate) mod tests;
