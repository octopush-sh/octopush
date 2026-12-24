// Mission Control — the fleet cockpit. Every Direct run across every workspace
// as a live crew card in one full-screen room: triage bands (Needs you / In
// flight / Settled), a live activity ticker per crew, and the fleet ledger.
// Between Needs you and In flight, "Waiting to begin" lists what an outside
// agent handed over through octopush-mcp and nobody has begun (#1686), and
// the hand-offs an assistant elsewhere left through Epiku (#1698).
// Design record: docs/superpowers/plans/2026-07-09-mission-control-design.md.
//
// Deliberate non-goals (v1): no checkpoint resolution on-card (approving a gate
// without the artifact/diff is rubber-stamping — the card jumps to the Direct
// canvas instead), no launching, no history (HistorySheet owns the past). The
// one on-card decision is an `ask_director` question-block: the director can
// read the questions and accept the crew's recommended defaults in place (the
// acceptance is journaled); any other answer still opens the full form.
import { useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { PrerequisiteCardLine } from "./PrerequisiteMark";
import { ArrowDownUp, Check, ChevronRight, GitCompareArrows, Hammer, Inbox, MessageSquare, Moon, Play, Plus, Square, Terminal, TimerOff, Hourglass, Waypoints, X } from "lucide-react";
import { useHandoffStore } from "../stores/handoffStore";
import { runStatusOf, waitingItems, type WaitingItem } from "../lib/handoffs";
import type { DiffSize, EpikuHandoff, Run, RunStage } from "../lib/ipc";
import { SegmentedControl } from "./controls/SegmentedControl";
import { useRunsStore } from "../stores/runsStore";
import { useWorkspaceStore, findWorkspaceName } from "../stores/workspaceStore";
import { useGroupsStore } from "../stores/groupsStore";
import { missionGroupNameOf } from "../lib/railGroups";
import { isApprovalFlag, useAttentionStore } from "../stores/attentionStore";
import { useMissionsStore } from "../stores/missionsStore";
import { INTENT_ICON, intentLabel } from "../lib/missionIntent";
import { runStatusMeta, isTransientHalt } from "../lib/runStatus";
import { isAccountSwitchRefused, isSignInExpired } from "../lib/stageHalt";
import { CLAUDE_LOGIN_COMMAND } from "../lib/claudeLogin";
import { isPlanWaiting, planLimitedStage, planWaitLine } from "../lib/planWait";
import { lastActivity } from "../lib/liveLine";
import { claudeWaitReason, claudeWaitingCopy, claudeWaitingSentence, type ClaudeWaitReason } from "../lib/claudeWaiting";
import { stageTitle } from "../lib/stageMeta";
import { runContradiction } from "../lib/evidence";
import { formatUsd } from "../lib/cost";
import { OverlayRoom, RoomClose, RoomHeader } from "./primitives/OverlayRoom";
import { WINDOW_CONTROLS_ROOM } from "../lib/windowControls";
import { Button, FOCUS_RING, IconAction } from "./controls/Button";
import { OctoMark } from "./icons/OctoMark";
import { StageDots } from "./direct/StageDots";
import { Reveal } from "./primitives/Reveal";
import { StatusLine } from "./StatusLine";
import { useSelectionGuard } from "../hooks/useSelectionGuard";
import { stageFacts } from "../lib/stageReport";
import { errorText, reportTime, statusReport } from "../lib/statusReport";
import { ClaudeLoginNote } from "./ClaudeLoginNote";
import { tourId } from "../lib/tour/ids";
import { useCollisionStore } from "../stores/collisionStore";
import { collisionSegment, collisionTooltip, worstSeverity } from "../lib/collisions";
import { collisionTone, useWorkspaceCollisions } from "./CollisionMark";
import { diffSizeKey, diffSizeLabel, diffSizeTitle, orderSettled, useDiffSizeStore } from "../stores/diffSizeStore";

/** One line of the room's header: the window bar's height (#1402). */
const HEADER_LINE = "h-[var(--bar-h)]";

interface Props {
  open: boolean;
  onClose: () => void;
  /** Jump to a run's workspace + Direct surface (App closes the room first). */
  onJumpToRun: (workspaceId: string) => void;
  /** Jump to a mission's Talk (chat) or terminal (run) surface that's waiting. */
  onJumpToAttention: (workspaceId: string, kind: "chat" | "terminal") => void;
  /** "Send out a crew" — Direct mode in the current workspace. */
  onDispatch: () => void;
  /** Open a hand-off waiting to begin (#1686): the workspace on Talk with its
   *  brief in the composer, or the staged run on Direct, ready to begin. */
  onOpenHandoff?: (item: WaitingItem) => void;
  /** Open a hand-off from Epiku in a project (#1698): the workspace is made
   *  and lands on Talk with the brief, unsent. Rejects with the reason. */
  onOpenEpikuHandoff?: (handoff: EpikuHandoff, projectId: string) => Promise<void>;
}

/** A run's board band. `paused` always means a human must act in this engine
 *  (gate / halted stage / budget park / director pause) — that IS "needs you". */
type Band = "needs-you" | "in-flight" | "settled";

/** A non-run mission surface waiting on the director: a Talk conversation that
 *  finished streaming, or a terminal that rang its bell. Always "needs you". */
type AttentionItem = {
  kind: "attention";
  workspaceId: string;
  missionTitle: string | null;
  flag: "chat" | "terminal";
  /** For a terminal: what Claude Code is waiting on, when its hooks said. */
  waiting: ClaudeWaitReason | null;
  /** For a chat flag: the command a Talk approval card waits on you to
   *  approve; null for a finished conversation. */
  approval: string | null;
  at: number;
};
/** The board renders a discriminated union so runs and attention surfaces share
 *  one FIFO-sorted needs-you band under the single-beacon law. */
type BoardItem = { kind: "run"; run: Run } | AttentionItem;

const EMPTY_STAGES: RunStage[] = [];

export function MissionControl({ open, onClose, onJumpToRun, onJumpToAttention, onDispatch, onOpenHandoff, onOpenEpikuHandoff }: Props) {
  const runsByWs = useRunsStore((s) => s.runsByWs);
  const handoffWorkspaces = useHandoffStore((s) => s.workspaces);
  const handoffRuns = useHandoffStore((s) => s.runs);
  const handoffEpiku = useHandoffStore((s) => s.epiku);
  const handoffAside = useHandoffStore((s) => s.aside);
  const settledAt = useRunsStore((s) => s.settledAt);
  const statusSince = useRunsStore((s) => s.statusSince);
  const refreshDetail = useRunsStore((s) => s.refreshDetail);
  const awayRunIds = useRunsStore((s) => s.awayRunIds);
  const flagsByWs = useAttentionStore((s) => s.flagsByWs);
  const missionByWorkspaceId = useMissionsStore((s) => s.missionByWorkspaceId);
  // The Settled band only: oldest first (the default, today's order) or the
  // smallest diff first, so the director can clear the quick reviews.
  const [settledOrder, setSettledOrder] = useState<"oldest" | "smallest">("oldest");
  const sizeByKey = useDiffSizeStore((s) => s.byKey);
  const workspacesByProjectId = useWorkspaceStore((s) => s.workspacesByProjectId);

  // The board: paused runs + attention (chats/terminals waiting on you) in
  // "needs you", running runs in flight, and this session's settled
  // (undismissed). Attention items are always needs-you — a human is waiting.
  const board = useMemo(() => {
    const all = Object.values(runsByWs).flat();
    // A run waiting for its Claude plan to reset, with an automatic resume
    // scheduled, needs nobody: it stays in flight (#731).
    const paused = all.filter((r) => r.status === "paused" && !isPlanWaiting(r));
    const running = all.filter((r) => r.status === "running" || isPlanWaiting(r));
    const settled = all.filter((r) => r.id in settledAt);
    const runSince = (r: Run) => {
      if (statusSince[r.id] !== undefined) return statusSince[r.id];
      const t = Date.parse(r.createdAt);
      return Number.isNaN(t) ? 0 : t;
    };
    const attention: AttentionItem[] = Object.entries(flagsByWs).map(([workspaceId, flag]) => ({
      kind: "attention" as const,
      workspaceId,
      missionTitle: missionByWorkspaceId[workspaceId]?.title ?? null,
      flag: flag.kind,
      waiting: flag.kind === "terminal" && flag.reason !== "approval" ? claudeWaitReason(flag.reason) : null,
      approval: isApprovalFlag(flag) ? (flag.detail ?? "") : null,
      at: flag.at,
    }));
    const itemSince = (it: BoardItem) => (it.kind === "run" ? runSince(it.run) : it.at);
    const needsYou: BoardItem[] = [
      ...paused.map((r) => ({ kind: "run" as const, run: r })),
      ...attention,
    ].sort((a, b) => itemSince(a) - itemSince(b));
    return {
      needsYou,
      inFlight: running.sort((a, b) => runSince(a) - runSince(b)),
      settled: settled.sort((a, b) => runSince(a) - runSince(b)),
      paused,
    };
  }, [runsByWs, settledAt, statusSince, flagsByWs, missionByWorkspaceId]);

  // Waiting to begin (#1686): what an outside agent handed over that nobody
  // has begun, oldest first. A staged run the app has seen leave its draft
  // (begun or discarded here) is gone before the backend's next look.
  const waiting = useMemo(
    () =>
      waitingItems(
        { workspaces: handoffWorkspaces, runs: handoffRuns, epiku: handoffEpiku },
        runStatusOf(runsByWs),
        new Set(handoffAside),
      ),
    [handoffWorkspaces, handoffRuns, handoffEpiku, handoffAside, runsByWs],
  );

  // The list is re-read as the room opens (the backend's watch keeps it
  // current while it stays open).
  useEffect(() => {
    if (open) void useHandoffStore.getState().load();
  }, [open]);

  // Runs only, for stage hydration + the fleet ledger (attention items carry no
  // run/cost of their own).
  const boardRuns = useMemo(
    () => [...board.paused, ...board.inFlight, ...board.settled],
    [board],
  );

  // Hydrate stage detail for any board run that hasn't streamed one yet (e.g.
  // background runs restored at launch) so the micro-track can render. Reads
  // detailByRun imperatively — subscribing to the whole map here would churn
  // this component on every stage event even while the room is closed.
  const boardIds = boardRuns.map((r) => r.id).join(",");

  // Diff sizes of runs that left the board are dropped, never kept for good.
  useEffect(() => {
    useDiffSizeStore.getState().prune(boardIds ? boardIds.split(",") : []);
  }, [boardIds]);

  // Settled, in the chosen order. A card is measured only while its workspace
  // is loaded (see CrewCard); one that can't be has nothing to show (`null`),
  // one still measuring is `undefined`, which holds "Smallest first" at the
  // oldest-first order until every visible size is in.
  const settledItems = useMemo(
    () =>
      orderSettled(board.settled, settledOrder, (r) => {
        if (findWorkspaceName(workspacesByProjectId, r.workspaceId) === null) return null;
        const key = diffSizeKey(r.id, r.status, statusSince[r.id]);
        return key in sizeByKey ? sizeByKey[key] : undefined;
      }).map((r) => ({ kind: "run" as const, run: r })),
    [board.settled, settledOrder, sizeByKey, statusSince, workspacesByProjectId],
  );

  // Collision radar (#732): opening the room rescans the projects its crews
  // work in (throttled in the store, cached in the backend).
  const boardWs = boardRuns.map((r) => r.workspaceId).join(",");
  useEffect(() => {
    if (!open || !boardWs) return;
    const wanted = new Set(boardWs.split(","));
    const byProject = useWorkspaceStore.getState().workspacesByProjectId;
    for (const [projectId, list] of Object.entries(byProject)) {
      if (list.some((w) => wanted.has(w.id))) void useCollisionStore.getState().refresh(projectId);
    }
  }, [open, boardWs]);
  useEffect(() => {
    if (!open) return;
    const detailByRun = useRunsStore.getState().detailByRun;
    for (const run of boardRuns) {
      if (!detailByRun[run.id]) void refreshDetail(run.id);
    }
    // boardIds is the identity of boardRuns; detail arrival must not re-trigger.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, boardIds]);

  if (!open) return null;

  // Fleet ledger over the ACTIVE crews — the A3 "combined live cost" semantics:
  // a live burn-rate figure, never inflated by this session's settled runs
  // (each settled card carries its own cost). Savings-first, per the Direct
  // ledger convention.
  const activeRuns = [...board.paused, ...board.inFlight];
  const spent = activeRuns.reduce((sum, r) => sum + r.costUsd, 0);
  const baseline = activeRuns.reduce((sum, r) => sum + r.baselineUsd, 0);
  const saved = Math.max(0, baseline - spent);
  const savedPct = baseline > 0 ? Math.round((saved / baseline) * 100) : 0;

  const counts: Array<{ n: number; label: string; cls: string }> = [
    { n: board.needsYou.length, label: "need you", cls: "text-octo-brass" },
    { n: waiting.length, label: "waiting", cls: "text-octo-sage" },
    { n: board.inFlight.length, label: "in flight", cls: "text-octo-verdigris" },
    { n: board.settled.length, label: "settled", cls: "text-octo-mute" },
  ];

  // Empty covers runs, attention AND hand-offs — an attention-only board is
  // not "quiet", and neither is one where a hand-off waits.
  const isEmpty =
    board.needsYou.length === 0 &&
    waiting.length === 0 &&
    board.inFlight.length === 0 &&
    board.settled.length === 0;

  // "While you were away" — the settled cards seeded at launch that are still
  // on the board. Dismissing a card takes it off this line too.
  const away = awayLine(board.settled, awayRunIds);

  return (
    <OverlayRoom onClose={onClose} ariaLabel="Mission Control">
      {/* Header (Atelier, refined, #1352): the room's recipe, as Settings
          has it: the Octo, the label, then the fleet's counts and ledger, the
          dispatch and Close. The board carries no serif headline. The line is
          a `RoomHeader` (the traffic lights' room, the window's drag region,
          #1402). It wraps as the Logbook's does: the identity and counts
          are one item, the ledger, dispatch and Close another, each a
          `--bar-h` line, so on a narrow window (960px, a priced fleet) the
          second drops to its own bar line instead of drawing over the
          counts. The notes under it stay outside the drag region, so the
          sign-in command (`.octo-selectable`) can be selected. */}
      <div className="shrink-0 border-b border-octo-hairline-soft">
        <RoomHeader className="flex-wrap gap-x-4 pr-4">
          <span data-testid="mission-control-identity" className={`flex min-w-0 items-center gap-2.5 ${HEADER_LINE}`}>
            <OctoMark size={18} />
            <h1 className="octo-label shrink-0">Mission Control</h1>
            {/* Words in sans, the figures in mono (data only), as the away
                line under it reads (#1555). */}
            <span
              data-testid="mission-control-counts"
              className="ml-2 flex min-w-0 items-baseline gap-2 overflow-hidden text-[12.5px]"
            >
              {counts
                .filter((c) => c.n > 0)
                .map((c, i) => (
                  <span key={c.label} className="flex items-baseline gap-2 whitespace-nowrap">
                    {i > 0 && <span className="text-octo-mute">·</span>}
                    <span className={c.cls}>
                      <span className="octo-tabular font-mono text-[11.5px]">{c.n}</span> {c.label}
                    </span>
                  </span>
                ))}
            </span>
          </span>
          <span data-testid="mission-control-ledger" className={`ml-auto flex shrink-0 items-center gap-2 ${HEADER_LINE}`}>
            {activeRuns.length > 0 && (
              <span
                data-testid="mission-control-spend"
                className="mr-1 hidden items-baseline gap-2 text-[12.5px] sm:flex"
                title="Combined live cost across all active runs"
              >
                {baseline > 0 && (
                  <>
                    <span className="text-octo-verdigris">
                      saved <span className="octo-tabular font-mono text-[11.5px]">{formatUsd(saved)}</span>
                    </span>
                    <span className="text-octo-mute">
                      · <span className="octo-tabular font-mono text-[11.5px]">{savedPct}%</span> under all-premium ·
                    </span>
                  </>
                )}
                <span className="text-octo-ivory">
                  spent <span className="octo-tabular font-mono text-[11.5px]">{formatUsd(spent)}</span>
                </span>
              </span>
            )}
            <IconAction icon={Plus} label="Send out a crew" onClick={onDispatch} />
            <RoomClose onClose={onClose} label="Close Mission Control" />
          </span>
        </RoomHeader>
        {/* Under the line, aligned with the Octo. */}
        <div className={`${WINDOW_CONTROLS_ROOM} pr-4`}>
          {away && (
            <p
              data-tour="mission-control-away"
              className="octo-rise-in pb-3 text-[12.5px] text-octo-sage"
              title="Runs that settled while Octopush was closed"
            >
              While you were away · <span className="octo-tabular font-mono text-[11.5px]">{away.count}</span> settled ·{" "}
              <span className="octo-tabular font-mono text-[11.5px]">{away.saved}</span>
            </p>
          )}
          <ClaudeLoginNote tourId={tourId("mission-control-login-expiry")} className="mb-3" />
        </div>
      </div>

      {isEmpty ? (
        <div className="octo-fade-in flex flex-1 flex-col items-center justify-center gap-4 p-8">
          <OctoMark size={40} />
          <p className="font-serif text-[24px] text-octo-ivory">The floor is quiet.</p>
          <Button variant="ink" icon={Plus} onClick={onDispatch}>
            Send out a crew
          </Button>
        </div>
      ) : (
        <div className="flex-1 overflow-y-auto px-6 pb-8">
          <BandSection title="Needs you" items={board.needsYou} band="needs-you" onJumpToRun={onJumpToRun} onJumpToAttention={onJumpToAttention} />
          {waiting.length > 0 && (
            <section data-tour="mission-control-waiting" className="mt-8 first:mt-4">
              <div className="octo-label mb-3 flex h-3 items-center justify-between">Waiting to begin</div>
              <div className="grid grid-cols-[repeat(auto-fill,minmax(380px,1fr))] items-start gap-4">
                {waiting.map((item, i) =>
                  item.kind === "epiku" ? (
                    <EpikuHandoffCard
                      key={item.key}
                      handoff={item.epiku}
                      aside={item.aside}
                      index={i}
                      onOpen={onOpenEpikuHandoff}
                    />
                  ) : (
                    <HandoffCard
                      key={item.key}
                      item={item}
                      index={i}
                      onOpen={onOpenHandoff}
                    />
                  ),
                )}
              </div>
            </section>
          )}
          <BandSection title="In flight" items={board.inFlight.map((r) => ({ kind: "run" as const, run: r }))} band="in-flight" onJumpToRun={onJumpToRun} onJumpToAttention={onJumpToAttention} />
          <BandSection
            title="Settled"
            items={settledItems}
            band="settled"
            onJumpToRun={onJumpToRun}
            onJumpToAttention={onJumpToAttention}
            control={
              <button
                type="button"
                data-tour="mission-control-settled-order"
                onClick={() => setSettledOrder((o) => (o === "oldest" ? "smallest" : "oldest"))}
                aria-label={settledOrder === "oldest" ? "Order settled crews by smallest diff first" : "Order settled crews oldest first"}
                title={settledOrder === "oldest" ? "Oldest first — click for smallest diff first" : "Smallest diff first — click for oldest first"}
                className={`-mr-1 flex h-6 items-center gap-1.5 rounded-control px-1.5 text-[12px] font-medium normal-case tracking-normal text-octo-mute transition-colors duration-[var(--dur-quick)] hover:bg-octo-panel-2 hover:text-octo-ivory ${FOCUS_RING}`}
              >
                <ArrowDownUp size={13} aria-hidden />
                <span key={settledOrder} className="octo-fade-in">
                  {settledOrder === "oldest" ? "Oldest first" : "Smallest first"}
                </span>
              </button>
            }
          />
        </div>
      )}
    </OverlayRoom>
  );
}

function BandSection({
  title,
  items,
  band,
  onJumpToRun,
  onJumpToAttention,
  control,
}: {
  title: string;
  items: BoardItem[];
  band: Band;
  onJumpToRun: (workspaceId: string) => void;
  onJumpToAttention: (workspaceId: string, kind: "chat" | "terminal") => void;
  /** A quiet band-level control at the header's right end (Settled's order). */
  control?: React.ReactNode;
}) {
  if (items.length === 0) return null;
  // Premium breath (32px) above each band, 12px from its eyebrow to its first
  // row: the label sits with the cards it names, and bands read as groups. The
  // eyebrow row is a fixed 12px so a band control can't push its cards down.
  return (
    <section className="mt-8 first:mt-4">
      <div className="octo-label mb-3 flex h-3 items-center justify-between">
        {title}
        {control}
      </div>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(380px,1fr))] items-start gap-4">
        {items.map((item, i) =>
          item.kind === "run" ? (
            <CrewCard key={item.run.id} run={item.run} band={band} index={i} onJumpToRun={onJumpToRun} />
          ) : (
            <AttentionCard
              key={`att:${item.workspaceId}:${item.flag}`}
              item={item}
              index={i}
              onJump={onJumpToAttention}
            />
          ),
        )}
      </div>
    </section>
  );
}

/** A non-run mission waiting on the director (a finished Talk conversation or a
 *  terminal bell). Same card geometry family as CrewCard, minus the run-only
 *  rows. Lives only in the needs-you band, so it carries the brass border and
 *  joins the single-beacon law (index 0 of the band pulses). */
function AttentionCard({
  item,
  index,
  onJump,
}: {
  item: AttentionItem;
  index: number;
  onJump: (workspaceId: string, kind: "chat" | "terminal") => void;
}) {
  const wsName = useWorkspaceName(item.workspaceId);
  const inState = useTimeInState(new Date(item.at).toISOString());
  const title = item.missionTitle || wsName || "mission";
  const Icon = item.flag === "chat" ? MessageSquare : Terminal;
  const { word, brief } = attentionCopy(item);
  const isLongestWaiting = index === 0;
  // Mirror CrewCard's guard: a workspace whose project is closed still shows,
  // but jump-to is disabled — we can't navigate to an unloaded workspace.
  const canJump = wsName !== null;

  const jump = () => onJump(item.workspaceId, item.flag);
  const guard = useSelectionGuard();
  const jumpProps = canJump
    ? {
        role: "button" as const,
        tabIndex: 0,
        onMouseDown: guard.onMouseDown,
        // Letting go of a text selection is no press of the card (#1898).
        onClick: (e: React.MouseEvent) => {
          if (!guard.selected(e)) jump();
        },
        onKeyDown: (e: React.KeyboardEvent) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            jump();
          }
        },
        "aria-label": `Open ${title} — ${word}`,
      }
    : { title: "Open this mission's project to view it" };

  return (
    <div
      {...jumpProps}
      style={{ animationDelay: `${Math.min(index, 8) * 45}ms` }}
      className={`octo-rise-in group relative flex flex-col gap-1.5 rounded-card border border-octo-brass bg-octo-panel px-4 py-3 text-left shadow-[var(--lift-soft)] transition duration-[var(--dur-quick)] ${FOCUS_RING} ${canJump ? "cursor-pointer" : ""} ${isLongestWaiting ? "octo-stage-pulse" : ""}`}
    >
      {/* Row 1 — glyph · word · time waiting. */}
      <span className="flex h-4 items-center gap-1.5 font-mono text-[11px]">
        <Icon size={12} aria-hidden className="text-octo-brass" />
        <span className="truncate font-sans text-[12px] text-octo-mute">{word}</span>
        <span
          className="octo-tabular ml-auto w-[7ch] shrink-0 text-right text-octo-mute"
          title="Time waiting"
        >
          {inState}
        </span>
      </span>

      {/* Row 2 — mission. */}
      <span className="flex h-5 items-baseline gap-2">
        <span className="min-w-0 truncate text-[14px] font-medium text-octo-ivory" title={title}>
          {title}
        </span>
      </span>

      {/* Row 3 — the brief: a command to approve can be longer than a card. */}
      <StatusLine text={brief} className="text-[12px] leading-4 text-octo-sage" />
    </div>
  );
}

