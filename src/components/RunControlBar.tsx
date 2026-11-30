import { useEffect, useRef, useState } from "react";
import { Ban, RotateCcw, ChevronRight, Hourglass } from "lucide-react";
import type { Run, RunStage } from "../lib/ipc";
import { isTerminalRun, isTransientHalt } from "../lib/runStatus";
import { labelForRole, stageTitle } from "../lib/stageMeta";
import {
  budgetLeft,
  budgetSpentLine,
  changesFeedback,
  FIRST_BUILD_IDLE_LINE,
  filesExist,
  finalLine,
  isBudgetPark,
  isUnreachable,
  providerOf,
  raisedBudget,
  strictAmount,
} from "../lib/firstBuild";
import { FadeSwap } from "./primitives/FadeSwap";
import { Reveal } from "./primitives/Reveal";
import { Stepper } from "./controls/Stepper";
import { ModalShell } from "./ModalShell";
import { haltCause, isDeferredToolUnavailable } from "../lib/stageHalt";
import { formatUsd } from "../lib/cost";
import { isPlanLimitHalt, planWaitSentence, planWaitWhy } from "../lib/planWait";
import { useRunsStore } from "../stores/runsStore";
import { findingLocation, holdSummary } from "../lib/secretGuard";
import { commentCount, composeGateFeedback, gateKey, type GateComment } from "../lib/gateComments";
import { useGateComments } from "../stores/gateCommentsStore";

interface LoopState {
  iteration: number;
  max: number;
}

/** The end of a First build (#1318, B4): what its last gate, its budget
 *  stop and its offline halt need. Set for any run of the First build crew,
 *  its posture held or not. */
export interface FirstBuildEnd {
  /** The run's stages: its last is the one gate. */
  stages: RunStage[];
  /** It ran on its own: the line reads `First build`, else `Build`. */
  onItsOwn: boolean;
  /** Decisions it made on its own, for the line. */
  autoDecisions: number;
  /** Review loops from rounds since sent back, for the line. */
  earlierLoops?: number;
  /** The reviewer's open notes, offered as toggles in **Ask for changes**. */
  reviewerNotes: string[];
  /** What a round of changes usually costs, when it can be priced. */
  roundEstimate: { low: number; high: number } | null;
  /** **Keep it**: approve the last gate. */
  onKeep: () => void;
  /** **Send it back to the crew**, with the note. */
  onSendBack: (feedback: string) => void;
  /** Raise the budget; resolves whether it was raised. */
  onRaiseBudget: (usd: number) => Promise<boolean>;
  /** Raise the budget, then begin the stage the budget stopped. */
  onRaiseAndContinue: (usd: number) => void;
  /** **Stop and look at what exists**: the result card, on what exists. */
  onStopAndLook: () => void;
  /** The result card is open on what exists. */
  looking: boolean;
  /** **Keep what exists**: end the build here, its files kept. */
  onKeepWhatExists: () => void;
}

/** A First build that still runs on its own (#1318): what its bars need. */
export interface FirstBuildBar {
  /** How many files the project holds (read while a stage is halted). */
  projectFiles: number | null;
  /** "Take it step by step": end the posture; every stage left waits. */
  onStepByStep: () => void;
  /** Show the project folder in Finder. */
  onOpenFolder: () => void;
}

interface Props {
  run: Run;
  /** The stage awaiting a decision (awaiting_checkpoint or failed), or null. */
  blockedStage: RunStage | null;
  /** Human label for a loop target when a gated send-back applies, else null. */
  loopTargetRole: string | null;
  loopState: LoopState | null;
  /** True when the beaconAnchor is this bar's primary CTA (Law 2). */
  beacon?: boolean;
  /** Set while the run is a First build that runs on its own (#1318). */
  firstBuild?: FirstBuildBar | null;
  /** A First build whose boundary couldn't be proven, parked before any
   *  stage started (#1318): its bar begins it step by step. */
  firstBuildUnproven?: boolean;
  /** Set for a run of the First build crew (#1318, B4). */
  firstBuildEnd?: FirstBuildEnd | null;
  /** Launch a STAGED (draft) run — e.g. one authored via octopush-mcp. */
  onStart: () => void;
  onPause: () => void;
  onStopStage: () => void;
  onAbort: () => void;
  /** Approve; at a gate with the director's comments (#957), they come
   *  along: to the next stage as guidance, or, with no stage left to take
   *  them, to be set aside once the approve went through. Whoever handles
   *  the decision clears the comments, and only when it succeeded. */
  onApprove: (comments?: GateComment[]) => void;
  /** Who an approve with comments hands them to ("Implement", "2 stages"),
   *  or null when no stage that hasn't begun follows. */
  nextStageLabel?: string | null;
  onReject: (feedback: string, maxTurns?: number) => void;
  onResume: (maxTurns?: number) => void;
  /** Resume a stage whose deferred tool is gone, dropping that call. Offered
   *  only on that halt, beside "Reconnect and resume". */
  onDropCall?: (maxTurns?: number) => void;
  onDiscard: () => void;
  onSendBack: (feedback: string) => void;
  /** Answer a stage parked via the `ask_director` escape valve (positional). */
  onAnswerBlocker: (answers: string[]) => void;
  onRunAgain: () => void;
}


function firstLine(error: string | null): string {
  const line = (error ?? "").split("\n")[0].trim();
  return line || "stage halted";
}

/** A small icon control button with a tooltip — the run's quiet verbs. */
function IconCtl({
  label,
  onClick,
  children,
  danger = false,
}: {
  label: string;
  onClick: () => void;
  children: React.ReactNode;
  danger?: boolean;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className={`flex h-8 w-8 items-center justify-center rounded-md border border-octo-hairline text-octo-sage transition-colors duration-[180ms] hover:border-[var(--brass-dim)] ${
        danger ? "hover:text-octo-rouge" : "hover:text-octo-ivory"
      }`}
    >
      {children}
    </button>
  );
}

/** Abort is irreversible (#849): every Abort on the bar asks first. Returns
 *  the guarded trigger and the confirm dialog (ModalShell, Escape cancels) to
 *  render beside it. The run ends; the worktree keeps whatever the stages
 *  already wrote. */
function useAbortConfirm(onAbort: () => void): [() => void, React.ReactNode] {
  const [open, setOpen] = useState(false);
  const dialog = open ? (
    <ModalShell onClose={() => setOpen(false)} closeOnBackdrop={false} ariaLabel="Confirm abort"
      panelClassName="w-[420px] rounded-lg border border-octo-hairline bg-octo-panel p-6">
      <p className="font-serif text-[17px] text-octo-ivory">End this run here?</p>
      <p className="mt-2 text-sm text-octo-sage">Aborting stops the run for good: it can&apos;t be resumed, only started again. The worktree keeps what the stages already wrote.</p>
      <div className="mt-4 flex justify-end gap-2">
        <button type="button" autoFocus onClick={() => setOpen(false)}
          className="rounded-md border border-octo-hairline px-3 py-1.5 font-mono text-xs text-octo-mute transition-colors duration-[180ms] hover:text-octo-ivory">Keep the run</button>
        <button type="button" onClick={() => { setOpen(false); onAbort(); }}
          className="rounded-md border border-[color:var(--rouge-border)] px-3 py-1.5 font-serif text-sm text-octo-rouge transition-colors duration-[180ms] hover:bg-[var(--rouge-ghost)]">Abort the run</button>
      </div>
    </ModalShell>
  ) : null;
  return [() => setOpen(true), dialog];
}

