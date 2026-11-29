import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { RunControlBar, type FirstBuildBar } from "./RunControlBar";
import type { Run, RunStage } from "../lib/ipc";
import { FIRST_BUILD_IDLE_LINE } from "../lib/firstBuild";

const run = (status: Run["status"], over: Partial<Run> = {}): Run => ({
  id: "r1", workspaceId: "w1", pipelineId: "p", task: "t", status,
  costUsd: 0.18, baselineUsd: 0, referenceModel: null, linkedIssueKey: null,
  createdAt: "t", finishedAt: null, budgetUsd: 2,
  detached: false,
  ...over,
});

const stage = (over: Partial<RunStage>): RunStage => ({
  id: "s1", runId: "r1", position: 1, role: "implement", agentModel: "m", substrate: "api",
  checkpoint: false, status: "failed", inputTokens: 0, outputTokens: 0, costUsd: 0,
  artifact: null, feedback: null, error: "npm init exited 1 · EACCES: permission denied\nmore detail", startedAt: "t", finishedAt: null,
  loopTargetPosition: null, loopMaxIterations: 0, loopMode: null, loopIterations: 0,
  diffSnapshot: null, maxIterations: 25, parents: [], tools: null, customName: "Scaffold", instructions: null,
  sessionId: null, baselineCommit: null, escalated: false,
  ...over,
});

const handlers = () => ({
  onStart: vi.fn(), onPause: vi.fn(), onStopStage: vi.fn(), onAbort: vi.fn(), onApprove: vi.fn(),
  onReject: vi.fn(), onResume: vi.fn(), onDropCall: vi.fn(), onDiscard: vi.fn(), onSendBack: vi.fn(), onAnswerBlocker: vi.fn(),
  onRunAgain: vi.fn(),
});

const firstBuild = (projectFiles: number | null = 3) => {
  const bar = { projectFiles, onStepByStep: vi.fn<() => void>(), onOpenFolder: vi.fn<() => void>() };
  return bar satisfies FirstBuildBar;
};

describe("RunControlBar · First build (#1318)", () => {
  it("while it runs on its own, says there is nothing to approve", () => {
    render(<RunControlBar run={run("running")} blockedStage={null} loopTargetRole={null} loopState={null} firstBuild={firstBuild()} {...handlers()} />);
    expect(screen.getByText(FIRST_BUILD_IDLE_LINE)).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("any other running run still yields the bar", () => {
    const { container } = render(<RunControlBar run={run("running")} blockedStage={null} loopTargetRole={null} loopState={null} firstBuild={null} {...handlers()} />);
    expect(container.firstChild).toBeNull();
  });

  it("a halted stage shows the real error, the spend and the files that exist", () => {
    const fb = firstBuild(3);
    const h = handlers();
    render(<RunControlBar run={run("paused")} blockedStage={stage({})} loopTargetRole={null} loopState={null} firstBuild={fb} {...h} />);
    expect(screen.getByText("✕ stage halted")).toBeInTheDocument();
    expect(screen.getByText("The build stopped at Scaffold.")).toBeInTheDocument();
    expect(screen.getByText("npm init exited 1 · EACCES: permission denied")).toBeInTheDocument();
    expect(screen.getByText("$0.18 of $2.00 spent")).toBeInTheDocument();
    expect(screen.getByText(/3 files exist/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Try the stage again" }));
    expect(h.onResume).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Take it step by step" }));
    expect(fb.onStepByStep).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Open the folder" }));
    expect(fb.onOpenFolder).toHaveBeenCalledTimes(1);
    // Abort still asks first.
    fireEvent.click(screen.getByRole("button", { name: "Abort" }));
    expect(h.onAbort).not.toHaveBeenCalled();
    expect(screen.getByText("End this run here?")).toBeInTheDocument();
  });

  it("a count it didn't read is left out", () => {
    render(<RunControlBar run={run("paused")} blockedStage={stage({})} loopTargetRole={null} loopState={null} firstBuild={firstBuild(null)} {...handlers()} />);
    expect(screen.queryByText(/exist/)).not.toBeInTheDocument();
  });

  it("a transient fault keeps the amber retry bar", () => {
    const transient = stage({ error: "Anthropic API error 529: overloaded" });
    render(<RunControlBar run={run("paused")} blockedStage={transient} loopTargetRole={null} loopState={null} firstBuild={firstBuild()} {...handlers()} />);
    expect(screen.queryByText("Take it step by step")).not.toBeInTheDocument();
  });

  it("a gate, a question and a budget park keep their own bars", () => {
    const gate = stage({ status: "awaiting_checkpoint", position: 4, role: "test", customName: "Verify honestly", checkpoint: true, error: null });
    render(<RunControlBar run={run("paused")} blockedStage={gate} loopTargetRole={null} loopState={null} firstBuild={firstBuild()} {...handlers()} />);
    expect(screen.queryByText("Take it step by step")).not.toBeInTheDocument();
    expect(screen.getByText("⟜ checkpoint")).toBeInTheDocument();
  });

  it("a boundary that couldn't be proven offers to begin it step by step, and nothing else but Abort", () => {
    const first = stage({ status: "awaiting_checkpoint", position: 0, role: "plan", customName: "Choose the stack", error: null, startedAt: null });
    const h = handlers();
    const { container } = render(
      <RunControlBar run={run("paused")} blockedStage={first} loopTargetRole={null} loopState={null} beacon firstBuildUnproven {...h} />,
    );
    expect(container.querySelector('[data-tour="first-build-unproven"]')).not.toBeNull();
    expect(screen.getByText("The sandbox couldn't be proven, so this build won't run on its own.")).toBeInTheDocument();
    const begin = screen.getByRole("button", { name: "Begin it step by step" });
    expect(begin).toHaveClass("octo-stage-pulse");
    fireEvent.click(begin);
    expect(h.onApprove).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("⟜ checkpoint")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Abort" }));
    expect(h.onAbort).not.toHaveBeenCalled();
    expect(screen.getByText("End this run here?")).toBeInTheDocument();
  });
});