/** A hand-off waiting to begin (#1686): a workspace an outside agent created
 *  with a brief, or a run it staged. The card's geometry is the crew card's,
 *  on the soft hairline: it never pulses (Law 2's fleet scope keeps its one
 *  beacon on the longest-waiting needs-you card; the notification already
 *  said a hand-off arrived). One click opens it; nothing is sent, started or
 *  approved from here. */
function HandoffCard({
  item,
  index,
  onOpen,
}: {
  item: Extract<WaitingItem, { kind: "brief" | "run" }>;
  index: number;
  onOpen?: (item: WaitingItem) => void;
}) {
  const brief = item.kind === "brief";
  const viaEpiku = item.kind === "brief" && item.workspace.via?.source === "epiku";
  const inState = useTimeInState(brief ? item.workspace.handoffAt : item.run.handoffAt);
  const Icon = brief ? MessageSquare : Waypoints;
  const word = handoffWord(item);
  const title = brief ? item.workspace.name : item.run.task || "A staged run";
  const where = brief ? item.workspace.projectName : `${item.run.projectName} · ${item.run.workspaceName}`;
  const line = brief
    ? item.workspace.preview
    : `${item.run.pipelineName ?? "A crew"} · staged by an agent, nothing has run yet`;
  const open = () => onOpen?.(item);

  return (
    <div
      role="button"
      tabIndex={0}
      data-tour="mission-control-waiting-card"
      onClick={open}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget || e.repeat) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          open();
        }
      }}
      aria-label={brief ? `Open ${title}: a brief from an agent waits in Talk` : `Open the staged run in Direct: ${title}`}
      title={
        viaEpiku
          ? "Handed off through Epiku. Opening it puts the brief in Talk; nothing is sent until you send it."
          : brief
            ? "Handed over by an agent through Octopush's MCP server. Opening it puts the brief in Talk; nothing is sent until you send it."
            : "Staged by an agent through Octopush's MCP server. Opening it shows the run in Direct; it begins only when you begin it."
      }
      style={{ animationDelay: `${Math.min(index, 8) * 45}ms` }}
      className={`octo-rise-in group relative flex cursor-pointer flex-col gap-1.5 rounded-card border bg-octo-panel px-4 py-3 text-left shadow-[var(--lift-soft)] transition duration-[var(--dur-quick)] ${FOCUS_RING} border-octo-hairline-soft hover:border-octo-border-strong`}
    >
      {/* Row 1 — glyph · word · where · time waiting. */}
      <span className="flex h-4 items-center gap-1.5 font-mono text-[11px]">
        <Icon size={12} aria-hidden className="shrink-0 text-octo-mute" />
        <span className="shrink-0 font-sans text-[12px] text-octo-mute">{word}</span>
        <span aria-hidden className="shrink-0 text-octo-mute">·</span>
        <span className="min-w-0 truncate text-octo-mute" title={where}>
          {where}
        </span>
        <span className="octo-tabular ml-auto w-[7ch] shrink-0 text-right text-octo-mute" title="Time waiting">
          {inState}
        </span>
      </span>

      {/* Row 2 — the mission (a brief) or the run's task. */}
      <span className="flex h-5 items-baseline gap-2">
        <span className="min-w-0 truncate text-[14px] font-medium text-octo-ivory" title={title}>
          {title}
        </span>
      </span>

      {/* Row 3 — the brief's first line, or the crew and that nothing ran. */}
      <span className="block h-4 truncate text-[12px] leading-4 text-octo-sage" title={line}>
        {line}
      </span>
    </div>
  );
}

