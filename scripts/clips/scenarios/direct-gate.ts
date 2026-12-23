// `direct-gate` — `default`, plus a crew parked at a gate in the active
// workspace: Plan is done and Implement waits at its checkpoint with its
// hand-off and diff. Implement's evidence (#1483) holds one passing check
// (`npm test`, 41s) and one claim its journal doesn't back (its hand-off says
// lint is clean, and it never ran lint), so the focus pane and the decision
// bar both show the evidence line, `ran tests ✓ 41s · lint — claimed, not run`.
import type { Scenario } from "./types";
import type { Run, RunDetail, RunStage, StageEvidence } from "../../../src/lib/ipc";
import { defaultScenario, DEFAULT_FIXTURES } from "./default";

const { RUN, RUN_STAGES } = DEFAULT_FIXTURES;

// Started a few minutes before the page loads, so the gate reads as one
// that is waiting now rather than a fixture from last week.
const STARTED = new Date(Date.now() - 4 * 60_000).toISOString();
const PLAN_DONE = new Date(Date.now() - 3 * 60_000).toISOString();
const PARKED = new Date(Date.now() - 30_000).toISOString();

export const GATE_RUN: Run = {
  ...RUN,
  id: "run-gate",
  task: "Say under the sync toggle what turning it off does",
  status: "paused",
  costUsd: 0.31,
  baselineUsd: 1.42,
  createdAt: STARTED,
  finishedAt: null,
};

const GATE = 1;

const GATE_DIFF = [
  "diff --git a/src/components/settings/AccountPane.tsx b/src/components/settings/AccountPane.tsx",
  "index 2b3c4d5..6e7f8a9 100644",
  "--- a/src/components/settings/AccountPane.tsx",
  "+++ b/src/components/settings/AccountPane.tsx",
  "@@ -88,2 +88,5 @@ function SyncRow({ prefs }: { prefs: SyncPrefs }) {",
  '       <Switch checked={prefs.historySync} onChange={setHistorySync} label="Sync run history" />',
  "+      <p className=\"text-[12px] text-octo-mute\">",
  "+        Turning it off stops future uploads. Runs already synced stay until you delete them.",
  "+      </p>",
  "     </div>",
  "",
].join("\n");

const ARTIFACTS: Array<string | null> = [
  JSON.stringify({ kind: "plan", text: "1. Add a note under the Sync run history toggle.\n2. Say that turning it off stops future uploads." }),
  JSON.stringify({
    kind: "diff",
    text: "Added the note under the Sync run history toggle. Tests pass and lint is clean.",
    refsWorktree: true,
  }),
  null,
  null,
];

/** What Implement ran: its tests, after its last edit. Its hand-off also says
 *  lint is clean, and no lint ran, so that claim reads in rouge. */
export const GATE_EVIDENCE: StageEvidence = {
  checks: [{ class: "test", command: "npm test", result: "passed", ms: 41_000, beforeEdit: false }],
  unbacked: [{ class: "lint", state: "not_run" }],
};

export const GATE_STAGES: RunStage[] = RUN_STAGES.map((s, i) => ({
  ...s,
  id: `rs-gate-${i}`,
  runId: GATE_RUN.id,
  status: i < GATE ? "done" : i === GATE ? "awaiting_checkpoint" : "pending",
  inputTokens: i <= GATE ? s.inputTokens : 0,
  outputTokens: i <= GATE ? s.outputTokens : 0,
  costUsd: i <= GATE ? s.costUsd : 0,
  artifact: ARTIFACTS[i],
  evidence: i === GATE ? GATE_EVIDENCE : null,
  diffSnapshot: i === GATE ? GATE_DIFF : null,
  startedAt: i < GATE ? STARTED : i === GATE ? PLAN_DONE : null,
  finishedAt: i < GATE ? PLAN_DONE : i === GATE ? PARKED : null,
}));

const GATE_DETAIL: RunDetail = { run: GATE_RUN, stages: GATE_STAGES };

export const directGate: Scenario = {
  ...defaultScenario,
  name: "direct-gate",
  description:
    "`default` with a crew parked at Implement's gate in the active workspace: its evidence line reads `tests ✓ 41s · lint — claimed, not run`.",
  commands: {
    ...defaultScenario.commands,
    list_runs: (a) => (a.workspaceId === RUN.workspaceId ? [GATE_RUN, RUN] : []),
    get_run: (a) =>
      a.runId === GATE_RUN.id ? GATE_DETAIL : a.runId === RUN.id ? { run: RUN, stages: RUN_STAGES } : { run: null, stages: [] },
    list_active_runs: [GATE_RUN],
  },
};