/**
 * The single, state-adaptive command surface for a run. It subsumes the old
 * RunTrack controls and the CheckpointBar: while running it offers pause / stop
 * / abort; at a checkpoint it carries the full decision (approve · send-back ·
 * reject · resume · abort) with a feedback editor; when terminal it offers a
 * re-run. One bar, one place to steer.
 */
export function RunControlBar(props: Props) {
  const { run, blockedStage } = props;

  if (isTerminalRun(run.status)) {
    return <TerminalBar run={run} onRunAgain={props.onRunAgain} endedEarly={!!props.firstBuildEnd?.looking} />;
  }
  if (run.status === "draft") {
    return <DraftBar onStart={props.onStart} onDiscard={props.onAbort} beacon={props.beacon ?? false} />;
  }
  if (blockedStage) {
    // The escape valve: a stage that parked itself asking the director gets the
    // answer form, not the Approve/Reject decision. Both are awaiting_checkpoint;
    // `blockedQuestions` is what distinguishes a question-block from a gate.
    if (blockedStage.blockedQuestions) {
      return (
        <BlockedAskBar
          blockedStage={blockedStage}
          beacon={props.beacon ?? false}
          onAnswer={props.onAnswerBlocker}
        />
      );
    }
    // A Claude plan limit: the stage waits for the plan's window to reset.
    if (blockedStage.status === "failed" && isPlanLimitHalt(blockedStage.error)) {
      return (
        <PlanWaitBar
          run={run}
          blockedStage={blockedStage}
          beacon={props.beacon ?? false}
          onResume={props.onResume}
          onAbort={props.onAbort}
        />
      );
    }
    // A First build whose sandbox couldn't be proven (#1318, spec moment
    // 5a): nothing ran; approving the parked stage begins it step by step.
    if (props.firstBuildUnproven && blockedStage.status === "awaiting_checkpoint") {
      return <FirstBuildUnprovenBar beacon={props.beacon ?? false} onBegin={() => props.onApprove()} onAbort={props.onAbort} />;
    }
    const end = props.firstBuildEnd;
    if (end) {
      // A First build ends at one decision (#1318, B4): its last stage at
      // its gate offers Keep it and Ask for changes, and nothing else.
      const last = Math.max(...end.stages.map((s) => s.position));
      if (blockedStage.status === "awaiting_checkpoint" && blockedStage.position === last && blockedStage.startedAt != null) {
        return <FirstBuildFinalBar run={run} stages={end.stages} end={end} beacon={props.beacon ?? false} />;
      }
      if (isBudgetPark(run, blockedStage)) {
        return <FirstBuildBudgetBar run={run} end={end} beacon={props.beacon ?? false} onAbort={props.onAbort} />;
      }
      if (blockedStage.status === "failed" && isTransientHalt(blockedStage.error) && isUnreachable(blockedStage.error)) {
        return (
          <FirstBuildOfflineBar
            provider={providerOf(blockedStage.ranModel ?? blockedStage.agentModel)}
            beacon={props.beacon ?? false}
            onResume={() => props.onResume()}
            onAbort={props.onAbort}
          />
        );
      }
    }
    // A First build's halt (#1318): its own bar, which can also end the
    // posture. A transient fault keeps the amber retry bar.
    if (props.firstBuild && blockedStage.status === "failed" && !isTransientHalt(blockedStage.error)) {
      return (
        <FirstBuildHaltBar
          run={run}
          blockedStage={blockedStage}
          firstBuild={props.firstBuild}
          beacon={props.beacon ?? false}
          onResume={props.onResume}
          onAbort={props.onAbort}
        />
      );
    }
    return <DecisionBar {...props} blockedStage={blockedStage} />;
  }
  // A First build says that its silence is intended (#1318).
  if (props.firstBuild && run.status === "running") {
    return (
      <div data-tour="first-build-idle" className="octo-fade-in flex h-11 items-center border-t border-octo-hairline bg-octo-panel px-4">
        <span className="min-w-0 truncate text-sm text-octo-sage">{FIRST_BUILD_IDLE_LINE}</span>
      </div>
    );
  }
  // While the run simply runs, the bar yields: pause / stop / abort live in
  // the run header (DirectCanvas) and the beacon is on the running card.
  return null;
}

const CEREMONIAL =
  "shrink-0 rounded-md border border-[var(--brass-dim)] bg-[var(--brass-ghost)] px-4 py-1.5 font-serif text-[14px] text-octo-brass transition-colors duration-[180ms] hover:text-octo-brass-hi disabled:cursor-default disabled:text-octo-brass/50";
const SERIF_LINK =
  "shrink-0 px-1 font-serif text-sm text-octo-sage underline decoration-octo-hairline underline-offset-2 transition-colors duration-[180ms] hover:text-octo-ivory disabled:cursor-default disabled:no-underline";
const GHOST =
  "shrink-0 rounded-md border border-octo-hairline px-3 py-1.5 font-mono text-xs text-octo-mute transition-colors duration-[180ms] hover:text-octo-rouge";

/** A dollar amount the user types, beside the action that spends it. */
function AmountField({ value, onChange, label }: { value: string; onChange: (v: string) => void; label: string }) {
  return (
    <span className="flex h-7 shrink-0 items-center gap-1 rounded-md border border-octo-hairline bg-octo-onyx px-1.5 transition-colors duration-[180ms] focus-within:border-[var(--brass-dim)]">
      <span className="font-mono text-[11px] text-octo-mute" aria-hidden>
        $
      </span>
      <input
        type="text"
        inputMode="decimal"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        aria-label={label}
        className="octo-tabular w-14 bg-transparent font-mono text-[12px] text-octo-ivory outline-none"
      />
    </span>
  );
}

/** A positive amount above `floor`, or null. */
function amountAbove(text: string, floor: number): number | null {
  const v = strictAmount(text);
  return v != null && v > floor ? v : null;
}

/**
 * A First build at its last gate (#1318, B4; spec moments 6 and 7): the one
 * decision. The line says what it took (stages, review loops, the steps it
 * took on its own, the spend of its budget); **Keep it** approves the gate,
 * and **Ask for changes** unfolds the note it sends back to First increment,
 * with the reviewer's open notes as toggles and what is left of the budget.
 */
