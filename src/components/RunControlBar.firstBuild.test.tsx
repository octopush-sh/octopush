import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { RunControlBar, type FirstBuildBar, type FirstBuildEnd } from "./RunControlBar";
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
    expect(screen.getByText("stage halted")).toBeInTheDocument();
    expect(screen.getByText("The build stopped at Scaffold.")).toBeInTheDocument();
    // The live region is what happened, not the controls under it.
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("The build stopped at Scaffold.");
    expect(alert.querySelectorAll("button")).toHaveLength(0);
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

const FIVE = (last: Partial<RunStage> = {}): RunStage[] => [
  stage({ id: "s0", position: 0, role: "plan", status: "done", error: null }),
  stage({ id: "s1", position: 1, status: "done", error: null }),
  stage({ id: "s2", position: 2, status: "done", error: null }),
  stage({ id: "s3", position: 3, role: "code_review", status: "done", error: null, loopTargetPosition: 2, loopMaxIterations: 2, loopIterations: 1 }),
  stage({ id: "s4", position: 4, role: "test", customName: "Verify honestly", checkpoint: true, status: "awaiting_checkpoint", error: null, ...last }),
];

const end = (stages: RunStage[], over: Partial<FirstBuildEnd> = {}): FirstBuildEnd => ({
  stages,
  onItsOwn: true,
  autoDecisions: 3,
  reviewerNotes: [],
  roundEstimate: null,
  onKeep: vi.fn(),
  onSendBack: vi.fn(),
  onRaiseBudget: vi.fn(async () => true),
  onRaiseAndContinue: vi.fn(),
  onStopAndLook: vi.fn(),
  looking: false,
  onKeepWhatExists: vi.fn(),
  ...over,
});

