import { useEffect, useRef, useState, type ReactElement } from "react";
import { AlertTriangle, Ban, CircleStop, Maximize2, Pause } from "lucide-react";
import { toastRefusal, useRunsStore } from "../stores/runsStore";
import { usePipelineStore } from "../stores/pipelineStore";
import { beaconAnchor } from "../lib/beacon";
import { DIRECT_CARD, iconButtonClass } from "../lib/directStyles";
import { PipelineSetup } from "./PipelineSetup";
import { PipelineBuilder } from "./PipelineBuilder";
import { RunFlow } from "./RunFlow";
import { StageFocus } from "./StageFocus";
import { RunControlBar } from "./RunControlBar";
import { isPlanWaiting, pickBlockedStage } from "../lib/planWait";
import { sendBackGate } from "../lib/reviewComments";
import { RunLedger } from "./RunLedger";
import { StatusLine } from "./StatusLine";
import { BriefModal } from "./BriefModal";
import { FadeSwap } from "./primitives/FadeSwap";
import { nextStages } from "../lib/gateComments";
import { firstBuildOnItsOwn, isFirstBuild } from "../lib/firstBuild";
import { PromiseStrip } from "./PromiseStrip";
import { ipc } from "../lib/ipc";
import { runAtEnd } from "../lib/resultCard";
import { DirectResult } from "./direct/DirectResult";
import { RepoHooksHalt } from "./direct/RepoHooksHalt";
import { isRepoHooksOn } from "../lib/stageHalt";
import { useFirstBuildEnd } from "../hooks/useFirstBuildEnd";
import { useFirstBuildStore } from "../stores/firstBuildStore";
import { isBudgetPark } from "../lib/firstBuild";
import { stageTitle } from "../lib/stageMeta";
import { siblingsAtWork } from "../lib/coWriters";

interface Props {
  active: boolean;
  workspaceId: string;
  defaultTask: string;
  linkedIssueKey: string | null;
  workspacePath: string;
  /** Open an absolute path in Review's editor (the launcher's "Open MEMORY.md"). */
  onOpenFile?: (path: string) => void;
}

