// The `direct-gate` clip scenario (#1483): the evidence-line tip points at
// the focus pane's line, then at the decision bar's, so the scenario must
// open Direct on a run parked at a gate (not at its end, where the focus pane
// shows the result card) whose stage carries evidence, and both surfaces must
// render the line for it.
import { describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";
import { createDispatcher } from "./dispatcher";
import { SCENARIOS } from "../../scripts/clips/scenarios";
import { DEFAULT_FIXTURES } from "../../scripts/clips/scenarios/default";
import type { Run, RunDetail } from "../lib/ipc";
import { pickBlockedStage } from "../lib/planWait";
import { runAtEnd } from "../lib/resultCard";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn().mockResolvedValue(() => {}) }));
vi.mock("../lib/ipc", async () => {
  const actual = await vi.importActual<typeof import("../lib/ipc")>("../lib/ipc");
  return {
    ...actual,
    ipc: {
      ...actual.ipc,
      getGitDiff: vi.fn().mockResolvedValue(""),
      getStageLog: vi.fn().mockResolvedValue([]),
      listStageIterations: vi.fn().mockResolvedValue([]),
      listProviders: vi.fn().mockResolvedValue([]),
    },
  };
});

const { StageFocus } = await import("../components/StageFocus");
const { RunControlBar } = await import("../components/RunControlBar");

const ACTIVE = DEFAULT_FIXTURES.WORKSPACES[1];
const TERMINAL = new Set(["completed", "failed", "aborted"]);
const LINE = ["tests ✓ 41s", "lint — claimed, not run"];

function gateRun() {
  const { handle } = createDispatcher(SCENARIOS["direct-gate"]);
  const runs = handle("list_runs", { workspaceId: ACTIVE.id }) as Run[];
  // What Direct opens on: the freshest non-terminal run (runsStore.loadRuns).
  const run = runs.find((r) => !TERMINAL.has(r.status))!;
  const detail = handle("get_run", { runId: run.id }) as RunDetail;
  return { handle, runs, run, detail };
}

describe("direct-gate scenario", () => {
  it("is registered and keeps the default scenario's finished run", () => {
    expect(SCENARIOS["direct-gate"].name).toBe("direct-gate");
    const { runs, run, handle } = gateRun();
    expect(run.status).toBe("paused");
    expect(runs.map((r) => r.id)).toContain(DEFAULT_FIXTURES.RUN.id);
    expect((handle("list_active_runs") as Run[]).map((r) => r.id)).toEqual([run.id]);
  });

  it("parks Implement at its gate, short of the run's end, with one passing check and one unbacked claim", () => {
    const { run, detail } = gateRun();
    expect(detail.stages.map((s) => s.status)).toEqual(["done", "awaiting_checkpoint", "pending", "pending"]);
    expect(detail.stages.every((s) => s.runId === run.id)).toBe(true);
    // Not at its end, so the focus pane shows the stage, not the result card.
    expect(runAtEnd(run, detail.stages)).toBe(false);
    const gate = pickBlockedStage(detail.stages)!;
    expect(gate.role).toBe("implement");
    expect(gate.checkpoint).toBe(true);
    expect(gate.startedAt).not.toBeNull();
    expect(gate.blockedQuestions ?? null).toBeNull();
    expect(JSON.parse(gate.artifact!).text).toContain("lint is clean");
    expect(gate.evidence?.checks.map((c) => [c.class, c.result])).toEqual([["test", "passed"]]);
    expect(gate.evidence?.unbacked).toEqual([{ class: "lint", state: "not_run" }]);
  });

  it("renders the line above the gate stage's hand-off (the tip's first step)", () => {
    const { run, detail } = gateRun();
    const gate = pickBlockedStage(detail.stages)!;
    const { container } = render(<StageFocus stage={gate} workspacePath="/tmp" run={run} runBlocked />);
    const line = container.querySelectorAll('[data-tour="direct-focus-evidence"]');
    expect(line).toHaveLength(1);
    for (const text of LINE) expect(line[0]).toHaveTextContent(text);
    expect(line[0].querySelector("[data-contradicted]")).toHaveTextContent("lint — claimed, not run");
  });

  it("renders the line under the decision bar's row (the tip's second step)", () => {
    const { run, detail } = gateRun();
    const gate = pickBlockedStage(detail.stages)!;
    const noop = vi.fn();
    const { container } = render(
      <RunControlBar
        run={run}
        blockedStage={gate}
        loopTargetRole={null}
        loopState={null}
        onStart={noop} onPause={noop} onStopStage={noop} onAbort={noop} onApprove={noop}
        onReject={noop} onResume={noop} onDropCall={noop} onDiscard={noop} onSendBack={noop} onAnswerBlocker={noop}
        onRunAgain={noop}
      />,
    );
    const line = container.querySelectorAll('[data-tour="direct-gate-evidence"]');
    expect(line).toHaveLength(1);
    for (const text of LINE) expect(line[0]).toHaveTextContent(text);
  });
});