/** A hand-off card's status word. */
function handoffWord(item: Pick<WaitingItem, "kind">): string {
  if (item.kind === "epiku") return "handed off through Epiku";
  return item.kind === "brief" ? "brief waiting in Talk" : "run staged in Direct";
}

/** A hand-off from Epiku waiting to be opened (#1698): an assistant
 *  elsewhere handed it to the person through the plan the project reads.
 *  Nothing exists in git yet. The crew card's geometry on the soft hairline,
 *  never a beacon. **Open** makes the workspace (its branch from the title,
 *  the story linked) and lands on Talk with the brief, unsent; when two or
 *  more projects read its Epiku project, the card asks which first. **Not
 *  now** keeps it waiting, after the others, for this session. **Dismiss**
 *  (twice, it can't be undone) removes it from this Mac. Nothing is sent,
 *  started or approved, and nothing is written to Epiku. */
function EpikuHandoffCard({
  handoff,
  aside,
  index,
  onOpen,
}: {
  handoff: EpikuHandoff;
  aside: boolean;
  index: number;
  onOpen?: (handoff: EpikuHandoff, projectId: string) => Promise<void>;
}) {
  const inState = useTimeInState(handoff.receivedAt);
  // The choice is read against the projects that receive it now: with one,
  // it is that one; with two or more, the one chosen while it is still
  // among them, else none (the list can change while the card is open).
  // A choice whose project left, or made while only one received it, is
  // dropped for good: the card asks again once two or more receive it.
  const [chosen, setChosen] = useState("");
  const projectId =
    handoff.projects.length === 1
      ? handoff.projects[0].projectId
      : handoff.projects.some((p) => p.projectId === chosen)
        ? chosen
        : "";
  const projectIds = handoff.projects.map((p) => p.projectId).join("\n");
  useEffect(() => {
    const ids = projectIds.split("\n");
    setChosen((c) => (ids.length < 2 || !ids.includes(c) ? "" : c));
  }, [projectIds]);
  const [busy, setBusy] = useState<"open" | "dismiss" | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [arming, setArming] = useState(false);
  const armTimer = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (armTimer.current !== null) window.clearTimeout(armTimer.current);
    },
    [],
  );
  const where = handoff.projects.length === 1 ? handoff.projects[0].projectName : handoff.epikuProject;
  const provenance = handoff.by ? `Handed off through Epiku by ${handoff.by}.` : "Handed off through Epiku.";

  const open = async () => {
    if (!onOpen || !projectId || busy) return;
    setBusy("open");
    setFailure(null);
    try {
      await onOpen(handoff, projectId);
    } catch (e) {
      setFailure(`Couldn't open it: ${errorText(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const dismiss = async () => {
    if (busy) return;
    if (!arming) {
      setArming(true);
      armTimer.current = window.setTimeout(() => setArming(false), 3000);
      return;
    }
    if (armTimer.current !== null) window.clearTimeout(armTimer.current);
    setArming(false);
    setBusy("dismiss");
    setFailure(null);
    try {
      await useHandoffStore.getState().dismissEpiku(handoff);
    } catch (e) {
      setFailure(`Couldn't dismiss it: ${errorText(e)}`);
      setBusy(null);
    }
  };

  const openReason = !onOpen
    ? "Open it from the main window"
    : !projectId
      ? "Choose the project to open it in"
      : null;

  return (
    <div
      data-tour="mission-control-epiku-card"
      data-testid="mission-control-epiku-card"
      role="group"
      aria-label={`${handoff.title}: a hand-off through Epiku waits to be opened`}
      title={`${provenance} Opening it makes a workspace and puts the brief in Talk; nothing is sent until you send it.`}
      style={{ animationDelay: `${Math.min(index, 8) * 45}ms` }}
      className={`octo-rise-in group relative flex flex-col gap-1.5 rounded-card border border-octo-hairline-soft bg-octo-panel px-4 py-3 text-left shadow-[var(--lift-soft)] transition duration-[var(--dur-quick)] hover:border-octo-border-strong ${
        aside ? "opacity-45 hover:opacity-85 focus-within:opacity-85" : ""
      }`}
    >
      {/* Row 1 — glyph · word · where · time waiting. */}
      <span className="flex h-4 items-center gap-1.5 font-mono text-[11px]">
        <Inbox size={12} aria-hidden className="shrink-0 text-octo-mute" />
        <span className="shrink-0 font-sans text-[12px] text-octo-mute">{handoffWord({ kind: "epiku" })}</span>
        <span aria-hidden className="shrink-0 text-octo-mute">·</span>
        <span className="min-w-0 truncate text-octo-mute" title={where}>
          {where}
        </span>
        <span className="octo-tabular ml-auto w-[7ch] shrink-0 text-right text-octo-mute" title="Time waiting">
          {inState}
        </span>
      </span>

      {/* Row 2 — the title, and the story it names. */}
      <span className="flex h-5 min-w-0 items-baseline gap-2">
        <span className="min-w-0 truncate text-[14px] font-medium text-octo-ivory" title={handoff.title}>
          {handoff.title}
        </span>
        {handoff.story && (
          <span className="shrink-0 font-mono text-[11px] text-octo-mute" title={`Linked to ${handoff.story} once opened`}>
            {handoff.story}
          </span>
        )}
      </span>

      {/* Row 3 — the brief's first line. */}
      <span className="block h-4 truncate text-[12px] leading-4 text-octo-sage" title={handoff.preview}>
        {aside ? `Set aside · ${handoff.preview}` : handoff.preview}
      </span>

      {/* Two projects read its Epiku project: which one. */}
      {handoff.projects.length > 1 && (
        <span className="octo-fade-in mt-1 flex min-w-0 items-center gap-2" data-tour="mission-control-epiku-project">
          <span className="octo-label shrink-0">Open in</span>
          <SegmentedControl
            size="sm"
            ariaLabel={`Project to open ${handoff.title} in`}
            value={projectId}
            onChange={setChosen}
            options={handoff.projects.map((p) => ({ value: p.projectId, label: p.projectName, title: p.projectPath }))}
          />
        </span>
      )}

      {/* The actions. Nothing here sends, starts or approves anything. */}
      <span className="mt-1 flex items-center gap-1.5">
        <Button
          variant="ink"
          size="sm"
          tour={tourId("mission-control-epiku-open")}
          disabledReason={openReason}
          aria-busy={busy === "open" || undefined}
          onClick={() => void open()}
        >
          {busy === "open" ? "Opening…" : "Open"}
        </Button>
        <Button
          variant="quiet"
          size="sm"
          disabledReason={aside ? "Set aside: it waits here until you open or dismiss it" : null}
          onClick={() => useHandoffStore.getState().setAside(handoff)}
        >
          Not now
        </Button>
        <Button
          variant="quiet"
          size="sm"
          title={arming ? "Click again: it's removed from this Mac and won't come back" : "Remove it from this Mac"}
          onClick={() => void dismiss()}
        >
          {arming ? "Dismiss for good" : "Dismiss"}
        </Button>
      </span>
      {failure && (
        <StatusLine
          role="status"
          text={failure}
          lines={3}
          copy={() =>
            statusReport(failure, [
              ["Hand-off", handoff.title],
              ["Repo", handoff.projects.find((p) => p.projectId === projectId)?.projectName],
              ["Time", reportTime(Date.now())],
            ])
          }
          box="octo-fade-in"
          className="text-[12px] leading-4 text-octo-rouge"
        />
      )}
    </div>
  );
}

