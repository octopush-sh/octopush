import { useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { AlertTriangle, ChevronLeft, ChevronRight, SlidersHorizontal, RotateCcw, Shield } from "lucide-react";
import type { LiveEntry, Run, RunStage, RunStagePatch, StageIteration } from "../lib/ipc";
import { ipc } from "../lib/ipc";
import { useRunsStore } from "../stores/runsStore";
import { isTransientHalt, runStatusMeta } from "../lib/runStatus";
import { iconForRole } from "../lib/roleIcons";
import { stageTitle, labelForRole, fmtTokens, stageContextReading, contextToneClass, currentContext } from "../lib/stageMeta";
import { formatUsd } from "../lib/cost";
import { refusedCallsNote, REFUSED_CALLS_TITLE } from "../lib/refusedCalls";
import { stageFacts } from "../lib/stageReport";
import { statusReport } from "../lib/statusReport";
import { DiffViewer } from "./DiffViewer";
import { CopyAction, StatusLine } from "./StatusLine";
import { FadeSwap } from "./primitives/FadeSwap";
import { Reveal } from "./primitives/Reveal";
import { StageOctoStatus } from "./direct/StageOctoStatus";
import { buildJournalItems } from "./direct/JournalItems";
import { EvidenceLine } from "./direct/EvidenceLine";
import { sideBySideNote } from "../lib/coWriters";
import { Button, IconAction } from "./controls/Button";
import { Switch } from "./settings/shared";
import { Stepper } from "./controls/Stepper";
import { SegmentedControl } from "./controls/SegmentedControl";
import { ModelPicker } from "./ModelPicker";
import { ModalShell } from "./ModalShell";
import { CommentableDocument } from "./comments/CommentableDocument";
import { useGateComments, useGateCommentsStore } from "../stores/gateCommentsStore";
import { tourId } from "../lib/tour/ids";
import { gateKey } from "../lib/gateComments";
import { DIRECT_FIELD, DIRECT_SHEET, gateMarkClass, iconButtonClass } from "../lib/directStyles";

const EMPTY_ENTRIES: LiveEntry[] = [];

interface ParsedArtifact {
  kind: string;
  text: string;
  refsWorktree?: boolean;
}

/** Extract the display text from a stage/iteration artifact JSON string. */
function parseArtifactText(artifact: string | null): string {
  if (!artifact) return "";
  try {
    return (JSON.parse(artifact) as ParsedArtifact).text ?? "";
  } catch {
    return "";
  }
}

/** Split the persisted stage log on `{kind:"reset"}` markers. Segment i is
 *  attempt i+1's journal; the segment after the last marker is the current one. */
function splitLogSegments(raw: unknown[]): LiveEntry[][] {
  const segments: LiveEntry[][] = [[]];
  for (const item of raw) {
    const e = item as { kind?: unknown } | null;
    if (!e || typeof e.kind !== "string") continue;
    if (e.kind === "reset") segments.push([]);
    else segments[segments.length - 1].push(item as LiveEntry);
  }
  return segments;
}

/** A finished stage's frozen worktree diff. The label is deliberately honest:
 *  the snapshot is the cumulative worktree state when the stage finished, not
 *  the stage's isolated contribution. */
function SnapshotDiff({ diff }: { diff: string }) {
  return (
    <>
      <div className="octo-label mt-2">worktree when this stage finished</div>
      <DiffViewer diff={diff} />
    </>
  );
}

/** A halt's banner in the journal: a 2px status edge on its own ghost tint,
 *  like Talk's error card (Atelier, refined, #1352). */
const HALT_CARD = "rounded-control border-l-2 px-3 py-2";

const TERMINAL_RUN_STATUSES = new Set(["completed", "aborted"]);
/** Rerun affordance only shows when the run isn't actively driving — the
 *  backend also enforces this (rejecting a rerun while another drive holds
 *  the run's exclusion claim), this just keeps the button from appearing in
 *  a state where clicking it would only bounce off a guard error. `failed`
 *  belongs here: a run halted by a failed stage is exactly the moment the
 *  director wants to fix the stage and re-run it. A `running` run qualifies
 *  too when it is PARKED at a checkpoint rather than actively driving — the
 *  caller signals that via `runBlocked`. */
const RERUNNABLE_RUN_STATUSES = new Set(["paused", "completed", "failed"]);

interface Props {
  stage: RunStage | null;
  workspacePath: string;
  /** The stage's run — enables the director controls below (gate toggle,
   *  edit, re-run). Omit (or pass null) to render read-only, as every
   *  existing caller before this feature did. */
  run?: Run | null;
  /** True when the run is parked at a checkpoint / failed stage instead of
   *  actively driving — earlier finished stages are re-runnable then even
   *  though the run's status still reads "running". */
  runBlocked?: boolean;
  /** Hot-edit the shown stage (only called while it hasn't started). */
  onUpdateStage?: (patch: RunStagePatch) => Promise<void>;
  /** Re-run the shown stage — and everything downstream — in place. The
   *  patch carries the director's edits ("re-run after changes"). */
  onRerunFromStage?: (patch?: RunStagePatch) => Promise<void>;
  /** A First build's boundary is being proven before this, its first stage,
   *  starts (#1318): the pane says so until the proof lands in its journal. */
  boundaryPending?: boolean;
  /** What the run says of files this stage and one beside it both changed
   *  (#1944). */
  sameFiles?: string[];
}

export function StageFocus({ stage, workspacePath, run = null, runBlocked = false, onUpdateStage, onRerunFromStage, boundaryPending = false, sameFiles = [] }: Props) {
  const [diff, setDiff] = useState<string>("");
  const [diffLoading, setDiffLoading] = useState(false);
  // D5 — archived attempts + the persisted log split into per-attempt segments.
  const [iterations, setIterations] = useState<StageIteration[]>([]);
  const [logSegments, setLogSegments] = useState<LiveEntry[][]>([]);
  /** 1-based archived attempt being viewed; null = the current attempt. */
  const [viewedAttempt, setViewedAttempt] = useState<number | null>(null);
  const liveEntries = useRunsStore((s) => s.liveByStage[stage?.id ?? ""] ?? EMPTY_ENTRIES);
  const liveContext = useRunsStore((s) => s.liveContextByStage?.[stage?.id ?? ""]);
  const gateComments = useGateComments(stage ? gateKey(stage) : null);
  const addGateComment = useGateCommentsStore((s) => s.add);
  const removeGateComment = useGateCommentsStore((s) => s.remove);
  const scrollRef = useRef<HTMLDivElement>(null);

  // ── Director controls: gate toggle, edit-stage modal, re-run confirm ──
  const [editOpen, setEditOpen] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [draftInstructions, setDraftInstructions] = useState("");
  const [draftModel, setDraftModel] = useState("");
  const [draftMaxIterations, setDraftMaxIterations] = useState(25);
  const [draftLoopMode, setDraftLoopMode] = useState<"gated" | "auto">("gated");
  const [draftCheckpoint, setDraftCheckpoint] = useState(false);
  const [confirmRerun, setConfirmRerun] = useState(false);
  /** Surfaces a rejected gate toggle or re-run — both fire outside the edit
   *  modal (which has its own inline `editError`), so a bare `void` on their
   *  promises would otherwise fail silently. */
  const [directorError, setDirectorError] = useState<string | null>(null);

  // A different stage came into focus — close any director controls left
  // open on the previous one instead of carrying them over.
  useEffect(() => {
    setEditOpen(false);
    setConfirmRerun(false);
    setDirectorError(null);
  }, [stage?.id]);

  // The gate toggle needs a stage the run hasn't reached. A stage parked
  // BEFORE it began — a budget park or a director pause, which hold the
  // next stage with no work done — still takes field edits; the park itself
  // is released via approve/reject, not a toggle. The no-work-done signal is
  // `startedAt === null` (never ran): pre-work parks produce nothing and never
  // stamp it, while a checkpoint GATE park holds a FINISHED stage's hand-off
  // (artifact present) and an `ask_director` BLOCK holds a stage that DID run
  // (startedAt stamped, artifact null) — both are redirected via the decision
  // bar / answer form or a re-run instead. The backend enforces the same rule.
  const controllable = !!stage && !!run && !TERMINAL_RUN_STATUSES.has(run.status);
  const gateTogglable =
    controllable && stage.status === "pending" && stage.startedAt === null;
  const fieldsEditable =
    gateTogglable ||
    (controllable &&
      stage.status === "awaiting_checkpoint" &&
      stage.artifact === null &&
      stage.startedAt === null);
  // NOTE: not `controllable` — a COMPLETED run can't take edits but its
  // stages can be re-run ("completed" is in the rerunnable set).
  const rerunnable =
    !!stage && !!run &&
    (RERUNNABLE_RUN_STATUSES.has(run.status) || (run.status === "running" && runBlocked)) &&
    (stage.status === "done" || stage.status === "failed");
  /** Finished stages open the same modal in "edit & re-run" mode — the only
   *  way an edit to a finished stage can mean anything. (rerunnable requires
   *  done/failed and fieldsEditable requires pending/awaiting, so the two
   *  never overlap for one stage.) */
  const editRerunsStage = rerunnable;
  const showsLoopMode = !!stage && stage.loopTargetPosition !== null && stage.loopMaxIterations > 0;

  /** What **Copy** takes beside a halt (#1898). */
  const haltReport = (halted: RunStage) =>
    statusReport(halted.error ?? "", run ? stageFacts(run, halted) : [["Stage", stageTitle(halted)]]);

  function reportDirectorError(e: unknown) {
    setDirectorError(e instanceof Error ? e.message : String(e));
  }

  function openEdit() {
    if (!stage) return;
    setDraftInstructions(stage.instructions ?? "");
    setDraftModel(stage.agentModel);
    setDraftMaxIterations(stage.maxIterations);
    setDraftLoopMode(stage.loopMode === "auto" ? "auto" : "gated");
    setDraftCheckpoint(stage.checkpoint);
    setEditError(null);
    setEditOpen(true);
  }

  async function saveEdit() {
    const action = editRerunsStage ? onRerunFromStage : onUpdateStage;
    // Not only the button's guard: never a second save while one runs.
    if (saving || !stage || !action) return;
    setSaving(true);
    setEditError(null);
    const patch: RunStagePatch = {
      instructions: draftInstructions,
      agentModel: draftModel,
      maxIterations: draftMaxIterations,
      ...(showsLoopMode ? { loopMode: draftLoopMode } : {}),
      // The re-run path resets the stage to pending first, so the gate is
      // legitimately patchable there — offered as a field in the modal.
      ...(editRerunsStage ? { checkpoint: draftCheckpoint } : {}),
    };
    try {
      await action(patch);
      setEditOpen(false);
    } catch (e) {
      setEditError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  }

  const artifact = useMemo<ParsedArtifact | null>(() => {
    if (!stage?.artifact) return null;
    try {
      return JSON.parse(stage.artifact) as ParsedArtifact;
    } catch {
      return null;
    }
  }, [stage?.artifact]);

  // A terminal stage with a captured snapshot renders the frozen diff instead —
  // the live worktree keeps mutating under later stages, so we never fetch it.
  const terminal = stage != null && stage.status !== "running";
  const snapshot = terminal ? stage?.diffSnapshot ?? null : null;

  useEffect(() => {
    let cancelled = false;
    if (stage && artifact?.refsWorktree && workspacePath && snapshot == null) {
      setDiff("");
      setDiffLoading(true);
      ipc.getGitDiff(workspacePath)
        .then((d) => { if (!cancelled) { setDiff(d); setDiffLoading(false); } })
        .catch(() => { if (!cancelled) { setDiff(""); setDiffLoading(false); } });
    } else {
      setDiff("");
      setDiffLoading(false);
    }
    return () => { cancelled = true; };
  }, [stage?.id, stage?.status, snapshot, artifact?.refsWorktree, workspacePath]);

  // Looking at a different stage = back to its current attempt.
  useEffect(() => { setViewedAttempt(null); }, [stage?.id]);

  const frozenByAbort = run?.status === "aborted" && stage?.status === "running";

  // D5 + D1 — fetch the archive list and the persisted journal for this stage.
  // Re-fetched on status changes too: a loop-back both archives an attempt and
  // resets the live journal. Hydration fills the in-memory journal of a
  // terminal stage from the log's CURRENT segment — only when it's still
  // empty (hydrateLog never clobbers a live stream).
  useEffect(() => {
    let cancelled = false;
    setIterations([]);
    setLogSegments([]);
    if (!stage) return;
    const stageId = stage.id;
    // Any non-running stage may hydrate from the persisted log (done/failed,
    // and budget-parked awaiting_checkpoint stages whose only content is a notice).
    // So may a stage an abort froze at `running`: nothing streams into it any
    // more, so after a relaunch its journal would otherwise stay empty (#891).
    const terminal = stage.status !== "running" || frozenByAbort;
    void ipc.listStageIterations(stageId)
      .then((rows) => { if (!cancelled) setIterations(rows); })
      .catch(() => {});
    void ipc.getStageLog(stageId)
      .then((raw) => {
        if (cancelled) return;
        const segments = splitLogSegments(raw);
        setLogSegments(segments);
        if (terminal) {
          const current = segments[segments.length - 1] ?? [];
          if (current.length > 0) useRunsStore.getState().hydrateLog(stageId, current);
        }
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [stage?.id, stage?.status, frozenByAbort]);

  // Keep the live journal pinned to the newest activity while a stage runs (S6: smooth).
  useEffect(() => {
    if (stage?.status === "running" && scrollRef.current) {
      scrollRef.current.scrollTo?.({ top: scrollRef.current.scrollHeight, behavior: "smooth" });
    }
  }, [liveEntries, stage?.status]);

  const journal = useMemo(() => buildJournalItems(liveEntries), [liveEntries]);

  // Where the Player sits. While the live journal is shown it docks at the
  // journal's tail; in every other active state (a checkpoint gate over an
  // artifact and its diff, a budget park) it sits right under the header, so
  // "Waiting for you" never drops below the diff. Held while the stage is
  // inactive so its exit (✓ beat, fade) plays where it was instead of
  // remounting, hidden, in the other slot.
  // An aborted run freezes the stage it was on at running / awaiting_checkpoint
  // (the abort never rewrites the stage row) — the pane shows the abort, not
  // the gate's "Waiting for you" (#844).
  const runAborted = run?.status === "aborted";
  // A gate holding a finished stage's text (#957): the director can comment
  // on the passages; the decision bar sends the comments with the decision.
  const commentable =
    controllable &&
    viewedAttempt === null &&
    stage.status === "awaiting_checkpoint" &&
    !!artifact?.text.trim();
  const stageCutByAbort =
    runAborted && (stage?.status === "running" || stage?.status === "awaiting_checkpoint");
  const playerLive = !runAborted && (stage?.status === "running" || stage?.status === "awaiting_checkpoint");
  const playerWantsTail = stage?.status === "running" && !artifact;
  const [playerAtTail, setPlayerAtTail] = useState(playerWantsTail);
  if (playerLive && playerAtTail !== playerWantsTail) setPlayerAtTail(playerWantsTail);

  const totalAttempts = iterations.length + 1;
  // Guard against a stale index if the archive list shrinks under us.
  const viewedRow =
    viewedAttempt !== null && viewedAttempt >= 1 && viewedAttempt <= iterations.length
      ? iterations[viewedAttempt - 1]
      : null;
  const attemptN = viewedRow ? viewedAttempt! : totalAttempts;

  const archivedJournal = useMemo(
    () => (viewedRow ? buildJournalItems(logSegments[attemptN - 1] ?? []) : []),
    [viewedRow, logSegments, attemptN],
  );

  if (!stage) {
    return (
      <div className="flex flex-1 items-center justify-center text-[13px] text-octo-mute">
        Pick a stage above to see its work.
      </div>
    );
  }

  // What the attempt on screen shows may be a sibling's work too (#1944).
  const sideNote = viewedRow ? sideBySideNote(viewedRow) : stage.status === "running" ? null : sideBySideNote(stage);

  const mode =
    stage.status === "failed" && stage.error ? "failed"
    : artifact ? "artifact"
    : stage.status === "running" ? "running"
    : "idle";
  // As on the stage card: a stage that is running again (a loop-back attempt)
  // or that an abort cut still carries its previous attempt's count — hide it.
  const refused = stage.status !== "running" && !stageCutByAbort ? stage.refusedCalls ?? 0 : 0;
  // The context reading (#895) is the current attempt's: a running stage's
  // live one, a finished stage's final one. Hidden while an archived attempt
  // is on screen, on a pending stage (a re-run reset it), and whenever the
  // window is unknown.
  const ctx = viewedRow || stage.status === "pending" ? null : stageContextReading(currentContext(stage, liveContext));
  const swapKey = viewedRow ? `${stage.id}:attempt-${attemptN}` : `${stage.id}:${mode}`;
  // The role, said beside the name only when the name is the author's own.
  const roleWords = stage.role.replace(/_/g, " ");
  const roleLabel = labelForRole(stage.role);
  const custom = stage.customName?.trim() ?? "";
  const showsRole = custom.length > 0 && custom.toLowerCase() !== roleLabel.toLowerCase();

  return (
    <>
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {/* The card's header (Atelier, refined, #1352 PR 8): role icon, the
          stage's name in sans, its role in the label voice when the name is
          the author's own, the model and the attempt navigator; at the right
          the figures (cost in ivory: a cost is data, #1017) and the director's
          controls. It wraps as a whole on a narrow canvas. */}
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 border-b border-octo-hairline-soft bg-octo-card-head px-3.5 py-2">
        {(() => {
          const RoleIcon = iconForRole(stage.role);
          return (
            <span className="shrink-0 text-octo-mute" title={roleWords}>
              <RoleIcon size={14} strokeWidth={1.75} />
            </span>
          );
        })()}
        <span className="min-w-0 max-w-full truncate text-[13px] font-semibold text-octo-ivory" title={stageTitle(stage)}>
          {stageTitle(stage)}
        </span>
        {showsRole && (
          <span className="octo-label shrink-0" title={roleWords}>
            {roleLabel}
          </span>
        )}
        <span className="min-w-0 truncate font-mono text-[11px] text-octo-mute" title={stage.agentModel}>
          {stage.agentModel}
        </span>
        {iterations.length > 0 && (
          <span className="flex shrink-0 items-center">
            <button
              type="button"
              aria-label="Previous attempt"
              title="Previous attempt"
              onClick={() => setViewedAttempt(attemptN - 1)}
              disabled={attemptN <= 1}
              className={iconButtonClass(attemptN <= 1)}
            >
              <ChevronLeft size={15} aria-hidden />
            </button>
            <span className="octo-tabular whitespace-nowrap font-mono text-[10.5px] text-octo-mute">
              attempt {attemptN} of {totalAttempts}
            </span>
            <button
              type="button"
              aria-label="Next attempt"
              title="Next attempt"
              onClick={() => setViewedAttempt(attemptN + 1 >= totalAttempts ? null : attemptN + 1)}
              disabled={attemptN >= totalAttempts}
              className={iconButtonClass(attemptN >= totalAttempts)}
            >
              <ChevronRight size={15} aria-hidden />
            </button>
          </span>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-2.5 font-mono">
          {refused > 0 && (
            <span
              className="octo-pop-in whitespace-nowrap text-[10.5px] text-octo-warning"
              title={REFUSED_CALLS_TITLE}
              data-tour="direct-focus-refused"
            >
              {refusedCallsNote(refused)}
            </span>
          )}
          {ctx && (
            <span
              className={`octo-pop-in octo-tabular whitespace-nowrap text-[10.5px] ${contextToneClass(ctx.tone)}`}
              title={ctx.title}
              data-tour="direct-focus-context"
              data-tone={ctx.tone}
            >
              {ctx.label}
            </span>
          )}
          {ctx?.compactNote && (
            // Where Claude Code will compact the stage, short of its window
            // (#1422): the reading's tone is measured against that point.
            <span
              className="octo-pop-in whitespace-nowrap font-sans text-[10.5px] text-octo-mute"
              title={ctx.title}
              data-tour="direct-focus-compact"
            >
              {ctx.compactNote}
            </span>
          )}
          {(stage.inputTokens > 0 || stage.outputTokens > 0) && (
            <span className="octo-tabular text-[10.5px] text-octo-mute" title="input / output tokens">
              ↑{fmtTokens(stage.inputTokens)} ↓{fmtTokens(stage.outputTokens)}
            </span>
          )}
          {/* A cost is data, never brass (#1017). */}
          <span className="octo-tabular text-[11.5px] text-octo-ivory">{formatUsd(stage.costUsd)}</span>
        </span>
        {(fieldsEditable || rerunnable) && (
          <span className="flex shrink-0 items-center gap-0.5">
            {gateTogglable && (
              <label className="mr-1 flex cursor-pointer items-center gap-1.5 text-[12px] text-octo-sage" data-tour="direct-focus-gate">
                <span className={gateMarkClass(stage.checkpoint)} aria-hidden>
                  ⟜
                </span>
                Gate
                <Switch
                  checked={stage.checkpoint}
                  ariaLabel="Approval gate — pause before hand-off"
                  onChange={(v) => {
                    setDirectorError(null);
                    onUpdateStage?.({ checkpoint: v }).catch(reportDirectorError);
                  }}
                />
              </label>
            )}
            <IconAction
              icon={SlidersHorizontal}
              label={editRerunsStage ? "Edit & re-run stage" : "Edit stage"}
              onClick={openEdit}
            />
            {rerunnable && (
              <IconAction
                icon={RotateCcw}
                label="Re-run from here"
                aria-expanded={confirmRerun}
                onClick={() => setConfirmRerun((v) => !v)}
              />
            )}
          </span>
        )}
      </div>
      {rerunnable && (
        <Reveal open={confirmRerun}>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-octo-hairline-soft bg-octo-panel-2 px-3.5 py-2">
            <span className="min-w-0 flex-1 text-[12.5px] text-octo-sage">
              Re-run from here? This discards results from this stage onward.
            </span>
            <span className="ml-auto flex shrink-0 items-center gap-1.5">
              <Button variant="quiet" onClick={() => setConfirmRerun(false)}>
                Cancel
              </Button>
              <Button
                variant="ink"
                onClick={() => {
                  setConfirmRerun(false);
                  setDirectorError(null);
                  onRerunFromStage?.().catch(reportDirectorError);
                }}
              >
                Re-run · discards downstream
              </Button>
            </span>
          </div>
        </Reveal>
      )}
      {directorError && (
        <div className="octo-rise-in octo-selectable border-b border-octo-hairline-soft bg-[var(--rouge-ghost)] px-3.5 py-2 text-[12px] text-octo-rouge">
          {directorError}
        </div>
      )}
      {/* The Player outside the live journal (spec 2026-07-19 §4, extended to
          DIRECT): right under the header, outside the scroller, so the gate's
          "Waiting for you" stays in view however long the diff is. */}
      {viewedRow == null && stageCutByAbort && (
        <div
          data-testid="stage-aborted"
          className="octo-label octo-fade-in flex items-center gap-2 px-3.5 pt-2.5"
        >
          <span aria-hidden>{runStatusMeta("aborted").glyph}</span>
          <span>aborted · the run ended at this stage</span>
        </div>
      )}
      {viewedRow == null && !playerAtTail && (
        <div className="px-3.5 pt-2.5 empty:hidden">
          <StageOctoStatus stage={stage} entries={liveEntries} runAborted={runAborted} />
        </div>
      )}
      <div
        ref={scrollRef}
        className="octo-selectable flex min-h-0 flex-1 flex-col gap-2 overflow-auto px-3.5 py-3 text-[13px] leading-relaxed text-octo-sage"
      >
        {sideNote && <p className="octo-fade-in m-0 text-[12.5px] leading-snug text-octo-mute">{sideNote}</p>}
        {sameFiles.map((line) => (
          <StatusLine key={line} text={line} lines={4} box="octo-fade-in" className="text-[12.5px] leading-snug text-octo-warning" />
        ))}
        <FadeSwap swapKey={swapKey} className="flex flex-col gap-2">
          {viewedRow ? (
            <>
              <div className="octo-label">archived attempt</div>
              {viewedRow.status === "failed" && viewedRow.error ? (
                <div className={`octo-rise-in ${HALT_CARD} border-l-octo-rouge bg-[var(--rouge-ghost)]`}>
                  <div className="mb-1 flex items-center gap-1.5 text-octo-rouge">
                    <AlertTriangle size={13} strokeWidth={1.75} aria-hidden />
                    <span className="octo-label text-octo-rouge">stage halted</span>
                  </div>
                  <div className="whitespace-pre-wrap font-mono text-[11.5px] text-octo-ivory">{viewedRow.error}</div>
                </div>
              ) : (
                <div className="whitespace-pre-wrap font-mono text-[12px]">
                  {parseArtifactText(viewedRow.artifact) || "(no output text)"}
                </div>
              )}
              {viewedRow.diffSnapshot != null && <SnapshotDiff diff={viewedRow.diffSnapshot} />}
              <div className="octo-tabular font-mono text-[11px] text-octo-mute">
                {formatUsd(viewedRow.costUsd)}
              </div>
              {viewedRow.closingFeedback && (
                <div className="flex flex-col gap-1">
                  <div className="octo-label">sent back with</div>
                  <div className="whitespace-pre-wrap text-octo-sage">{viewedRow.closingFeedback}</div>
                </div>
              )}
              {archivedJournal.length > 0 && (
                <JournalDrawer key={`${stage.id}:${attemptN}`} items={archivedJournal} />
              )}
            </>
          ) : mode === "failed" ? (
            <>
              {/* Sticky: the halt stays visible however far the journal has scrolled.
                  The onyx layer keeps the ghost tint opaque over scrolled lines.
                  A transient fault (rate limit, overload, dropped connection) reads
                  in amber as a recoverable caution, not a rouge hard failure. */}
              <div className="sticky top-0 z-10 rounded-control bg-octo-panel">
                {isTransientHalt(stage.error) ? (
                  <div className={`octo-rise-in ${HALT_CARD} border-l-octo-warning bg-[var(--warning-ghost)]`}>
                    <div className="mb-1 flex items-center text-octo-warning">
                      <span className="octo-label text-octo-warning">⟳ awaiting retry</span>
                      {stage.error && <CopyAction text={() => haltReport(stage)} className="ml-auto" />}
                    </div>
                    <div className="mb-2 text-[12.5px] leading-snug text-octo-sage">
                      The model substrate was briefly unavailable and automatic retries were exhausted. Your changes are preserved — resume the stage to pick up where it stalled.
                    </div>
                    <div className="whitespace-pre-wrap break-words font-mono text-[11.5px] text-octo-ivory">{stage.error}</div>
                  </div>
                ) : (
                  <div className={`octo-rise-in ${HALT_CARD} border-l-octo-rouge bg-[var(--rouge-ghost)]`}>
                    <div className="mb-1 flex items-center gap-1.5 text-octo-rouge">
                      <AlertTriangle size={13} strokeWidth={1.75} aria-hidden />
                      <span className="octo-label text-octo-rouge">stage halted</span>
                      {stage.error && <CopyAction text={() => haltReport(stage)} className="ml-auto" />}
                    </div>
                    <div className="whitespace-pre-wrap break-words font-mono text-[11.5px] text-octo-ivory">{stage.error}</div>
                  </div>
                )}
              </div>
              {journal.length > 0 && <div className="flex flex-col gap-2">{journal}</div>}
              {snapshot != null && <SnapshotDiff diff={snapshot} />}
            </>
          ) : mode === "artifact" ? (
            <>
              {/* What the hand-off's checks rest on (#1483): a running
                  attempt's line would still be the last one's. */}
              {stage.status !== "running" && <EvidenceLine evidence={stage.evidence} tour={tourId("direct-focus-evidence")} />}
              <div className={commentable ? undefined : "whitespace-pre-wrap font-mono text-[12px]"}>
                {commentable ? (
                  <CommentableDocument
                    text={artifact!.text}
                    comments={gateComments}
                    onAdd={(quote, note, at, len) => addGateComment(gateKey(stage), quote, note, at, len)}
                    onRemove={(id) => removeGateComment(gateKey(stage), id)}
                    tour={{
                      document: tourId("direct-gate-document"),
                      compose: tourId("direct-gate-comment-compose"),
                      list: tourId("direct-gate-comments"),
                    }}
                  />
                ) : (
                  artifact!.text || "(no output text)"
                )}
                {artifact!.refsWorktree && (
                  snapshot != null ? (
                    <SnapshotDiff diff={snapshot} />
                  ) : (
                    <FadeSwap swapKey={diffLoading ? "loading" : "diff"}>
                      {diffLoading ? (
                        <div className="py-4 text-[12.5px] text-octo-mute">Reading the diff…</div>
                      ) : (
                        <DiffViewer diff={diff} />
                      )}
                    </FadeSwap>
                  )
                )}
              </div>
              {journal.length > 0 && <JournalDrawer key={stage.id} items={journal} />}
            </>
          ) : mode === "running" ? (
            /* The live journal slot sits right under the header. Before the
               first entry lands it stays empty: the inline Player below is the
               pane's one waiting indicator, and the run-track card's live line
               says "waiting for first tool call" (S1, one chrome per concept). */
            <>{journal}</>
          ) : journal.length > 0 ? (
            <div className="flex flex-col gap-2">{journal}</div>
          ) : boundaryPending ? (
            <div data-tour="first-build-boundary" className="octo-fade-in flex flex-col gap-1.5 py-1" role="status">
              <span className="octo-label flex items-center gap-1.5">
                <Shield size={12} strokeWidth={1.75} aria-hidden className="text-octo-sage" />
                Boundary
              </span>
              <span className="text-[12.5px] text-octo-mute">testing the sandbox before the crew starts…</span>
            </div>
          ) : (
            <span className="text-[12.5px] text-octo-mute">Nothing produced yet.</span>
          )}
        </FadeSwap>
        {/* The Player while the live journal runs: docked inline at its tail
            so it follows the newest line. Hidden while viewing an archived attempt. */}
        {viewedRow == null && playerAtTail && (
          <StageOctoStatus stage={stage} entries={liveEntries} runAborted={runAborted} />
        )}
      </div>
    </div>
    {editOpen && (
      <ModalShell
        onClose={() => !saving && setEditOpen(false)}
        closeOnBackdrop={!saving}
        ariaLabel="Edit stage"
        panelClassName={`${DIRECT_SHEET} w-[480px]`}
      >
        <p className="m-0 font-serif text-[20px] leading-tight text-octo-ivory">
          Edit {stageTitle(stage)}
        </p>
        <p className="mt-1.5 text-[12.5px] text-octo-sage">
          {editRerunsStage
            ? "Saving re-runs from this stage and discards results from here onward — the pipeline template is untouched."
            : "Changes apply when this stage starts — the pipeline template is untouched."}
        </p>
        <div className="mt-4 flex flex-col gap-4">
          <label className="flex flex-col gap-1.5">
            <span className="octo-label">Instructions</span>
            <textarea
              value={draftInstructions}
              onChange={(e) => setDraftInstructions(e.target.value)}
              placeholder="Additional guidance for this stage…"
              className={`${DIRECT_FIELD} h-28 resize-none px-3 py-2 text-[13px]`}
            />
          </label>
          <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
            <span className="flex items-center gap-2 text-[12.5px] text-octo-sage">
              Model
              <ModelPicker activeModel={draftModel} onSelectModel={setDraftModel} />
            </span>
            <span className="flex items-center gap-2 text-[12.5px] text-octo-sage">
              Turn budget
              <Stepper value={draftMaxIterations} min={1} max={100} step={5} ariaLabel="Turn budget" onChange={setDraftMaxIterations} />
            </span>
            {showsLoopMode && (
              <span className="flex items-center gap-2 text-[12.5px] text-octo-sage">
                Loop mode
                <SegmentedControl
                  size="sm"
                  options={[{ value: "gated", label: "Gated" }, { value: "auto", label: "Auto" }]}
                  value={draftLoopMode}
                  onChange={setDraftLoopMode}
                  ariaLabel="Loop mode"
                />
              </span>
            )}
            {editRerunsStage && (
              <label className="flex cursor-pointer items-center gap-1.5 text-[12.5px] text-octo-sage">
                <span className={gateMarkClass(draftCheckpoint)} aria-hidden>
                  ⟜
                </span>
                Gate
                <Switch
                  checked={draftCheckpoint}
                  ariaLabel="Approval gate — pause before hand-off on the re-run"
                  onChange={setDraftCheckpoint}
                />
              </label>
            )}
          </div>
          {editError && (
            <div className={`${HALT_CARD} border-l-octo-rouge bg-[var(--rouge-ghost)] text-[12px] text-octo-rouge`}>
              {editError}
            </div>
          )}
        </div>
        <div className="mt-5 flex justify-end gap-1.5">
          <Button variant="quiet" onClick={() => setEditOpen(false)} disabled={saving}>
            Cancel
          </Button>
          <Button variant="ink" onClick={() => void saveEdit()} disabled={saving}>
            {editRerunsStage ? "Save & re-run from here" : "Save these changes"}
          </Button>
        </div>
      </ModalShell>
    )}
    </>
  );
}

/** The work journal stays reachable after a stage finishes — it's the evidence
 *  of what the agent did. Collapsed by default so the artifact leads. */
function JournalDrawer({ items }: { items: ReactElement[] }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-4 border-t border-octo-hairline-soft pt-2">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="group flex items-center gap-1.5 rounded-control py-0.5 text-octo-mute transition-colors duration-[var(--dur-quick)] hover:text-octo-ivory focus-visible:outline-[1.5px] focus-visible:outline-offset-2 focus-visible:outline-octo-brass"
      >
        <ChevronRight
          size={12}
          aria-hidden
          className={`transition-transform duration-[var(--dur-quick)] ease-[var(--ease-octo)] ${open ? "rotate-90" : ""}`}
        />
        <span className="octo-label text-current">work journal</span>
        <span className="octo-tabular font-mono text-[10.5px]">{items.length}</span>
      </button>
      <Reveal open={open}>
        <div className="flex flex-col gap-2 pt-2">{items}</div>
      </Reveal>
    </div>
  );
}
