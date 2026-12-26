import { create } from "zustand";
import { listen } from "@tauri-apps/api/event";
import {
  ipc,
  RUN_EVENTS,
  type LiveEntry,
  type Run,
  type RunStage,
  type RunDetail,
  type CheckpointActionName,
  type CheckpointOptions,
  type RunStagePatch,
  type AnswerSource,
  type HooksOff,
  type StageSubstrate,
} from "../lib/ipc";
import { useUpgradeStore } from "./upgradeStore";
import { isUpgradeRequired } from "../lib/upgradeError";
import { pushToast } from "../components/Toasts";
import { labelForRole } from "../lib/stageMeta";
import { gateKey, nextStages, withGuidance, withoutGuidance, type GateComment } from "../lib/gateComments";
import { useGateCommentsStore } from "./gateCommentsStore";
import { useFirstBuildStore } from "./firstBuildStore";
import { firstBuildOnItsOwn } from "../lib/firstBuild";
import { errorText, firstLineOf } from "../lib/statusReport";

/** One `run://context` reading as the store keeps it (#895): the tokens
 *  and window, with where Claude Code will compact the stage when that is
 *  short of the window's end (#1422; absent otherwise). */
export interface LiveContext {
  contextTokens: number | null;
  contextWindow: number | null;
  compactAt?: number;
  compactCertain?: boolean;
}

export const EMPTY_RUNS: Run[] = [];
const EMPTY_ENTRIES: LiveEntry[] = [];
const beginningWs = new Set<string>();
const startingRuns = new Set<string>();
const MAX_LOG_LINES = 200;

const TERMINAL = new Set(["completed", "aborted", "failed"]);

/** Seed for the launcher when re-running a finished pipeline (R3). */
export interface LauncherPrefill {
  task: string;
  pipelineId: string;
  /** [stage position, agent model] for every stage of the source run. */
  overrides: [number, string][];
  /** [stage position, substrate] from a connection's lineup (#1319): the
   *  launcher runs those stages on that substrate. Absent = the crew's own. */
  substrates?: [number, StageSubstrate][];
  /** When set, only THIS workspace's launcher may consume the prefill — a
   *  prefill parked while another workspace's launcher mounts must never
   *  leak someone else's brief into it. Absent = any launcher (legacy). */
  workspaceId?: string;
  /** When set, the task is added below whatever the launcher's brief already
   *  holds instead of replacing it, so text the user typed is never lost.
   *  Absent = replace (Run it again). */
  append?: boolean;
  /** The budget the launcher's field starts with (a genesis promise's, #1318).
   *  Absent or null = the field as it is. */
  budgetUsd?: number | null;
  /** The brief takes the keyboard, from its top: the person came here from a
   *  dialog or a desk that is gone. */
  focus?: boolean;
}

/** How `beginFirstBuild` came out: started, or refused with the reason
 *  (null when the upgrade sheet said it: Free's Direct runs are used up). */
export type FirstBuildBegin = { started: true; runId: string } | { started: false; reason: string | null };

/** The launcher brief after a prefill lands on `current`: the prefill's task,
 *  or with `append`, `current` + a blank line + the task — unchanged when it
 *  already ends with that task (the same prefill twice adds nothing). */
export function prefilledTask(current: string, prefill: Pick<LauncherPrefill, "task" | "append">): string {
  if (!prefill.append) return prefill.task;
  const kept = current.trimEnd();
  if (!kept) return prefill.task;
  if (kept.endsWith(prefill.task.trimEnd())) return current;
  return `${kept}\n\n${prefill.task}`;
}

const inflightDetail = new Set<string>();
const dirtyDetail = new Set<string>();

interface RunsState {
  runsByWs: Record<string, Run[]>;
  /** True once loadRuns has resolved for a workspace at least once this
   *  session — lets panels distinguish "still loading" from "truly empty". */
  loadedByWs: Record<string, boolean>;
  activeRunIdByWs: Record<string, string | null>;
  detailByRun: Record<string, RunDetail>;
  selectedStageByRun: Record<string, string | null>;
  /** The run the canvas is VIEWING per workspace. Absent = default (active run);
   *  null = the launcher (explicit "new run"); a runId = view that run. */
  selectedRunIdByWs: Record<string, string | null>;
  /** Structured live activity entries per stage id, streamed from both substrates. */
  liveByStage: Record<string, LiveEntry[]>;
  /** The newest `run://context` reading heard per stage id this session
   *  (#895), a cleared one included. It wins over the stage row's (see
   *  `currentContext`): a `get_run` refresh can land after a newer event.
   *  A stage's restart (`clearLog`) forgets it. */
  liveContextByStage: Record<string, LiveContext>;
  /** The newest `run://error` heard per run this session, counted (`n`) so a
   *  watcher can tell a new one from the one it already saw. A decision the
   *  backend applies in the background reports its refusal this way. */
  runErrors: Record<string, { n: number; error: string }>;
  /** One-shot launcher seed set by "Run it again"; consumed (and cleared) by
   *  PipelineSetup on its next mount. */
  launcherPrefill: LauncherPrefill | null;
  /** Runs observed reaching a terminal state THIS SESSION (runId → epoch ms).
   *  They linger on Mission Control's "Settled" band until dismissed — nothing
   *  that finishes while you're away silently vanishes. Session-local. */
  settledAt: Record<string, number>;
  /** When each run's status last changed, as observed by this session (runId →
   *  epoch ms). Drives Mission Control's time-in-state timer; best-effort — a
   *  run hydrated at launch has no entry and falls back to createdAt. */
  statusSince: Record<string, number>;
  /** Runs seeded onto the Settled band at launch because they settled while
   *  the app was closed ("While you were away"). A run leaves the line when its
   *  card is dismissed (it's no longer in `settledAt`). */
  awayRunIds: string[];
  /** The launch-time away fetch: idle → loading → loaded (once per session). */
  awayStatus: "idle" | "loading" | "loaded";