function FirstBuildFinalBar({ run, stages, end, beacon }: { run: Run; stages: RunStage[]; end: FirstBuildEnd; beacon: boolean }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [chosen, setChosen] = useState<string[]>([]);
  const [raise, setRaise] = useState(() => raisedBudget(run).toFixed(2));
  const field = useRef<HTMLTextAreaElement>(null);
  const left = budgetLeft(run);
  const spent = left != null && left <= 0;
  const feedback = changesFeedback(text, chosen);
  const raiseTo = amountAbove(raise, run.budgetUsd ?? 0);
  const under = !spent && left != null && end.roundEstimate != null && left < end.roundEstimate.low;
  useEffect(() => {
    if (open) field.current?.focus();
  }, [open]);
  const toggle = (note: string) =>
    setChosen((c) => (c.includes(note) ? c.filter((n) => n !== note) : [...c, note]));
  return (
    <div data-tour="first-build-decision" className="octo-fade-in border-t border-[var(--brass-dim)] bg-[var(--brass-faint)] px-4 py-3">
      <div className="flex items-center gap-3">
        <span className="octo-tabular min-w-0 flex-1 truncate font-mono text-[11px] text-octo-sage">
          {finalLine(run, stages, end.onItsOwn, end.autoDecisions, end.earlierLoops)}
        </span>
        <button
          type="button"
          data-tour="first-build-changes"
          aria-expanded={open}
          aria-controls="first-build-changes-editor"
          onClick={() => setOpen((v) => !v)}
          className={SERIF_LINK}
        >
          Ask for changes
        </button>
        <button type="button" data-tour="first-build-keep" onClick={end.onKeep} className={`${beacon ? "octo-stage-pulse " : ""}${CEREMONIAL}`}>
          Keep it
        </button>
      </div>
      <Reveal open={open}>
        <div id="first-build-changes-editor" className="mt-3 flex flex-col gap-2">
          <textarea
            ref={field}
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={2}
            aria-label="What should change"
            placeholder="What should change…"
            className="resize-none rounded-md border border-octo-border-strong bg-octo-onyx px-3 py-2 text-[13px] text-octo-ivory outline-none transition-colors duration-[180ms] placeholder:font-serif placeholder:text-octo-mute focus:border-[var(--brass-dim)]"
          />
          {end.reviewerNotes.length > 0 && (
            <div className="flex flex-col gap-1">
              <span className="font-mono text-[9px] uppercase tracking-[0.2em] text-octo-mute">Start from what the reviewer noticed</span>
              {end.reviewerNotes.map((note) => {
                const on = chosen.includes(note);
                return (
                  <button
                    key={note}
                    type="button"
                    aria-pressed={on}
                    onClick={() => toggle(note)}
                    className="octo-rise-in flex items-start gap-2 rounded-md px-1 py-0.5 text-left text-[12px] text-octo-sage transition-colors duration-[180ms] hover:text-octo-ivory"
                  >
                    <span
                      aria-hidden
                      className={`mt-[3px] h-2.5 w-2.5 shrink-0 rounded-sm border transition-colors duration-[180ms] ${on ? "border-octo-brass bg-octo-brass" : "border-octo-border-strong"}`}
                    />
                    <span className="min-w-0">{note}</span>
                  </button>
                );
              })}
            </div>
          )}
          {under && end.roundEstimate && (
            <p className="m-0 text-[11px] text-octo-warning" role="status">
              A round usually costs {formatUsd(end.roundEstimate.low)}–{formatUsd(end.roundEstimate.high)}. The crew will stop and ask if it runs out.
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            {left != null && (
              <span className="octo-tabular font-mono text-[11px] text-octo-sage">
                {spent ? budgetSpentLine(run) : `${formatUsd(left)} left in this build's budget`}
              </span>
            )}
            <span className="flex-1" />
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                setText("");
                setChosen([]);
              }}
              className="shrink-0 rounded-md border border-octo-hairline px-3 py-1.5 font-mono text-xs text-octo-mute transition-colors duration-[180ms] hover:text-octo-ivory"
            >
              Cancel
            </button>
            {spent ? (
              <>
                <AmountField value={raise} onChange={setRaise} label="New budget, in dollars" />
                <button
                  type="button"
                  disabled={raiseTo == null}
                  onClick={() => raiseTo != null && void end.onRaiseBudget(raiseTo)}
                  title={raiseTo == null ? "The new budget has to be more than the current one" : undefined}
                  className={CEREMONIAL}
                >
                  Raise it to {formatUsd(raiseTo ?? raisedBudget(run))}
                </button>
              </>
            ) : (
              <button
                type="button"
                disabled={!feedback}
                title={feedback ? undefined : "Say what should change"}
                onClick={() => feedback && end.onSendBack(feedback)}
                className={CEREMONIAL}
              >
                Send it back to the crew
              </button>
            )}
          </div>
        </div>
      </Reveal>
    </div>
  );
}

/**
 * A First build stopped at its budget (#1318, B4; spec moment 5): what it
 * spent, that everything built is kept, **Raise it to … and continue** (the
 * amount editable beside it), and **Stop and look at what exists**, which
 * opens the result card on what exists; from there **Keep what exists** ends
 * the build with its files kept. Abort asks first, as everywhere.
 */
function FirstBuildBudgetBar({ run, end, beacon, onAbort }: { run: Run; end: FirstBuildEnd; beacon: boolean; onAbort: () => void }) {
  const [raise, setRaise] = useState(() => raisedBudget(run).toFixed(2));
  const [confirmKeep, setConfirmKeep] = useState(false);
  const [requestAbort, abortDialog] = useAbortConfirm(onAbort);
  const raiseTo = amountAbove(raise, run.budgetUsd ?? 0);
  return (
    <div data-tour="first-build-budget" className="octo-fade-in border-t border-[var(--brass-dim)] bg-[var(--brass-faint)] px-4 py-3">
      <p className="m-0 font-serif text-[15px] text-octo-ivory">
        <span className="octo-tabular">{budgetSpentLine(run)}</span> Everything built so far is kept.
      </p>
      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        <button type="button" onClick={requestAbort} className={GHOST}>
          Abort
        </button>
        <span className="flex-1" />
        {end.looking ? (
          <button type="button" data-tour="first-build-keep-what-exists" onClick={() => setConfirmKeep(true)} className={SERIF_LINK}>
            Keep what exists
          </button>
        ) : (
          <button type="button" data-tour="first-build-stop-and-look" onClick={end.onStopAndLook} className={SERIF_LINK}>
            Stop and look at what exists
          </button>
        )}
        <AmountField value={raise} onChange={setRaise} label="New budget, in dollars" />
        <button
          type="button"
          data-tour="first-build-raise"
          disabled={raiseTo == null}
          onClick={() => raiseTo != null && end.onRaiseAndContinue(raiseTo)}
          title={raiseTo == null ? "The new budget has to be more than the current one" : undefined}
          className={`${beacon && raiseTo != null ? "octo-stage-pulse " : ""}${CEREMONIAL}`}
        >
          {end.looking
            ? `Raise the budget to ${formatUsd(raiseTo ?? raisedBudget(run))} and continue`
            : `Raise it to ${formatUsd(raiseTo ?? raisedBudget(run))} and continue`}
        </button>
      </div>
      {confirmKeep && (
        <ModalShell
          onClose={() => setConfirmKeep(false)}
          closeOnBackdrop={false}
          ariaLabel="Keep what exists"
          panelClassName="w-[420px] rounded-lg border border-octo-hairline bg-octo-panel p-6"
        >
          <p className="font-serif text-[17px] text-octo-ivory">Keep what exists and end the build here?</p>
          <p className="mt-2 text-sm text-octo-sage">The crew stops. The project keeps every file it wrote, and the stages left don&apos;t run.</p>
          <div className="mt-4 flex justify-end gap-2">
            <button type="button" autoFocus onClick={() => setConfirmKeep(false)}
              className="rounded-md border border-octo-hairline px-3 py-1.5 font-mono text-xs text-octo-mute transition-colors duration-[180ms] hover:text-octo-ivory">Not yet</button>
            <button type="button" onClick={() => { setConfirmKeep(false); end.onKeepWhatExists(); }}
              className="rounded-md border border-[var(--brass-dim)] px-3 py-1.5 font-serif text-sm text-octo-brass transition-colors duration-[180ms] hover:bg-[var(--brass-ghost)]">Keep what exists</button>
          </div>
        </ModalShell>
      )}
      {abortDialog}
    </div>
  );
}

