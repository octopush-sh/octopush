/**
 * Direct's result card (#1321): the receipt from the run's own figures, the
 * crew's lists from its README, and, once the run completed, the foot that
 * hands the user to the next gated run.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import type { Run, RunStage } from "../../lib/ipc";
import type { RecipeReport } from "../../lib/runRecipe";

const runRecipes = vi.fn();
const readFile = vi.fn();
const startRunRecipe = vi.fn();
const revealInFinder = vi.fn();
const gitLog = vi.fn();

vi.mock("../../lib/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/ipc")>();
  return {
    ...actual,
    ipc: {
      ...actual.ipc,
      runRecipes: (...a: unknown[]) => runRecipes(...a),
      readFile: (...a: unknown[]) => readFile(...a),
      startRunRecipe: (...a: unknown[]) => startRunRecipe(...a),
      revealInFinder: (...a: unknown[]) => revealInFinder(...a),
      gitLog: (...a: unknown[]) => gitLog(...a),
      recipePortAnswers: () => Promise.resolve(true),
    },
  };
});

import { DirectResult } from "./DirectResult";
import { useRunsStore } from "../../stores/runsStore";
import { useMissionsStore } from "../../stores/missionsStore";

const WS = "w1";
const report: RecipeReport = {
  saved: null,
  suggested: null,
  savedError: null,
  inferred: [{ kind: "cli", label: "Rust CLI: greet", command: "cargo run --quiet -- --help", cwd: ".", evidence: [] }],
  ports: { base: 40020, count: 10 },
  preview: null,
  posture: null,
};

const stage = (over: Partial<RunStage>): RunStage => ({
  id: "s", runId: "r1", position: 0, role: "plan", agentModel: "m", substrate: "api",
  checkpoint: true, status: "done", inputTokens: 0, outputTokens: 0, costUsd: 0,
  artifact: null, feedback: null, error: null, startedAt: null, finishedAt: null,
  loopTargetPosition: null, loopMaxIterations: 0, loopMode: null, loopIterations: 0, maxIterations: 25,
  diffSnapshot: null, parents: [], tools: null, customName: null, instructions: null,
  sessionId: null, baselineCommit: null, escalated: false,
  ...over,
} as RunStage);

const run = (over: Partial<Run> = {}): Run => ({
  id: "r1", workspaceId: WS, pipelineId: "p-gated", task: "A command line that greets", status: "running",
  costUsd: 0.62, baselineUsd: 1, referenceModel: null, linkedIssueKey: null, createdAt: "", finishedAt: null,
  budgetUsd: 2, detached: false, ...over,
});

const stages = [
  stage({ id: "a", position: 0, agentModel: "haiku" }),
  stage({ id: "b", position: 1, status: "awaiting_checkpoint", agentModel: "sonnet", diffSnapshot: "diff --git a/src/main.rs b/src/main.rs\n" }),
];

const README = "## Verified\n- it prints its help\n## Not verified\n- it was not run on Linux\n- no tests for --name\n";

beforeEach(() => {
  runRecipes.mockReset().mockResolvedValue(report);
  readFile.mockReset().mockResolvedValue(README);
  startRunRecipe.mockReset();
  revealInFinder.mockReset().mockResolvedValue(undefined);
  gitLog.mockReset().mockRejectedValue(new Error("not in this test"));
  useRunsStore.setState({ launcherPrefill: null, selectedRunIdByWs: { [WS]: "r1" } });
  useMissionsStore.setState({ missionByWorkspaceId: { [WS]: { id: "m1", execIsolation: "sandbox", gitIsolation: "worktree" } } } as never);
});

describe("DirectResult", () => {
  it("shows the brief, the receipt from the run's figures and the crew's lists", async () => {
    render(<DirectResult run={run()} stages={stages} workspaceId={WS} workspacePath="/ws" focusTitle={false} focusNext={false} />);
    expect(screen.getByRole("heading", { name: "A command line that greets" })).toBeInTheDocument();
    expect(screen.getByText("The build")).toBeInTheDocument();
    expect(screen.getByText("$0.62 of $2.00")).toBeInTheDocument();
    expect(screen.getByText("✓ 2 stages · 0 review loops")).toBeInTheDocument();
    expect(screen.getByText("a sandbox for writes")).toBeInTheDocument();
    expect(screen.getByText("1 of 2 gates approved · the last waits for you")).toBeInTheDocument();
    expect(await screen.findByText("it prints its help")).toBeInTheDocument();
    expect(readFile).toHaveBeenCalledWith("/ws/README.md");
    expect(screen.getByText("1 file")).toBeInTheDocument();
    expect(await screen.findByText("a command line you can run")).toBeInTheDocument();
    // The foot waits for the run to complete.
    const next = screen.getByRole("button", { name: "Give it the next slice", hidden: true });
    expect(next.closest("[inert]")).not.toBeNull();
  });

  it("a First build that ran on its own keeps its promise on the receipt: its proven sandbox and what it refused (#1318)", async () => {
    const proof = {
      kind: "boundary" as const, proven: true, at: "t", profile: "x",
      probes: [{ probe: "connect", label: "connect to the internet", outcome: "refused" as const, at: "t" }],
    };
    const detail = { run: run(), stages, firstBuild: true, posture: "first_build", boundaryProof: proof, boundaryRefusals: 2 };
    const { rerender } = render(
      <DirectResult run={run()} stages={stages} detail={detail} workspaceId={WS} workspacePath="/ws" focusTitle={false} focusNext={false} />,
    );
    expect(screen.getByText("First build")).toBeInTheDocument();
    expect(screen.getByText("a sandbox on this Mac")).toBeInTheDocument();
    expect(screen.getByText("✓ held · 2 attempts refused")).toBeInTheDocument();
    expect(await screen.findByText("it prints its help")).toBeInTheDocument();
    // Taken step by step since: the receipt says what the gated run did.
    rerender(
      <DirectResult run={run()} stages={stages} detail={{ ...detail, posture: null }} workspaceId={WS} workspacePath="/ws" focusTitle={false} focusNext={false} />,
    );
    expect(screen.getByText("The build")).toBeInTheDocument();
    expect(screen.getByText("a sandbox for writes")).toBeInTheDocument();
  });

  it("hands the user to the next gated run with the crew's first left-out line", async () => {
    render(<DirectResult run={run({ status: "completed" })} stages={stages.map((s) => ({ ...s, status: "done" as const }))} workspaceId={WS} workspacePath="/ws" focusTitle={false} focusNext />);
    expect(await screen.findByText("It is yours, and you directed it.")).toBeInTheDocument();
    // The crew's list beside the receipt, and again as what it left out.
    expect(await screen.findByText("What the crew left out")).toBeInTheDocument();
    expect(screen.getAllByText("no tests for --name")).toHaveLength(2);
    const next = screen.getByRole("button", { name: "Give it the next slice" });
    expect(next.closest("[inert]")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(next));
    fireEvent.click(next);
    expect(useRunsStore.getState().launcherPrefill).toEqual({
      task: "it was not run on Linux",
      pipelineId: "p-gated",
      overrides: [
        [0, "haiku"],
        [1, "sonnet"],
      ],
      workspaceId: WS,
    });
    expect(useRunsStore.getState().selectedRunIdByWs[WS]).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show in Finder" }));
    expect(revealInFinder).toHaveBeenCalledWith("/ws");
  });

  it("a First build kept hands over in its own words, with the repository it left (#1318, B4)", async () => {
    gitLog.mockResolvedValue([{}, {}, {}]);
    const proof = { kind: "boundary" as const, proven: true, at: "t", profile: "x", probes: [] };
    const done = stages.map((s) => ({ ...s, status: "done" as const }));
    const detail = { run: run({ status: "completed" }), stages: done, firstBuild: true, posture: "first_build", boundaryProof: proof, boundaryRefusals: 0 };
    render(<DirectResult run={run({ status: "completed" })} stages={done} detail={detail} workspaceId={WS} workspacePath="/ws" focusTitle={false} focusNext />);
    expect(await screen.findByText("That one ran on its own. From here, you direct.")).toBeInTheDocument();
    expect(screen.getByText("The next run stops at each gate for your call: the plan, the diff, the review.")).toBeInTheDocument();
    expect(await screen.findByText(/a git repository · 3 commits/)).toBeInTheDocument();
    expect(gitLog).toHaveBeenCalledWith("/ws", 100, 0);
    // The beacon comes to Give it the next slice once the celebration played.
    const next = screen.getByRole("button", { name: "Give it the next slice" });
    await waitFor(() => expect(next).toHaveClass("octo-stage-pulse"), { timeout: 2500 });
  });

  it("opened at a budget stop, the receipt says where the build stopped (#1318, B4)", () => {
    render(<DirectResult run={run({ status: "paused", costUsd: 2 })} stages={stages} stoppedAt="First increment" workspaceId={WS} workspacePath="/ws" focusTitle={false} focusNext={false} />);
    expect(screen.getByText("$2.00 of $2.00")).toBeInTheDocument();
    expect(screen.getByText("stopped at First increment")).toBeInTheDocument();
  });
});