  getRuns: (workspaceId: string) => Run[];
  getActiveRunId: (workspaceId: string) => string | null;
  getDetail: (runId: string) => RunDetail | undefined;
  getSelectedStageId: (runId: string) => string | null;
  getViewedRunId: (workspaceId: string) => string | null;
  hasExecutingRun: (workspaceId: string) => boolean;
  selectRun: (workspaceId: string, runId: string | null) => void;
  getLiveEntries: (stageId: string) => LiveEntry[];
  appendEntry: (stageId: string, entry: LiveEntry) => void;
  clearLog: (stageId: string) => void;
  /** Restore a terminal stage's journal from the persisted log (D1). Only
   *  fills an EMPTY buffer — a live stream is never clobbered. */
  hydrateLog: (stageId: string, entries: LiveEntry[]) => void;

  /** `background: true` = a passive refetch (e.g. window focus): the runs
   *  list refreshes, but the workspace's ACTIVE run — and therefore the
   *  default-viewed canvas — is never reassigned under the user. A newly
   *  staged draft surfaces in the RUNS list; it never steals the view. */
  loadRuns: (workspaceId: string, opts?: { background?: boolean }) => Promise<void>;
  /** Hydrate the `running`/`paused` runs across ALL workspaces (incl. ones not
   *  opened this session) — drives the global "Runs in progress" tray. */
  loadActiveRuns: () => Promise<void>;
  /** Seed the Settled band with runs that settled since the app was last quit.
   *  Runs once per session: a dismissed card never comes back. */
  loadSettledWhileAway: () => Promise<void>;
  refreshDetail: (runId: string) => Promise<void>;
  begin: (
    workspaceId: string,
    pipelineId: string,
    task: string,
    stageOverrides: [number, string][],
    linkedIssueKey?: string,
    budgetUsd?: number | null,
    stageSubstrates?: [number, StageSubstrate][],
    /** What the launcher said won't run in this crew: the run keeps it off
     *  (#1822). */
    hooksOff?: HooksOff,
  ) => Promise<void>;
  /** Create and start a new project's First build (#1318): the posture is
   *  asked of the backend, which refuses it with the reason when it can't
   *  hold; a start refused after it was made drops the run. Started, it is
   *  the workspace's shown run. Never throws. */
  beginFirstBuild: (
    workspaceId: string,
    pipelineId: string,
    task: string,
    stageOverrides: [number, string][],
    stageSubstrates: [number, StageSubstrate][] | undefined,
    budgetUsd: number,
  ) => Promise<FirstBuildBegin>;
  /** Start a STAGED (draft) run — e.g. one authored by octopush-mcp for the
   *  user to launch from DIRECT. Unlike `begin`, there is nothing to create,
   *  and the draft is prior user data: a refused start (over quota / the
   *  concurrency gate) shows the upgrade sheet and LEAVES the draft intact. */
  start: (runId: string) => Promise<void>;
  resolve: (
    runId: string,
    /** The stage decided on (see `ipc.resolveCheckpoint`). A refusal is
     *  toasted, never thrown, and the detail refreshes either way. Resolves
     *  `false` on a refusal. */
    stageId: string,
    action: CheckpointActionName,
    opts?: CheckpointOptions,
  ) => Promise<boolean>;
  /** Approve a gate, with the director's comments if there are any (#957).
   *  The comments go, as guidance for this one pass, into the instructions
   *  of every stage the gate hands off to that hasn't begun; guidance the
   *  gate left there on an earlier pass is replaced, or just taken out when
   *  this approve carries none. Then it approves, and only an approve that
   *  went through clears the comments. If a stage refuses the guidance, or
   *  the approve itself is refused, and the gate is then still waiting on
   *  the same attempt, the guidance is taken back out, the comments stay
   *  and the refusal is toasted; a refusal because the gate was already
   *  decided leaves the guidance in place. */
  approveWithComments: (runId: string, stageId: string, comments: GateComment[]) => Promise<void>;
  /** The gates (`runId:stageId`) whose approve is in flight: a second
   *  `approveWithComments` on one is a no-op, and the decision bar disables
   *  its Approve meanwhile. */
  approvingGates: Record<string, true>;
  /** Reject or send back a gate whose feedback carries the director's
   *  comments (#957): `resolve`, then clear that gate's comments only once
   *  the decision is applied (the gate's stage moved). A decision the run
   *  accepts and then refuses in the background keeps them. */
  resolveGate: (
    runId: string,
    stageId: string,
    action: "reject" | "send_back",
    opts?: CheckpointOptions,
  ) => Promise<void>;
  /** Answer a stage parked via the `ask_director` escape valve. `answers` is
   *  positional (one per question); the stage re-runs with the decisions
   *  injected as feedback. Refreshes the detail so the form gives way to the
   *  re-running stage. `source` names the answering surface for the journal. */
  answerBlocker: (runId: string, stageId: string, answers: string[], source?: AnswerSource) => Promise<void>;
  abort: (runId: string) => Promise<void>;
  /** Turn off a plan-parked run's automatic resume (#731). */
  cancelPlanResume: (runId: string) => Promise<void>;
  /** End a First build's posture ("Take it step by step", #1318): every
   *  stage left waits for the director. A refusal is a toast. */
  endFirstBuild: (runId: string) => Promise<void>;
  /** Raise the run's budget (#1318, B4); a refusal is toasted. Resolves
   *  whether it was raised. */
  raiseBudget: (runId: string, budgetUsd: number) => Promise<boolean>;
  /** Stop the in-flight stage (fire-and-forget — run:// events carry the fallout). */
  stopStage: (runId: string) => Promise<void>;
  /** Ask the run to pause at its next stage boundary (parks the next stage). */
  pauseRun: (runId: string) => Promise<void>;
  /** Hot-edit a pending, not-yet-started stage. Applies `patch` optimistically
   *  for instant gate/model feedback, then the validated IPC write, then
   *  `refreshDetail` reconciles — or reverts, if the backend rejected it. */
  updateStage: (runId: string, stageId: string, patch: RunStagePatch) => Promise<void>;
  /** Re-run a finished (done/failed) stage and everything downstream of it,
   *  in place — no restart, no reload. The optional patch is the director's
   *  "re-run after changes": applied atomically as part of the re-run. */
  rerunFromStage: (runId: string, stageId: string, patch?: RunStagePatch) => Promise<void>;
  /** null clears a manual pin — the canvas falls back to the active stage. */
  selectStage: (runId: string, stageId: string | null) => void;
  setLauncherPrefill: (prefill: LauncherPrefill | null) => void;
  /** Returns the pending prefill and clears it — consumed exactly once. */
  consumeLauncherPrefill: () => LauncherPrefill | null;
  /** Drop one settled run from the Mission Control board (session-local). */
  dismissSettled: (runId: string) => void;
  /** Clear the whole settled band. */
  clearSettled: () => void;