/** A First build whose provider couldn't be reached (#1318, B4; spec
 *  moment 5): the crew is paused, nothing is lost, and **Resume the stage**
 *  is the user's click; no retry loop runs behind it. */
function FirstBuildOfflineBar({ provider, beacon, onResume, onAbort }: { provider: string; beacon: boolean; onResume: () => void; onAbort: () => void }) {
  const [requestAbort, abortDialog] = useAbortConfirm(onAbort);
  return (
    <div data-tour="first-build-offline" className="octo-fade-in flex items-center gap-3 border-t border-[var(--warning-border)] bg-[var(--warning-ghost)] px-4 py-2.5">
      <span className="shrink-0 font-mono text-[10px] uppercase tracking-[0.25em] text-octo-warning">⟳ awaiting retry</span>
      <span className="min-w-0 flex-1 truncate text-sm text-octo-sage">
        <span className="text-octo-ivory">Can&apos;t reach {provider}.</span> The crew is paused and nothing is lost.
      </span>
      <button type="button" onClick={requestAbort} className={GHOST}>
        Abort
      </button>
      <button type="button" onClick={onResume}
        className={`${beacon ? `${AMBER_BEACON} ` : ""}shrink-0 rounded-md border border-octo-warning px-3 py-1.5 font-serif text-sm text-octo-warning transition-colors duration-[180ms] hover:bg-[var(--warning-ghost)]`}>
        Resume the stage
      </button>
      {abortDialog}
    </div>
  );
}

/** A First build whose boundary couldn't be proven (#1318): the build won't
 *  run on its own. **Begin it step by step** approves the parked first stage;
 *  every stage after it waits for the director. The checks that didn't hold
 *  are in the journal above (`direct/BoundaryProof.tsx`). */
function FirstBuildUnprovenBar({ beacon, onBegin, onAbort }: { beacon: boolean; onBegin: () => void; onAbort: () => void }) {
  const [requestAbort, abortDialog] = useAbortConfirm(onAbort);
  return (
    <div data-tour="first-build-unproven" className="octo-fade-in flex items-center gap-3 border-t border-octo-rouge bg-[var(--rouge-ghost)] px-4 py-2.5">
      <span className="shrink-0 font-mono text-[10px] uppercase tracking-[0.25em] text-octo-rouge">boundary</span>
      <span className="min-w-0 flex-1 truncate text-sm text-octo-sage">
        The sandbox couldn&apos;t be proven, so this build won&apos;t run on its own.
      </span>
      <button type="button" onClick={onBegin}
        title="Nothing has run yet. The first stage begins, and every stage waits for you"
        className={`${beacon ? "octo-stage-pulse " : ""}shrink-0 rounded-md border border-octo-brass px-3 py-1.5 font-serif text-sm text-octo-brass transition-colors duration-[180ms] hover:bg-[var(--brass-ghost)]`}>
        Begin it step by step
      </button>
      <button type="button" onClick={requestAbort}
        className="shrink-0 rounded-md border border-octo-hairline px-3 py-1.5 font-mono text-xs text-octo-mute transition-colors duration-[180ms] hover:text-octo-rouge">
        Abort
      </button>
      {abortDialog}
    </div>
  );
}

/** A First build's stage that halted (#1318, spec "A build that fails"): the
 *  stage's own last error, the real spend and the files that exist. Try the
 *  stage again, take the rest step by step (ends the posture), or open the
 *  folder. */
function FirstBuildHaltBar({
  run,
  blockedStage,
  firstBuild,
  beacon,
  onResume,
  onAbort,
}: {
  run: Run;
  blockedStage: RunStage;
  firstBuild: FirstBuildBar;
  beacon: boolean;
  onResume: (maxTurns?: number) => void;
  onAbort: () => void;
}) {
  const [requestAbort, abortDialog] = useAbortConfirm(onAbort);
  const files = filesExist(firstBuild.projectFiles);
  const spent = run.budgetUsd != null && run.budgetUsd > 0
    ? `${formatUsd(run.costUsd)} of ${formatUsd(run.budgetUsd)} spent`
    : `${formatUsd(run.costUsd)} spent`;
  return (
    <div data-tour="first-build-halt" className="octo-fade-in border-t border-octo-rouge bg-[var(--rouge-ghost)] px-4 py-3">
      <span className="font-mono text-[10px] uppercase tracking-[0.25em] text-octo-rouge">✕ stage halted</span>
      <p className="mt-1 font-serif text-[15px] text-octo-ivory">The build stopped at {stageTitle(blockedStage)}.</p>
      <p className="mt-1 truncate font-mono text-[11px] text-octo-sage" title={blockedStage.error ?? undefined}>
        {firstLine(blockedStage.error)}
      </p>
      <p className="mt-0.5 font-mono text-[11px] text-octo-mute">
        <span className="octo-tabular">{spent}</span>
        {files && <> · {files}</>}
      </p>
      <div className="mt-2.5 flex items-center gap-2">
        <button type="button" onClick={() => onResume()}
          className={`${beacon ? "octo-stage-pulse " : ""}rounded-md border border-octo-brass px-3 py-1.5 font-serif text-sm text-octo-brass transition-colors duration-[180ms] hover:bg-[var(--brass-ghost)]`}>
          Try the stage again
        </button>
        <button type="button" onClick={firstBuild.onStepByStep}
          title="This build stops running on its own: every next stage waits for you"
          className="rounded-md border border-octo-hairline px-3 py-1.5 font-serif text-sm text-octo-sage transition-colors duration-[180ms] hover:text-octo-ivory">
          Take it step by step
        </button>
        <button type="button" onClick={firstBuild.onOpenFolder} title="Show the project folder in Finder"
          className="px-1 font-serif text-sm text-octo-sage underline decoration-octo-hairline underline-offset-2 transition-colors duration-[180ms] hover:text-octo-ivory">
          Open the folder
        </button>
        <span className="flex-1" />
        <button type="button" onClick={requestAbort}
          className="rounded-md border border-octo-hairline px-3 py-1.5 font-mono text-xs text-octo-mute transition-colors duration-[180ms] hover:text-octo-rouge">
          Abort
        </button>
      </div>
      {abortDialog}
    </div>
  );
}