/** An attention card's status word and brief. A terminal whose Claude Code
 *  hooks said what it waits on gets that copy; a bell or idle ping keeps the
 *  generic one. */
export function attentionCopy(
  item: Pick<AttentionItem, "flag" | "waiting"> & { approval?: string | null },
): { word: string; brief: string } {
  if (item.flag === "chat" && item.approval != null) {
    return {
      word: "approval in Talk",
      brief: item.approval ? `Approve or deny: ${item.approval}` : "A command waits for your approval.",
    };
  }
  if (item.flag === "chat") return { word: "waiting in Talk", brief: "A conversation finished — your move." };
  if (item.waiting) return { word: claudeWaitingCopy(item.waiting), brief: claudeWaitingSentence(item.waiting) };
  return { word: "terminal bell", brief: "A terminal is asking for input." };
}

function CrewCard({
  run,
  band,
  index,
  onJumpToRun,
}: {
  run: Run;
  band: Band;
  index: number;
  onJumpToRun: (workspaceId: string) => void;
}) {
  const stages = useRunsStore((s) => s.detailByRun[run.id]?.stages ?? EMPTY_STAGES);
  const statusSinceMs = useRunsStore((s) => s.statusSince[run.id]);
  const wsName = useWorkspaceName(run.workspaceId);
  const groupName = useWorkspaceGroupName(run.workspaceId);
  const missionIntent = useMissionsStore(
    (s) => s.missionByWorkspaceId[run.workspaceId]?.intent ?? null,
  );
  // A run whose workspace isn't loaded (project closed/removed) still shows —
  // and can be aborted — but jump-to is disabled: we can't navigate to an
  // unloaded workspace. (Same guard the old tray popover carried.)
  const canJump = wsName !== null;

  // How much code waits for review — settled and needs-you cards only,
  // measured once per run state (never on every render) and only while the
  // workspace is loaded; nothing shows until (or unless) it is known.
  const sized = canJump && (band === "settled" || band === "needs-you");
  const ensureSize = useDiffSizeStore((s) => s.ensure);
  const size = useDiffSizeStore((s) =>
    sized ? s.byKey[diffSizeKey(run.id, run.status, statusSinceMs)] ?? null : null,
  );
  useEffect(() => {
    if (sized) ensureSize(run.id, run.status, statusSinceMs, run.workspaceId);
  }, [sized, ensureSize, run.id, run.status, statusSinceMs, run.workspaceId]);

  // Time-in-state — session-observed transition time, falling back to the
  // run's start for launch-hydrated rows. Fixed-width tabular slot (S2);
  // rolls to hours so long-lived background runs never overflow it.
  const sinceIso = useMemo(() => {
    const ms = statusSinceMs ?? Date.parse(run.createdAt);
    return Number.isNaN(ms) ? null : new Date(ms).toISOString();
  }, [statusSinceMs, run.createdAt]);
  const inState = useTimeInState(band === "settled" ? null : sinceIso);

  const meta = runStatusMeta(run.status);

  // What the paused run is actually waiting on — enriches glyph/word/ticker.
  const gateStage = stages.find((s) => s.status === "awaiting_checkpoint");
  // A stage parked via `ask_director` is a QUESTION-block, not an approval gate:
  // an answer form is waiting, not an approve/reject. Distinguish it so the
  // director can tell the two apart at a glance on the fleet board.
  const askedStage = gateStage?.blockedQuestions ? gateStage : undefined;
  const failedStage = stages.find((s) => s.status === "failed");
  const stalled = !!failedStage && isTransientHalt(failedStage.error);
  const runningStage = stages.find((s) => s.status === "running");
  const planWaiting = isPlanWaiting(run);

  // A plan wait reuses the plan-limit bar's lucide `Hourglass` (with a
  // tooltip), not a bespoke glyph. A gate shows the brass `⟜` the gate card
  // carries, cut like every other gate mark (mono 12px, leading-none, with a
  // tooltip); a done run shows the lucide `Check`, not a typed tick.
  const glyph: { label: React.ReactNode; cls: string; word: string; title?: string } =
    planWaiting
      ? {
          label: <Hourglass size={10} strokeWidth={1.75} aria-hidden />,
          cls: "inline-flex items-center text-octo-sage",
          word: "waiting",
          title: "Waiting for your Claude plan's window to reset",
        }
      : band === "needs-you" && stalled
      ? { label: "⟳", cls: "text-octo-warning", word: "stalled" }
      : band === "needs-you" && failedStage && isSignInExpired(failedStage.error)
      ? {
          label: "✕",
          cls: "text-octo-rouge",
          word: "sign-in expired",
          title: `Claude sign-in expired — run ${CLAUDE_LOGIN_COMMAND}, then resume`,
        }
      : band === "needs-you" && failedStage && isAccountSwitchRefused(failedStage.error)
      ? {
          label: "✕",
          cls: "text-octo-rouge",
          word: "account changed",
          title: "This session began on another Claude account or API key — continue it on this account, or start the stage fresh",
        }
      : band === "needs-you" && failedStage
        ? { label: "✕", cls: "text-octo-rouge", word: "halted" }
        : band === "needs-you" && askedStage
          ? { label: "?", cls: "text-octo-brass", word: "asked you" }
          : band === "needs-you" && gateStage
            ? {
                label: "⟜",
                cls: "text-[12px] leading-none text-octo-brass",
                word: "at the gate",
                title: "Paused at a checkpoint — waiting for your approval",
              }
            : run.status === "completed"
              ? {
                  label: <Check size={12} strokeWidth={1.75} aria-hidden />,
                  cls: "inline-flex items-center text-octo-mute",
                  word: meta.word,
                  title: "Finished",
                }
              : { label: meta.glyph, cls: meta.className, word: meta.word };

  // Needs-you cards carry the brass border; everything else stays hairline
  // (position in the band is the salience). Law 2 fleet scope: exactly one
  // card pulses at a time — the longest-waiting needs-you card (index 0; the
  // band's runs arrive fifo-sorted, oldest first). Every other needs-you card
  // keeps the brass border, calm, no pulse.
  const isLongestWaiting = band === "needs-you" && index === 0;
  const skin =
    band === "needs-you"
      ? `border-octo-brass ${isLongestWaiting ? "octo-stage-pulse" : ""}`
      : "border-octo-hairline-soft hover:border-octo-border-strong";

  // Law 1 ink grading by band: needs-you full ink, in-flight 75%, settled 45%
  // rising to 85% on hover/focus (progressive disclosure, nothing removed).
  const ink =
    band === "in-flight"
      ? "opacity-75"
      : band === "settled"
        ? "opacity-45 hover:opacity-85 focus-within:opacity-85"
        : "";

  // The whole card jumps to the crew's workspace. A div-with-role (not a
  // <button>) so inner action buttons stay valid HTML and child `title`
  // tooltips (truncated task, per-stage track) keep working. Cards for
  // unloaded workspaces render inert (no role/click) with an explaining title.
  const jump = () => onJumpToRun(run.workspaceId);
  const guard = useSelectionGuard();
  const jumpProps = canJump
    ? {
        role: "button" as const,
        tabIndex: 0,
        onMouseDown: guard.onMouseDown,
        // Letting go of a text selection is no press of the card (#1898).
        onClick: (e: React.MouseEvent) => {
          if (!guard.selected(e)) jump();
        },
        onKeyDown: (e: React.KeyboardEvent) => {
          if (e.target !== e.currentTarget) return; // inner buttons keep their keys
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            jump();
          }
        },
        "aria-label": `Open ${wsName} — ${run.task}`,
        title: undefined,
      }
    : { title: "Open this run's project to view it" };

  return (
    <div
      {...jumpProps}
      style={{ animationDelay: `${Math.min(index, 8) * 45}ms` }}
      className={`octo-rise-in group relative flex flex-col gap-1.5 rounded-card border bg-octo-panel px-4 py-3 text-left shadow-[var(--lift-soft)] transition duration-[var(--dur-quick)] ${FOCUS_RING} ${canJump ? "cursor-pointer" : ""} ${skin} ${ink}`}
    >
      {/* Row 1 — status glyph · word · workspace · time-in-state. The status
          word never truncates; the workspace name gives way first. */}
      <span className="flex h-4 items-center gap-1.5 font-mono text-[11px]">
        <span key={glyph.word} className={`octo-pop-in ${glyph.cls}`} title={glyph.title}>{glyph.label}</span>
        <span className="shrink-0 font-sans text-[12px] text-octo-mute">{glyph.word}</span>
        {wsName && (
          <>
            <span aria-hidden className="shrink-0 text-octo-mute">·</span>
            {/* `group · workspace` for a mission in a group: the group's name
                first, and the first to give way (shrink-[100] against the
                workspace's own). Nothing for a loose mission. */}
            {groupName && (
              <>
                <span
                  data-testid="mission-control-card-group"
                  className="min-w-0 shrink-[100] truncate text-octo-mute"
                  title={`Group: ${groupName}`}
                >
                  {groupName}
                </span>
                <span aria-hidden className="shrink-0 text-octo-mute">·</span>
              </>
            )}
            <span
              data-tour="mission-control-card-workspace"
              className="min-w-0 truncate text-octo-mute"
              title={`Workspace: ${wsName}`}
            >
              {wsName}
            </span>
          </>
        )}
        {band !== "settled" && <CollisionSegment workspaceId={run.workspaceId} />}
        {run.detached && run.status === "running" && (
          <span
            title="Working detached — this crew keeps going even if you quit Octopush"
            className="octo-pop-in flex shrink-0 items-center text-octo-mute"
          >
            <Moon size={11} aria-label="Working detached" />
          </span>
        )}
        <span
          className="octo-tabular ml-auto w-[7ch] shrink-0 text-right text-octo-mute"
          title="Time in this state"
        >
          {inState}
        </span>
      </span>

      {/* Row 2 — the title: intent glyph + the run's task. The task is what
          tells crews apart (many runs share one workspace), so it is the
          card's one ivory line, in sans 14/500 (serif is for headlines,
          #1352); the full task is on the tooltip. */}
      <span className="flex h-5 items-center gap-1.5">
        {missionIntent &&
          (() => {
            const Icon = INTENT_ICON[missionIntent] ?? Hammer;
            return (
              <span title={`${intentLabel(missionIntent)} mission`} className="flex shrink-0 items-center">
                <Icon size={13} aria-hidden className="text-octo-mute" />
              </span>
            );
          })()}
        <span
          data-tour="mission-control-card-task"
          className="min-w-0 truncate text-[14px] font-medium text-octo-ivory"
          title={run.task}
        >
          {run.task}
        </span>
      </span>

      {/* "Starts after" (#960): one line while this mission waits on another. */}
      <PrerequisiteCardLine workspaceId={run.workspaceId} />

      {/* Row 3 — micro-track: the run's shape at a glance. */}
      <MicroTrack stages={stages} />

      {/* Row 4 — the live slot: ticker / gate / halt / savings. */}
      <LiveSlot run={run} band={band} gate={gateStage} failed={failedStage} stalled={stalled} running={runningStage} stages={stages} />

      {/* A question-block (not a gate) can be answered on-card with the crew's
          own recommended defaults; anything else goes to the full form. */}
      {glyph.word === "asked you" && askedStage && (
        <AskPanel run={run} stage={askedStage} onAnswer={canJump ? jump : undefined} />
      )}

      {/* Row 5 — ledger foot + actions. */}
      <CardFoot run={run} band={band} size={size} />
    </div>
  );
}