  applyStageUpdate: (runId: string, run: Run) => void;
  applyCost: (runId: string, costUsd: number, baselineUsd: number) => void;
  /** Record a `run://error` for a run (see `runErrors`). */
  noteRunError: (runId: string, error: string) => void;
  /** Keep one stage's newest context reading (`run://context`, #895). */
  applyContext: (
    runId: string,
    stageId: string,
    contextTokens: number | null,
    contextWindow: number | null,
    compact?: { compactAt?: number | null; compactCertain?: boolean | null },
  ) => void;
}

/** A decision the backend refused (the stage was decided elsewhere, or a
 *  sibling is still at work), said calmly. */
export function toastRefusal(e: unknown): void {
  pushToast({ level: "info", title: "Nothing changed", body: errorText(e) });
}

function replaceRunInList(list: Run[], run: Run): Run[] {
  const idx = list.findIndex((r) => r.id === run.id);
  if (idx === -1) return [run, ...list];
  const next = list.slice();
  next[idx] = run;
  return next;
}

/** Mission Control board tracking, applied by EVERY path that writes a run row
 *  into `runsByWs` (stage events, refreshDetail, loadRuns) — a terminal status
 *  can arrive through any of them first, and a transition observed by one must
 *  not be invisible to the others. Returns the `statusSince`/`settledAt` deltas
 *  for an observed status change: stamps time-in-state, and parks an
 *  active→terminal run on the Settled band. First sight of a row (no previous
 *  status) stamps nothing — time-in-state falls back to `createdAt`, and a run
 *  never seen active doesn't belong on the board. A terminal run seen going
 *  live again (a re-run keeps its id) leaves `awayRunIds`: it is no longer a
 *  run that settled while the app was closed, and its next settle is an
 *  ordinary session one. */
type TrackAcc = {
  statusSince?: Record<string, number>;
  settledAt?: Record<string, number>;
  awayRunIds?: string[];
};

function trackTransition(
  s: Pick<RunsState, "runsByWs" | "statusSince" | "settledAt" | "awayRunIds">,
  acc: TrackAcc,
  run: Run,
): void {
  const prev = (s.runsByWs[run.workspaceId] ?? EMPTY_RUNS).find((r) => r.id === run.id)?.status;
  if (prev === undefined || prev === run.status) return;
  acc.statusSince = { ...(acc.statusSince ?? s.statusSince), [run.id]: Date.now() };
  if (TERMINAL.has(prev) && !TERMINAL.has(run.status)) {
    const away = acc.awayRunIds ?? s.awayRunIds;
    if (away.includes(run.id)) acc.awayRunIds = away.filter((id) => id !== run.id);
  }
  const wasActive = prev === "running" || prev === "paused";
  if (wasActive && TERMINAL.has(run.status)) {
    acc.settledAt = { ...(acc.settledAt ?? s.settledAt), [run.id]: Date.now() };
  }
}

