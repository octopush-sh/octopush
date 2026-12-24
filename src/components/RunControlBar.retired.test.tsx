import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import type { ModelRetirement, Run, RunStage } from "../lib/ipc";

// Opus 4.1 on Vertex, retired 2026-09-14 (Claude Code 2.1.353's changelog).
const VERTEX_OPUS_41 = "claude-opus-4-1@20250805";
const table = vi.hoisted(() => ({ value: [] as ModelRetirement[] }));
vi.mock("../hooks/useModelRetirements", () => ({
  useModelRetirements: (models: string[]) => table.value.filter((r) => models.includes(r.model)),
}));

const { RunControlBar } = await import("./RunControlBar");

const run: Run = {
  id: "r1", workspaceId: "w1", pipelineId: "p", task: "t", status: "paused",
  costUsd: 0, baselineUsd: 0, referenceModel: null, linkedIssueKey: null,
  createdAt: "t", finishedAt: null, budgetUsd: null, detached: false,
};

const stage = (over: Partial<RunStage>): RunStage => ({
  id: "s1", runId: "r1", position: 0, role: "implement", agentModel: VERTEX_OPUS_41, substrate: "cli",
  checkpoint: false, status: "failed", inputTokens: 0, outputTokens: 0, costUsd: 0,
  artifact: null, feedback: null, error: "API Error: 404 publisher model not found", startedAt: "t", finishedAt: null,
  loopTargetPosition: null, loopMaxIterations: 0, loopMode: null, loopIterations: 0,
  diffSnapshot: null, maxIterations: 25, parents: [], tools: null, customName: null, instructions: null,
  sessionId: null, baselineCommit: null, escalated: false,
  ...over,
});

const noop = () => {};
const handlers = {
  onStart: noop, onPause: noop, onStopStage: noop, onAbort: noop, onApprove: noop, onReject: noop, onResume: noop,
  onDropCall: noop, onDiscard: noop, onSendBack: noop, onAnswerBlocker: noop, onContinueOnAccount: noop, onStartFresh: noop,
  onRunAgain: noop,
};

describe("RunControlBar on a retired model", () => {
  it("a stage that failed on a Vertex model past its date says why", () => {
    table.value = [
      { model: VERTEX_OPUS_41, label: "Opus 4.1", platform: "vertex", retires: "2026-09-14", replacement: null, replacementLabel: null },
    ];
    render(<RunControlBar run={run} blockedStage={stage({})} loopTargetRole={null} loopState={null} {...handlers} />);
    const cause = document.querySelector('[data-tour="direct-halt-cause"]')!;
    expect(cause.textContent).toMatch(/^Implement ran on Opus 4\.1, which retired on Vertex on Sep 14(, 2026)?$/);
    // The raw error stays one hover away.
    expect(cause).toHaveAttribute("title", "API Error: 404 publisher model not found");
  });

  it("keeps the stage's own cause on a current model", () => {
    table.value = [];
    render(<RunControlBar run={run} blockedStage={stage({ agentModel: "claude-opus-5-5" })} loopTargetRole={null} loopState={null} {...handlers} />);
    expect(screen.queryByText(/retired on Vertex/)).not.toBeInTheDocument();
  });
});