/** The run's stages compressed to the universal micro-track (spec §4.1) —
 *  one dot per stage, same status colour family everywhere a run is
 *  miniaturised. Fixed-height slot; renders a reserved placeholder until the
 *  stage detail arrives (S1: the slot exists in every state). Replaces the
 *  retired roman-numeral track. */
function MicroTrack({ stages }: { stages: RunStage[] }) {
  if (stages.length === 0) {
    return <span className="block h-4 font-mono text-[11px] leading-4 text-octo-mute">· · ·</span>;
  }
  return (
    <span className="flex h-4 items-center">
      <StageDots
        stages={stages.map((s) => ({ status: s.status, checkpoint: s.checkpoint, error: s.error, title: stageTitle(s) }))}
      />
    </span>
  );
}

/** ONE fixed-height live line; content picked by state, geometry constant (S1).
 *  Running → the crew's live activity ticker, updating in place (S5). Any
 *  other state is a `StatusLine` (#1898): it can be selected, opened whole
 *  where it is cut, and, on a halt, copied. */
function LiveSlot({
  run,
  band,
  gate,
  failed,
  stalled,
  running,
  stages,
}: {
  run: Run;
  band: Band;
  gate?: RunStage;
  failed?: RunStage;
  stalled: boolean;
  running?: RunStage;
  stages: RunStage[];
}) {
  const entries = useRunsStore((s) => (running ? s.liveByStage[running.id] : undefined));

  let text = "";
  let cls = "text-octo-mute";
  let ticker = false;
  const planLine = planWaitLine(run, Date.now());
  if (band === "in-flight" && planLine && isPlanWaiting(run)) {
    // Waiting for the plan's window, not for you: a calm sage line.
    text = planLine;
    cls = "text-octo-sage";
  } else if (band === "in-flight") {
    text = (entries && lastActivity(entries)) || (running ? `${stageTitle(running)} at work` : "");
    cls = "text-octo-sage";
    ticker = true;
  } else if (band === "needs-you") {
    // The live line is state text: sage like the in-flight ticker. The card's
    // border and glyph already carry the brass, so the beacon card stands out.
    if (stalled && failed) {
      // What stalled it follows, under the line once it is opened.
      text = ["stalled — resume when ready", failed.error?.trim()].filter(Boolean).join("\n");
      cls = "text-octo-warning";
    } else if (failed) {
      text = failed.error?.trim() || "stage halted";
      cls = "text-octo-rouge";
    } else if (gate && gate.blockedQuestions) {
      // The escape valve: an answer form is waiting, not an approval.
      text = `${stageTitle(gate)} asked you · waiting on your answer`;
      cls = "text-octo-sage";
    } else if (gate) {
      const loop = gate.loopTargetPosition !== null ? ` · loop ${gate.loopIterations}/${gate.loopMaxIterations}` : "";
      text = `${stageTitle(gate)} holds the gate${loop}`;
      cls = "text-octo-sage";
    } else {
      text = "paused at the boundary";
    }
  } else {
    // Settled — savings-first epitaph for a shipped crew; quiet for aborted.
    if (run.status === "completed") {
      const saved = Math.max(0, run.baselineUsd - run.costUsd);
      const pct = run.baselineUsd > 0 ? Math.round((saved / run.baselineUsd) * 100) : 0;
      text = run.baselineUsd > 0 ? `shipped · ${pct}% under all-premium` : "shipped";
      cls = "text-octo-verdigris";
    } else {
      text = "aborted";
    }
  }

  const planTitle = planLine && isPlanWaiting(run)
    ? "Paused by your Claude plan — it continues the same session once the window resets"
    : undefined;
  const signIn = band === "needs-you" && !stalled && !!failed && isSignInExpired(failed.error);
  // A settled crew whose hand-off claims a check its journal contradicts
  // (#1483): in rouge, and first, so a narrow card never cuts it off.
  const claim = band === "settled" ? runContradiction(stages) : null;
  const className = `text-[12px] leading-4 ${cls}`;
  const tour = planTitle ? tourId("mission-control-plan-wait") : signIn ? tourId("mission-control-sign-in") : undefined;
  if (!text && !claim) return <span className="block h-4" />;
  if (ticker) {
    return (
      <span className={`block h-4 truncate ${className}`} title={text}>
        {text}
      </span>
    );
  }
  return (
    <StatusLine
      // Another stage's halt is another line: it starts folded.
      key={failed?.id ?? run.status}
      lead={
        claim && (
          <>
            <span data-tour="mission-control-card-evidence" className="octo-fade-in text-octo-rouge">
              {claim}
            </span>
            {text && " · "}
          </>
        )
      }
      text={text}
      title={planTitle ?? [claim, text].filter(Boolean).join(" · ")}
      copy={band === "needs-you" && failed ? () => statusReport(failed.error || text, stageFacts(run, failed)) : undefined}
      tour={tour}
      className={className}
    />
  );
}

