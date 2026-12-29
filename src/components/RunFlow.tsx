import { useEffect, useRef } from "react";
import { AlertTriangle, ArrowUp } from "lucide-react";
import type { LiveEntry, RunStage } from "../lib/ipc";
import { stageStatusGlyph, stageStatusWord, isTransientHalt, runStatusMeta } from "../lib/runStatus";
import {
  stageTitle,
  fmtTokens,
  fmtTokensFull,
  fmtTokensShort,
  essenceShedsTokens,
  stageContextReading,
  contextToneClass,
  subjectShedsContext,
  currentContext,
} from "../lib/stageMeta";
import { lastActivity, lastNotice } from "../lib/liveLine";
import { iconForRole } from "../lib/roleIcons";
import { ranOnNote, ranOnTitle, shortModel } from "../lib/modelLabel";
import { refusedCallsNote, REFUSED_CALLS_TITLE } from "../lib/refusedCalls";
import { effortApplies } from "../lib/claudeCli";
import { useRunsStore } from "../stores/runsStore";
import { useElapsed } from "../hooks/useElapsed";
import { prefersReducedMotion } from "../lib/motion";
import { tourId } from "../lib/tour/ids";
import {
  formatEstimateUsd,
  formatUsd,
  stageUnpriced,
  stageUnpricedTitle,
  unpricedTierNote,
  unpricedTierTitle,
  USAGE_UNREPORTED_TITLE,
} from "../lib/cost";
import { RunFlowNav, railEdgeFade, useRailEdges } from "./RunFlowNav";

interface Props {
  stages: RunStage[];
  selectedStageId: string | null;
  /** Law 2 — the one stage allowed to pulse (beaconAnchor kind "stage"). */
  beaconStageId: string | null;
  /** The run was aborted: the stage it froze at running / awaiting checkpoint
   *  reads as aborted (muted), never as live or waiting for you (#891). */
  runAborted?: boolean;
  onSelectStage: (id: string) => void;
}

const EMPTY_ENTRIES: LiveEntry[] = [];

/** The living pipeline as ONE horizontal scrolling rail, governed by the two
 *  redesign laws. Depth of field: the subject (running / awaiting / halted /
 *  selected) keeps full ink at full width; every other stage recedes to a
 *  dimmed essence card. The single beacon: only `beaconStageId` may pulse.
 *  Connectors are drawn solid lines — brass once work has flowed through,
 *  hairline ahead (gradients and the ⟶ glyph are retired); the ⟜ gate mark
 *  lives on the gated card itself.
 *
 *  Atelier, refined (#1352 PR 8, spec §4.4): the track sits on the canvas's
 *  ground, each stage a small `panel` card (10px). The subject is 220px with
 *  the soft lift; an essence card is 150px at 55% ink, 85% under the pointer.
 *  Titles and status words are sans; position, model and figures are mono. */
export function RunFlow({ stages, selectedStageId, beaconStageId, runAborted = false, onSelectStage }: Props) {
  const railRef = useRef<HTMLDivElement | null>(null);
  const cardRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  // Focus follows the action: `selectedStageId` is already the shown-stage id
  // computed upstream (explicit selection, else the active stage).
  useEffect(() => {
    if (!selectedStageId) return;
    const el = cardRefs.current.get(selectedStageId);
    if (!el) return;
    el.scrollIntoView({
      behavior: prefersReducedMotion() ? "auto" : "smooth",
      inline: "center",
      block: "nearest",
    });
  }, [selectedStageId]);

  // Each chevron sits at the edge whose stages it brings back, and that edge
  // fades while it hides any.
  const edges = useRailEdges(railRef, stages.length);

  return (
    <div className="flex items-stretch gap-2">
      {edges.overflowing && <RunFlowNav containerRef={railRef} side="earlier" disabled={edges.atStart} />}
      <div
        ref={railRef}
        data-tour="direct-run-track"
        className={`octo-no-scrollbar flex min-w-0 flex-1 snap-x snap-proximity flex-nowrap items-stretch overflow-x-auto px-0.5 py-1 scroll-smooth ${railEdgeFade(edges)}`}
      >
        {stages.map((s, i) => {
          const prev = stages[i - 1];
          const solid = prev && prev.status === "done";
          return (
            <div key={s.id} className="flex shrink-0 items-stretch">
              {i > 0 && (
                <span className="flex w-[22px] shrink-0 items-center" aria-hidden="true">
                  <span
                    className={`h-px w-full transition-colors duration-[280ms] ${
                      solid ? "bg-[var(--brass-line)]" : "bg-octo-hairline"
                    }`}
                  />
                </span>
              )}
              <div
                ref={(el) => {
                  if (el) cardRefs.current.set(s.id, el);
                  else cardRefs.current.delete(s.id);
                }}
                className="flex snap-start"
              >
                <StageCard
                  stage={s}
                  index={i}
                  stages={stages}
                  selected={s.id === selectedStageId}
                  beacon={s.id === beaconStageId}
                  runAborted={runAborted}
                  onSelect={() => onSelectStage(s.id)}
                />
              </div>
            </div>
          );
        })}
      </div>
      {edges.overflowing && <RunFlowNav containerRef={railRef} side="later" disabled={edges.atEnd} />}
    </div>
  );
}