/**
 * An accepted decision is not yet an applied one: without detached runs the
 * backend applies it in the background and reports a refusal ("run is already
 * executing", say) as `run://error`, recorded in `runErrors`. Watch the run
 * until the gate's stage moved off this attempt (`applied`) or an error newer
 * than `errorsBefore` arrived while it still waits there (`refused`). With
 * detached runs the decision is applied before `resolve` returns, so this
 * settles at once.
 */
function confirmDecision(
  get: () => RunsState,
  runId: string,
  from: Pick<RunStage, "id" | "finishedAt">,
  errorsBefore: number,
  applied: () => void,
  refused: (error: string) => void,
): void {
  const settled = (): boolean => {
    const s = get();
    const now = s.detailByRun[runId]?.stages.find((x) => x.id === from.id);
    if (!now || now.status !== "awaiting_checkpoint" || now.finishedAt !== from.finishedAt) {
      applied();
      return true;
    }
    const err = s.runErrors[runId];
    if (!err || err.n <= errorsBefore) return false;
    refused(err.error);
    return true;
  };
  if (settled()) return;
  const stop = useRunsStore.subscribe(() => {
    if (!settled()) return;
    stop();
    confirming.delete(stop);
  });
  confirming.add(stop);
}

const confirming = new Set<() => void>();

/** Stop watching every decision that is still unconfirmed (tests). */
export function forgetPendingDecisions(): void {
  confirming.forEach((stop) => stop());
  confirming.clear();
}

/** The body of `approveWithComments`, behind its in-flight guard. */
async function approveGate(get: () => RunsState, runId: string, stageId: string, comments: GateComment[]): Promise<void> {
  const stages = get().detailByRun[runId]?.stages ?? [];
  const from = stages.find((s) => s.id === stageId);
  if (!from) {
    await get().resolve(runId, stageId, "approve");
    return;
  }
  const gate = gateKey(from);
  // The gate is still undecided: parked, on the attempt the comments were
  // written on. Read after a refresh, this tells a refusal that left the gate
  // waiting from one that only says someone else decided it first.
  const stillWaiting = () => {
    const now = get().detailByRun[runId]?.stages.find((s) => s.id === stageId);
    return !!now && now.status === "awaiting_checkpoint" && now.finishedAt === from.finishedAt;
  };
  // Every stage whose instructions were changed, with what they go back to
  // if the gate turns out not to be approved.
  const changed: { stage: (typeof stages)[number]; own: string }[] = [];
  const takeBack = async () => {
    for (const { stage, own } of changed) {
      try {
        await ipc.updateRunStage(runId, stage.id, { instructions: own || null });
      } catch (e) {
        pushToast({
          level: "info",
          title: `Your comments are still on ${labelForRole(stage.role)}`,
          body: `They couldn't be taken out of its instructions: ${errorText(e)}`,
        });
      }
    }
  };
  for (const next of nextStages(stages, from)) {
    const own = withoutGuidance(next.instructions, from);
    const stale = own !== (next.instructions ?? "");
    if (comments.length === 0 && !stale) continue;
    const instructions = comments.length > 0 ? withGuidance(next.instructions, comments, from, labelForRole(from.role)) : own;
    try {
      await ipc.updateRunStage(runId, next.id, { instructions: instructions || null });
      if (comments.length > 0) changed.push({ stage: next, own });
    } catch (e) {
      await get().refreshDetail(runId);
      if (!stillWaiting()) {
        // The stage refused the edit because the gate was decided meanwhile
        // (it has begun): nothing here is "not approved yet", and guidance
        // already written belongs to the approve that went through.
        pushToast({ level: "info", title: "Nothing changed", body: "This gate was already decided." });
        return;
      }
      pushToast({
        level: "info",
        title: "Not approved yet",
        body: `Your comments couldn't reach ${labelForRole(next.role)}: ${errorText(e)}`,
      });
      await takeBack();
      await get().refreshDetail(runId);
      return;
    }
  }
  const errorsBefore = get().runErrors[runId]?.n ?? 0;
  if (await get().resolve(runId, stageId, "approve")) {
    // The comments are cleared once the approve is applied. If the run
    // refuses it after accepting it, the gate still waits: the guidance
    // comes back out and the comments stay, as for an outright refusal.
    confirmDecision(
      get, runId, from, errorsBefore,
      () => useGateCommentsStore.getState().clear(gate),
      () => {
        if (changed.length > 0) void takeBack().then(() => get().refreshDetail(runId)).catch(() => {});
      },
    );
    return;
  }
  // Refused. Only when the gate really still waits is the guidance taken
  // back (its comments stay, to go with the next decision). A refusal that
  // says the gate was already decided leaves the guidance where it is: the
  // next stage is about to run with it.
  if (changed.length > 0 && stillWaiting()) {
    await takeBack();
    await get().refreshDetail(runId);
  }
}