/** A STAGED run awaiting its launch — e.g. authored by octopush-mcp with
 *  `create_run`. Without this bar a draft was a dead end: DIRECT presented
 *  its all-pending track with no way to start (or clear) it. */
function DraftBar({ onStart, onDiscard, beacon }: { onStart: () => void; onDiscard: () => void; beacon: boolean }) {
  return (
    <div className="octo-fade-in flex items-center gap-3 border-t border-octo-hairline bg-octo-panel px-4 py-2.5">
      <span className="font-mono text-[10px] uppercase tracking-[0.25em] text-octo-mute">draft</span>
      <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-octo-mute">
        Staged and ready — nothing has run yet.
      </span>
      <IconCtl label="Discard this draft" onClick={onDiscard} danger>
        <Ban size={14} strokeWidth={1.75} />
      </IconCtl>
      <button
        type="button"
        onClick={onStart}
        className={`${beacon ? "octo-stage-pulse " : ""}flex items-center gap-1.5 rounded-md border border-[var(--brass-dim)] bg-[var(--brass-ghost)] px-3 py-1.5 font-serif text-[13px] text-octo-brass transition-colors duration-[180ms] hover:text-octo-brass-hi`}
      >
        <ChevronRight size={13} strokeWidth={1.75} />
        Begin this run
      </button>
    </div>
  );
}

function TerminalBar({ run, onRunAgain, endedEarly = false }: { run: Run; onRunAgain: () => void; endedEarly?: boolean }) {
  // A First build ended at its budget stop with **Keep what exists**: the
  // run was ended early and its files are kept (#1318, B4).
  const word =
    run.status === "completed" ? "completed" : run.status === "aborted" ? (endedEarly ? "ended early · files kept" : "aborted") : "failed";
  const cls = run.status === "completed" ? "text-octo-verdigris" : run.status === "failed" ? "text-octo-rouge" : "text-octo-mute";
  return (
    <div className="octo-fade-in flex items-center gap-3 border-t border-octo-hairline bg-octo-panel px-4 py-2.5">
      <span className={`font-mono text-[10px] uppercase tracking-[0.25em] ${cls}`}>{word}</span>
      <span className="min-w-0 flex-1" />
      <button
        type="button"
        onClick={onRunAgain}
        className="flex items-center gap-1.5 rounded-md border border-octo-hairline px-3 py-1.5 font-serif text-[13px] text-octo-brass transition-colors duration-[180ms] hover:border-[var(--brass-dim)] hover:text-octo-brass-hi"
      >
        <RotateCcw size={13} strokeWidth={1.75} />
        Run it again
      </button>
    </div>
  );
}

/**
 * The escape-valve answer form. When a stage stops to ask the director
 * (`ask_director`), this replaces the Approve/Reject decision: each question is
 * shown with its rationale and an input pre-filled with the crew's recommended
 * default. "Send answers" submits the edited answers; "Accept all defaults" is
 * the one-click fast path (submit every default unchanged). The stage re-runs
 * with the decisions injected as feedback.
 */
function BlockedAskBar({
  blockedStage,
  beacon,
  onAnswer,
}: {
  blockedStage: RunStage;
  beacon: boolean;
  onAnswer: (answers: string[]) => void;
}) {
  const ask = blockedStage.blockedQuestions;
  const questions = ask?.questions ?? [];
  const [answers, setAnswers] = useState<string[]>(() => questions.map((q) => q.recommendedDefault));

  // Re-seed the editor whenever a new block arrives (the bar stays mounted).
  useEffect(() => {
    setAnswers(questions.map((q) => q.recommendedDefault));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- questions derives from blockedStage.id
  }, [blockedStage.id]);

  if (!ask) return null;

  const setAnswer = (i: number, v: string) =>
    setAnswers((prev) => prev.map((a, idx) => (idx === i ? v : a)));

  return (
    <div className="octo-fade-in border-t border-[var(--brass-dim)] bg-[var(--brass-faint)] px-4 py-3">
      <div className="mb-2.5 flex items-center gap-2">
        <span className="font-mono text-[10px] uppercase tracking-[0.25em] text-octo-brass">
          ⟜ the crew asked you
        </span>
        <span className="min-w-0 flex-1 truncate text-sm text-octo-sage" title={ask.summary}>
          {ask.summary}
        </span>
      </div>

      <div className="flex flex-col gap-3">
        {questions.map((q, i) => (
          <div key={i} className="flex flex-col gap-1">
            <label htmlFor={`blocker-q-${i}`} className="font-sans text-[13px] text-octo-ivory">
              {q.question}
            </label>
            {q.whyBlocked.trim() !== "" && (
              <p className="font-mono text-[11px] leading-relaxed text-octo-mute">{q.whyBlocked}</p>
            )}
            <input
              id={`blocker-q-${i}`}
              type="text"
              value={answers[i] ?? ""}
              onChange={(e) => setAnswer(i, e.target.value)}
              placeholder={q.recommendedDefault || "Your decision…"}
              className="rounded-md border border-octo-border-strong bg-octo-onyx px-3 py-2 font-mono text-xs text-octo-ivory placeholder:font-serif placeholder:text-octo-mute"
            />
          </div>
        ))}
      </div>

      <div className="mt-3 flex gap-2">
        <button
          type="button"
          onClick={() => onAnswer(answers)}
          className={`${beacon ? "octo-stage-pulse " : ""}rounded-md bg-octo-brass px-3 py-1.5 font-serif text-sm text-octo-onyx transition-colors duration-[180ms] hover:bg-octo-brass-hi`}
        >
          Send answers
        </button>
        <button
          type="button"
          onClick={() => onAnswer(questions.map((q) => q.recommendedDefault))}
          className="rounded-md border border-[var(--brass-dim)] px-3 py-1.5 font-serif text-sm text-octo-brass transition-colors duration-[180ms] hover:bg-[var(--brass-ghost)]"
        >
          Accept all defaults
        </button>
      </div>
    </div>
  );
}

/** The beacon on an amber halt's CTA (transient fault, plan limit): the same
 *  pulse, in amber ink — amber is caution, never brass (#818). */
