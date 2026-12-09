import { describe, it, expect, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

const h = vi.hoisted(() => ({ state: {} as any, exportProvenance: vi.fn() }));
vi.mock("../stores/runsStore", () => ({
  useRunsStore: (sel: any) => sel(h.state),
}));

vi.mock("./ClaudePlanLine", () => ({ ClaudePlanLine: () => <div data-testid="plan-line" /> }));
vi.mock("../lib/provenance", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/provenance")>()),
  exportRunProvenance: h.exportProvenance,
}));

const { CompanionCurrentRun } = await import("./CompanionCurrentRun");

const run = { id: "r1", workspaceId: "w1", pipelineId: "p", task: "t", status: "running", costUsd: 0.42, baselineUsd: 1, referenceModel: null, linkedIssueKey: null, createdAt: "t", finishedAt: null, budgetUsd: null, detached: false };
const stage = (over: any) => ({
  id: over.id, runId: "r1", position: over.position ?? 0, role: over.role ?? "implement", agentModel: "m", substrate: "api",
  checkpoint: false, status: over.status ?? "pending", inputTokens: over.inputTokens ?? 0, outputTokens: over.outputTokens ?? 0,
  costUsd: 0, artifact: null, feedback: null, error: null, startedAt: null, finishedAt: null,
  loopTargetPosition: null, loopMaxIterations: 0, loopMode: null, loopIterations: 0, diffSnapshot: null, maxIterations: 25,
  parents: [], tools: null, customName: over.customName ?? null, instructions: null,
});

function setState(detail: any) {
  h.state = {
    getViewedRunId: () => (detail ? "r1" : null),
    getDetail: () => detail,
    liveByStage: {},
  };
}

describe("CompanionCurrentRun", () => {
  it("renders nothing when there is no viewed run", () => {
    setState(undefined);
    const { container } = render(<CompanionCurrentRun workspaceId="w1" />);
    expect(container).toBeEmptyDOMElement();
  });

  it("spotlights the active stage with run cost and tokens", () => {
    setState({
      run,
      stages: [
        stage({ id: "s0", position: 0, role: "plan", status: "done", inputTokens: 1000, outputTokens: 200 }),
        stage({ id: "s1", position: 1, role: "implement", status: "running", customName: "Build it" }),
      ],
    });
    render(<CompanionCurrentRun workspaceId="w1" />);
    // A section title in sans 12.5/600 (Atelier, refined), not a brass eyebrow.
    const title = screen.getByText("Current run");
    expect(title).toHaveClass("font-semibold", "text-octo-ivory");
    expect(title.className).not.toMatch(/brass|uppercase|tracking/);
    expect(screen.getByText("Build it")).toBeInTheDocument(); // the running stage spotlighted
    expect(screen.getByTestId("current-run-stage").className).not.toContain("font-serif");
    expect(screen.getByText("$0.42")).toBeInTheDocument(); // run cost
    expect(screen.getByText(/↑1\.0k ↓200/)).toBeInTheDocument(); // run tokens (shared fmtTokens)
  });

  it("shows the Claude plan line only for a run with Claude Code stages", () => {
    setState({ run, stages: [stage({ id: "s1", position: 0, status: "running" })] });
    const { unmount } = render(<CompanionCurrentRun workspaceId="w1" />);
    expect(screen.queryByTestId("plan-line")).toBeNull();
    unmount();
    setState({ run, stages: [{ ...stage({ id: "s1", position: 0, status: "running" }), substrate: "cli", agentModel: "claude-sonnet-4-5" }] });
    render(<CompanionCurrentRun workspaceId="w1" />);
    expect(screen.getByTestId("plan-line")).toBeInTheDocument();
  });

  it("draws the running status tag in verdigris, not brass", () => {
    setState({ run, stages: [stage({ id: "s1", position: 0, status: "running" })] });
    render(<CompanionCurrentRun workspaceId="w1" />);
    const tag = screen.getByTitle("running");
    expect(tag.className).toContain("text-octo-verdigris");
    expect(tag.className).not.toContain("text-octo-brass");
  });

  it("sets the run's cost in ivory, not brass", () => {
    setState({ run, stages: [stage({ id: "s1", position: 0, status: "running" })] });
    render(<CompanionCurrentRun workspaceId="w1" />);
    const cost = screen.getByText("$0.42");
    expect(cost).toHaveClass("octo-tabular", "text-octo-ivory");
    expect(cost.className).not.toContain("brass");
  });
  it("offers Export provenance only on a settled run whose stages made commits (#1425)", () => {
    const done = stage({ id: "s1", position: 0, status: "done" });
    setState({ run, stages: [done], provenanceSubjects: 1 });
    const { unmount } = render(<CompanionCurrentRun workspaceId="w1" />);
    expect(screen.queryByText("Export provenance")).toBeNull(); // still running
    unmount();
    for (const status of ["completed", "aborted", "failed"]) {
      setState({ run: { ...run, status }, stages: [done], provenanceSubjects: 0 });
      const none = render(<CompanionCurrentRun workspaceId="w1" />);
      expect(screen.queryByText("Export provenance")).toBeNull(); // no commits to name
      none.unmount();
      setState({ run: { ...run, status }, stages: [done], provenanceSubjects: 2 });
      const some = render(<CompanionCurrentRun workspaceId="w1" />);
      expect(screen.getByText("Export provenance")).toBeInTheDocument();
      some.unmount();
    }
  });

  it("exports the run's provenance as an everyday sans action with an icon and a title", () => {
    h.exportProvenance.mockClear();
    setState({ run: { ...run, status: "completed" }, stages: [stage({ id: "s1", position: 0, status: "done" })], provenanceSubjects: 1 });
    const { container } = render(<CompanionCurrentRun workspaceId="w1" />);
    const button = screen.getByRole("button", { name: "Export provenance" });
    expect(button).toHaveAttribute("data-variant", "quiet");
    expect(button).toHaveAttribute("data-tour", "companion-export-provenance");
    expect(button.className).toContain("font-sans");
    // Everyday, never brass (only the shared focus ring is) and never serif.
    expect(button.className).not.toMatch(/text-octo-brass|--brass-ghost|font-serif|italic/);
    expect(button.getAttribute("title")).toMatch(/in-toto statement/);
    expect(button.getAttribute("title")).toMatch(/No prompts, code or file contents/);
    expect(button.querySelector("svg")).not.toBeNull();
    fireEvent.click(button);
    expect(h.exportProvenance).toHaveBeenCalledWith("r1");
    expect(container.textContent).not.toMatch(/Pro\b/);
  });
});