describe("RunControlBar · the end of a First build (#1318, B4)", () => {
  it("the last gate is one decision: the line, Keep it and Ask for changes, and nothing else", () => {
    const stages = FIVE();
    const e = end(stages);
    const { container } = render(
      <RunControlBar run={run("paused", { costUsd: 0.62 })} blockedStage={stages[4]} loopTargetRole={null} loopState={null} beacon firstBuildEnd={e} {...handlers()} />,
    );
    expect(container.querySelector('[data-tour="first-build-decision"]')).not.toBeNull();
    expect(screen.getByText("First build · 5 stages · 1 review loop · 3 steps continued on their own · $0.62 of $2.00")).toBeInTheDocument();
    const keep = screen.getByRole("button", { name: "Keep it" });
    expect(keep).toHaveAttribute("data-tour", "first-build-keep");
    // The one everyday primary of the card (spec §2.3: Keep it isn't one of
    // the ceremonial CTAs), carrying the beacon.
    expect(keep).toHaveClass("octo-stage-pulse");
    expect(keep).toHaveAttribute("data-variant", "ink");
    // No approve, reject, re-run or abort of the gate's own.
    for (const name of [/Approve/, /Reject/, /Re-run/, /^Abort$/]) expect(screen.queryByRole("button", { name })).not.toBeInTheDocument();
    fireEvent.click(keep);
    expect(e.onKeep).toHaveBeenCalledTimes(1);
  });

  it("Ask for changes sends a note back, the reviewer's notes as toggles, with the budget left", () => {
    const stages = FIVE();
    const e = end(stages, { reviewerNotes: ["the visit section has no opening hours", "the hero image has no alt text"] });
    render(<RunControlBar run={run("paused", { costUsd: 0.62 })} blockedStage={stages[4]} loopTargetRole={null} loopState={null} firstBuildEnd={e} {...handlers()} />);
    const ask = screen.getByRole("button", { name: "Ask for changes" });
    expect(ask).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(ask);
    expect(ask).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Start from what the reviewer noticed")).toBeInTheDocument();
    expect(screen.getByText("$1.38 left in this build's budget")).toBeInTheDocument();
    const send = screen.getByRole("button", { name: "Send it back to the crew" });
    expect(send).toHaveAttribute("aria-disabled", "true");
    expect(send).toHaveAttribute("title", "Say what should change");
    fireEvent.click(send);
    expect(e.onSendBack).not.toHaveBeenCalled();
    const note = screen.getByRole("button", { name: "the hero image has no alt text" });
    expect(note).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(note);
    expect(note).toHaveAttribute("aria-pressed", "true");
    expect(send).not.toHaveAttribute("aria-disabled");
    fireEvent.change(screen.getByLabelText("What should change"), { target: { value: "add the opening hours" } });
    fireEvent.click(send);
    expect(e.onSendBack).toHaveBeenCalledWith("add the opening hours\n\nReviewer's notes the director chose:\n- the hero image has no alt text");
  });

  it("warns when a round usually costs more than is left, and asks for a raise once the budget is spent", async () => {
    const stages = FIVE();
    const e = end(stages, { roundEstimate: { low: 0.2, high: 0.5 } });
    const { rerender } = render(
      <RunControlBar run={run("paused", { costUsd: 1.9 })} blockedStage={stages[4]} loopTargetRole={null} loopState={null} firstBuildEnd={e} {...handlers()} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Ask for changes" }));
    expect(screen.getByText("A round usually costs $0.20–$0.50. The crew will stop and ask if it runs out.")).toBeInTheDocument();
    rerender(<RunControlBar run={run("paused", { costUsd: 2 })} blockedStage={stages[4]} loopTargetRole={null} loopState={null} firstBuildEnd={e} {...handlers()} />);
    expect(screen.getByText("The budget is spent: $2.00 of $2.00.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Send it back to the crew" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Raise it to $3.00" }));
    expect(e.onRaiseBudget).toHaveBeenCalledWith(3);
  });

  it("a build taken step by step reads Build, and still ends at the same two choices", () => {
    const stages = FIVE();
    render(<RunControlBar run={run("paused", { costUsd: 0.62 })} blockedStage={stages[4]} loopTargetRole={null} loopState={null} firstBuildEnd={end(stages, { onItsOwn: false })} {...handlers()} />);
    expect(screen.getByText("Build · 5 stages · 1 review loop · $0.62 of $2.00")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Keep it" })).toBeInTheDocument();
  });

  it("a budget stop says what was spent, offers a raise and continue, or a look at what exists", () => {
    const stages = FIVE({ status: "pending", startedAt: null });
    stages[2] = { ...stages[2], status: "awaiting_checkpoint", startedAt: null };
    const e = end(stages);
    const h = handlers();
    const { container, rerender } = render(
      <RunControlBar run={run("paused", { costUsd: 2 })} blockedStage={stages[2]} loopTargetRole={null} loopState={null} beacon firstBuildEnd={e} {...h} />,
    );
    expect(container.querySelector('[data-tour="first-build-budget"]')).not.toBeNull();
    expect(screen.getByText("The budget is spent: $2.00 of $2.00.")).toBeInTheDocument();
    expect(screen.getByText(/Everything built so far is kept\./)).toBeInTheDocument();
    const field = screen.getByLabelText("New budget, in dollars");
    expect(field).toHaveValue("3.00");
    const raise = screen.getByRole("button", { name: "Raise it to $3.00 and continue" });
    expect(raise).toHaveClass("octo-stage-pulse");
    fireEvent.change(field, { target: { value: "4.5" } });
    fireEvent.click(screen.getByRole("button", { name: "Raise it to $4.50 and continue" }));
    expect(e.onRaiseAndContinue).toHaveBeenCalledWith(4.5);
    // Not above the budget: nothing to raise to.
    fireEvent.change(field, { target: { value: "1" } });
    expect(screen.getByRole("button", { name: /and continue/ })).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(screen.getByRole("button", { name: /and continue/ }));
    expect(e.onRaiseAndContinue).toHaveBeenCalledTimes(1);
    // Not an amount: `5e2` isn't five hundred dollars.
    fireEvent.change(field, { target: { value: "5e2" } });
    expect(screen.getByRole("button", { name: /and continue/ })).toHaveAttribute("aria-disabled", "true");
    fireEvent.change(field, { target: { value: "4.5" } });
    fireEvent.click(screen.getByRole("button", { name: "Stop and look at what exists" }));
    expect(e.onStopAndLook).toHaveBeenCalledTimes(1);

    // Looking at what exists: keep it as it is, or raise and go on.
    rerender(<RunControlBar run={run("paused", { costUsd: 2 })} blockedStage={stages[2]} loopTargetRole={null} loopState={null} firstBuildEnd={{ ...e, looking: true }} {...h} />);
    expect(screen.getByRole("button", { name: "Raise the budget to $4.50 and continue" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Keep what exists" }));
    expect(screen.getByText("Keep what exists and end the build here?")).toBeInTheDocument();
    expect(e.onKeepWhatExists).not.toHaveBeenCalled();
    fireEvent.click(screen.getAllByRole("button", { name: "Keep what exists" }).at(-1)!);
    expect(e.onKeepWhatExists).toHaveBeenCalledTimes(1);
  });

  it("ended with Keep what exists, the run reads ended early with its files kept", () => {
    const stages = FIVE({ status: "pending", startedAt: null });
    const { rerender } = render(
      <RunControlBar run={run("aborted", { costUsd: 2 })} blockedStage={null} loopTargetRole={null} loopState={null} firstBuildEnd={end(stages, { looking: true })} {...handlers()} />,
    );
    expect(screen.getByText("ended early · files kept")).toBeInTheDocument();
    rerender(<RunControlBar run={run("aborted", { costUsd: 2 })} blockedStage={null} loopTargetRole={null} loopState={null} firstBuildEnd={end(stages)} {...handlers()} />);
    expect(screen.getByText("aborted")).toBeInTheDocument();
  });

  it("an unreachable provider pauses the crew in amber; Resume is the user's click", () => {
    const stages = FIVE();
    const offline = stage({ id: "s2", position: 2, status: "failed", agentModel: "claude-sonnet-4-6", error: "Anthropic API request failed: error sending request" });
    const h = handlers();
    const { container } = render(
      <RunControlBar run={run("paused")} blockedStage={offline} loopTargetRole={null} loopState={null} beacon firstBuildEnd={end(stages)} firstBuild={firstBuild()} {...h} />,
    );
    expect(container.querySelector('[data-tour="first-build-offline"]')).not.toBeNull();
    expect(screen.getByText("Can't reach Anthropic.")).toBeInTheDocument();
    expect(screen.getByText(/The crew is paused and nothing is lost\./)).toBeInTheDocument();
    const resume = screen.getByRole("button", { name: "Resume the stage" });
    expect(resume).toHaveClass("octo-stage-pulse-warning");
    fireEvent.click(resume);
    expect(h.onResume).toHaveBeenCalledTimes(1);
  });
});