const AMBER_BEACON = "octo-stage-pulse octo-stage-pulse-warning";

/** A stage stopped by the director's Claude plan (#731). With an automatic
 *  resume scheduled the bar is calm — nobody has to decide, so it never
 *  carries the beacon: "Resume now" continues early, "Don't resume
 *  automatically" leaves it for a manual Resume. Without one (cap reached,
 *  budget spent, turned off) Resume is the decision, and takes the beacon. */
function PlanWaitBar({
  run,
  blockedStage,
  beacon,
  onResume,
  onAbort,
}: {
  run: Run;
  blockedStage: RunStage;
  beacon: boolean;
  onResume: (maxTurns?: number) => void;
  onAbort: () => void;
}) {
  const cancelPlanResume = useRunsStore((s) => s.cancelPlanResume);
  const [requestAbort, abortDialog] = useAbortConfirm(onAbort);
  const scheduled = run.planWait?.resumeAt != null;
  const why = planWaitWhy(run);
  return (
    <div className="octo-fade-in border-t border-[var(--warning-border)] bg-[var(--warning-ghost)] px-4 py-3" data-tour="direct-plan-wait">
      <div className="flex items-center gap-3">
        <span className="flex shrink-0 items-center gap-1.5 font-mono text-[10px] uppercase tracking-[0.25em] text-octo-warning">
          <Hourglass size={11} aria-hidden />
          plan limit
        </span>
        <span className="min-w-0 flex-1 truncate text-sm text-octo-sage" title={why}>
          <b className="text-octo-ivory">{labelForRole(blockedStage.role)}</b> {planWaitSentence(run, Date.now())}
        </span>
        <button
          type="button"
          onClick={() => onResume()}
          title={scheduled ? "Continue the same session now, before the plan's window resets" : "Continue the same session"}
          className={`${!scheduled && beacon ? `${AMBER_BEACON} ` : ""}rounded-md border border-octo-warning px-3 py-1.5 font-serif text-sm text-octo-warning transition-colors duration-[180ms] hover:bg-[var(--warning-ghost)]`}
        >
          {scheduled ? "Resume now" : "Resume the stage"}
        </button>
        {scheduled && (
          <button
            type="button"
            onClick={() => void cancelPlanResume(run.id).catch(console.error)}
            title="Keep it parked until you resume it yourself"
            data-tour="direct-plan-wait-cancel"
            className="rounded-md border border-octo-hairline px-3 py-1.5 font-mono text-xs text-octo-sage transition-colors duration-[180ms] hover:text-octo-ivory"
          >
            Don&apos;t resume automatically
          </button>
        )}
        <button type="button" onClick={requestAbort}
          className="rounded-md border border-octo-hairline px-3 py-1.5 font-mono text-xs text-octo-mute transition-colors duration-[180ms] hover:text-octo-rouge">
          Abort
        </button>
      </div>
      {abortDialog}
    </div>
  );
}

