// The `direct-running-1m` clip scenario (#1422): the compaction-point tip
// points at the focus pane's context reading, then at its compaction note, so
// the scenario's running stage must sit on a window Claude Code compacts
// short of, and the focus pane must render both targets for it.
import { describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";
import { createDispatcher } from "./dispatcher";
import { SCENARIOS } from "../../scripts/clips/scenarios";
import type { Run, RunDetail } from "../lib/ipc";
import { compactsEarly } from "../components/ContextMeter";
import { stageContextReading, subjectShedsContext } from "../lib/stageMeta";
import { shortModel } from "../lib/modelLabel";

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

const TERMINAL = new Set(["completed", "failed", "aborted"]);

function liveStage() {
  const { handle } = createDispatcher(SCENARIOS["direct-running-1m"]);
  const active = handle("list_active_runs") as Run[];
  // What Direct opens on: the freshest non-terminal run (runsStore.loadRuns).
  const run = active.find((r) => !TERMINAL.has(r.status))!;
  const detail = handle("get_run", { runId: run.id }) as RunDetail;
  const running = detail.stages.filter((s) => s.status === "running");
  expect(running).toHaveLength(1);
  return running[0];
}

describe("direct-running-1m scenario", () => {
  it("is registered", () => {
    expect(SCENARIOS["direct-running-1m"].name).toBe("direct-running-1m");
  });

  it("keeps its running stage's compaction point short of its 1M window", () => {
    const stage = liveStage();
    expect(stage.substrate).toBe("cli");
    expect(stage.agentModel).toBe("claude-opus-5-5");
    expect([stage.contextTokens, stage.contextWindow]).toEqual([330_000, 1_000_000]);
    expect(stage.compactAt).toBe(400_000);
    expect(stage.compactAt!).toBeLessThan(stage.contextWindow!);
    expect(compactsEarly(stage.compactAt, stage.contextWindow)).toBe(true);
    // Claude Code's own setting: likely, never certain (#1422).
    expect(stage.compactCertain).toBe(false);

    const reading = stageContextReading(stage)!;
    expect(reading.label).toBe("ctx 330k / 1M");
    expect(reading.compactNote).toBe("may compact near 400k");
    // 330k is past 80% of where it compacts near 400k (about 367K, #1448):
    // amber, and the card says the point's share, not the third of the
    // window that would contradict its colour (#1444).
    expect(reading.tone).toBe("warning");
    expect(reading.cardLabel).toBe("ctx 82%");
    expect(reading.cardTitle).toBe("Context: 330k of 1M tokens; 82% of the way to 400k, where Claude Code may compact");
    // The run card keeps its reading beside the short model name.
    expect(subjectShedsContext(String(stage.position + 1), shortModel(stage.agentModel), reading.cardLabel, [])).toBe(false);
  });

  it("renders both of the tip's targets in the focus pane", () => {
    const { container } = render(<StageFocus stage={liveStage()} workspacePath="/tmp" />);
    const context = container.querySelectorAll('[data-tour="direct-focus-context"]');
    expect(context).toHaveLength(1);
    expect(context[0]).toHaveTextContent("ctx 330k / 1M");
    expect(context[0]).toHaveClass("text-octo-warning");
    const compact = container.querySelectorAll('[data-tour="direct-focus-compact"]');
    expect(compact).toHaveLength(1);
    expect(compact[0]).toHaveTextContent("may compact near 400k");
  });
});