export const useRunsStore = create<RunsState>((set, get) => ({
  runsByWs: {},
  loadedByWs: {},
  activeRunIdByWs: {},
  detailByRun: {},
  approvingGates: {},
  runErrors: {},
  selectedStageByRun: {},
  selectedRunIdByWs: {},
  liveByStage: {},
  liveContextByStage: {},
  launcherPrefill: null,
  settledAt: {},
  statusSince: {},
  awayRunIds: [],
  awayStatus: "idle",

  getRuns: (workspaceId) => get().runsByWs[workspaceId] ?? EMPTY_RUNS,
  getActiveRunId: (workspaceId) => get().activeRunIdByWs[workspaceId] ?? null,
  getDetail: (runId) => get().detailByRun[runId],
  getSelectedStageId: (runId) => get().selectedStageByRun[runId] ?? null,
  getViewedRunId: (workspaceId) => {
    const sel = get().selectedRunIdByWs;
    return workspaceId in sel ? sel[workspaceId] : get().getActiveRunId(workspaceId);
  },
  hasExecutingRun: (workspaceId) =>
    get().getRuns(workspaceId).some((r) => r.status === "running" || r.status === "paused"),
  selectRun: (workspaceId, runId) =>
    set((s) => ({ selectedRunIdByWs: { ...s.selectedRunIdByWs, [workspaceId]: runId } })),
  getLiveEntries: (stageId) => get().liveByStage[stageId] ?? EMPTY_ENTRIES,

  appendEntry: (stageId, entry) =>
    set((s) => {
      const prev = s.liveByStage[stageId] ?? EMPTY_ENTRIES;
      const next =
        prev.length >= MAX_LOG_LINES
          ? [...prev.slice(prev.length - MAX_LOG_LINES + 1), entry]
          : [...prev, entry];
      return { liveByStage: { ...s.liveByStage, [stageId]: next } };
    }),

  hydrateLog: (stageId, entries) =>
    set((s) => {
      if ((s.liveByStage[stageId] ?? EMPTY_ENTRIES).length > 0) return {};
      return {
        liveByStage: {
          ...s.liveByStage,
          [stageId]: entries.slice(Math.max(0, entries.length - MAX_LOG_LINES)),
        },
      };
    }),

  clearLog: (stageId) =>
    set((s) => {
      if (!s.liveByStage[stageId]) return {};
      const next = { ...s.liveByStage };
      delete next[stageId];
      return { liveByStage: next };
    }),

  loadRuns: async (workspaceId, opts) => {
    const runs = await ipc.listRuns(workspaceId);
    let nextActive: string | null = null;
    set((s) => {
      const acc: TrackAcc = {};
      for (const run of runs) trackTransition(s, acc, run);
      if (opts?.background) {
        // Sticky active: keep the user's canvas exactly where it is. Only
        // recompute when the current active run vanished or turned terminal —
        // and even then adopt only an EXECUTING run (an externally staged
        // draft must not clobber the launcher, incl. a half-typed brief).
        const cur = s.activeRunIdByWs[workspaceId] ?? null;
        const curValid = cur !== null && runs.some((r) => r.id === cur && !TERMINAL.has(r.status));
        nextActive = curValid
          ? cur
          : runs.find((r) => r.status === "running" || r.status === "paused")?.id ?? null;
      } else {
        // First load / workspace switch: present the freshest non-terminal
        // run (incl. a staged draft — the DraftBar makes it launchable).
        nextActive = runs.find((r) => !TERMINAL.has(r.status))?.id ?? null;
      }
      return {
        runsByWs: { ...s.runsByWs, [workspaceId]: runs },
        loadedByWs: { ...s.loadedByWs, [workspaceId]: true },
        activeRunIdByWs: { ...s.activeRunIdByWs, [workspaceId]: nextActive },
        ...acc,
      };
    });
    if (nextActive) await get().refreshDetail(nextActive);
  },

  loadActiveRuns: async () => {
    let active: Run[];
    try {
      active = await ipc.listActiveRuns();
    } catch (e) {
      console.error("Failed to load active runs:", e);
      return;
    }
    set((s) => {
      const runsByWs = { ...s.runsByWs };
      const activeRunIdByWs = { ...s.activeRunIdByWs };
      const acc: TrackAcc = {};
      for (const run of active) {
        trackTransition(s, acc, run);
        runsByWs[run.workspaceId] = replaceRunInList(runsByWs[run.workspaceId] ?? [], run);
        activeRunIdByWs[run.workspaceId] = run.id;
      }
      return { runsByWs, activeRunIdByWs, ...acc };
    });
  },

  loadSettledWhileAway: async () => {
    if (get().awayStatus !== "idle") return;
    set({ awayStatus: "loading" });
    let settled: Run[];
    try {
      settled = await ipc.listRunsSettledSince();
    } catch (e) {
      console.error("Failed to load runs settled while away:", e);
      set({ awayStatus: "loaded" });
      return;
    }
    set((s) => {
      const runsByWs = { ...s.runsByWs };
      const settledAt = { ...s.settledAt };
      const statusSince = { ...s.statusSince };
      const awayRunIds: string[] = [];
      for (const run of settled) {
        if (!TERMINAL.has(run.status)) continue;
        // Keep a fresher row this session already holds (e.g. a re-run).
        const held = (runsByWs[run.workspaceId] ?? EMPTY_RUNS).find((r) => r.id === run.id);
        if (held && !TERMINAL.has(held.status)) continue;
        // Already settled in front of this session — not an away run.
        if (run.id in s.settledAt) continue;
        if (!held) runsByWs[run.workspaceId] = replaceRunInList(runsByWs[run.workspaceId] ?? [], run);
        // Stamp with the real finish time — hours ago, so the just-settled
        // ceremony never replays for these, and the band sorts by finish.
        const at = Date.parse(run.finishedAt ?? "");
        settledAt[run.id] = Number.isNaN(at) ? 0 : at;
        if (!Number.isNaN(at)) statusSince[run.id] = s.statusSince[run.id] ?? at;
        awayRunIds.push(run.id);
      }
      return { runsByWs, settledAt, statusSince, awayRunIds, awayStatus: "loaded" };
    });
  },

  refreshDetail: async (runId) => {
    if (inflightDetail.has(runId)) {
      dirtyDetail.add(runId);
      return;
    }
    inflightDetail.add(runId);
    try {
      const detail = await ipc.getRun(runId);
      // Whether it is a First build that still runs on its own (#1318), for
      // the Shield's dialog.
      if (detail.run) {
        useFirstBuildStore
          .getState()
          .note(runId, detail.run.workspaceId, firstBuildOnItsOwn(detail) && !TERMINAL.has(detail.run.status));
      }
      set((s) => {
        const next: any = { detailByRun: { ...s.detailByRun, [runId]: detail } };
        if (detail.run) {
          const acc: TrackAcc = {};
          trackTransition(s, acc, detail.run);
          Object.assign(next, acc);
          const wsId = detail.run.workspaceId;
          const wsList = s.runsByWs[wsId] ?? EMPTY_RUNS;
          next.runsByWs = { ...s.runsByWs, [wsId]: replaceRunInList(wsList, detail.run) };
        }
        return next;
      });
    } finally {
      inflightDetail.delete(runId);
      if (dirtyDetail.has(runId)) {
        dirtyDetail.delete(runId);
        void get().refreshDetail(runId);
      }
    }
  },

  begin: async (workspaceId, pipelineId, task, stageOverrides, linkedIssueKey, budgetUsd, stageSubstrates, hooksOff) => {
    if (beginningWs.has(workspaceId)) return; // guard against double-click double-start
    beginningWs.add(workspaceId);
    try {
      const runId = await ipc.createRun(workspaceId, pipelineId, task, undefined, linkedIssueKey, stageOverrides, stageSubstrates);
      try {
        if (hooksOff) await ipc.startRun(runId, budgetUsd ?? null, hooksOff);
        else await ipc.startRun(runId, budgetUsd ?? null);
      } catch (e) {
        // start was refused — drop the orphaned draft.
        await ipc.abortRun(runId).catch(() => {});
        // Over the Free monthly Direct-run cap → show the upgrade sheet, not an error.
        const upgrade = isUpgradeRequired(e);
        if (upgrade) {
          useUpgradeStore.getState().show(upgrade);
          return;
        }
        throw e;
      }
      set((s) => ({ activeRunIdByWs: { ...s.activeRunIdByWs, [workspaceId]: runId } }));
      // Any started crew retires the first-run invite immediately.
      const { useFirstRunStore } = await import("./firstRunStore");
      useFirstRunStore.getState().noteRunStarted();
      await get().loadRuns(workspaceId);
      get().selectRun(workspaceId, runId);
    } finally {
      beginningWs.delete(workspaceId);
    }
  },

  beginFirstBuild: async (workspaceId, pipelineId, task, stageOverrides, stageSubstrates, budgetUsd) => {
    if (beginningWs.has(workspaceId)) return { started: false, reason: "A run is already being started here." };
    beginningWs.add(workspaceId);
    try {
      let runId: string;
      try {
        runId = await ipc.createRun(workspaceId, pipelineId, task, undefined, undefined, stageOverrides, stageSubstrates, "first_build");
      } catch (e) {
        return { started: false, reason: errorText(e) };
      }
      try {
        await ipc.startRun(runId, budgetUsd);
      } catch (e) {
        await ipc.abortRun(runId).catch(() => {});
        const upgrade = isUpgradeRequired(e);
        if (upgrade) {
          useUpgradeStore.getState().show(upgrade);
          return { started: false, reason: null };
        }
        return { started: false, reason: errorText(e) };
      }
      set((s) => ({ activeRunIdByWs: { ...s.activeRunIdByWs, [workspaceId]: runId } }));
      const { useFirstRunStore } = await import("./firstRunStore");
      useFirstRunStore.getState().noteRunStarted();
      await get().loadRuns(workspaceId).catch(() => {});
      get().selectRun(workspaceId, runId);
      return { started: true, runId };
    } finally {
      beginningWs.delete(workspaceId);
    }
  },

  start: async (runId) => {
    if (startingRuns.has(runId)) return; // guard against double-click double-start
    startingRuns.add(runId);
    try {
      try {
        await ipc.startRun(runId, null);
      } catch (e) {
        // Over the Free cap / concurrency gate → upgrade sheet; the draft
        // survives (it's staged user data, not our own orphaned scaffolding).
        const upgrade = isUpgradeRequired(e);
        if (upgrade) {
          useUpgradeStore.getState().show(upgrade);
          return;
        }
        // Any other refusal must be VISIBLE — the caller fire-and-forgets, and
        // a silently dead "Begin this run" button is indistinguishable from a bug.
        pushToast({
          level: "error",
          title: "Couldn't start the run",
          body: errorText(e),
        });
        return;
      }
      // Any started crew retires the first-run invite immediately.
      const { useFirstRunStore } = await import("./firstRunStore");
      useFirstRunStore.getState().noteRunStarted();
      // Refresh INSIDE the guard: releasing early lets a fast second click
      // re-enter while the just-started run still reads as draft (at the Free
      // cap that second attempt pops a spurious upgrade sheet).
      await get().refreshDetail(runId).catch(() => {});
    } finally {
      startingRuns.delete(runId);
    }
  },

  resolve: async (runId, stageId, action, opts) => {
    let ok = true;
    try {
      await ipc.resolveCheckpoint(runId, stageId, action, opts);
    } catch (e) {
      ok = false;
      // The callers fire-and-forget: the refresh below brings the canvas up
      // to what is actually waiting.
      toastRefusal(e);
    }
    await get().refreshDetail(runId);
    return ok;
  },

  approveWithComments: async (runId, stageId, comments) => {
    // One approve of a gate at a time: a second click while the first is in
    // flight would write the guidance again, be refused as already decided,
    // and then take the guidance of the approve that went through back out.
    const key = `${runId}:${stageId}`;
    if (get().approvingGates[key]) return;
    set((s) => ({ approvingGates: { ...s.approvingGates, [key]: true } }));
    try {
      await approveGate(get, runId, stageId, comments);
    } finally {
      set((s) => {
        const next = { ...s.approvingGates };
        delete next[key];
        return { approvingGates: next };
      });
    }
  },

  resolveGate: async (runId, stageId, action, opts) => {
    // Read the gate before deciding: the refresh may show its next attempt.
    const from = get().detailByRun[runId]?.stages.find((s) => s.id === stageId);
    const errorsBefore = get().runErrors[runId]?.n ?? 0;
    if (!(await get().resolve(runId, stageId, action, opts)) || !from) return;
    // Clear the comments once the decision is applied, not just accepted: a
    // refusal that arrives afterwards (`run://error`) leaves the gate waiting
    // with its comments, and says so.
    confirmDecision(
      get, runId, from, errorsBefore,
      () => useGateCommentsStore.getState().clear(gateKey(from)),
      (error) =>
        pushToast({
          level: "info",
          title: "Nothing changed",
          body: `${firstLineOf(error).replace(/[.\s]+$/, "")}. Your comments are still on the gate.`,
          detail: error,
        }),
    );
  },

  answerBlocker: async (runId, stageId, answers, source) => {
    await ipc.answerBlocker(runId, stageId, answers, source);
    await get().refreshDetail(runId);
  },

  abort: async (runId) => {
    await ipc.abortRun(runId);
    await get().refreshDetail(runId);
  },

  cancelPlanResume: async (runId) => {
    await ipc.cancelPlanResume(runId);
    await get().refreshDetail(runId);
  },

  raiseBudget: async (runId, budgetUsd) => {
    try {
      await ipc.raiseRunBudget(runId, budgetUsd);
    } catch (e) {
      pushToast({ level: "info", title: "The budget stays as it was", body: errorText(e) });
      return false;
    } finally {
      await get().refreshDetail(runId).catch(() => {});
    }
    return true;
  },

  endFirstBuild: async (runId) => {
    try {
      await ipc.endFirstBuild(runId);
    } catch (e) {
      pushToast({ level: "error", title: "Couldn't take it step by step", body: errorText(e) });
    }
    await get().refreshDetail(runId);
  },

  stopStage: async (runId) => {
    await ipc.stopStage(runId);
  },

  pauseRun: async (runId) => {
    await ipc.requestRunPause(runId);
  },

  updateStage: async (runId, stageId, patch) => {
    set((s) => {
      const detail = s.detailByRun[runId];
      if (!detail) return {};
      const stages = detail.stages.map((st) => {
        if (st.id !== stageId) return st;
        return {
          ...st,
          ...(patch.checkpoint !== undefined ? { checkpoint: patch.checkpoint } : {}),
          ...(patch.instructions !== undefined ? { instructions: patch.instructions } : {}),
          ...(patch.agentModel !== undefined ? { agentModel: patch.agentModel } : {}),
          ...(patch.maxIterations !== undefined ? { maxIterations: patch.maxIterations } : {}),
          ...(patch.loopMode !== undefined ? { loopMode: patch.loopMode } : {}),
        };
      });
      return { detailByRun: { ...s.detailByRun, [runId]: { ...detail, stages } } };
    });
    try {
      await ipc.updateRunStage(runId, stageId, patch);
    } finally {
      // Reconciles the optimistic patch with truth — and snaps it back if the
      // backend rejected the edit (e.g. the stage started in the meantime).
      await get().refreshDetail(runId);
    }
  },

  rerunFromStage: async (runId, stageId, patch) => {
    try {
      await ipc.rerunFromStage(runId, stageId, patch);
    } finally {
      // Re-syncs with backend truth whether the call succeeded or was
      // rejected by a guard (e.g. a race with a concurrent resolve/rerun) —
      // same reconciliation shape as updateStage.
      await get().refreshDetail(runId);
    }
  },

  selectStage: (runId, stageId) =>
    set((s) => ({ selectedStageByRun: { ...s.selectedStageByRun, [runId]: stageId } })),

  setLauncherPrefill: (prefill) => set({ launcherPrefill: prefill }),

  consumeLauncherPrefill: () => {
    const prefill = get().launcherPrefill;
    if (prefill) set({ launcherPrefill: null });
    return prefill;
  },

  dismissSettled: (runId) =>
    set((s) => {
      if (!(runId in s.settledAt)) return {};
      const next = { ...s.settledAt };
      delete next[runId];
      return { settledAt: next, awayRunIds: s.awayRunIds.filter((id) => id !== runId) };
    }),

  clearSettled: () => set({ settledAt: {}, awayRunIds: [] }),

  applyStageUpdate: (runId, run) => {
    set((s) => {
      const prevDetail = s.detailByRun[runId];
      const detail: RunDetail = prevDetail
        ? { ...prevDetail, run }
        : { run, stages: [] };
      const wsList = s.runsByWs[run.workspaceId] ?? EMPTY_RUNS;
      const next: Partial<RunsState> = {
        detailByRun: { ...s.detailByRun, [runId]: detail },
        runsByWs: { ...s.runsByWs, [run.workspaceId]: replaceRunInList(wsList, run) },
      };
      const acc: TrackAcc = {};
      trackTransition(s, acc, run);
      Object.assign(next, acc);
      return next;
    });
    void get().refreshDetail(runId);
  },

  applyCost: (runId, costUsd, baselineUsd) => {
    set((s) => {
      const prev = s.detailByRun[runId];
      if (prev?.run) {
        const run = { ...prev.run, costUsd, baselineUsd };
        const wsList = s.runsByWs[run.workspaceId] ?? EMPTY_RUNS;
        return {
          detailByRun: { ...s.detailByRun, [runId]: { ...prev, run } },
          runsByWs: { ...s.runsByWs, [run.workspaceId]: replaceRunInList(wsList, run) },
        };
      }
      // No detail loaded for this run (e.g. the panel listed runs but never
      // opened it) — still apply the cost event to the run row itself so the
      // ledger and row costs don't silently drop events. The payload carries
      // no workspaceId, so find the row in whichever list holds it.
      for (const [wsId, list] of Object.entries(s.runsByWs)) {
        const idx = list.findIndex((r) => r.id === runId);
        if (idx === -1) continue;
        const next = list.slice();
        next[idx] = { ...next[idx], costUsd, baselineUsd };
        return { runsByWs: { ...s.runsByWs, [wsId]: next } };
      }
      return {};
    });
  },

  noteRunError: (runId, error) =>
    set((s) => ({ runErrors: { ...s.runErrors, [runId]: { n: (s.runErrors[runId]?.n ?? 0) + 1, error } } })),

  applyContext: (_runId, stageId, contextTokens, contextWindow, compact) => {
    set((s) => {
      const next: LiveContext = { contextTokens, contextWindow };
      if (compact?.compactAt != null) {
        next.compactAt = compact.compactAt;
        next.compactCertain = !!compact.compactCertain;
      }
      const cur = s.liveContextByStage[stageId];
      if (
        cur &&
        cur.contextTokens === next.contextTokens &&
        cur.contextWindow === next.contextWindow &&
        cur.compactAt === next.compactAt &&
        cur.compactCertain === next.compactCertain
      )
        return {};
      return { liveContextByStage: { ...s.liveContextByStage, [stageId]: next } };
    });
  },
}));

