// `first-build-decision` — `default`, plus a First build (#1318, B4) in the
// active workspace waiting at its one decision: five stages, one review
// loop, three steps it took on its own, $0.62 of a $2.00 budget, its sandbox
// proven and two attempts refused. The bar offers Keep it and Ask for
// changes, with the reviewer's two open notes as toggles.
import type { Scenario } from "./types";
import type { Run, RunDetail, RunStage } from "../../../src/lib/ipc";
import { defaultScenario, DEFAULT_FIXTURES } from "./default";

const { RUN, RUN_STAGES } = DEFAULT_FIXTURES;

const STARTED = new Date(Date.now() - 5 * 60_000).toISOString();
const PARKED = new Date(Date.now() - 20_000).toISOString();

const FIRST_BUILD: Run = {
  ...RUN,
  id: "run-first-build",
  pipelineId: "p-first-build",
  task: "A landing page for a neighbourhood bakery",
  status: "paused",
  costUsd: 0.62,
  baselineUsd: 1.04,
  budgetUsd: 2,
  createdAt: STARTED,
  finishedAt: null,
};

const FINDINGS =
  "Verdict: changes requested.\n- the visit section has no opening hours\n- the hero image has no alt text on small screens";

const NAMES = ["Choose the stack", "Scaffold", "First increment", "Review the increment", "Verify honestly"];
const ROLES = ["plan", "implement", "implement", "code_review", "test"];
const COSTS = [0.04, 0.16, 0.21, 0.09, 0.12];

const STAGES: RunStage[] = NAMES.map((customName, i) => ({
  ...RUN_STAGES[Math.min(i, RUN_STAGES.length - 1)],
  id: `rs-fb-${i}`,
  runId: FIRST_BUILD.id,
  position: i,
  role: ROLES[i],
  customName,
  agentModel: i === 3 ? "claude-opus-4-8" : "claude-sonnet-4-6",
  substrate: "api",
  checkpoint: i === 4,
  status: i === 4 ? "awaiting_checkpoint" : "done",
  costUsd: COSTS[i],
  artifact: i === 3 ? JSON.stringify({ kind: "review", text: FINDINGS }) : null,
  loopTargetPosition: i === 3 ? 2 : null,
  loopMaxIterations: 2,
  loopMode: i === 3 ? "auto" : null,
  loopIterations: i === 3 ? 1 : 0,
  startedAt: STARTED,
  finishedAt: i === 4 ? null : PARKED,
  diffSnapshot: null,
  parents: i === 0 ? [] : [i - 1],
  escalated: false,
}));

const PROOF = {
  kind: "boundary" as const,
  proven: true,
  at: STARTED,
  profile: "4f1c09e2a7b3d815",
  probes: [
    { probe: "write_outside", label: "write a file outside the project", outcome: "refused" as const, at: STARTED },
    { probe: "read_keys", label: "read Octopush's own keys", outcome: "refused" as const, at: STARTED },
    { probe: "connect", label: "connect to the internet", outcome: "refused" as const, at: STARTED },
    { probe: "resolve", label: "look up a hostname", outcome: "refused" as const, at: STARTED },
  ],
};

const DETAIL: RunDetail = {
  run: FIRST_BUILD,
  stages: STAGES,
  firstBuild: true,
  posture: "first_build",
  autoDecisions: 3,
  boundaryRefusals: 2,
  boundaryProof: PROOF,
  endsWith: "a page you can open",
};

export const firstBuildDecision: Scenario = {
  ...defaultScenario,
  name: "first-build-decision",
  description:
    "`default` with a First build waiting at its one decision in the active workspace: Keep it or Ask for changes, $0.62 of $2.00.",
  commands: {
    ...defaultScenario.commands,
    list_runs: (a) => (a.workspaceId === RUN.workspaceId ? [FIRST_BUILD, RUN] : []),
    get_run: (a) =>
      a.runId === FIRST_BUILD.id ? DETAIL : a.runId === RUN.id ? { run: RUN, stages: RUN_STAGES } : { run: null, stages: [] },
    list_active_runs: [FIRST_BUILD],
    get_stage_log: (a) =>
      a.stageId === "rs-fb-3"
        ? [
            { kind: "notice", text: "Verdict: changes requested" },
            { kind: "notice", text: "continued on its own · the reviewer still asked for changes after 1 of 2 loops; its notes go on to the next stage", firstBuild: "continued" },
          ]
        : [],
  },
};