function StageCard({
  stage: s,
  index,
  stages,
  selected,
  beacon,
  runAborted,
  onSelect,
}: {
  stage: RunStage;
  index: number;
  stages: RunStage[];
  selected: boolean;
  beacon: boolean;
  runAborted: boolean;
  onSelect: () => void;
}) {
  const entries = useRunsStore((st) => st.liveByStage[s.id] ?? EMPTY_ENTRIES);
  const liveContext = useRunsStore((st) => st.liveContextByStage?.[s.id]);
  // An abort never rewrites the stage row: the stage it was on stays
  // `running` / `awaiting_checkpoint`. Read it as aborted, muted (#891).
  const cut = runAborted && (s.status === "running" || s.status === "awaiting_checkpoint");
  const running = s.status === "running" && !cut;
  const awaiting = s.status === "awaiting_checkpoint" && !cut;
  const elapsed = useElapsed(running ? s.startedAt : null);
  const failed = s.status === "failed";
  const transientHalt = failed && isTransientHalt(s.error);

  // Depth of field (Law 1): the subject keeps full ink; everything else
  // recedes to its essence — 38% ink, rising on hover. Nothing is removed:
  // the full detail lives in the focus pane one click away.
  // The stage an abort cut keeps the subject geometry (it is where the run
  // ended) but in muted ink: no brass, no verdigris, no timer.
  const subject = running || awaiting || failed || cut || selected;

  const aborted = runStatusMeta("aborted");
  const base = stageStatusGlyph(s.status);
  // A hard halt carries an alert icon and a rouge word (spec §4.4, Error);
  // a transient one keeps the amber ⟳ and "stalled".
  const hardHalt = failed && !transientHalt;
  const glyph = cut ? aborted.glyph : transientHalt ? "⟳" : base.label;
  const glyphCls = cut ? aborted.className : transientHalt ? "text-octo-warning" : base.className;
  const word = cut ? aborted.word : transientHalt ? "stalled" : stageStatusWord(s.status);
  const wordCls = cut
    ? "text-octo-mute"
    : hardHalt
      ? "text-octo-rouge"
      : transientHalt
        ? "text-octo-warning"
        : "text-octo-sage";
  const Icon = iconForRole(s.role);
  const cliManaged = s.substrate === "cli";

  // ONE fixed-height live/meta line on the subject; content picked by status.
  // A running stage with no activity yet says so here, the one place the
  // waiting state lives (the focus pane keeps only its Player).
  const verdict = s.status === "done" ? lastNotice(entries) : "";
  const activity = running ? lastActivity(entries) : "";
  // The card is a button, whose text can't be selected: a verdict it cuts is
  // whole in the tooltip, and in the journal the card opens (#1898).
  const live: { node: React.ReactNode; cls: string; tour?: string; title?: string } = cut
    ? { node: "the run ended at this stage", cls: "text-octo-mute" }
    : running
    ? activity
      ? { node: activity, cls: "text-octo-sage" }
      : { node: "waiting for first tool call", cls: "text-octo-mute", tour: tourId("direct-stage-waiting") }
    : verdict
      ? { node: verdict, cls: "text-octo-verdigris", title: verdict }
      : { node: <MetaTokens stage={s} />, cls: "text-octo-mute" };
  // Calls Claude Code refused ride the at-rest line in amber, after the
  // verdict or tokens — a fact to check, not a gate (no brass).
  const refused = !cut && !running ? s.refusedCalls ?? 0 : 0;

  // The meta line's shrink-0 notes, and the context reading (#895): only
  // while the stage runs (a finished stage's final reading is in the focus
  // pane), and only when it fits beside the short model name, position,
  // notes and substrate (`subjectShedsContext`: the reading sheds first).
  const shownModel = s.escalated && s.escalateModel ? s.escalateModel : s.agentModel;
  const effortShown = !!s.effort && effortApplies(s.substrate, shownModel);
  const escalatedModel = s.escalateModel ? shortModel(s.escalateModel) : "retry";
  // Measured as text: the arrow icon takes about the room of "↑ ".
  const escalatedNote = s.escalated ? `↑ ${escalatedModel}` : "";
  // A running card names its model short (`opus-5-5`), full id in the tooltip.
  const modelLabel = running ? shortModel(s.agentModel) : s.agentModel;
  const ctx = running ? stageContextReading(currentContext(s, liveContext)) : null;
  const metaNotes = [s.ranModel ? ranOnNote(s.ranModel) : "", s.unpricedTier ? unpricedTierNote(s.unpricedTier) : "", effortShown ? s.effort ?? "" : "", escalatedNote].filter(Boolean);
  const ctxShed = ctx ? subjectShedsContext(String(index + 1), modelLabel, ctx.cardLabel, metaNotes) : false;

  const looping = s.loopTargetPosition !== null;
  const target = looping ? stages.find((t) => t.position === s.loopTargetPosition) : undefined;

  // Status keeps its own colour family (running verdigris, needs-you brass,
  // stall amber, hard fail rouge) — but the PULSE belongs to the beacon alone.
  // A cut card drops its live colour but keeps the selection highlight (#904).
  // Every card stands on `panel`, the chosen one on brass-ghost.
  const selectedSkin = "border-[var(--brass-dim)] bg-[var(--brass-ghost)]";
  const restSkin = "border-octo-hairline-soft bg-octo-panel";
  const skin = cut
    ? selected
      ? selectedSkin
      : restSkin
    : transientHalt
    ? "border-[var(--warning-border)] bg-octo-panel hover:border-octo-warning"
    : failed
      ? "border-[var(--rouge-border)] bg-octo-panel hover:border-octo-rouge"
      : running
        ? "border-octo-verdigris bg-octo-panel"
        : awaiting
          ? "border-octo-brass bg-octo-panel"
          : selected
            ? selectedSkin
            : restSkin;

  return (
    <button
      type="button"
      onClick={onSelect}
      style={{ animationDelay: `calc(${Math.min(index, 8)} * var(--stagger-step))` }}
      className={`octo-rise-in flex shrink-0 flex-col gap-1.5 overflow-hidden rounded-pop border px-3 py-2.5 text-left transition-[width,opacity,border-color,background-color,color,box-shadow] duration-[280ms] ease-[var(--ease-octo)] focus-visible:outline-[1.5px] focus-visible:outline-offset-[-1.5px] focus-visible:outline-octo-brass ${
        subject ? "w-[220px] shadow-[var(--lift-soft)]" : "w-[150px] opacity-[0.55] hover:opacity-[0.85] focus-visible:opacity-[0.85]"
      } ${beacon && !cut ? (running ? "octo-stage-pulse octo-stage-pulse-running " : "octo-stage-pulse ") : ""}${skin}`}
    >
      {/* Header — gate mark · role icon · title · status. Rows are
          `w-full min-w-0` so they clip against the card in WebKit too (#312). */}
      <div className="flex w-full min-w-0 items-center gap-2">
        {s.checkpoint && (
          <span
            className={`shrink-0 font-mono text-[12px] leading-none ${runAborted ? "text-octo-mute" : "text-octo-brass"}`}
            title={runAborted ? "Checkpoint — the run ended" : "Checkpoint — pauses for your approval"}
          >
            ⟜
          </span>
        )}
        <span className="shrink-0 text-octo-mute" title={s.role.replace(/_/g, " ")}>
          <Icon size={14} strokeWidth={1.75} />
        </span>
        <span
          className={`min-w-0 flex-1 truncate text-[13px] font-semibold ${subject ? "text-octo-ivory" : "text-octo-sage"}`}
          title={stageTitle(s)}
        >
          {stageTitle(s)}
        </span>
        {hardHalt ? (
          <span
            key={`${s.status}-halt`}
            role="img"
            aria-label={word}
            title={word}
            className="octo-pop-in flex w-3 shrink-0 justify-center text-octo-rouge"
          >
            <AlertTriangle size={12} strokeWidth={1.75} />
          </span>
        ) : (
          <span
            key={`${s.status}-${transientHalt}-${cut}`}
            className={`octo-pop-in flex w-3 shrink-0 justify-center font-mono text-[10px] leading-none ${glyphCls}`}
            title={word}
          >
            {glyph}
          </span>
        )}
      </div>

      {subject ? (
        <span key="subject" className="octo-fade-in flex w-full min-w-0 flex-col gap-1.5">
          {/* Status word (sans, its own ink) + fixed-width timer (S1/S2). */}
          <span className="flex h-4 w-full min-w-0 items-center gap-1.5 text-[12px]">
            <span className={`truncate capitalize ${wordCls}`}>{word}</span>
            <span className="octo-tabular ml-auto w-[5ch] shrink-0 text-right font-mono text-[10.5px] text-octo-mute">
              {running ? elapsed : ""}
            </span>
          </span>

          {/* Live activity / verdict / tokens — fixed height, status-picked. */}
          <span
            key={`${s.status}-${cut}-live`}
            data-tour={live.tour}
            title={live.title}
            className={`octo-fade-in block h-4 truncate font-mono text-[10.5px] leading-4 ${live.cls}`}
          >
            {refused > 0 ? (
              <span className="flex w-full min-w-0 items-center gap-2">
                <span className="min-w-0 truncate">{live.node}</span>
                <span
                  className="octo-pop-in shrink-0 text-octo-warning"
                  title={REFUSED_CALLS_TITLE}
                  data-tour="direct-stage-refused"
                >
                  {refusedCallsNote(refused)}
                </span>
              </span>
            ) : (
              live.node
            )}
          </span>

          {/* Meta — discreet position · model · context · notes · substrate. */}
          <span className="flex h-4 w-full min-w-0 items-center gap-2 font-mono text-[10.5px] text-octo-mute">
            <span className="octo-tabular shrink-0">{index + 1}</span>
            <span className="min-w-0 flex-1 truncate" title={s.agentModel}>
              {modelLabel}
            </span>
            {/* Mounted for the whole run of the stage, shed until a reading
                arrives, so it grows in through the demote rung's own motion. */}
            {running && (
              <span
                className={`octo-demote octo-tabular ${ctx ? contextToneClass(ctx.tone) : "text-octo-mute"}${
                  !ctx || ctxShed ? " octo-demote-shed" : ""
                }`}
                title={ctx?.cardTitle}
                data-tour="direct-stage-context"
                data-tone={ctx?.tone}
                aria-hidden={ctx ? undefined : true}
              >
                {ctx?.cardLabel ?? ""}
              </span>
            )}
            {/* A shed reading is hidden from screen readers too; they get the figures. */}
            {ctx && ctxShed && <span className="sr-only">{ctx.cardTitle}</span>}
            {s.ranModel && (
              <span
                className="octo-pop-in shrink-0 text-octo-warning"
                title={ranOnTitle(s.agentModel, s.ranModel)}
                data-tour="direct-stage-ran-on"
              >
                {ranOnNote(s.ranModel)}
              </span>
            )}
            {/* A Codex service tier Octopush can't price (#1938): amber, a fact to check. */}
            {s.unpricedTier && (
              <span
                className="octo-pop-in shrink-0 text-octo-warning"
                title={unpricedTierTitle(s.unpricedTier)}
                data-tour="direct-stage-service-tier"
              >
                {unpricedTierNote(s.unpricedTier)}
              </span>
            )}
            {effortShown && (
              <span className="shrink-0 text-octo-sage" title="Reasoning effort for this stage">
                {s.effort}
              </span>
            )}
            {s.escalated && (
              <span
                className="flex shrink-0 items-center gap-0.5 text-octo-sage"
                title={`Escalated${s.escalateModel ? ` to ${s.escalateModel}` : ""} after a failed attempt`}
              >
                <ArrowUp size={10} strokeWidth={1.75} aria-hidden />
                {escalatedModel}
              </span>
            )}
            {/* The substrate is data, in its own state ink: no pill. */}
            <span
              className={`shrink-0 ${cliManaged ? "text-octo-state-purple" : "text-octo-state-blue"}`}
              title={cliManaged ? "Runs on a CLI agent in the worktree" : "Runs on the API"}
            >
              {s.substrate}
            </span>
          </span>

          {/* Loop badge — arabic target, no pulse (the beacon is singular). */}
          {looping && (
            <span
              className="flex h-4 items-center gap-1.5 font-mono text-[10.5px]"
              title={
                target
                  ? `Loops back to ${stageTitle(target)} (${s.loopIterations} of max ${s.loopMaxIterations})`
                  : `Loops back (${s.loopIterations} of max ${s.loopMaxIterations})`
              }
            >
              <span className="octo-tabular text-octo-brass">
                ⟲ {s.loopIterations}/{s.loopMaxIterations}
              </span>
              {s.loopTargetPosition !== null && (
                <span className="text-octo-mute">back to {s.loopTargetPosition + 1}</span>
              )}
            </span>
          )}
        </span>
      ) : (
        <EssenceMeta key="essence" stage={s} position={String(index + 1)} />
      )}
    </button>
  );
}