export function DirectCanvas({ active, workspaceId, defaultTask, linkedIssueKey, workspacePath, onOpenFile }: Props) {
  const loadRuns = useRunsStore((s) => s.loadRuns);
  const refreshDetail = useRunsStore((s) => s.refreshDetail);
  const viewedId = useRunsStore((s) => s.getViewedRunId(workspaceId));
  const executingRun = useRunsStore((s) => s.hasExecutingRun(workspaceId));
  const detail = useRunsStore((s) => (viewedId ? s.getDetail(viewedId) : undefined));
  const selectedStageId = useRunsStore((s) => (viewedId ? s.getSelectedStageId(viewedId) : null));
  const selectStage = useRunsStore((s) => s.selectStage);
  const begin = useRunsStore((s) => s.begin);
  const start = useRunsStore((s) => s.start);
  const resolve = useRunsStore((s) => s.resolve);
  const approveWithComments = useRunsStore((s) => s.approveWithComments);
  const resolveGate = useRunsStore((s) => s.resolveGate);
  const answerBlocker = useRunsStore((s) => s.answerBlocker);
  const abort = useRunsStore((s) => s.abort);
  const stopStage = useRunsStore((s) => s.stopStage);
  const pauseRun = useRunsStore((s) => s.pauseRun);
  const updateStage = useRunsStore((s) => s.updateStage);
  const rerunFromStage = useRunsStore((s) => s.rerunFromStage);
  const selectRun = useRunsStore((s) => s.selectRun);
  const setLauncherPrefill = useRunsStore((s) => s.setLauncherPrefill);
  const endFirstBuild = useRunsStore((s) => s.endFirstBuild);
  const raiseBudget = useRunsStore((s) => s.raiseBudget);

  // Builder: undefined = closed; null = compose new; a pipelineId = edit that one.
  const [builder, setBuilder] = useState<undefined | null | string>(undefined);
  const pipelines = usePipelineStore((s) => s.pipelines);
  const [briefOpen, setBriefOpen] = useState(false);

  useEffect(() => { if (active) void loadRuns(workspaceId); }, [active, workspaceId, loadRuns]);
  useEffect(() => {
    if (active && viewedId && !detail?.run) void refreshDetail(viewedId);
  }, [active, viewedId, detail?.run, refreshDetail]);

  const run = detail?.run;
  const stages = detail?.stages ?? [];
  // A sibling's gate, halt or question beats a plan-limited stage: the
  // decision shows (with the beacon) even while the plan wait is scheduled.
  const blockedStage = pickBlockedStage(stages);
  // A First build's end (#1318, B4): its last gate, its budget stop, and the
  // result card opened on what exists at that stop.
  const firstBuildRun = !!detail && isFirstBuild(detail);
  const lastPosition = stages.reduce((m, s) => Math.max(m, s.position), -1);
  const atFinalGate =
    firstBuildRun && !!blockedStage && blockedStage.status === "awaiting_checkpoint" &&
    blockedStage.position === lastPosition && blockedStage.startedAt != null && !blockedStage.blockedQuestions;
  const endExtras = useFirstBuildEnd(detail?.run, stages, atFinalGate);
  const lookingAtStop = useFirstBuildStore((s) => (viewedId ? !!s.looking[viewedId] : false));
  const budgetStop = firstBuildRun && !!detail?.run && isBudgetPark(detail.run, blockedStage);
  // After **Keep what exists** the run is aborted at its budget stop: the
  // card stays on what exists, across a restart too.
  const looking = budgetStop && (lookingAtStop || detail?.run?.status === "aborted");
  // The Octo celebrates once the build the user kept has completed, not
  // when the click was accepted.
  const keepClicked = useRef<string | null>(null);
  useEffect(() => {
    const r = detail?.run;
    if (r && r.status === "completed" && keepClicked.current === r.id) {
      keepClicked.current = null;
      useFirstBuildStore.getState().kept();
    }
  }, [detail?.run?.id, detail?.run?.status]); // eslint-disable-line react-hooks/exhaustive-deps -- keyed on the run's status

  // D4 — focus follows the action. When the MANUALLY selected stage transitions
  // out of "running" (→ done / failed / awaiting_checkpoint), release the pin so
  // the shown stage falls back to activeStage. A pin placed on an already-terminal
  // stage never observes that transition, so it is respected.
  const watchedStage = useRef<{ stageId: string | null; status: string | null }>({ stageId: null, status: null });
  useEffect(() => {
    const stageId = selectedStageId;
    const status = stageId ? stages.find((s) => s.id === stageId)?.status ?? null : null;
    const prev = watchedStage.current;
    if (
      prev.stageId === stageId && stageId !== null && viewedId &&
      prev.status === "running" && status !== null && status !== "running"
    ) {
      selectStage(viewedId, null);
      watchedStage.current = { stageId: null, status: null };
      return;
    }
    // Selection changed (or no transition): re-key the ref to the current pair.
    watchedStage.current = { stageId, status };
  }, [selectedStageId, detail, viewedId, selectStage]); // eslint-disable-line react-hooks/exhaustive-deps -- stages derives from detail

  // The result card (#1321): once the run is at its end, the focus pane shows
  // it unless a stage is picked. It takes the focus (its title, never a CTA)
  // only when the end comes while the canvas is on screen, and its foot's
  // CTA when the run completes there.
  const atEnd = runAtEnd(detail?.run, stages);
  const wasAtEnd = useRef<{ runId: string | null; atEnd: boolean; status: string | null }>({ runId: null, atEnd: false, status: null });
  const [revealFocus, setRevealFocus] = useState<{ title: boolean; next: boolean }>({ title: false, next: false });
  useEffect(() => {
    const prev = wasAtEnd.current;
    const runId = detail?.run?.id ?? null;
    const status = detail?.run?.status ?? null;
    const same = prev.runId === runId && runId !== null;
    setRevealFocus({
      title: same && active && !prev.atEnd && atEnd,
      next: same && active && prev.status !== "completed" && status === "completed",
    });
    wasAtEnd.current = { runId, atEnd, status };
  }, [atEnd, detail?.run?.id, detail?.run?.status, active]);

  // Key the builder on its target so switching which pipeline is edited
  // remounts the canvas (its node/edge state is seeded once on mount).
  const canvasKey =
    builder !== undefined ? `builder:${builder ?? "new"}` : !viewedId || !run ? "launcher" : `run:${viewedId}`;

  let body: ReactElement;
  if (builder !== undefined) {
    body = (
      <PipelineBuilder
        pipeline={builder ? pipelines.find((p) => p.pipeline.id === builder) ?? null : null}
        onClose={() => setBuilder(undefined)}
      />
    );
  } else if (!viewedId || !run) {
    body = (
      <PipelineSetup
        workspaceId={workspaceId}
        workspacePath={workspacePath}
        defaultTask={defaultTask}
        linkedIssueKey={linkedIssueKey}
        active={active}
        onBegin={(pipelineId, task, stageOverrides, budgetUsd, stageSubstrates, hooksOff) =>
          void begin(workspaceId, pipelineId, task, stageOverrides, linkedIssueKey ?? undefined, budgetUsd, stageSubstrates, hooksOff)
        }
        executingRun={executingRun}
        onEditPipeline={(id) => setBuilder(id)}
        onOpenFile={onOpenFile}
      />
    );
  } else {
    const activeStage =
      stages.find((s) => s.status === "running" || s.status === "awaiting_checkpoint" || s.status === "failed") ??
      [...stages].reverse().find((s) => s.status === "done") ??
      stages[0] ??
      null;
    const shownStageId = selectedStageId ?? activeStage?.id ?? null;
    const shownStage = stages.find((s) => s.id === shownStageId) ?? null;
    const showResult = (atEnd || looking) && !selectedStageId;

    const runningStage = stages.find((s) => s.status === "running") ?? null;
    // Beside a sibling still at work a decision would be refused (#1944), so
    // none is offered yet, and the running card keeps the beacon.
    const waitsFor = run.status === "running" && blockedStage ? siblingsAtWork(stages) : [];
    const sameFiles = detail?.sameFiles ?? [];
    const unseen = sameFiles.filter((l) => !l.seen);
    // Law 2 — one beacon per canvas: decision CTA → running card → calm.
    const anchor = beaconAnchor({ run, blockedStage: waitsFor.length > 0 ? null : blockedStage, runningStage, launcherReady: false, planWaiting: !!run && isPlanWaiting(run) });

    // Loop props (unchanged logic, but computed off blockedStage)
    // A budget-parked stage (never started) offers no send-back — it has produced
    // nothing to send. Approve overrides the budget once; Reject re-parks.
    const gate = sendBackGate(blockedStage, stages);
    // Stages are named by their own titles, so two of one role read apart.
    const loopTargetRole: string | null = gate ? stageTitle(gate.target) : null;
    const loopState: { iteration: number; max: number } | null = gate ? { iteration: gate.iteration, max: gate.max } : null;

    // Where an approve with comments hands them (#957).
    const followers = blockedStage ? nextStages(stages, blockedStage) : [];
    const nextLabel =
      followers.length === 0 ? null
      : followers.length === 1 ? stageTitle(followers[0])
      : `${followers.length} stages`;

    // A First build before any stage started (#1318, spec moment 5a): while
    // its boundary is being proven the first stage's pane says so, and when
    // the proof didn't hold the bar offers to begin it step by step.
    const nothingStarted = stages.every((s) => s.startedAt == null);
    const firstBuildProving =
      !!detail && firstBuildOnItsOwn(detail) && run.status === "running" && !blockedStage && nothingStarted &&
      !detail.boundaryProof && !!shownStage && shownStage.id === stages[0]?.id;
    const firstBuildUnproven =
      !!detail && isFirstBuild(detail) && !firstBuildOnItsOwn(detail) && nothingStarted &&
      detail.boundaryProof != null && !detail.boundaryProof.proven;

    const doneCount = stages.filter((s) => s.status === "done").length;
    const onRunAgain = () => {
      // Seed the launcher with this run's brief, pipeline, and crew — the
      // launcher consumes the prefill once on mount.
      setLauncherPrefill({
        task: run.task,
        pipelineId: run.pipelineId,
        overrides: stages.map((s) => [s.position, s.agentModel] as [number, string]),
      });
      selectRun(workspaceId, null);
    };

    // A stage that halted beside one still at work leaves Stop within reach.
    const showRunControls = run.status === "running" && (!blockedStage || !!runningStage);
    body = (
      // Atelier, refined (#1352 PR 8, spec §4.4): the run view sits on the
      // canvas's ground. The run header and the stage track are chrome; the
      // focus pane is the one card where you act; the ledger is a line; the
      // decision card appears only when the run waits on you.
      <div className="flex min-h-0 flex-1 flex-col px-3.5 pb-3 pt-3">
        {/* Run header — the stage count in the label voice, the brief, and
            the director's run controls as icon buttons. */}
        <div className="mb-2.5 flex min-h-7 items-center gap-2.5">
          <span className="octo-label octo-tabular shrink-0" data-tour="direct-run-header">
            Stage {Math.min(doneCount + 1, stages.length)} of {stages.length}
          </span>
          <button
            type="button"
            onClick={() => setBriefOpen(true)}
            aria-label="View the full brief"
            title="View the full brief"
            className="group flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-control text-left focus-visible:outline-[1.5px] focus-visible:outline-offset-2 focus-visible:outline-octo-brass"
          >
            <span className="min-w-0 truncate text-[13px] text-octo-ivory">{run.task}</span>
            <Maximize2
              size={12}
              aria-hidden
              className="shrink-0 text-octo-mute opacity-0 transition-[opacity,color] duration-[var(--dur-quick)] group-hover:text-octo-ivory group-hover:opacity-100 group-focus-visible:opacity-100"
            />
          </button>
          {detail && isFirstBuild(detail) && <PromiseStrip mode="live" run={run} detail={detail} />}
          {/* Always mounted, so nothing shifts: off (faded, natively disabled)
              while the run waits on a decision or isn't running. */}
          <span
            aria-hidden={!showRunControls}
            className={`flex shrink-0 items-center gap-0.5 transition-opacity duration-[var(--dur-quick)] ${
              showRunControls ? "opacity-100" : "pointer-events-none opacity-0"
            }`}
          >
            <button
              type="button"
              aria-label="Pause at the next stage"
              title="Pause at the next stage"
              onClick={() => void pauseRun(run.id)}
              disabled={!showRunControls}
              className={iconButtonClass(!showRunControls)}
            >
              <Pause size={15} strokeWidth={1.75} aria-hidden />
            </button>
            <button
              type="button"
              aria-label="Stop the current stage"
              title="Stop the current stage"
              onClick={() => void stopStage(run.id)}
              disabled={!showRunControls}
              className={iconButtonClass(!showRunControls)}
            >
              <CircleStop size={15} strokeWidth={1.75} aria-hidden />
            </button>
            <button
              type="button"
              aria-label="Abort the run"
              title="Abort the run"
              onClick={() => void abort(run.id)}
              disabled={!showRunControls}
              className={iconButtonClass(!showRunControls, true)}
            >
              <Ban size={15} strokeWidth={1.75} aria-hidden />
            </button>
          </span>
        </div>
        {/* The living pipeline. */}
        <RunFlow
          stages={stages}
          selectedStageId={showResult ? null : shownStageId}
          beaconStageId={anchor?.kind === "stage" ? anchor.stageId : null}
          runAborted={run.status === "aborted"}
          // At the run's end, picking the stage on show again goes back to
          // the result card.
          onSelectStage={(id) => selectStage(run.id, atEnd && id === selectedStageId ? null : id)}
        />
        {/* The focus pane: the one card where you act. */}
        <div data-tour="direct-focus-pane" className={`${DIRECT_CARD} mt-2.5 flex min-h-0 flex-1 flex-col overflow-hidden`}>
          <FadeSwap swapKey={showResult ? "result" : "stage"} className="flex min-h-0 flex-1 flex-col">
            {showResult ? (
              <DirectResult
                run={run}
                stages={stages}
                detail={detail ?? null}
                stoppedAt={looking && blockedStage ? stageTitle(blockedStage) : null}
                workspaceId={workspaceId}
                workspacePath={workspacePath}
                focusTitle={revealFocus.title}
                focusNext={revealFocus.next}
              />
            ) : (
              <StageFocus
                stage={shownStage}
                workspacePath={workspacePath}
                run={run}
                runBlocked={blockedStage !== null && waitsFor.length === 0}
                sameFiles={[...new Set(sameFiles.filter((l) => shownStage && l.stageIds.includes(shownStage.id)).map((l) => l.text))]}
                boundaryPending={firstBuildProving}
                onUpdateStage={(patch) => (shownStage ? updateStage(run.id, shownStage.id, patch) : Promise.resolve())}
                onRerunFromStage={(patch) => (shownStage ? rerunFromStage(run.id, shownStage.id, patch) : Promise.resolve())}
              />
            )}
          </FadeSwap>
        </div>
        <RunLedger run={run} stages={stages} kept={firstBuildRun} />
        {/* Two stages changed one file side by side (#1944): said beside
            every decision until one lets the run go on. */}
        {unseen.map((l) => (
          <div key={l.text} data-tour="direct-same-files" className="octo-fade-in mt-2 flex items-start gap-1.5 px-1 text-octo-warning">
            <AlertTriangle size={13} strokeWidth={1.75} aria-hidden className="mt-[2px] shrink-0" />
            <StatusLine role="status" text={l.text} lines={4} box="flex-1" className="text-[12.5px] leading-snug text-octo-warning" />
          </div>
        ))}
        {blockedStage?.status === "failed" && isRepoHooksOn(blockedStage.error) && (
          <RepoHooksHalt key={blockedStage.id} run={run} stage={blockedStage} workspacePath={workspacePath} />
        )}
        <RunControlBar
          run={run}
          blockedStage={blockedStage}
          waitsFor={waitsFor}
          check={unseen.length === 0 ? null : unseen.length === 1 && unseen[0].one ? "file" : "files"}
          loopTargetRole={loopTargetRole}
          loopState={loopState}
          beacon={anchor?.kind === "decision"}
          firstBuildUnproven={firstBuildUnproven}
          firstBuildEnd={
            firstBuildRun && detail
              ? {
                  stages,
                  onItsOwn: firstBuildOnItsOwn(detail),
                  autoDecisions: detail.autoDecisions ?? 0,
                  earlierLoops: detail.earlierLoops ?? 0,
                  reviewerNotes: endExtras.reviewerNotes,
                  roundEstimate: endExtras.roundEstimate,
                  // Keep it and Ask for changes: the user's click is the only
                  // way the last gate is decided.
                  onKeep: () => {
                    if (!blockedStage) return;
                    keepClicked.current = run.id;
                    void resolve(run.id, blockedStage.id, "approve").then((ok) => {
                      if (!ok && keepClicked.current === run.id) keepClicked.current = null;
                    });
                  },
                  onSendBack: (feedback) => {
                    if (blockedStage) void resolveGate(run.id, blockedStage.id, "send_back", { feedback });
                  },
                  onRaiseBudget: (usd) => raiseBudget(run.id, usd),
                  onRaiseAndContinue: (usd) => {
                    const stage = blockedStage;
                    if (!stage) return;
                    void raiseBudget(run.id, usd).then((ok) => {
                      if (!ok) return;
                      useFirstBuildStore.getState().stopLooking(run.id);
                      void resolve(run.id, stage.id, "approve");
                    });
                  },
                  onStopAndLook: () => {
                    useFirstBuildStore.getState().look(run.id);
                    selectStage(run.id, null);
                  },
                  looking,
                  onKeepWhatExists: () => void abort(run.id),
                }
              : null
          }
          firstBuild={
            detail && firstBuildOnItsOwn(detail)
              ? {
                  projectFiles: detail.projectFiles ?? null,
                  onStepByStep: () => void endFirstBuild(run.id),
                  onOpenFolder: () => void ipc.revealInFinder(workspacePath).catch(console.error),
                }
              : null
          }
          onStart={() => void start(run.id)}
          onPause={() => void pauseRun(run.id)}
          onStopStage={() => void stopStage(run.id)}
          onAbort={() => void abort(run.id)}
          // Every decision names the stage its bar shows, so the backend never
          // resolves another stage of the run: if that stage was decided
          // elsewhere meanwhile, it refuses, the store toasts the refusal and
          // the refresh shows what is waiting now. No stage shown, no decision.
          nextStageLabel={nextLabel}
          onApprove={(comments) => {
            // Always through the store's gate approve: with no comments it
            // still takes out guidance an earlier pass of this gate left on
            // the next stage, and it clears the comments only on success.
            if (blockedStage) void approveWithComments(run.id, blockedStage.id, Array.isArray(comments) ? comments : []);
          }}
          onReject={(fb, maxTurns) => {
            if (blockedStage) void resolveGate(run.id, blockedStage.id, "reject", { feedback: fb || undefined, maxTurnsOverride: maxTurns });
          }}
          onResume={(maxTurns) => {
            if (blockedStage) void resolve(run.id, blockedStage.id, "resume", { maxTurnsOverride: maxTurns });
          }}
          onDropCall={(maxTurns) => {
            if (blockedStage) void resolve(run.id, blockedStage.id, "drop_call", { maxTurnsOverride: maxTurns });
          }}
          onContinueOnAccount={(maxTurns) => {
            if (blockedStage) void resolve(run.id, blockedStage.id, "continue_on_account", { maxTurnsOverride: maxTurns });
          }}
          onStartFresh={(maxTurns) => {
            if (blockedStage) void resolve(run.id, blockedStage.id, "start_fresh", { maxTurnsOverride: maxTurns });
          }}
          onDiscard={() => {
            if (blockedStage) void resolve(run.id, blockedStage.id, "discard");
          }}
          onSendBack={(fb) => {
            if (blockedStage) void resolveGate(run.id, blockedStage.id, "send_back", { feedback: fb || undefined });
          }}
          onAnswerBlocker={(answers) => {
            // Refused while a sibling is still at work (#1944), say: the
            // answers stay in the form.
            if (blockedStage)
              void answerBlocker(run.id, blockedStage.id, answers).catch((e) => {
                toastRefusal(e);
                return refreshDetail(run.id).catch(() => {});
              });
          }}
          onRunAgain={onRunAgain}
        />
        {briefOpen && (
          <BriefModal
            task={run.task}
            pipelineName={pipelines.find((p) => p.pipeline.id === run.pipelineId)?.pipeline.name ?? "Unknown ensemble"}
            stageCount={stages.length}
            onClose={() => setBriefOpen(false)}
          />
        )}
      </div>
    );
  }

  return (
    <FadeSwap swapKey={canvasKey} className="flex h-full min-h-0 flex-col">
      {body}
    </FadeSwap>
  );
}
