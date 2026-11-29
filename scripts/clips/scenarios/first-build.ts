// `first-build` — a fresh install with an Anthropic key connected (#1318,
// B3): the genesis block makes the First build's promise, with the First
// build and Greenfield crews in the catalog and an estimate for the crew.
import type { Scenario } from "./types";
import type { Connections, PipelineStage, PipelineWithStages, RunEstimate, StageChoice } from "../../../src/lib/ipc";
import { empty } from "./empty";

const base = empty.commands.detect_connections as Connections;

/** The same Mac, with an Anthropic key the user saved in Settings. */
const CONNECTIONS: Connections = {
  ...base,
  providers: base.providers.map((p) =>
    p.provider === "claude"
      ? { ...p, candidates: p.candidates.map((c) => (c.id === "anthropic-key" ? { ...c, state: "ready", source: "settings" } : c)) }
      : p,
  ),
  active: { id: "anthropic-key", model: null, unattendedCapable: true },
};

const NAMES = ["Choose the stack", "Scaffold", "First increment", "Review the increment", "Verify honestly"];
const ROLES = ["plan", "implement", "implement", "code_review", "test"];
const MODELS = ["claude-sonnet-4-6", "claude-sonnet-4-6", "claude-sonnet-4-6", "claude-opus-4-8", "claude-sonnet-4-6"];

/** A five-stage crew, its gates at `gated` positions. */
function crew(id: string, name: string, gated: number[]): PipelineWithStages {
  const stages: PipelineStage[] = NAMES.map((customName, i) => ({
    id: `${id}-st-${i}`, pipelineId: id, position: i, role: ROLES[i], agentModel: MODELS[i], substrate: "api",
    checkpoint: gated.includes(i), loopTargetPosition: i === 3 ? 2 : null, loopMaxIterations: 2, loopMode: i === 3 ? "auto" : null,
    maxIterations: 25, posX: 80 + i * 250, posY: 120, parents: i === 0 ? [] : [i - 1], tools: null, customName, instructions: null,
  }));
  return { pipeline: { id, name, description: name, isBuiltin: true, createdAt: "2026-11-29T09:00:00Z" }, stages };
}

const PIPELINES: PipelineWithStages[] = [crew("p-first-build", "First build", [4]), crew("p-greenfield", "Greenfield", [0, 2, 3, 4])];

const LINEUP: StageChoice[] = MODELS.map((model, position) => ({ position, model, substrate: "api" }));

const ESTIMATE: RunEstimate = {
  estimateUsd: 0.55,
  baselineUsd: 1.4,
  lowUsd: 0.3,
  highUsd: 0.9,
  confidence: "rough",
  perStage: ROLES.map((role, position) => ({
    position, role, effort: null, model: MODELS[position], lowUsd: 0.06, highUsd: 0.18, samples: 0, rough: true,
  })),
};

export const firstBuild: Scenario = {
  name: "first-build",
  description: "Fresh install with an Anthropic key connected: the First build's promise under the prompt.",
  commands: {
    ...empty.commands,
    detect_connections: CONNECTIONS,
    list_pipelines: PIPELINES,
    connection_lineup: LINEUP,
    estimate_run_cost: ESTIMATE,
  },
};
