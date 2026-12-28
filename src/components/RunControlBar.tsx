import { useEffect, useRef, useState } from "react";
import { AlertTriangle, Ban, RotateCcw, ChevronRight, Hourglass } from "lucide-react";
import type { Run, RunStage } from "../lib/ipc";
import { isTerminalRun, isTransientHalt } from "../lib/runStatus";
import { stageTitle } from "../lib/stageMeta";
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
import { haltCause, type HaltCause, isAccountSwitchRefused, isCompactionThrash, isDeferredToolUnavailable, thrashFiles } from "../lib/stageHalt";
import { retiredStageCause } from "../lib/modelRetirement";
import { useModelRetirements } from "../hooks/useModelRetirements";
import { ThrashCarry } from "./direct/ThrashCarry";
import { EvidenceLine } from "./direct/EvidenceLine";
import { unbackedPrefill } from "../lib/evidence";
import { besideNames, discardOffer, nameList } from "../lib/coWriters";
import { CommandText } from "./CommandText";
import { StatusLine, useStatusLine } from "./StatusLine";
import { stageFacts } from "../lib/stageReport";
import { statusReport } from "../lib/statusReport";
import { formatUsd } from "../lib/cost";
import { isPlanLimitHalt, planWaitSentence, planWaitWhy, withoutPlanMarker } from "../lib/planWait";
import { useRunsStore } from "../stores/runsStore";
import { findingLocation, guardLabel, holdSummary } from "../lib/secretGuard";
import { commentCount, composeGateFeedback, gateKey, type GateComment } from "../lib/gateComments";
import { useGateComments } from "../stores/gateCommentsStore";
import { Button } from "./controls/Button";
import { tourId } from "../lib/tour/ids";
import { DIRECT_CARD, DIRECT_FIELD, DIRECT_SHEET, iconButtonClass, toneButtonClass } from "../lib/directStyles";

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
  /** The siblings still at work beside it (#1944): a decision would be
   *  refused until they end, so the bar offers none. */
  waitsFor?: string[];
  /** What the lines above the bar ask to look at before a held stage starts
   *  (#1944), or null when nothing does. */
  check?: "file" | "files" | null;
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
  /** A resume Claude Code refused because the session began on another
   *  Claude account or API key (#1530): continue that session on the
   *  account signed in now, this once. Offered only on that halt. */
  onContinueOnAccount?: (maxTurns?: number) => void;
  /** …or re-run the stage without its session, its feedback kept. */
  onStartFresh?: (maxTurns?: number) => void;
  onDiscard: () => void;
  onSendBack: (feedback: string) => void;
  /** Answer a stage parked via the `ask_director` escape valve (positional). */
  onAnswerBlocker: (answers: string[]) => void;
  onRunAgain: () => void;
}


/** A halted stage's whole error, as its line says it and its Copy takes it. */
const haltText = (stage: RunStage) => stage.error?.trim() || "stage halted";

/** What **Copy** takes beside a halt: the whole error, then the run, the
 *  stage, where and when (#1898). */
const haltReport = (run: Run, stage: RunStage) => () => statusReport(haltText(stage), stageFacts(run, stage));

/** The decision card (Atelier, refined, #1352 PR 8, spec §4.4): a `panel`
 *  card under the ledger line, shown only while the run waits on you or has
 *  ended. Its actions are cast ink (the one primary, at the right edge),
 *  ghost (the secondary beside it) and quiet (the rest); only a ceremonial
 *  CTA (Begin this run, Begin it step by step) spends brass. */
const DECISION_CARD = `${DIRECT_CARD} octo-fade-in mt-2 px-3 py-2.5`;

/** The card's one row: what holds the run, then its actions. On a narrow
 *  canvas the actions wrap below the sentence as a group, the primary keeping
 *  the right edge. */
const DECISION_ROW = "flex flex-wrap items-center gap-x-3 gap-y-2";
const DECISION_ACTIONS = "ml-auto flex shrink-0 flex-wrap items-center justify-end gap-1.5";

/** What holds the run, in a sentence: sans, sage, the stage's name in ivory.
 *  Its box asks for a readable width, so on a narrow canvas the actions wrap
 *  under it before it is cut, and it can always be opened whole (#1898). */
const DECISION_TEXT = "text-[13px] leading-[1.45] text-octo-sage";
const DECISION_BOX = "min-w-[min(100%,16rem)] flex-1";
/** The halt's box also holds its label, so it asks for more. */
const HALT_BOX = "min-w-[min(100%,28rem)] flex-1";