/** The `?` card's inline answer: a disclosure listing each question with the
 *  crew's recommended answer, then "Accept recommended" (answers every question
 *  with its default, logged in the journal as from Mission Control) and
 *  "Answer…" (opens the full form on the Direct canvas). Never auto-accepts. */
function AskPanel({
  run,
  stage,
  onAnswer,
}: {
  run: Run;
  stage: RunStage;
  /** Jump to the full answer form; undefined when the workspace isn't loaded. */
  onAnswer?: () => void;
}) {
  const answerBlocker = useRunsStore((s) => s.answerBlocker);
  const [open, setOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState(false);
  // State lags a fast double-click; the ref closes the gate synchronously.
  const inFlight = useRef(false);
  const questions = stage.blockedQuestions?.questions ?? [];
  const panelId = `mc-ask-${stage.id}`;
  // A blank default isn't a recommendation: only the full form can answer it.
  const allHaveDefaults = questions.length > 0 && questions.every((q) => q.recommendedDefault.trim() !== "");

  const accept = (e: React.MouseEvent) => {
    e.stopPropagation(); // don't trigger the card's jump
    if (inFlight.current) return;
    inFlight.current = true;
    setSending(true);
    setFailed(false);
    void answerBlocker(run.id, stage.id, questions.map((q) => q.recommendedDefault), "mission_control")
      .catch((err) => {
        console.error(err);
        setFailed(true);
      })
      .finally(() => {
        inFlight.current = false;
        setSending(false);
      });
  };

  const count = questions.length === 1 ? "1 question" : `${questions.length} questions`;

  return (
    <div className="flex flex-col">
      <button
        type="button"
        data-tour="mission-control-ask-toggle"
        onClick={(e) => {
          e.stopPropagation(); // don't trigger the card's jump
          setOpen((v) => !v);
        }}
        aria-expanded={open}
        aria-controls={panelId}
        className={`flex h-5 w-fit items-center gap-1.5 rounded-control text-[12px] text-octo-mute transition-colors duration-[var(--dur-quick)] hover:text-octo-ivory ${FOCUS_RING}`}
      >
        <ChevronRight
          size={13}
          aria-hidden
          className="transition-transform duration-[var(--dur-quick)] ease-[var(--ease-octo)]"
          style={{ transform: open ? "rotate(90deg)" : "none" }}
        />
        {count} · recommended answers
      </button>

      <Reveal open={open}>
        {/* Clicks inside the panel stay on the card (reading ≠ jumping). */}
        <div id={panelId} onClick={(e) => e.stopPropagation()} className="flex cursor-default flex-col gap-2 pt-2">
          {questions.map((q, i) => (
            <div key={i} className="flex flex-col gap-0.5">
              <span className="text-[12.5px] leading-[1.4] text-octo-ivory">{q.question}</span>
              <span className="text-[12px] leading-[1.4] text-octo-sage">
                <span className="text-octo-mute">recommended · </span>
                {q.recommendedDefault || "no default given"}
              </span>
            </div>
          ))}
          <div className="flex items-center gap-2 pt-1">
            {allHaveDefaults && (
              <Button
                variant="ink"
                size="sm"
                tour={tourId("mission-control-ask-accept")}
                onClick={accept}
                disabled={sending}
                title="Answer every question with the crew's recommended default"
              >
                {sending ? "Sending…" : "Accept recommended"}
              </Button>
            )}
            {onAnswer && (
              <Button
                variant="ghost"
                size="sm"
                onClick={(e) => {
                  e.stopPropagation();
                  onAnswer();
                }}
                title="Open the full answer form"
              >
                Answer…
              </Button>
            )}
          </div>
          {failed && (
            <span role="alert" className="octo-fade-in text-[12px] leading-4 text-octo-rouge">
              Couldn't send the answers · open the run to answer
            </span>
          )}
        </div>
      </Reveal>
    </div>
  );
}

/** A card foot's icon action: 24px (the foot is a 20px row), mute, `panel-2`
 *  and ivory under the pointer, the one focus ring. */
const CARD_ICON = `inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-control text-octo-mute transition-colors duration-[var(--dur-quick)] hover:bg-octo-panel-2 hover:text-octo-ivory ${FOCUS_RING}`;

function CardFoot({ run, band, size }: { run: Run; band: Band; size: DiffSize | null }) {
  const abort = useRunsStore((s) => s.abort);
  const resolve = useRunsStore((s) => s.resolve);
  const refreshDetail = useRunsStore((s) => s.refreshDetail);
  const cancelPlanResume = useRunsStore((s) => s.cancelPlanResume);
  const dismissSettled = useRunsStore((s) => s.dismissSettled);
  const planWaiting = isPlanWaiting(run);
  const [arming, setArming] = useState(false);
  const armTimer = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (armTimer.current !== null) window.clearTimeout(armTimer.current);
    },
    [],
  );

  // A completed crew's foot gets the one sanctioned ceremony: a single brass
  // sweep as it settles (only when it JUST settled — not on later re-opens).
  const settledJustNow = band === "settled" && run.status === "completed" && recentlySettled(run.id);

  // Resume names the plan-limited stage, never "the first waiting stage": a
  // run can also hold a gate the director hasn't looked at. The detail is
  // read fresh when the card has none yet; no plan-limited stage left means
  // nothing to resume (the refresh already updated the card).
  const onResumeNow = async () => {
    const stageOf = () => planLimitedStage(useRunsStore.getState().detailByRun[run.id]?.stages ?? []);
    let stage = stageOf();
    if (!stage) {
      await refreshDetail(run.id);
      stage = stageOf();
    }
    if (stage) await resolve(run.id, stage.id, "resume");
  };

  const onAbort = (e: React.MouseEvent) => {
    e.stopPropagation(); // don't trigger the card's jump
    if (!arming) {
      setArming(true);
      armTimer.current = window.setTimeout(() => setArming(false), 3000);
      return;
    }
    if (armTimer.current !== null) window.clearTimeout(armTimer.current);
    setArming(false);
    void abort(run.id).catch(console.error);
  };

  return (
    <span className="relative flex h-5 items-center gap-2 font-mono text-[11px]">
      {settledJustNow && (
        <span aria-hidden className="octo-sweep absolute -top-1 left-0 h-px w-full bg-octo-brass" />
      )}
      {/* Per-card spend is quiet; the fleet total lives in the header's ledger. */}
      <span data-tour="mission-control-card-spent" className="octo-tabular text-octo-mute">
        {formatUsd(run.costUsd)}
      </span>
      {size && (
        <span
          data-tour="mission-control-card-size"
          className="octo-pop-in octo-tabular min-w-0 truncate text-octo-mute"
          title={diffSizeTitle(size)}
        >
          · {diffSizeLabel(size)}
        </span>
      )}
      {run.baselineUsd > run.costUsd && band !== "settled" && (
        <span className="octo-tabular text-octo-verdigris">
          saved {formatUsd(run.baselineUsd - run.costUsd)}
        </span>
      )}
      <span className="relative z-10 ml-auto flex items-center gap-0.5 opacity-0 transition-opacity duration-[var(--dur-quick)] group-hover:opacity-100 group-focus-within:opacity-100">
        {planWaiting && (
          <>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation(); // don't trigger the card's jump
                void onResumeNow().catch(console.error);
              }}
              aria-label="Resume now"
              title="Resume now — continue the same session before the plan's window resets"
              data-tour="mission-control-plan-resume-now"
              className={CARD_ICON}
            >
              <Play size={13} aria-hidden />
            </button>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation(); // don't trigger the card's jump
                void cancelPlanResume(run.id).catch(console.error);
              }}
              aria-label="Don't resume automatically"
              title="Don't resume automatically — keep it parked until you resume it"
              className={CARD_ICON}
            >
              <TimerOff size={13} aria-hidden />
            </button>
          </>
        )}
        {band !== "settled" ? (
          <button
            type="button"
            onClick={onAbort}
            aria-label={arming ? "Confirm abort" : "Abort run"}
            title={arming ? "Click again to abort" : "Abort run"}
            className={`inline-flex h-6 min-w-6 shrink-0 items-center justify-center gap-1 rounded-control px-1 transition-colors duration-[var(--dur-quick)] ${FOCUS_RING} ${
              arming ? "text-octo-rouge" : "text-octo-mute hover:bg-octo-panel-2 hover:text-octo-rouge"
            }`}
          >
            <Square size={13} aria-hidden />
            {arming && <span className="font-sans text-[11.5px]">sure?</span>}
          </button>
        ) : (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation(); // don't trigger the card's jump
              dismissSettled(run.id);
            }}
            aria-label="Dismiss from the board"
            title="Dismiss from the board"
            className={CARD_ICON}
          >
            <X size={13} aria-hidden />
          </button>
        )}
      </span>
    </span>
  );
}