void listen<{ runId: string; run: Run }>(RUN_EVENTS.stageUpdate, (ev) => {
  useRunsStore.getState().applyStageUpdate(ev.payload.runId, ev.payload.run);
});
void listen<{
  runId: string;
  stageId: string;
  contextTokens: number | null;
  contextWindow: number | null;
  compactAt?: number | null;
  compactCertain?: boolean | null;
}>(RUN_EVENTS.context, (ev) =>
  useRunsStore
    .getState()
    .applyContext(ev.payload.runId, ev.payload.stageId, ev.payload.contextTokens, ev.payload.contextWindow, {
      compactAt: ev.payload.compactAt,
      compactCertain: ev.payload.compactCertain,
    }),
);
void listen<{ runId: string; costUsd: number; baselineUsd: number }>(
  RUN_EVENTS.cost,
  (ev) =>
    useRunsStore
      .getState()
      .applyCost(ev.payload.runId, ev.payload.costUsd, ev.payload.baselineUsd),
);
void listen<{ runId: string }>(RUN_EVENTS.checkpoint, (ev) => {
  void useRunsStore.getState().refreshDetail(ev.payload.runId);
});
void listen<{ runId: string; error: string }>(RUN_EVENTS.error, (ev) => {
  // Refresh first, then record the error: whoever watches `runErrors` (the
  // Review tray, after a send-back) reads stages that are already current.
  const { runId, error } = ev.payload;
  void useRunsStore
    .getState()
    .refreshDetail(runId)
    .catch(() => {})
    .finally(() => useRunsStore.getState().noteRunError(runId, error));
});
void listen<{ runId: string; stageId: string; entry?: LiveEntry; reset?: boolean }>(
  RUN_EVENTS.log,
  (ev) => {
    const store = useRunsStore.getState();
    if (ev.payload.reset) store.clearLog(ev.payload.stageId);
    else if (ev.payload.entry) store.appendEntry(ev.payload.stageId, ev.payload.entry);
  },
);