function DecisionBar({
  blockedStage,
  loopTargetRole,
  loopState,
  beacon = false,
  onApprove,
  onReject,
  onResume,
  onDropCall,
  onDiscard,
  onSendBack,
  onAbort,
  nextStageLabel = null,
}: Props & { blockedStage: RunStage }) {
  const [mode, setMode] = useState<"decide" | "reject" | "sendback">("decide");
  // The director's inline comments on the gate's artifact (#957).
  const comments = useGateComments(gateKey(blockedStage));
  const [feedback, setFeedback] = useState("");
  const [showWhy, setShowWhy] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [requestAbort, abortDialog] = useAbortConfirm(onAbort);
  const defaultTurns = Math.min(100, Math.max(5, Math.round((blockedStage.maxIterations * 2) / 5) * 5));
  const [turns, setTurns] = useState(() => defaultTurns);

  const failed = blockedStage.status === "failed";
  // Secret guard (#730): an Action stage held before it started because the
  // worktree holds a possible secret, the scan stopped at its 16 MB budget,
  // or the worktree couldn't be read (fail closed). Approving is the
  // explicit override.
  const secret = !failed && blockedStage.secretHold && !blockedStage.secretHold.acknowledged
    ? blockedStage.secretHold
    : null;
  const secretCount = secret ? Math.max(secret.total ?? 0, secret.findings.length) : 0;
  const cause = haltCause(blockedStage.error, blockedStage.maxIterations);
  // A cause that prefers a re-run (a deferred tool) is never a transient wait.
  const transient = failed && !cause.preferRerun && isTransientHalt(blockedStage.error);
  const canResume = blockedStage.substrate === "cli" && !!blockedStage.sessionId;
  const canDiscard = !!blockedStage.baselineCommit;
  // Resume is the primary action when it can continue the session, unless the
  // cause says a fresh attempt is the likelier way forward (a deferred tool).
  const resumeFirst = canResume && !cause.preferRerun;
  // A resumed session waiting on a tool that's gone: resume once it's back,
  // or drop the call and let Claude carry on without it.
  const toolGone = failed && canResume && isDeferredToolUnavailable(blockedStage.error);

  // Reset the editor whenever a new checkpoint arrives (the bar stays mounted).
  useEffect(() => {
    setMode("decide");
    setFeedback("");
    setShowWhy(false);
    setConfirmDiscard(false);
    setTurns(defaultTurns);
  }, [blockedStage.id, blockedStage.maxIterations]);

  const atCap = loopState !== null && loopState.iteration >= loopState.max;
  const canSendBack = loopTargetRole !== null && !atCap;

  function submitFeedback() {
    // With comments, the feedback is structured: each quoted passage and its
    // note in document order, then the free-text note.
    const fb = comments.length > 0 ? composeGateFeedback(comments, feedback) : feedback;
    if (mode === "reject") onReject(fb, failed ? turns : undefined);
    else onSendBack(fb);
    setMode("decide");
    setFeedback("");
  }

  function approveGate() {
    // The comments go with the approve either way; the store hands them to
    // the next stage, or sets them aside when none follows, and keeps them
    // if the approve is refused.
    if (comments.length > 0) onApprove(comments);
    else onApprove();
  }
  const hasComments = comments.length > 0;
  // An approve of this gate is on its way (guidance being written, then the
  // decision): the button waits, so a second click can't race the first.
  const approving = useRunsStore((s) => !!s.approvingGates?.[`${blockedStage.runId}:${blockedStage.id}`]);
  const them = comments.length === 1 ? "it" : "them";

  const tone = transient
    ? "border-[var(--warning-border)] bg-[var(--warning-ghost)]"
    : failed
      ? "border-octo-rouge bg-[var(--rouge-ghost)]"
      : "border-[var(--brass-dim)] bg-[var(--brass-faint)]";

  return (
    <div className={`border-t px-4 py-3 ${tone}`}>
      {loopState !== null && (
        <div className="mb-2 h-4 font-mono text-[10px] uppercase tracking-[0.25em]">
          {atCap ? (
            <span className="text-octo-brass">
              loop exhausted · <span className="octo-tabular">{loopState.iteration}/{loopState.max}</span> — approve or abort
            </span>
          ) : (
            <span className="text-octo-mute">
              review loop · <span className="octo-tabular">{loopState.iteration} of {loopState.max}</span> used
            </span>
          )}
        </div>
      )}

      <FadeSwap swapKey={mode}>
        {mode === "decide" ? (
          failed && !transient ? (
            /* ── Option A: failed-stage halt banner ── */
            <div className="flex flex-col gap-2">
              <div className="flex items-center gap-3">
                <span className="font-mono text-[10px] uppercase tracking-[0.25em] text-octo-rouge">✕ stage halted</span>
                <span className="min-w-0 flex-1 truncate text-sm text-octo-sage" title={blockedStage.error ?? undefined} data-tour="direct-halt-cause">
                  <b className="text-octo-ivory">{labelForRole(blockedStage.role)}</b> {cause.title}
                </span>
                <button type="button" onClick={() => (resumeFirst ? onResume(turns) : onReject("", turns))}
                  className={`${beacon ? "octo-stage-pulse " : ""}rounded-md border border-octo-brass px-3 py-1.5 font-serif text-sm text-octo-brass transition-colors duration-[180ms] hover:bg-[var(--brass-ghost)]`}>
                  {resumeFirst ? `Resume · ${turns} turns` : `Re-run · ${turns} turns`}
                </button>
                {resumeFirst && (
                  <button type="button" onClick={() => setMode("reject")}
                    className="rounded-md border border-octo-hairline px-3 py-1.5 font-mono text-xs text-octo-sage transition-colors duration-[180ms] hover:text-octo-ivory">
                    Re-run
                  </button>
                )}
                {!resumeFirst && (
                  <button type="button" onClick={() => setMode("reject")} data-tour="direct-halt-rerun-feedback"
                    className="rounded-md border border-octo-hairline px-3 py-1.5 font-mono text-xs text-octo-sage transition-colors duration-[180ms] hover:text-octo-ivory">
                    Re-run with feedback
                  </button>
                )}
                {canResume && !resumeFirst && (
                  <button type="button" onClick={() => onResume(turns)}
                    title={toolGone ? "Once the tool is back, resume the session and run the paused call" : undefined}
                    className="rounded-md border border-octo-hairline px-3 py-1.5 font-mono text-xs text-octo-sage transition-colors duration-[180ms] hover:text-octo-ivory">
                    {toolGone ? "Reconnect and resume" : "Resume"}
                  </button>
                )}
                {toolGone && onDropCall && (
                  <button type="button" onClick={() => onDropCall(turns)} data-tour="direct-halt-drop-call"
                    title="Resume without the paused call: Claude gets an error as its result and carries on"
                    className="rounded-md border border-octo-hairline px-3 py-1.5 font-mono text-xs text-octo-sage transition-colors duration-[180ms] hover:text-octo-ivory">
                    Drop the call and continue
                  </button>
                )}
                <button type="button" onClick={requestAbort}
                  className="rounded-md border border-octo-hairline px-3 py-1.5 font-mono text-xs text-octo-mute transition-colors duration-[180ms] hover:text-octo-rouge">
                  Abort
                </button>
              </div>

              <button type="button" onClick={() => setShowWhy((v) => !v)}
                aria-expanded={showWhy} aria-controls="halt-why-panel"
                className="flex w-fit items-center gap-1.5 font-mono text-[11px] text-octo-mute transition-colors duration-[180ms] hover:text-octo-sage">
                <ChevronRight size={12} className="transition-transform duration-[180ms]" style={{ transform: showWhy ? "rotate(90deg)" : "none" }} />
                why this halted
              </button>

              <Reveal open={showWhy}>
                <div id="halt-why-panel" className="mt-1 rounded-md border border-octo-hairline bg-octo-panel-2 px-3 py-3">
                  {cause.remedy && <p className="mb-2 text-xs text-octo-sage">{cause.remedy}</p>}
                  <div className="mb-2 flex flex-wrap gap-x-3 gap-y-1 font-mono text-[10px] text-octo-mute">
                    {blockedStage.sessionId && <span>session {blockedStage.sessionId.slice(0, 8)}</span>}
                    <span className="octo-tabular">{(blockedStage.inputTokens + blockedStage.outputTokens).toLocaleString()} tokens</span>
                    <span className="octo-tabular">{formatUsd(blockedStage.costUsd)}</span>
                  </div>
                  <pre className="mb-3 max-h-32 overflow-auto rounded-md border border-octo-hairline bg-octo-onyx px-2.5 py-2 font-mono text-[11px] text-octo-mute whitespace-pre-wrap">{blockedStage.error ?? "no detail"}</pre>
                  <div className="flex flex-wrap items-center gap-3">
                    <span className="flex items-center gap-2 font-mono text-[11px] text-octo-mute">
                      turn budget
                      <Stepper value={turns} min={5} max={100} step={5} ariaLabel="Turn budget" onChange={setTurns} />
                    </span>
                    <button type="button" onClick={() => (resumeFirst ? onResume(turns) : onReject("", turns))}
                      className="rounded-md border border-octo-brass px-3 py-1.5 font-serif text-[13px] text-octo-brass transition-colors duration-[180ms] hover:bg-[var(--brass-ghost)]">
                      {resumeFirst ? `Resume with ${turns} turns` : `Re-run with ${turns} turns`}
                    </button>
                    <button type="button" onClick={() => onApprove()}
                      className="rounded-md border border-octo-hairline px-3 py-1.5 font-mono text-xs text-octo-sage transition-colors duration-[180ms] hover:text-octo-ivory">
                      Accept partial work
                    </button>
                    <span className="flex-1" />
                    {canDiscard && (
                      <button type="button" onClick={() => setConfirmDiscard(true)}
                        className="rounded-md border border-octo-hairline px-3 py-1.5 font-mono text-xs text-octo-rouge transition-colors duration-[180ms] hover:bg-[var(--rouge-ghost)]">
                        Discard changes
                      </button>
                    )}
                  </div>
                </div>
              </Reveal>

              {confirmDiscard && (
                <ModalShell onClose={() => setConfirmDiscard(false)} closeOnBackdrop={false} ariaLabel="Confirm discard"
                  panelClassName="w-[420px] rounded-lg border border-octo-hairline bg-octo-panel p-6">
                  <p className="font-sans text-[15px] font-semibold text-octo-ivory">Discard this stage's changes?</p>
                  <p className="mt-2 text-sm text-octo-sage">This discards the changes from <b className="text-octo-ivory">{labelForRole(blockedStage.role)}</b>'s latest attempt and reverts the worktree to the last good state. Earlier stages' work is preserved. This cannot be undone.</p>
                  <div className="mt-4 flex justify-end gap-2">
                    <button type="button" onClick={() => setConfirmDiscard(false)}
                      className="rounded-md border border-octo-hairline px-3 py-1.5 font-mono text-xs text-octo-mute transition-colors duration-[180ms] hover:text-octo-ivory">Cancel</button>
                    <button type="button" onClick={() => { setConfirmDiscard(false); onDiscard(); }}
                      className="rounded-md border border-octo-rouge px-3 py-1.5 font-mono text-xs text-octo-rouge transition-colors duration-[180ms] hover:bg-[var(--rouge-ghost)]">Discard changes</button>
                  </div>
                </ModalShell>
              )}
            </div>
          ) : (
            /* ── Transient or checkpoint decide row ── */
            <div className="flex items-center gap-3">
              <span className={`font-mono text-[10px] uppercase tracking-[0.25em] ${transient ? "text-octo-warning" : failed || secret ? "text-octo-rouge" : "text-octo-brass"}`}>
                {transient ? "⟳ awaiting retry" : failed ? "✕ stage halted" : secret ? "possible secret" : "⟜ checkpoint"}
              </span>
              <span
                className="min-w-0 flex-1 truncate text-sm text-octo-sage"
                title={failed ? blockedStage.error ?? undefined : undefined}
              >
                {transient ? (
                  <><b className="text-octo-ivory">{labelForRole(blockedStage.role)}</b> paused on a transient fault: {firstLine(blockedStage.error)}</>
                ) : failed ? (
                  <><b className="text-octo-ivory">{labelForRole(blockedStage.role)}</b> halted: {firstLine(blockedStage.error)}</>
                ) : secret ? (
                  <span data-tour="direct-secret-hold" title={secret.findings.map((f) => `${f.kind} · ${findingLocation(f)}`).join("\n") || undefined}>
                    Held before <b className="text-octo-ivory">{labelForRole(blockedStage.role)}</b>: {holdSummary(secret)}
                  </span>
                ) : hasComments ? (
                  <span data-tour="direct-gate-comment-count">
                    <b className="text-octo-ivory">{labelForRole(blockedStage.role)}</b>: {nextStageLabel
                      ? `${commentCount(comments.length)} ${comments.length === 1 ? "goes" : "go"} with your decision.`
                      // Said here, before the click: no stage is left to take them.
                      : `${commentCount(comments.length)}. No stage follows to take ${them}: Approve leaves ${them} out, Reject${canSendBack ? " or Send back" : ""} carries ${them}.`}
                  </span>
                ) : (
                  <>Review <b className="text-octo-ivory">{labelForRole(blockedStage.role)}</b> and choose how to proceed.</>
                )}
              </span>
              {transient ? (
                <button type="button" onClick={() => onResume()}
                  className={`${beacon ? `${AMBER_BEACON} ` : ""}rounded-md border border-octo-warning px-3 py-1.5 font-serif text-sm text-octo-warning transition-colors duration-[180ms] hover:bg-[var(--warning-ghost)]`}>
                  Resume the stage
                </button>
              ) : failed ? (
                <button type="button" onClick={() => onApprove()}
                  className="rounded-md border border-octo-brass px-3 py-1.5 font-serif text-sm text-octo-brass transition-colors duration-[180ms] hover:bg-[var(--brass-ghost)]">
                  Accept &amp; continue
                </button>
              ) : secret ? (
                <button type="button" onClick={() => onApprove()}
                  title={secretCount > 0
                    ? "Start this stage anyway, with exactly these findings. Remove them from the worktree first to continue without overriding."
                    : "Start this stage anyway, without a complete check."}
                  className={`${beacon ? "octo-stage-pulse " : ""}rounded-md border border-[color:var(--rouge-border)] px-3 py-1.5 font-serif text-sm text-octo-rouge transition-colors duration-[180ms] hover:bg-[var(--rouge-ghost)]`}>
                  {secretCount > 1 ? "Proceed past them" : "Proceed regardless"}
                </button>
              ) : (
                <button type="button" onClick={approveGate} disabled={approving}
                  title={hasComments
                    ? nextStageLabel
                      ? `Your comments go to ${nextStageLabel} as guidance`
                      : "No stage that hasn't begun follows, so approving sets your comments aside"
                    : undefined}
                  className={`${beacon ? "octo-stage-pulse " : ""}rounded-md bg-octo-brass px-3 py-1.5 font-serif text-sm text-octo-onyx transition-colors duration-[180ms] hover:bg-octo-brass-hi disabled:opacity-50`}>
                  {hasComments ? (nextStageLabel ? "Approve with comments" : "Approve without comments") : <>Approve &amp; continue</>}
                </button>
              )}
              {canSendBack && (
                <button type="button" onClick={() => setMode("sendback")}
                  className="rounded-md border border-octo-brass px-3 py-1.5 font-serif text-sm text-octo-brass transition-colors duration-[180ms] hover:bg-[var(--brass-ghost)]">
                  Send back to {loopTargetRole}
                </button>
              )}
              <button type="button" onClick={() => setMode("reject")}
                className="rounded-md border border-octo-hairline px-3 py-1.5 font-mono text-xs text-octo-sage transition-colors duration-[180ms] hover:text-octo-ivory">
                {failed ? "Re-run" : "Reject"}
              </button>
              <button type="button" onClick={requestAbort}
                className="rounded-md border border-octo-hairline px-3 py-1.5 font-mono text-xs text-octo-mute transition-colors duration-[180ms] hover:text-octo-rouge">
                Abort
              </button>
            </div>
          )
        ) : (
          <div className="flex flex-col gap-2">
            {hasComments && (
              <span className="font-mono text-[11px] text-octo-mute">
                {commentCount(comments.length)} on the output {comments.length === 1 ? "goes" : "go"} with it, in document order.
              </span>
            )}
            <textarea
              autoFocus
              value={feedback}
              onChange={(e) => setFeedback(e.target.value)}
              placeholder={hasComments
                ? "Optional overall note…"
                : mode === "reject" ? "Optional feedback for the re-run…" : "Optional feedback for the send-back…"}
              className="h-20 resize-none rounded-md border border-octo-border-strong bg-octo-onyx px-3 py-2 font-mono text-xs text-octo-ivory placeholder:font-serif placeholder:text-octo-mute"
            />
            <div className="flex gap-2">
              <button type="button" onClick={submitFeedback}
                className="rounded-md bg-octo-brass px-3 py-1.5 font-serif text-sm text-octo-onyx transition-colors duration-[180ms] hover:bg-octo-brass-hi">
                {mode === "reject" ? "Re-run the stage" : "Send back"}
              </button>
              <button type="button"
                onClick={() => { setMode("decide"); setFeedback(""); }}
                className="rounded-md border border-octo-hairline px-3 py-1.5 font-mono text-xs text-octo-mute">
                Cancel
              </button>
            </div>
          </div>
        )}
      </FadeSwap>
      {abortDialog}
    </div>
  );
}