/** The header's "While you were away" figures over the launch-seeded settled
 *  cards still on the board, or null when there are none. Only a settled
 *  status counts — a seeded run re-run this session is no longer "away". A
 *  run with no baseline can't be priced, so it stays out of the saving; when
 *  none can be priced the line reads "unpriced", never "$0.00". */
export function awayLine(settled: Run[], awayRunIds: string[]): { count: number; saved: string } | null {
  const ids = new Set(awayRunIds);
  const away = settled.filter(
    (r) => ids.has(r.id) && (r.status === "completed" || r.status === "aborted"),
  );
  if (away.length === 0) return null;
  const priced = away.filter((r) => r.baselineUsd > 0);
  if (priced.length === 0) return { count: away.length, saved: "unpriced" };
  const saved = priced.reduce((sum, r) => sum + Math.max(0, r.baselineUsd - r.costUsd), 0);
  return { count: away.length, saved: `saved ${formatUsd(saved)}` };
}

/** True while the run settled within the last few seconds — gates the one-shot
 *  completion sweep so re-opening the room later doesn't replay ceremonies. */
function recentlySettled(runId: string): boolean {
  const at = useRunsStore.getState().settledAt[runId];
  return at !== undefined && Date.now() - at < 8000;
}

/** Time-in-state for a crew card — `mm:ss`, rolling to `Hh MMm` past an hour
 *  so long-lived background runs never overflow the fixed 7ch slot (S1/S2). */