/** A state label in the label voice, in its status ink. */
function StateLabel({ tone, icon: Icon, children }: { tone: "brass" | "rouge" | "warning" | "mute" | "verdigris"; icon?: typeof AlertTriangle; children: React.ReactNode }) {
  const ink =
    tone === "brass"
      ? "text-octo-brass"
      : tone === "rouge"
        ? "text-octo-rouge"
        : tone === "warning"
          ? "text-octo-warning"
          : tone === "verdigris"
            ? "text-octo-verdigris"
            : "text-octo-mute";
  return (
    <span className={`flex shrink-0 items-center gap-1.5 ${ink}`}>
      {Icon && <Icon size={14} strokeWidth={1.75} aria-hidden />}
      <span className={`octo-label ${ink}`}>{children}</span>
    </span>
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
      panelClassName={`${DIRECT_SHEET} w-[420px]`}>
      <p className="m-0 font-serif text-[20px] leading-tight text-octo-ivory">End this run here?</p>
      <p className="mt-2 text-[13px] text-octo-sage">Aborting stops the run for good: it can&apos;t be resumed, only started again. The worktree keeps what the stages already wrote.</p>
      <div className="mt-4 flex justify-end gap-1.5">
        <Button variant="quiet" autoFocus onClick={() => setOpen(false)}>Keep the run</Button>
        <button type="button" onClick={() => { setOpen(false); onAbort(); }} className={toneButtonClass("rouge")}>Abort the run</button>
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
  if (blockedStage && props.waitsFor?.length) {
    return <WaitingBar run={run} blockedStage={blockedStage} waitsFor={props.waitsFor} onAbort={props.onAbort} />;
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
  // A First build says that its silence is intended (#1318): one calm line,
  // no card, since nothing waits on you.
  if (props.firstBuild && run.status === "running") {
    return (
      <div data-tour="first-build-idle" className="octo-fade-in flex min-h-8 items-center px-1 pt-1">
        <StatusLine text={FIRST_BUILD_IDLE_LINE} className="text-[12.5px] text-octo-sage" />
      </div>
    );
  }
  // While the run simply runs, the bar yields: pause / stop / abort live in
  // the run header (DirectCanvas) and the beacon is on the running card.
  return null;
}

/** A stage that needs you beside one still at work (#1944): it says when you
 *  can decide. Stop and Pause stay in the run header. */
function WaitingBar({ run, blockedStage, waitsFor, onAbort }: { run: Run; blockedStage: RunStage; waitsFor: string[]; onAbort: () => void }) {
  const [requestAbort, abortDialog] = useAbortConfirm(onAbort);
  const planLimit = isPlanLimitHalt(blockedStage.error);
  const halted = blockedStage.status === "failed" && !planLimit;
  const said = (blockedStage.error && withoutPlanMarker(blockedStage.error)) || blockedStage.blockedQuestions?.summary;
  return (
    <div className={DECISION_CARD} data-tour="direct-waits-for-sibling">
      <div className={DECISION_ROW}>
        <StateLabel tone={halted ? "rouge" : "mute"} icon={halted ? AlertTriangle : undefined}>
          {halted ? "stage halted" : planLimit ? "plan limit" : "needs you"}
        </StateLabel>
        <span className={`${DECISION_BOX} ${DECISION_TEXT}`}>
          You can decide on <b className="font-semibold text-octo-ivory">{stageTitle(blockedStage)}</b> once {nameList(waitsFor)}{" "}
          {waitsFor.length === 1 ? "ends, or stop it now." : "end, or stop them now."}
        </span>
        <span className={DECISION_ACTIONS}>
          <Button variant="quiet" onClick={requestAbort}>
            Abort
          </Button>
        </span>
      </div>
      {said && (
        <StatusLine
          key={blockedStage.id}
          text={said}
          lines={2}
          summary={!!blockedStage.error}
          copy={halted ? haltReport(run, blockedStage) : undefined}
          box="mt-1.5"
          className={DECISION_TEXT}
        />
      )}
      {abortDialog}
    </div>
  );
}

/** A dollar amount the user types, beside the action that spends it. */
function AmountField({ value, onChange, label }: { value: string; onChange: (v: string) => void; label: string }) {
  return (
    <span className="flex h-7 shrink-0 items-center gap-1 rounded-control border border-octo-border-strong bg-octo-bg px-1.5 transition-colors duration-[var(--dur-quick)] focus-within:border-octo-brass">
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
    <div data-tour="first-build-decision" className={DECISION_CARD}>
      <div className={DECISION_ROW}>
        <StatusLine
          text={finalLine(run, stages, end.onItsOwn, end.autoDecisions, end.earlierLoops)}
          box="min-w-0 flex-1"
          className="octo-tabular font-mono text-[11px] text-octo-sage"
        />
        <span className={DECISION_ACTIONS}>
          <Button
            variant="ghost"
            tour={tourId("first-build-changes")}
            aria-expanded={open}
            aria-controls="first-build-changes-editor"
            onClick={() => setOpen((v) => !v)}
          >
            Ask for changes
          </Button>
          <Button variant="ink" tour={tourId("first-build-keep")} onClick={end.onKeep} className={beacon ? "octo-stage-pulse" : ""}>
            Keep it
          </Button>
        </span>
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
            className={`${DIRECT_FIELD} resize-none px-3 py-2 text-[13px]`}
          />
          {end.reviewerNotes.length > 0 && (
            <div className="flex flex-col gap-1">
              <span className="octo-label">Start from what the reviewer noticed</span>
              {end.reviewerNotes.map((note) => {
                const on = chosen.includes(note);
                return (
                  <button
                    key={note}
                    type="button"
                    aria-pressed={on}
                    onClick={() => toggle(note)}
                    className="octo-rise-in flex items-start gap-2 rounded-control px-1 py-0.5 text-left text-[12.5px] text-octo-sage transition-colors duration-[var(--dur-quick)] hover:text-octo-ivory focus-visible:outline-[1.5px] focus-visible:outline-offset-2 focus-visible:outline-octo-brass"
                  >
                    <span
                      aria-hidden
                      className={`mt-[3px] h-2.5 w-2.5 shrink-0 rounded-sm border transition-colors duration-[var(--dur-quick)] ${on ? "border-octo-brass bg-octo-brass" : "border-octo-border-strong"}`}
                    />
                    <span className="min-w-0">{note}</span>
                  </button>
                );
              })}
            </div>
          )}
          {under && end.roundEstimate && (
            <p className="m-0 text-[12px] text-octo-warning" role="status">
              A round usually costs {formatUsd(end.roundEstimate.low)}–{formatUsd(end.roundEstimate.high)}. The crew will stop and ask if it runs out.
            </p>
          )}
          <div className="flex flex-wrap items-center gap-1.5">
            {left != null && (
              <span className="octo-tabular font-mono text-[11px] text-octo-sage">
                {spent ? budgetSpentLine(run) : `${formatUsd(left)} left in this build's budget`}
              </span>
            )}
            <span className="flex-1" />
            <Button
              variant="quiet"
              onClick={() => {
                setOpen(false);
                setText("");
                setChosen([]);
              }}
            >
              Cancel
            </Button>
            {spent ? (
              <>
                <AmountField value={raise} onChange={setRaise} label="New budget, in dollars" />
                <Button
                  variant="ink"
                  disabledReason={raiseTo == null ? "The new budget has to be more than the current one" : null}
                  onClick={() => raiseTo != null && void end.onRaiseBudget(raiseTo)}
                >
                  Raise it to {formatUsd(raiseTo ?? raisedBudget(run))}
                </Button>
              </>
            ) : (
              <Button
                variant="ink"
                disabledReason={feedback ? null : "Say what should change"}
                onClick={() => feedback && end.onSendBack(feedback)}
              >
                Send it back to the crew
              </Button>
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
    <div data-tour="first-build-budget" className={DECISION_CARD}>
      <p className="m-0 text-[13px] text-octo-sage">
        <span className="octo-tabular text-octo-ivory">{budgetSpentLine(run)}</span> Everything built so far is kept.
      </p>
      <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
        <Button variant="quiet" onClick={requestAbort}>
          Abort
        </Button>
        <span className="flex-1" />
        {end.looking ? (
          <Button variant="ghost" tour={tourId("first-build-keep-what-exists")} onClick={() => setConfirmKeep(true)}>
            Keep what exists
          </Button>
        ) : (
          <Button variant="ghost" tour={tourId("first-build-stop-and-look")} onClick={end.onStopAndLook}>
            Stop and look at what exists
          </Button>
        )}
        <AmountField value={raise} onChange={setRaise} label="New budget, in dollars" />
        <Button
          variant="ink"
          tour={tourId("first-build-raise")}
          disabledReason={raiseTo == null ? "The new budget has to be more than the current one" : null}
          onClick={() => raiseTo != null && end.onRaiseAndContinue(raiseTo)}
          className={beacon && raiseTo != null ? "octo-stage-pulse" : ""}
        >
          {end.looking
            ? `Raise the budget to ${formatUsd(raiseTo ?? raisedBudget(run))} and continue`
            : `Raise it to ${formatUsd(raiseTo ?? raisedBudget(run))} and continue`}
        </Button>
      </div>
      {confirmKeep && (
        <ModalShell
          onClose={() => setConfirmKeep(false)}
          closeOnBackdrop={false}
          ariaLabel="Keep what exists"
          panelClassName={`${DIRECT_SHEET} w-[420px]`}
        >
          <p className="m-0 font-serif text-[20px] leading-tight text-octo-ivory">Keep what exists and end the build here?</p>
          <p className="mt-2 text-[13px] text-octo-sage">The crew stops. The project keeps every file it wrote, and the stages left don&apos;t run.</p>
          <div className="mt-4 flex justify-end gap-1.5">
            <Button variant="quiet" autoFocus onClick={() => setConfirmKeep(false)}>Not yet</Button>
            <Button variant="ink" onClick={() => { setConfirmKeep(false); end.onKeepWhatExists(); }}>Keep what exists</Button>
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
    <div data-tour="first-build-offline" className={DECISION_CARD}>
      <div className={DECISION_ROW}>
        <StateLabel tone="warning">⟳ awaiting retry</StateLabel>
        <StatusLine
          lead={<><span className="text-octo-ivory">Can&apos;t reach {provider}.</span> </>}
          text="The crew is paused and nothing is lost."
          title={`Can't reach ${provider}. The crew is paused and nothing is lost.`}
          lines={2}
          box={DECISION_BOX}
          className={DECISION_TEXT}
        />
        <span className={DECISION_ACTIONS}>
          <Button variant="quiet" onClick={requestAbort}>
            Abort
          </Button>
          <button type="button" onClick={onResume} className={`${beacon ? `${AMBER_BEACON} ` : ""}${toneButtonClass("warning")}`}>
            Resume the stage
          </button>
        </span>
      </div>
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
    <div data-tour="first-build-unproven" className={DECISION_CARD}>
      <div className={DECISION_ROW}>
        <StateLabel tone="rouge" icon={AlertTriangle}>boundary</StateLabel>
        <StatusLine
          text="The sandbox couldn't be proven, so this build won't run on its own."
          lines={2}
          box={DECISION_BOX}
          className={DECISION_TEXT}
        />
        <span className={DECISION_ACTIONS}>
          <Button variant="quiet" onClick={requestAbort}>
            Abort
          </Button>
          {/* A ceremonial CTA: it begins the build (spec §2.3). */}
          <Button
            variant="ceremonial"
            onClick={onBegin}
            title="Nothing has run yet. The first stage begins, and every stage waits for you"
            className={beacon ? "octo-stage-pulse" : ""}
          >
            Begin it step by step
          </Button>
        </span>
      </div>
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
  const error = useStatusLine({
    text: haltText(blockedStage),
    lines: 2,
    summary: true,
    copy: haltReport(run, blockedStage),
    className: "font-mono text-[11px] leading-[1.5] text-octo-sage",
  });
  const files = filesExist(firstBuild.projectFiles);
  const spent = run.budgetUsd != null && run.budgetUsd > 0
    ? `${formatUsd(run.costUsd)} of ${formatUsd(run.budgetUsd)} spent`
    : `${formatUsd(run.costUsd)} spent`;
  return (
    <div data-tour="first-build-halt" className={DECISION_CARD}>
      {/* The live region is what happened, never the controls under it: an
          alert is assertive and atomic, so it re-reads whole on any change. */}
      <div className="flex min-w-0 items-start">
        <div role="alert" className="flex min-w-0 flex-1 flex-col items-stretch">
          <StateLabel tone="rouge" icon={AlertTriangle}>stage halted</StateLabel>
          <p className="m-0 mt-1.5 text-[13px] text-octo-ivory">The build stopped at {stageTitle(blockedStage)}.</p>
          <span className="mt-1 flex min-w-0">{error.line}</span>
        </div>
        {error.actions}
      </div>
      <p className="m-0 mt-0.5 font-mono text-[11px] text-octo-mute">
        <span className="octo-tabular">{spent}</span>
        {files && <> · {files}</>}
      </p>
      <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
        <Button variant="quiet" onClick={requestAbort}>
          Abort
        </Button>
        <span className="flex-1" />
        <Button variant="quiet" onClick={firstBuild.onOpenFolder} title="Show the project folder in Finder">
          Open the folder
        </Button>
        <Button
          variant="ghost"
          onClick={firstBuild.onStepByStep}
          title="This build stops running on its own: every next stage waits for you"
        >
          Take it step by step
        </Button>
        <Button variant="ink" onClick={() => onResume()} className={beacon ? "octo-stage-pulse" : ""}>
          Try the stage again
        </Button>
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
    <div className={DECISION_CARD}>
      <div className={DECISION_ROW}>
        <StateLabel tone="mute">draft</StateLabel>
        <StatusLine text="Staged and ready — nothing has run yet." lines={2} box={DECISION_BOX} className={DECISION_TEXT} />
        <span className={DECISION_ACTIONS}>
          <button type="button" aria-label="Discard this draft" title="Discard this draft" onClick={onDiscard} className={iconButtonClass(false, true)}>
            <Ban size={15} strokeWidth={1.75} aria-hidden />
          </button>
          {/* A ceremonial CTA: it begins the run (spec §2.3). */}
          <Button variant="ceremonial" onClick={onStart} className={beacon ? "octo-stage-pulse" : ""}>
            Begin this run
          </Button>
        </span>
      </div>
    </div>
  );
}

function TerminalBar({ run, onRunAgain, endedEarly = false }: { run: Run; onRunAgain: () => void; endedEarly?: boolean }) {
  // A First build ended at its budget stop with **Keep what exists**: the
  // run was ended early and its files are kept (#1318, B4).
  const word =
    run.status === "completed" ? "completed" : run.status === "aborted" ? (endedEarly ? "ended early · files kept" : "aborted") : "failed";
  const tone = run.status === "completed" ? "verdigris" : run.status === "failed" ? "rouge" : "mute";
  return (
    <div className={DECISION_CARD}>
      <div className={DECISION_ROW}>
        <StateLabel tone={tone}>{word}</StateLabel>
        <span className="min-w-0 flex-1" />
        <span className={DECISION_ACTIONS}>
          <Button variant="ghost" icon={RotateCcw} onClick={onRunAgain}>
            Run it again
          </Button>
        </span>
      </div>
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
    <div className={DECISION_CARD}>
      <div className="mb-2.5 flex items-center gap-2.5">
        <StateLabel tone="brass">⟜ the crew asked you</StateLabel>
        <StatusLine text={ask.summary} lines={2} box="flex-1" className={DECISION_TEXT} />
      </div>

      <div className="flex flex-col gap-3">
        {questions.map((q, i) => (
          <div key={i} className="flex flex-col gap-1">
            <label htmlFor={`blocker-q-${i}`} className="text-[13px] font-medium text-octo-ivory">
              {q.question}
            </label>
            {q.whyBlocked.trim() !== "" && (
              <p className="m-0 text-[12px] leading-relaxed text-octo-sage">{q.whyBlocked}</p>
            )}
            <input
              id={`blocker-q-${i}`}
              type="text"
              value={answers[i] ?? ""}
              onChange={(e) => setAnswer(i, e.target.value)}
              placeholder={q.recommendedDefault || "Your decision…"}
              className={`${DIRECT_FIELD} h-8 px-2.5 font-mono text-[12px]`}
            />
          </div>
        ))}
      </div>

      <div className="mt-3 flex justify-end gap-1.5">
        <Button variant="ghost" onClick={() => onAnswer(questions.map((q) => q.recommendedDefault))}>
          Accept all defaults
        </Button>
        <Button variant="ink" onClick={() => onAnswer(answers)} className={beacon ? "octo-stage-pulse" : ""}>
          Send answers
        </Button>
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
    <div className={DECISION_CARD} data-tour="direct-plan-wait">
      <div className={DECISION_ROW}>
        <StateLabel tone="warning" icon={Hourglass}>plan limit</StateLabel>
        <StatusLine
          lead={<><b className="font-semibold text-octo-ivory">{stageTitle(blockedStage)}</b> </>}
          text={planWaitSentence(run, Date.now())}
          title={why}
          lines={2}
          box={DECISION_BOX}
          className={DECISION_TEXT}
        />
        <span className={DECISION_ACTIONS}>
          <Button variant="quiet" onClick={requestAbort}>
            Abort
          </Button>
          {scheduled && (
            <Button
              variant="quiet"
              onClick={() => void cancelPlanResume(run.id).catch(console.error)}
              title="Keep it parked until you resume it yourself"
              tour={tourId("direct-plan-wait-cancel")}
            >
              Don&apos;t resume automatically
            </Button>
          )}
          <button
            type="button"
            onClick={() => onResume()}
            title={scheduled ? "Continue the same session now, before the plan's window resets" : "Continue the same session"}
            className={`${!scheduled && beacon ? `${AMBER_BEACON} ` : ""}${toneButtonClass("warning")}`}
          >
            {scheduled ? "Resume now" : "Resume the stage"}
          </button>
        </span>
      </div>
      {abortDialog}
    </div>
  );
}

function DecisionBar({
  run,
  blockedStage,
  loopTargetRole,
  loopState,
  beacon = false,
  onApprove,
  onReject,
  onResume,
  onDropCall,
  onContinueOnAccount,
  onStartFresh,
  onDiscard,
  onSendBack,
  onAbort,
  nextStageLabel = null,
  check = null,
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
  // worktree holds a possible secret, the scan couldn't finish,
  // or the worktree couldn't be read (fail closed). Approving is the
  // explicit override.
  const secret = !failed && blockedStage.secretHold && !blockedStage.secretHold.acknowledged
    ? blockedStage.secretHold
    : null;
  // An Action stage held before it started because two stages changed the
  // same file (#1944): what the lines above the bar say to look at.
  const toCheck = !failed && !secret && blockedStage.heldSameFiles ? check : null;
  const secretCount = secret ? Math.max(secret.total ?? 0, secret.findings.length) : 0;
  // A stage that failed on a model past its retirement date (on its own
  // platform, for a Bedrock or Vertex id) says so, rather than the raw error.
  const ranOn = blockedStage.escalated && blockedStage.escalateModel ? blockedStage.escalateModel : blockedStage.agentModel;
  const retirements = useModelRetirements(failed ? [ranOn] : []);
  const cause: HaltCause = (failed ? retiredStageCause(blockedStage, retirements, new Date()) : null)
    ?? haltCause(blockedStage.error, blockedStage.maxIterations);
  // A cause that prefers a re-run (a deferred tool) is never a transient wait.
  const transient = failed && !cause.preferRerun && isTransientHalt(blockedStage.error);
  const canResume = blockedStage.substrate === "cli" && !!blockedStage.sessionId;
  const discard = discardOffer(blockedStage);
  // Resume is the primary action when it can continue the session, unless the
  // cause says a fresh attempt is the likelier way forward (a deferred tool).
  const resumeFirst = canResume && !cause.preferRerun;
  // A resumed session waiting on a tool that's gone: resume once it's back,
  // or drop the call and let Claude carry on without it.
  const toolGone = failed && canResume && isDeferredToolUnavailable(blockedStage.error);
  // Claude Code kept compacting (#1455): the panel shows what every request
  // carries, so the director knows what to trim before resuming.
  const thrash = failed && isCompactionThrash(blockedStage.error);
  // A resume refused because the session began on another Claude account
  // (#1530): the director continues it on this account, or starts fresh. A
  // plain Resume would only be refused again, so it isn't offered.
  const accountSwitch = failed && isAccountSwitchRefused(blockedStage.error);
  const startFresh = (t: number) => (onStartFresh ? onStartFresh(t) : onReject("", t));
  // The notes a halted stage was given (a review's findings, answers, what
  // Start fresh put in its prompt): a Re-run keeps them, and its editor
  // starts with them, rather than replacing them with nothing (#1918). After
  // a Resume, the ones its session already had sit in `resumeFeedback`; the
  // Re-run starts without the session, so they come first, as the backend
  // joins them (`join_feedback`).
  const notes = failed
    ? [blockedStage.resumeFeedback, blockedStage.feedback]
        .map((n) => n?.trim() ?? "")
        .filter(Boolean)
        .join("\n\n")
    : "";
  const rerun = (t: number) => onReject(notes, t);
  const rerunTitle = notes ? "The notes the stage was given go in the prompt again" : undefined;
  // The stage's own title (its custom name, else its role): two stages of
  // one role must read apart ("Implement holds the gate" twice says nothing).
  const name = <b className="font-semibold text-octo-ivory">{stageTitle(blockedStage)}</b>;
  const halt = useStatusLine({
    lead: <>{name} </>,
    text: cause.title,
    title: blockedStage.error ?? undefined,
    lines: 2,
    copy: haltReport(run, blockedStage),
    tour: tourId("direct-halt-cause"),
    className: DECISION_TEXT,
  });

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

  // A hand-off that claims a check its journal contradicts (#1483): the
  // note asks for the run, editable before it goes.
  function askForChanges(next: "reject" | "sendback") {
    setMode(next);
    if (feedback !== "") return;
    if (failed) setFeedback(next === "reject" ? notes : "");
    else if (!secret) setFeedback(unbackedPrefill(blockedStage.evidence));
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
  const pulse = beacon ? "octo-stage-pulse" : "";

  return (
    <div className={DECISION_CARD}>
      {loopState !== null && (
        <div className="mb-2 flex h-4 items-center gap-1.5">
          {atCap ? (
            <span className="octo-label text-octo-brass">
              loop exhausted · <span className="octo-tabular font-mono tracking-normal">{loopState.iteration}/{loopState.max}</span> — approve or abort
            </span>
          ) : (
            <span className="octo-label">
              review loop · <span className="octo-tabular font-mono tracking-normal">{loopState.iteration} of {loopState.max}</span> used
            </span>
          )}
        </div>
      )}

      <FadeSwap swapKey={mode}>
        {mode === "decide" ? (
          failed && !transient ? (
            /* ── Option A: failed-stage halt ── */
            <div className="flex flex-col gap-2">
              <div className={DECISION_ROW}>
                {/* The live region is the label and the sentence only: the
                    turn stepper relabels Re-run · N turns on every step, and
                    an alert would re-read the whole card each time. */}
                <span className={`flex items-start ${HALT_BOX}`}>
                  <span role="alert" className="flex min-w-0 flex-1 items-baseline gap-3">
                    <StateLabel tone="rouge" icon={AlertTriangle}>stage halted</StateLabel>
                    {halt.line}
                  </span>
                  {halt.actions}
                </span>
                <span className={DECISION_ACTIONS}>
                  <Button variant="quiet" onClick={requestAbort}>
                    Abort
                  </Button>
                  {accountSwitch ? (
                    <>
                      <Button
                        variant={canResume ? "ghost" : "ink"}
                        onClick={() => startFresh(turns)}
                        tour={tourId("direct-halt-account-fresh")}
                        title="Run the stage again without its session: the work in the workspace stays, and its feedback goes in the prompt"
                        className={canResume ? undefined : pulse}
                      >
                        Start this stage fresh
                      </Button>
                      {canResume && onContinueOnAccount && (
                        <Button
                          variant="ink"
                          onClick={() => onContinueOnAccount(turns)}
                          tour={tourId("direct-halt-account-continue")}
                          title="Resume the same session on the account Claude Code is signed in to now: its remaining turns are billed there"
                          className={pulse}
                        >
                          Continue on this account
                        </Button>
                      )}
                    </>
                  ) : (
                  <>
                  {toolGone && onDropCall && (
                    <Button
                      variant="quiet"
                      onClick={() => onDropCall(turns)}
                      tour={tourId("direct-halt-drop-call")}
                      title="Resume without the paused call: Claude gets an error as its result and carries on"
                    >
                      Drop the call and continue
                    </Button>
                  )}
                  {canResume && !resumeFirst && (
                    <Button
                      variant="quiet"
                      onClick={() => onResume(turns)}
                      title={toolGone ? "Once the tool is back, resume the session and run the paused call" : undefined}
                    >
                      {toolGone ? "Reconnect and resume" : "Resume"}
                    </Button>
                  )}
                  {resumeFirst ? (
                    <Button variant="ghost" onClick={() => askForChanges("reject")}>
                      Re-run
                    </Button>
                  ) : (
                    <Button variant="ghost" onClick={() => askForChanges("reject")} tour={tourId("direct-halt-rerun-feedback")}>
                      Re-run with feedback
                    </Button>
                  )}
                  <Button variant="ink" onClick={() => (resumeFirst ? onResume(turns) : rerun(turns))}
                    title={resumeFirst ? undefined : rerunTitle} className={pulse}>
                    {resumeFirst ? `Resume · ${turns} turns` : `Re-run · ${turns} turns`}
                  </Button>
                  </>
                  )}
                </span>
              </div>

              <button type="button" onClick={() => setShowWhy((v) => !v)}
                aria-expanded={showWhy} aria-controls="halt-why-panel"
                className="flex w-fit items-center gap-1.5 rounded-control text-[12px] text-octo-mute transition-colors duration-[var(--dur-quick)] hover:text-octo-ivory focus-visible:outline-[1.5px] focus-visible:outline-offset-2 focus-visible:outline-octo-brass">
                <ChevronRight size={12} aria-hidden className={`transition-transform duration-[var(--dur-quick)] ease-[var(--ease-octo)] ${showWhy ? "rotate-90" : ""}`} />
                why this halted
              </button>

              <Reveal open={showWhy}>
                <div id="halt-why-panel" className="mt-1 rounded-tray bg-octo-panel-2 px-3 py-3">
                  {cause.remedy && (
                    <p className="m-0 mb-2 text-[12.5px] text-octo-sage">
                      <CommandText text={cause.remedy} command={cause.command} />
                    </p>
                  )}
                  {thrash && <ThrashCarry workspaceId={run.workspaceId} files={thrashFiles(blockedStage.error)} />}
                  <div className="mb-2 flex flex-wrap gap-x-3 gap-y-1 font-mono text-[10.5px] text-octo-mute">
                    {blockedStage.sessionId && <span>session {blockedStage.sessionId.slice(0, 8)}</span>}
                    <span className="octo-tabular">{(blockedStage.inputTokens + blockedStage.outputTokens).toLocaleString()} tokens</span>
                    <span className="octo-tabular">{formatUsd(blockedStage.costUsd)}</span>
                  </div>
                  <pre className="octo-selectable mb-3 max-h-32 overflow-auto whitespace-pre-wrap rounded-control border border-octo-hairline-soft bg-octo-bg px-2.5 py-2 font-mono text-[11px] text-octo-sage">{blockedStage.error ?? "no detail"}</pre>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="mr-1 flex items-center gap-2 text-[12.5px] text-octo-sage">
                      Turn budget
                      <Stepper value={turns} min={5} max={100} step={5} ariaLabel="Turn budget" onChange={setTurns} />
                    </span>
                    {/* The account-switch halt's two actions above take this budget. */}
                    {!accountSwitch && (
                      <Button variant="ghost" onClick={() => (resumeFirst ? onResume(turns) : rerun(turns))}
                        title={resumeFirst ? undefined : rerunTitle}>
                        {resumeFirst ? `Resume with ${turns} turns` : `Re-run with ${turns} turns`}
                      </Button>
                    )}
                    <span className="flex-1" />
                    {discard.offered && (
                      <Button variant="quiet" onClick={() => setConfirmDiscard(true)}>
                        Discard changes
                      </Button>
                    )}
                    <Button variant="quiet" onClick={() => onApprove()}>
                      Accept partial work
                    </Button>
                  </div>
                  {discard.why && <p className="m-0 mt-2 text-[12px] leading-snug text-octo-mute">{discard.why}</p>}
                </div>
              </Reveal>

              {confirmDiscard && (
                <ModalShell onClose={() => setConfirmDiscard(false)} closeOnBackdrop={false} ariaLabel="Confirm discard"
                  panelClassName={`${DIRECT_SHEET} w-[420px]`}>
                  <p className="m-0 font-serif text-[20px] leading-tight text-octo-ivory">Discard this stage&apos;s changes?</p>
                  <p className="mt-2 text-[13px] text-octo-sage">This discards the changes from <b className="font-semibold text-octo-ivory">{stageTitle(blockedStage)}</b>&apos;s latest attempt and reverts the worktree to the last good state. Earlier stages&apos; work is preserved. This cannot be undone.</p>
                  <div className="mt-4 flex justify-end gap-1.5">
                    <Button variant="quiet" onClick={() => setConfirmDiscard(false)}>Cancel</Button>
                    <button type="button" onClick={() => { setConfirmDiscard(false); onDiscard(); }} className={toneButtonClass("rouge")}>Discard changes</button>
                  </div>
                </ModalShell>
              )}
            </div>
          ) : (
            /* ── Transient or checkpoint decide row ── */
            <div className={DECISION_ROW}>
              {transient ? (
                <StateLabel tone="warning">⟳ awaiting retry</StateLabel>
              ) : failed ? (
                <StateLabel tone="rouge" icon={AlertTriangle}>stage halted</StateLabel>
              ) : secret ? (
                <StateLabel tone="rouge">{guardLabel(secretCount).toLowerCase()}</StateLabel>
              ) : (
                <StateLabel tone="brass">⟜ checkpoint</StateLabel>
              )}
              <StatusLine
                key={blockedStage.id}
                {...(failed
                  ? {
                      lead: <>{name} {transient ? "paused on a transient fault" : "halted"}: </>,
                      text: haltText(blockedStage),
                      copy: haltReport(run, blockedStage),
                    }
                  : secret
                    ? {
                        lead: <>Held before {name}: </>,
                        text: [holdSummary(secret), ...secret.findings.map((f) => `${f.kind} · ${findingLocation(f)}`)].join("\n"),
                        tour: tourId("direct-secret-hold"),
                      }
                    : hasComments
                      ? {
                          lead: <>{name}: </>,
                          text: nextStageLabel
                            ? `${commentCount(comments.length)} ${comments.length === 1 ? "goes" : "go"} with your decision.`
                            // Said here, before the click: no stage is left to take them.
                            : `${commentCount(comments.length)}. No stage follows to take ${them}: Approve leaves ${them} out, Reject${canSendBack ? " or Send back" : ""} carries ${them}.`,
                          tour: tourId("direct-gate-comment-count"),
                        }
                      : toCheck
                        ? { lead: <>Held before {name}: </>, text: `check the ${toCheck} above, then approve to start it.` }
                        : { lead: <>{name} </>, text: "holds the gate." })}
                lines={2}
                // A stage error's first line is its cause, a hold's its count.
                summary
                box={DECISION_BOX}
                className={DECISION_TEXT}
              />
              <span className={DECISION_ACTIONS}>
                <Button variant="quiet" onClick={requestAbort}>
                  Abort
                </Button>
                <Button variant="quiet" onClick={() => askForChanges("reject")}>
                  {failed ? "Re-run" : "Reject"}
                </Button>
                {canSendBack && (
                  <Button variant="ghost" onClick={() => askForChanges("sendback")}>
                    Send back to {loopTargetRole}
                  </Button>
                )}
                {transient ? (
                  <button type="button" onClick={() => onResume()}
                    className={`${beacon ? `${AMBER_BEACON} ` : ""}${toneButtonClass("warning")}`}>
                    Resume the stage
                  </button>
                ) : failed ? (
                  <Button variant="ink" onClick={() => onApprove()}>
                    Accept &amp; continue
                  </Button>
                ) : secret ? (
                  <button type="button" onClick={() => onApprove()}
                    title={secretCount > 0
                      ? "Start this stage anyway, with exactly these findings. Remove them from the worktree first to continue without overriding."
                      : "Start this stage anyway, without a complete check."}
                    className={`${pulse} ${toneButtonClass("rouge")}`}>
                    {secretCount > 1 ? "Proceed past them" : "Proceed regardless"}
                  </button>
                ) : (
                  <Button
                    variant="ink"
                    onClick={approveGate}
                    disabledReason={approving ? "Approving: the decision is on its way" : null}
                    title={hasComments
                      ? nextStageLabel
                        ? `Your comments go to ${nextStageLabel} as guidance`
                        : "No stage that hasn't begun follows, so approving sets your comments aside"
                      : undefined}
                    className={pulse}
                  >
                    {hasComments ? (nextStageLabel ? "Approve with comments" : "Approve without comments") : "Approve"}
                  </Button>
                )}
              </span>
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
              className={`${DIRECT_FIELD} h-20 resize-none px-3 py-2 text-[13px]`}
            />
            <div className="flex justify-end gap-1.5">
              <Button variant="quiet" onClick={() => { setMode("decide"); setFeedback(""); }}>
                Cancel
              </Button>
              <Button variant="ink" onClick={submitFeedback}>
                {mode === "reject" ? "Re-run the stage" : "Send back"}
              </Button>
            </div>
          </div>
        )}
      </FadeSwap>
      {!failed && !secret && <EvidenceLine evidence={blockedStage.evidence} beside={besideNames(blockedStage)} tour={tourId("direct-gate-evidence")} className="mt-2" />}
      {abortDialog}
    </div>
  );
}