/** Essence meta — discreet position · cost · tokens, on ONE nowrap line (S1).
 *  When the three don't fit the card, the token pair sheds (E2); it stays in
 *  the line's tooltip, in sr-only text (a shed pair is `visibility:hidden`) and
 *  in the focus pane one click away. An unknown cost reads "unreported" /
 *  "unpriced" in mute, never "$0.00"; under a cent reads "<$0.01". */
function EssenceMeta({ stage: s, position }: { stage: RunStage; position: string }) {
  const hasTokens = s.inputTokens > 0 || s.outputTokens > 0;
  const unreported = s.usageUnreported && s.costUsd === 0;
  const unpriced = !unreported && stageUnpriced(s) && s.costUsd === 0 && hasTokens;
  const hasMeta = s.costUsd > 0 || hasTokens || unreported;
  // "usage not reported" (18ch) never fits the 17ch line; the card says "unreported".
  const cost = unreported ? "unreported" : unpriced ? "unpriced" : formatEstimateUsd(s.costUsd);
  const tokens = hasTokens ? `↑${fmtTokensShort(s.inputTokens)} ↓${fmtTokensShort(s.outputTokens)}` : "";
  const shed = hasTokens && essenceShedsTokens(position, cost, tokens);
  const fullTokens = `↑${fmtTokensFull(s.inputTokens)} ↓${fmtTokensFull(s.outputTokens)} tokens`;
  return (
    <span
      className="octo-fade-in flex h-4 w-full min-w-0 items-center gap-2 overflow-hidden whitespace-nowrap font-mono text-[10.5px] text-octo-mute"
      title={shed ? `${unreported ? "usage not reported" : cost} · ${fullTokens}` : undefined}
    >
      <span className="octo-tabular shrink-0">{position}</span>
      {hasMeta &&
        (unreported ? (
          <span className="shrink-0 text-octo-mute" title={`Usage not reported. ${USAGE_UNREPORTED_TITLE}`}>
            {cost}
          </span>
        ) : unpriced ? (
          <span className="shrink-0 text-octo-mute" title={stageUnpricedTitle(s)}>
            {cost}
          </span>
        ) : (
          // A cost is data, never brass (#1017).
          <span className="octo-tabular shrink-0 text-octo-ivory">{cost}</span>
        ))}
      {hasTokens && (
        <span
          className={`octo-demote octo-tabular text-octo-mute${shed ? " octo-demote-shed" : ""}`}
          title="input / output tokens"
        >
          {tokens}
        </span>
      )}
      {/* A shed pair is hidden from screen readers too; they get the full figures. */}
      {shed && (
        <span className="sr-only">
          {`${fmtTokensFull(s.inputTokens)} input, ${fmtTokensFull(s.outputTokens)} output tokens`}
        </span>
      )}
    </span>
  );
}

/** Token transparency for an at-rest subject card's live line. */
function MetaTokens({ stage: s }: { stage: RunStage }) {
  const hasTokens = s.inputTokens > 0 || s.outputTokens > 0;
  return (
    <span className="flex items-center gap-2">
      <span className="octo-tabular text-octo-ivory">{formatUsd(s.costUsd)}</span>
      {hasTokens && (
        <span className="octo-tabular text-octo-mute" title="input / output tokens">
          ↑{fmtTokens(s.inputTokens)} ↓{fmtTokens(s.outputTokens)}
        </span>
      )}
    </span>
  );
}