function useTimeInState(sinceIso: string | null): string {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!sinceIso) return;
    setNow(Date.now()); // reset so the first paint is correct
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [sinceIso]);

  if (!sinceIso) return "";
  const start = new Date(sinceIso).getTime();
  if (Number.isNaN(start)) return "";
  const secs = Math.max(0, Math.floor((now - start) / 1000));
  if (secs < 3600) {
    const mm = Math.floor(secs / 60).toString().padStart(2, "0");
    const ss = (secs % 60).toString().padStart(2, "0");
    return `${mm}:${ss}`;
  }
  const h = Math.floor(secs / 3600);
  const mm = Math.floor((secs % 3600) / 60).toString().padStart(2, "0");
  return `${h}h ${mm}m`;
}

/** Collision radar (#732): one meta segment — "overlaps auth-flow · 2 files"
 *  — when another live workspace of the project changes the same files. Mute
 *  text behind an amber/rouge glyph; never a needs-you item, never the beacon.
 *  It gives way (truncates) before the status word and the time slot. */
function CollisionSegment({ workspaceId }: { workspaceId: string }) {
  const list = useWorkspaceCollisions(workspaceId);
  const view = useMemo(() => {
    const severity = worstSeverity(list);
    const text = collisionSegment(list);
    const tip = collisionTooltip(list);
    return severity && text && tip ? { severity, text, tip } : null;
  }, [list]);
  if (!view) return null;
  return (
    <>
      <span aria-hidden className="shrink-0 text-octo-mute">·</span>
      <span
        data-tour="mission-control-card-collision"
        title={view.tip}
        className="octo-pop-in flex min-w-0 items-center gap-1 text-octo-mute"
      >
        <GitCompareArrows size={11} aria-hidden className={`shrink-0 ${collisionTone(view.severity)}`} />
        <span className="min-w-0 truncate">{view.text}</span>
      </span>
    </>
  );
}

/** The name of the mission group the workspace sits in, or null. */
function useWorkspaceGroupName(workspaceId: string): string | null {
  const groups = useGroupsStore((s) => s.groups);
  return useWorkspaceStore((s) => missionGroupNameOf(s.workspacesByProjectId, groups, workspaceId));
}

/** The workspace's display name — thin hook over the shared selector. */
function useWorkspaceName(workspaceId: string): string | null {
  return useWorkspaceStore(
    useShallow((s) => findWorkspaceName(s.workspacesByProjectId, workspaceId)),
  );
}
