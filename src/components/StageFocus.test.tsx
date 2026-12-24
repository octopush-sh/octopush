import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn().mockResolvedValue(() => {}) }));

vi.mock("../lib/ipc", async () => {
  const actual = await vi.importActual<any>("../lib/ipc");
  return {
    ...actual,
    ipc: {
      ...actual.ipc,
      getGitDiff: vi.fn().mockResolvedValue(""),
      getStageLog: vi.fn().mockResolvedValue([]),
      listStageIterations: vi.fn().mockResolvedValue([]),
      // The edit-stage modal renders <ModelPicker>, which fetches providers
      // on mount — stub it so director-control tests don't hit real Tauri IPC.
      listProviders: vi.fn().mockResolvedValue([]),
    },
  };
});

const { StageFocus } = await import("./StageFocus");
const { useRunsStore } = await import("../stores/runsStore");
const { ipc } = await import("../lib/ipc");

const baseStage = {
  id: "st1", runId: "r1", position: 0, role: "code_review", agentModel: "haiku",
  substrate: "api", checkpoint: false, status: "running", inputTokens: 0, outputTokens: 0,
  costUsd: 0, artifact: null, feedback: null, error: null, startedAt: null, finishedAt: null,
  loopTargetPosition: null, loopMaxIterations: 0, loopMode: null, loopIterations: 0, maxIterations: 25,
  diffSnapshot: null,
} as any;

describe("StageFocus live journal", () => {
  beforeEach(() => {
    useRunsStore.setState({ liveByStage: {}, liveContextByStage: {} });
    vi.mocked(ipc.getStageLog).mockResolvedValue([]);
    vi.mocked(ipc.listStageIterations).mockResolvedValue([]);
  });

  it("renders text as prose and a tool+result as one flat line", () => {
    useRunsStore.setState({ liveByStage: { st1: [
      { kind: "text", text: "Inspecting the changes." },
      { kind: "tool", tool: "Read", hint: "src/auth.rs" },
      { kind: "tool_result", ok: true, detail: "142 lines" },
    ] } });
    render(<StageFocus stage={baseStage} workspacePath="/tmp" />);
    expect(screen.getByText("Inspecting the changes.")).toBeInTheDocument();
    expect(screen.getByText("Read")).toBeInTheDocument();          // tool name
    expect(screen.getByText("src/auth.rs")).toBeInTheDocument();   // hint
    expect(screen.getByText(/142 lines/)).toBeInTheDocument();     // result detail
    // The old role-verb pulse is retired — the inline Player narrates instead
    // (last entry is a settled tool_result → back to thought).
    expect(screen.getByText("Thinking…")).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("§");          // the glyph is retired
  });

  it("a First build's first stage says its boundary is being proven, then shows the proof (#1318)", () => {
    const pending = { ...baseStage, status: "pending" };
    const { rerender } = render(<StageFocus stage={pending} workspacePath="/tmp" boundaryPending />);
    expect(screen.getByText("testing the sandbox before the crew starts…")).toBeInTheDocument();
    useRunsStore.setState({ liveByStage: { st1: [
      { kind: "boundary", proven: true, at: "2026-11-29T14:02:11Z", profile: "ab", probes: [
        { probe: "connect", label: "connect to the internet", outcome: "refused", at: "2026-11-29T14:02:11Z" },
      ] },
    ] } });
    rerender(<StageFocus stage={pending} workspacePath="/tmp" boundaryPending={false} />);
    expect(screen.getByText("Proven before the crew starts.")).toBeInTheDocument();
    expect(screen.queryByText("testing the sandbox before the crew starts…")).not.toBeInTheDocument();
  });

  it("shows one waiting indicator before the first entry: the inline Player", () => {
    render(<StageFocus stage={baseStage} workspacePath="/tmp" />);
    // No second, mono waiting row — the run-track card's live line says it (#586).
    expect(screen.queryByText(/first tool call/i)).not.toBeInTheDocument();
    expect(document.querySelector('[data-tour="direct-focus-waiting"]')).toBeNull();
    expect(screen.getAllByText("Thinking…")).toHaveLength(1);
    const player = screen.getByText("Thinking…").closest("[data-placement]")!;
    expect(player.getAttribute("data-placement")).toBe("inline");
    // Docked at the journal's tail, in the same scroll flow — not pinned to the canvas bottom.
    const scroller = player.closest(".overflow-auto")!;
    expect(scroller).not.toBeNull();
    expect(scroller.contains(player)).toBe(true);
    expect(scroller.lastElementChild).toBe(player);
    expect(player.className).not.toMatch(/\babsolute\b/);
    // No bottom wash or Player padding left behind.
    expect(scroller.className).not.toContain("pb-[96px]");
  });

  it("keeps the gate's Waiting for you under the header, not below the artifact's diff", async () => {
    vi.mocked(ipc.getGitDiff).mockResolvedValue(
      ["diff --git a/src/a.ts b/src/a.ts", "--- a/src/a.ts", "+++ b/src/a.ts", "@@ -1 +1 @@", "-old line", "+new line"].join("\n"),
    );
    useRunsStore.setState({ liveByStage: { st1: [{ kind: "tool", tool: "Edit", hint: "src/a.ts" }] } });
    const artifact = JSON.stringify({ kind: "note", text: "hand-off text", refsWorktree: true });
    render(
      <StageFocus
        stage={{ ...baseStage, status: "awaiting_checkpoint", checkpoint: true, artifact }}
        workspacePath="/tmp"
      />,
    );
    const diffLine = await screen.findByText("+new line");
    const scroller = screen.getByText(/hand-off text/).closest(".overflow-auto")!;
    expect(scroller.contains(diffLine)).toBe(true); // the live diff renders in the scroller
    vi.mocked(ipc.getGitDiff).mockResolvedValue("");
    const player = screen.getByText("Waiting for you").closest("[data-placement]")!;
    // Outside the scroller, ahead of it — never its last child after the diff, never pinned.
    expect(scroller.contains(player)).toBe(false);
    expect(player.compareDocumentPosition(scroller) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(player.className).not.toMatch(/\babsolute\b/);
  });

  it("a gate's text artifact reads as a document the director can comment on (#957)", () => {
    const parkedRun = {
      id: "r1", workspaceId: "w1", pipelineId: "p", task: "t", status: "running",
      costUsd: 0, baselineUsd: 0, referenceModel: null, linkedIssueKey: null,
      createdAt: "t", finishedAt: null, budgetUsd: null, detached: false,
    } as any;
    const artifact = JSON.stringify({ kind: "plan", text: "## Steps\n\n1. Add the column" });
    const gate = { ...baseStage, status: "awaiting_checkpoint", checkpoint: true, startedAt: "t", artifact };
    const { rerender } = render(<StageFocus stage={gate} workspacePath="/tmp" run={parkedRun} runBlocked />);
    const doc = document.querySelector('[data-tour="direct-gate-document"]')!;
    expect(doc).not.toBeNull();
    expect(doc.querySelector("h2")?.textContent).toBe("Steps"); // rendered, not raw Markdown
    expect(screen.getByText("Select a passage, then Comment. From the keyboard: ↑ ↓ and ⏎.")).toBeInTheDocument();
    // Once decided, the same artifact is read-only text again.
    rerender(<StageFocus stage={{ ...gate, status: "done" }} workspacePath="/tmp" run={parkedRun} />);
    expect(document.querySelector('[data-tour="direct-gate-document"]')).toBeNull();
  });

  it("puts a budget-parked stage's Player under the header too", () => {
    useRunsStore.setState({ liveByStage: { st1: [{ kind: "notice", text: "budget reached" }] } });
    render(<StageFocus stage={{ ...baseStage, status: "awaiting_checkpoint" }} workspacePath="/tmp" />);
    const scroller = screen.getByText(/budget reached/).closest(".overflow-auto")!;
    expect(scroller.contains(screen.getByText("Waiting for you"))).toBe(false);
  });

  it("an aborted run's checkpoint stage shows the abort, not \"Waiting for you\" (#844)", () => {
    const parkedRun = {
      id: "r1", workspaceId: "w1", pipelineId: "p", task: "t", status: "running",
      costUsd: 0, baselineUsd: 0, referenceModel: null, linkedIssueKey: null,
      createdAt: "t", finishedAt: null, budgetUsd: null, detached: false,
    } as any;
    const gate = { ...baseStage, status: "awaiting_checkpoint", checkpoint: true, startedAt: "t" };
    const { rerender } = render(<StageFocus stage={gate} workspacePath="/tmp" run={parkedRun} runBlocked />);
    expect(screen.getByText("Waiting for you")).toBeInTheDocument();
    expect(screen.queryByTestId("stage-aborted")).not.toBeInTheDocument();
    rerender(<StageFocus stage={gate} workspacePath="/tmp" run={{ ...parkedRun, status: "aborted" }} />);
    expect(screen.queryByText("Waiting for you")).not.toBeInTheDocument();
    expect(screen.getByTestId("stage-aborted").textContent).toMatch(/aborted/);
  });

  it("plays the done beat where the Player was when the stage finishes with an artifact", () => {
    useRunsStore.setState({ liveByStage: { st1: [{ kind: "text", text: "wrapping up" }] } });
    const { container, rerender } = render(<StageFocus stage={baseStage} workspacePath="/tmp" />);
    const artifact = JSON.stringify({ kind: "note", text: "final artifact text" });
    rerender(<StageFocus stage={{ ...baseStage, status: "done", artifact }} workspacePath="/tmp" />);
    const beat = container.querySelector(".octo-mascot--pushed-beat");
    expect(beat).not.toBeNull();
    expect(beat!.closest(".overflow-auto")).not.toBeNull();
  });

  it("fills the journal slot once the first entry lands", () => {
    useRunsStore.setState({ liveByStage: { st1: [{ kind: "tool", tool: "Read", hint: "src/a.ts" }] } });
    render(<StageFocus stage={baseStage} workspacePath="/tmp" />);
    expect(screen.getByText("src/a.ts")).toBeInTheDocument();
  });

  it("keeps the idle empty state on a stage that isn't running", () => {
    render(<StageFocus stage={{ ...baseStage, status: "pending" }} workspacePath="/tmp" />);
    expect(screen.getByText("Nothing produced yet.")).toBeInTheDocument();
  });

  it("narrates the live tool in the inline Player while running", () => {
    useRunsStore.setState({ liveByStage: { st1: [{ kind: "tool", tool: "Grep", hint: "" }] } });
    render(<StageFocus stage={baseStage} workspacePath="/tmp" />);
    expect(screen.getByText("Searching…")).toBeInTheDocument();
  });

  it("renders a designed error banner plus the journal at full opacity on failure", () => {
    useRunsStore.setState({ liveByStage: { st1: [{ kind: "text", text: "evidence line" }] } });
    const { container } = render(
      <StageFocus stage={{ ...baseStage, status: "failed", error: "agent exploded" }} workspacePath="/tmp" />,
    );
    expect(screen.getByText("stage halted")).toBeInTheDocument();
    expect(screen.getByText("agent exploded")).toBeInTheDocument();
    expect(screen.getByText("evidence line")).toBeInTheDocument(); // journal is evidence…
    expect(container.querySelector(".opacity-70")).toBeNull();     // …shown at full opacity
  });

  it("pins the failed banner to the top of the scroll container, opaque (F2)", () => {
    render(
      <StageFocus stage={{ ...baseStage, status: "failed", error: "agent exploded" }} workspacePath="/tmp" />,
    );
    const banner = screen.getByText("stage halted").closest(".sticky");
    expect(banner).not.toBeNull(); // sticky wrapper exists
    expect(banner!.className).toContain("top-0");
    expect(banner!.className).toContain("z-10");
    // Opaque layer under the rouge tint so scrolled journal lines never show
    // through: the focus card's own ground (#1352).
    expect(banner!.className).toContain("bg-octo-panel");
  });

  it("says what to do when no stage is picked", () => {
    render(<StageFocus stage={null} workspacePath="/tmp" />);
    expect(screen.getByText("Pick a stage above to see its work.")).toBeInTheDocument();
  });

  it("keeps the work journal reachable on a done stage with an artifact (collapsed drawer)", async () => {
    const { fireEvent } = await import("@testing-library/react");
    useRunsStore.setState({ liveByStage: { st1: [
      { kind: "text", text: "history line one" },
      { kind: "tool", tool: "Edit", hint: "src/x.rs" },
      { kind: "tool_result", ok: true, detail: "3 lines" },
    ] } });
    const artifact = JSON.stringify({ kind: "note", text: "final artifact text" });
    render(<StageFocus stage={{ ...baseStage, status: "done", artifact }} workspacePath="/tmp" />);

    expect(screen.getByText("final artifact text")).toBeInTheDocument();
    // The drawer toggle is present and collapsed (content inert via Reveal).
    const toggle = screen.getByRole("button", { name: /work journal/i });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("history line one").closest('[aria-hidden="true"]')).not.toBeNull();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("history line one").closest('[aria-hidden="true"]')).toBeNull();
    expect(screen.getByText("Edit")).toBeInTheDocument();
  });

  it("renders the journal in idle mode so a budget-parked stage shows its notice", () => {
    // awaiting_checkpoint + never started + no artifact = budget-parked; its
    // only content is the run://log notice — it must be visible, not
    // "Nothing produced yet."
    useRunsStore.setState({ liveByStage: { st1: [
      { kind: "notice", text: "budget reached — $0.02 of $0.01 spent" },
    ] } });
    render(<StageFocus stage={{ ...baseStage, status: "awaiting_checkpoint" }} workspacePath="/tmp" />);
    expect(screen.getByText(/budget reached/)).toBeInTheDocument();
    expect(screen.queryByText("Nothing produced yet.")).not.toBeInTheDocument();
  });

  it("shows no journal drawer when a done stage has no live entries", () => {
    const artifact = JSON.stringify({ kind: "note", text: "final artifact text" });
    render(<StageFocus stage={{ ...baseStage, status: "done", artifact }} workspacePath="/tmp" />);
    expect(screen.queryByRole("button", { name: /work journal/i })).not.toBeInTheDocument();
  });

  it("shows the stage's context reading in the header, toned, running or finished (#895)", () => {
    const { container, rerender } = render(
      <StageFocus stage={{ ...baseStage, contextTokens: 120_000, contextWindow: 200_000 }} workspacePath="/tmp" />,
    );
    const ctx = () => container.querySelector('[data-tour="direct-focus-context"]');
    expect(ctx()).toHaveTextContent("ctx 120k / 200k");
    expect(ctx()).toHaveClass("text-octo-mute");
    rerender(
      <StageFocus stage={{ ...baseStage, contextTokens: 194_000, contextWindow: 200_000 }} workspacePath="/tmp" />,
    );
    expect(ctx()).toHaveClass("text-octo-rouge");
    // A finished stage keeps its final reading here.
    rerender(
      <StageFocus
        stage={{ ...baseStage, status: "done", artifact: JSON.stringify({ kind: "note", text: "ok" }), contextTokens: 140_000, contextWindow: 200_000 }}
        workspacePath="/tmp"
      />,
    );
    // Past 80% of where a 200K stage compacts, near 167K (#1448).
    expect(ctx()).toHaveTextContent("ctx 140k / 200k");
    expect(ctx()).toHaveClass("text-octo-warning");
  });

  it("says where Claude Code compacts a 1M stage and tones the reading against it (#1422)", () => {
    const { container, rerender } = render(
      <StageFocus
        stage={{ ...baseStage, contextTokens: 330_000, contextWindow: 1_000_000, compactAt: 400_000, compactCertain: true }}
        workspacePath="/tmp"
      />,
    );
    const ctx = () => container.querySelector('[data-tour="direct-focus-context"]');
    const note = () => container.querySelector('[data-tour="direct-focus-compact"]');
    expect(ctx()).toHaveTextContent("ctx 330k / 1M");
    expect(ctx()).toHaveClass("text-octo-warning");
    expect(note()).toHaveTextContent("compacts near 400k");
    // A live reading whose point is still rolling out.
    useRunsStore.setState({
      liveContextByStage: { st1: { contextTokens: 120_000, contextWindow: 1_000_000, compactAt: 400_000, compactCertain: false } },
    });
    rerender(<StageFocus stage={{ ...baseStage }} workspacePath="/tmp" />);
    expect(ctx()).toHaveClass("text-octo-mute");
    expect(note()).toHaveTextContent("may compact near 400k");
    // No point: no note, and the window decides the tone.
    useRunsStore.setState({ liveContextByStage: {} });
    rerender(<StageFocus stage={{ ...baseStage, contextTokens: 330_000, contextWindow: 1_000_000 }} workspacePath="/tmp" />);
    expect(ctx()).toHaveClass("text-octo-mute");
    expect(note()).toBeNull();
  });

  it("drops the note once a reading runs clearly past the point, live and on reload alike (#1422)", () => {
    // The row as `get_run` read it while the stage was short of its point.
    const row = { ...baseStage, contextTokens: 390_000, contextWindow: 1_000_000, compactAt: 400_000, compactCertain: false };
    const { container, rerender } = render(<StageFocus stage={row} workspacePath="/tmp" />);
    const ctx = () => container.querySelector('[data-tour="direct-focus-context"]');
    const note = () => container.querySelector('[data-tour="direct-focus-compact"]');
    expect(ctx()).toHaveClass("text-octo-rouge");
    expect(note()).toHaveTextContent("may compact near 400k");
    // The stage ran on without compacting: the backend sends the next
    // reading without the point (`ContextWatch::compaction_point`), and that
    // live reading wins over the older row.
    useRunsStore.getState().applyContext("r1", "st1", 700_000, 1_000_000, { compactAt: null, compactCertain: null });
    rerender(<StageFocus stage={row} workspacePath="/tmp" />);
    expect(ctx()).toHaveTextContent("ctx 700k / 1M");
    expect(ctx()).toHaveClass("text-octo-mute");
    expect(ctx()!.getAttribute("title")).not.toContain("compact");
    expect(note()).toBeNull();
    // A reload reads the row, which no longer keeps the point either.
    useRunsStore.setState({ liveContextByStage: {} });
    rerender(
      <StageFocus stage={{ ...row, contextTokens: 700_000, compactAt: null, compactCertain: null }} workspacePath="/tmp" />,
    );
    expect(ctx()).toHaveTextContent("ctx 700k / 1M");
    expect(note()).toBeNull();
  });

  it("prefers the newest live reading, and hides a pending stage's or an over-window one (#895)", () => {
    useRunsStore.setState({ liveContextByStage: { st1: { contextTokens: 180_000, contextWindow: 200_000 } } });
    const { container, rerender } = render(
      <StageFocus stage={{ ...baseStage, contextTokens: 120_000, contextWindow: 200_000 }} workspacePath="/tmp" />,
    );
    const ctx = () => container.querySelector('[data-tour="direct-focus-context"]');
    expect(ctx()).toHaveTextContent("ctx 180k / 200k");
    useRunsStore.setState({ liveContextByStage: {} });
    rerender(<StageFocus stage={{ ...baseStage, status: "pending", contextTokens: 120_000, contextWindow: 200_000 }} workspacePath="/tmp" />);
    expect(ctx()).toBeNull();
    rerender(<StageFocus stage={{ ...baseStage, contextTokens: 400_000, contextWindow: 200_000 }} workspacePath="/tmp" />);
    expect(ctx()).toBeNull();
  });

  it("hides the context reading when the model's window is unknown (#895)", () => {
    const { container } = render(
      <StageFocus stage={{ ...baseStage, contextTokens: 142_000, contextWindow: null }} workspacePath="/tmp" />,
    );
    expect(container.querySelector('[data-tour="direct-focus-context"]')).toBeNull();
    expect(container.textContent).not.toMatch(/ctx /);
  });

  it("shows the stage's cost in the header in ivory, leaving brass to the role eyebrow (#1017)", () => {
    render(<StageFocus stage={{ ...baseStage, costUsd: 0.08 }} workspacePath="/tmp" />);
    const cost = screen.getByText("$0.08");
    expect(cost).toHaveClass("text-octo-ivory", "octo-tabular");
    expect(cost).not.toHaveClass("text-octo-brass");
  });

  it("says in the header how many tool calls Claude Code refused, in amber (#893)", () => {
    const artifact = JSON.stringify({ kind: "diff", text: "done" });
    const { rerender } = render(
      <StageFocus stage={{ ...baseStage, status: "done", artifact, refusedCalls: 1 }} workspacePath="/tmp" />,
    );
    const note = screen.getByText("1 tool call refused");
    expect(note).toHaveClass("text-octo-warning");
    expect(note.getAttribute("data-tour")).toBe("direct-focus-refused");
    rerender(<StageFocus stage={{ ...baseStage, status: "done", artifact, refusedCalls: 0 }} workspacePath="/tmp" />);
    expect(screen.queryByText(/tool calls? refused/)).not.toBeInTheDocument();
  });

  it("puts what the stage ran above its hand-off, and hides it while it runs again (#1483)", () => {
    const artifact = JSON.stringify({ kind: "diff", text: "Tests pass." });
    const evidence = { checks: [], unbacked: [{ class: "test" as const, state: "not_run" as const }] };
    const { container, rerender } = render(
      <StageFocus stage={{ ...baseStage, status: "done", artifact, evidence }} workspacePath="/tmp" />,
    );
    expect(container.querySelector('[data-tour="direct-focus-evidence"]')).toHaveTextContent("tests — claimed, not run");
    rerender(<StageFocus stage={{ ...baseStage, status: "running", artifact, evidence }} workspacePath="/tmp" />);
    expect(container.querySelector('[data-tour="direct-focus-evidence"]')).toBeNull();
  });

  it("hides a previous attempt's refused count while the stage runs again or an abort cut it (#893)", () => {
    const { rerender } = render(
      <StageFocus stage={{ ...baseStage, status: "running", refusedCalls: 3 }} workspacePath="/tmp" />,
    );
    expect(screen.queryByText(/tool calls? refused/)).not.toBeInTheDocument();
    const abortedRun = {
      id: "r1", workspaceId: "w1", pipelineId: "p", task: "t", status: "aborted",
      costUsd: 0, baselineUsd: 0, referenceModel: null, linkedIssueKey: null,
      createdAt: "t", finishedAt: "t", budgetUsd: null, detached: false,
    } as any;
    rerender(
      <StageFocus
        stage={{ ...baseStage, status: "awaiting_checkpoint", refusedCalls: 3 }}
        workspacePath="/tmp"
        run={abortedRun}
      />,
    );
    expect(screen.queryByText(/tool calls? refused/)).not.toBeInTheDocument();
  });
});

const archiveRow = {
  id: "it1", runId: "r1", stageId: "st1", iteration: 1, role: "code_review",
  agentModel: "haiku", status: "done",
  artifact: JSON.stringify({ kind: "note", text: "first attempt artifact" }),
  error: null, costUsd: 0.07, inputTokens: 10, outputTokens: 20,
  closingFeedback: "needs more tests", createdAt: "t", diffSnapshot: null,
};

describe("StageFocus iteration navigation (D5)", () => {
  beforeEach(() => {
    useRunsStore.setState({ liveByStage: {} });
    vi.mocked(ipc.getStageLog).mockResolvedValue([]);
    vi.mocked(ipc.listStageIterations).mockResolvedValue([]);
  });

  it("hides the attempt nav when the stage has no archived iterations", async () => {
    const artifact = JSON.stringify({ kind: "note", text: "current artifact text" });
    render(<StageFocus stage={{ ...baseStage, status: "done", artifact }} workspacePath="/tmp" />);
    await waitFor(() => expect(ipc.listStageIterations).toHaveBeenCalledWith("st1"));
    expect(screen.queryByText(/attempt/)).not.toBeInTheDocument();
  });

  it("shows the nav at the current attempt and walks back to the archived one", async () => {
    vi.mocked(ipc.listStageIterations).mockResolvedValue([archiveRow]);
    vi.mocked(ipc.getStageLog).mockResolvedValue([
      { kind: "text", text: "old journal line" },
      { kind: "reset" },
      { kind: "text", text: "new journal line" },
    ]);
    const artifact = JSON.stringify({ kind: "note", text: "current artifact text" });
    render(<StageFocus stage={{ ...baseStage, status: "done", artifact }} workspacePath="/tmp" />);

    // Default = current attempt (M+1 = 2 of 2), current body shown.
    expect(await screen.findByText("attempt 2 of 2")).toBeInTheDocument();
    expect(screen.getByText("current artifact text")).toBeInTheDocument();
    const prev = screen.getByRole("button", { name: "Previous attempt" });
    const next = screen.getByRole("button", { name: "Next attempt" });
    expect(next).toBeDisabled();

    // ‹ — archived attempt 1: eyebrow, artifact, cost, closing feedback, its journal segment.
    fireEvent.click(prev);
    expect(screen.getByText("attempt 1 of 2")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText("archived attempt")).toBeInTheDocument());
    expect(screen.getByText("first attempt artifact")).toBeInTheDocument();
    expect(screen.getByText("$0.07")).toBeInTheDocument();
    expect(screen.getByText("sent back with")).toBeInTheDocument();
    expect(screen.getByText("needs more tests")).toBeInTheDocument();
    expect(screen.getByText("old journal line")).toBeInTheDocument(); // segment 0
    expect(screen.queryByText("current artifact text")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Previous attempt" })).toBeDisabled();

    // › — back to the current attempt.
    fireEvent.click(screen.getByRole("button", { name: "Next attempt" }));
    expect(screen.getByText("attempt 2 of 2")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText("current artifact text")).toBeInTheDocument());
    expect(screen.queryByText("archived attempt")).not.toBeInTheDocument();
  });

  it("shows the archived error in the rouge banner style for a failed attempt", async () => {
    vi.mocked(ipc.listStageIterations).mockResolvedValue([
      { ...archiveRow, status: "failed", artifact: null, error: "attempt exploded", closingFeedback: null },
    ]);
    const artifact = JSON.stringify({ kind: "note", text: "current artifact text" });
    render(<StageFocus stage={{ ...baseStage, status: "done", artifact }} workspacePath="/tmp" />);
    fireEvent.click(await screen.findByRole("button", { name: "Previous attempt" }));
    await waitFor(() => expect(screen.getByText("attempt exploded")).toBeInTheDocument());
    expect(screen.getByText("stage halted")).toBeInTheDocument();
    expect(screen.queryByText("sent back with")).not.toBeInTheDocument();
  });
});

const snapshotDiff = [
  "diff --git a/src/foo.ts b/src/foo.ts",
  "--- a/src/foo.ts",
  "+++ b/src/foo.ts",
  "@@ -1,2 +1,3 @@",
  " keep",
  "+added by stage",
].join("\n");

describe("StageFocus diff snapshots", () => {
  beforeEach(() => {
    useRunsStore.setState({ liveByStage: {} });
    vi.mocked(ipc.getGitDiff).mockClear();
    vi.mocked(ipc.getStageLog).mockResolvedValue([]);
    vi.mocked(ipc.listStageIterations).mockResolvedValue([]);
  });

  const worktreeArtifact = JSON.stringify({
    kind: "diff", text: "implemented it", refsWorktree: true,
  });

  it("renders the snapshot with its label and never fetches the live diff", async () => {
    render(
      <StageFocus
        stage={{ ...baseStage, status: "done", artifact: worktreeArtifact, diffSnapshot: snapshotDiff }}
        workspacePath="/tmp"
      />,
    );
    expect(screen.getByText("worktree when this stage finished")).toBeInTheDocument();
    expect(screen.getByText("src/foo.ts")).toBeInTheDocument();      // DiffViewer file header
    expect(screen.getByText("+added by stage")).toBeInTheDocument(); // DiffViewer body line
    await waitFor(() => expect(ipc.listStageIterations).toHaveBeenCalledWith("st1"));
    expect(ipc.getGitDiff).not.toHaveBeenCalled();
  });

  it("falls back to the live diff fetch when the snapshot is null (legacy runs)", async () => {
    render(
      <StageFocus
        stage={{ ...baseStage, status: "done", artifact: worktreeArtifact, diffSnapshot: null }}
        workspacePath="/tmp"
      />,
    );
    await waitFor(() => expect(ipc.getGitDiff).toHaveBeenCalledWith("/tmp"));
    expect(screen.queryByText("worktree when this stage finished")).not.toBeInTheDocument();
  });

  it("shows a failed stage's snapshot beneath the error banner", () => {
    render(
      <StageFocus
        stage={{ ...baseStage, status: "failed", error: "agent exploded", diffSnapshot: snapshotDiff }}
        workspacePath="/tmp"
      />,
    );
    expect(screen.getByText("stage halted")).toBeInTheDocument();
    expect(screen.getByText("worktree when this stage finished")).toBeInTheDocument();
    expect(screen.getByText("src/foo.ts")).toBeInTheDocument();
    expect(ipc.getGitDiff).not.toHaveBeenCalled();
  });

  it("renders an archived attempt's own snapshot beneath its artifact", async () => {
    vi.mocked(ipc.listStageIterations).mockResolvedValue([
      { ...archiveRow, diffSnapshot: snapshotDiff },
    ]);
    const artifact = JSON.stringify({ kind: "note", text: "current artifact text" });
    render(<StageFocus stage={{ ...baseStage, status: "done", artifact }} workspacePath="/tmp" />);
    fireEvent.click(await screen.findByRole("button", { name: "Previous attempt" }));
    await waitFor(() => expect(screen.getByText("first attempt artifact")).toBeInTheDocument());
    expect(screen.getByText("worktree when this stage finished")).toBeInTheDocument();
    expect(screen.getByText("src/foo.ts")).toBeInTheDocument();
    expect(screen.getByText("+added by stage")).toBeInTheDocument();
  });
});

describe("StageFocus journal hydration (D1)", () => {
  beforeEach(() => {
    useRunsStore.setState({ liveByStage: {} });
    vi.mocked(ipc.getStageLog).mockResolvedValue([]);
    vi.mocked(ipc.listStageIterations).mockResolvedValue([]);
  });

  it("hydrates a terminal stage's empty journal with the current log segment", async () => {
    vi.mocked(ipc.getStageLog).mockResolvedValue([
      { kind: "text", text: "a" },
      { kind: "reset" },
      { kind: "text", text: "b" },
      { kind: "text", text: "c" },
    ]);
    const artifact = JSON.stringify({ kind: "note", text: "current artifact text" });
    render(<StageFocus stage={{ ...baseStage, status: "done", artifact }} workspacePath="/tmp" />);
    await waitFor(() =>
      expect(useRunsStore.getState().getLiveEntries("st1")).toEqual([
        { kind: "text", text: "b" },
        { kind: "text", text: "c" },
      ]),
    );
    // The drawer now works after a reload.
    expect(screen.getByRole("button", { name: /work journal/i })).toBeInTheDocument();
  });

  it("never clobbers an already-populated journal", async () => {
    useRunsStore.setState({ liveByStage: { st1: [{ kind: "text", text: "live line" }] } });
    vi.mocked(ipc.getStageLog).mockResolvedValue([{ kind: "text", text: "stale persisted" }]);
    const artifact = JSON.stringify({ kind: "note", text: "current artifact text" });
    render(<StageFocus stage={{ ...baseStage, status: "done", artifact }} workspacePath="/tmp" />);
    await waitFor(() => expect(ipc.getStageLog).toHaveBeenCalledWith("st1"));
    expect(useRunsStore.getState().getLiveEntries("st1")).toEqual([
      { kind: "text", text: "live line" },
    ]);
  });

  it("hydrates a stage an abort froze at running (#891)", async () => {
    vi.mocked(ipc.getStageLog).mockResolvedValue([{ kind: "text", text: "persisted" }]);
    const abortedRun = {
      id: "r1", workspaceId: "w1", pipelineId: "p", task: "t", status: "aborted",
      costUsd: 0, baselineUsd: 0, referenceModel: null, linkedIssueKey: null,
      createdAt: "t", finishedAt: "t", budgetUsd: null, detached: false,
    } as any;
    render(<StageFocus stage={baseStage} workspacePath="/tmp" run={abortedRun} />);
    await waitFor(() =>
      expect(useRunsStore.getState().getLiveEntries("st1")).toEqual([{ kind: "text", text: "persisted" }]),
    );
  });

  it("does not hydrate a running stage from the persisted log", async () => {
    vi.mocked(ipc.getStageLog).mockResolvedValue([{ kind: "text", text: "persisted" }]);
    render(<StageFocus stage={baseStage} workspacePath="/tmp" />);
    await waitFor(() => expect(ipc.getStageLog).toHaveBeenCalledWith("st1"));
    expect(useRunsStore.getState().getLiveEntries("st1")).toEqual([]);
  });
});

const runningRun = {
  id: "r1", workspaceId: "w1", pipelineId: "p1", task: "t", status: "running",
  costUsd: 0, baselineUsd: 0, referenceModel: null, linkedIssueKey: null,
  createdAt: "t", finishedAt: null, budgetUsd: null,
  detached: false,
} as any;
const pausedRun = { ...runningRun, status: "paused" };
const completedRun = { ...runningRun, status: "completed" };

const pendingStage = { ...baseStage, status: "pending", startedAt: null, checkpoint: false };
const doneStage = {
  ...baseStage, status: "done", startedAt: "t", finishedAt: "t",
  artifact: JSON.stringify({ kind: "note", text: "done text" }),
};
const failedStage = { ...baseStage, status: "failed", error: "boom" };

describe("StageFocus director controls", () => {
  beforeEach(() => {
    useRunsStore.setState({ liveByStage: {} });
    vi.mocked(ipc.getStageLog).mockResolvedValue([]);
    vi.mocked(ipc.listStageIterations).mockResolvedValue([]);
  });

  it("shows the gate toggle and edit button for a pending stage on a live run", () => {
    render(
      <StageFocus
        stage={pendingStage}
        workspacePath="/tmp"
        run={runningRun}
        onUpdateStage={vi.fn()}
        onRerunFromStage={vi.fn()}
      />,
    );
    expect(screen.getByRole("switch", { name: /approval gate/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit stage" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Re-run from here" })).not.toBeInTheDocument();
  });

  it("hides director controls once the stage has started, even though it's still 'pending'", () => {
    render(
      <StageFocus
        stage={{ ...pendingStage, startedAt: "t" }}
        workspacePath="/tmp"
        run={runningRun}
        onUpdateStage={vi.fn()}
      />,
    );
    expect(screen.queryByRole("switch", { name: /approval gate/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Edit stage" })).not.toBeInTheDocument();
  });

  it("hides director controls entirely without a run (read-only callers)", () => {
    render(<StageFocus stage={pendingStage} workspacePath="/tmp" />);
    expect(screen.queryByRole("switch", { name: /approval gate/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Edit stage" })).not.toBeInTheDocument();
  });

  it("hides director controls once the run has finished", () => {
    render(
      <StageFocus
        stage={pendingStage}
        workspacePath="/tmp"
        run={completedRun}
        onUpdateStage={vi.fn()}
      />,
    );
    expect(screen.queryByRole("switch", { name: /approval gate/i })).not.toBeInTheDocument();
  });

  it("shows Re-run from here for a done stage once the run is paused", () => {
    render(<StageFocus stage={doneStage} workspacePath="/tmp" run={pausedRun} onRerunFromStage={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Re-run from here" })).toBeInTheDocument();
  });

  it("shows Re-run from here for a failed stage once the run is completed", () => {
    render(<StageFocus stage={failedStage} workspacePath="/tmp" run={completedRun} onRerunFromStage={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Re-run from here" })).toBeInTheDocument();
  });

  it("does not offer Re-run while the run is actively running", () => {
    render(<StageFocus stage={doneStage} workspacePath="/tmp" run={runningRun} onRerunFromStage={vi.fn()} />);
    expect(screen.queryByRole("button", { name: "Re-run from here" })).not.toBeInTheDocument();
  });

  it("toggling the gate calls onUpdateStage with the flipped checkpoint", () => {
    const onUpdateStage = vi.fn().mockResolvedValue(undefined);
    render(<StageFocus stage={pendingStage} workspacePath="/tmp" run={runningRun} onUpdateStage={onUpdateStage} />);
    fireEvent.click(screen.getByRole("switch", { name: /approval gate/i }));
    expect(onUpdateStage).toHaveBeenCalledWith({ checkpoint: true });
  });

  it("surfaces a rejected gate toggle as an inline error instead of failing silently", async () => {
    const onUpdateStage = vi.fn().mockRejectedValue(new Error("stage already started"));
    render(<StageFocus stage={pendingStage} workspacePath="/tmp" run={runningRun} onUpdateStage={onUpdateStage} />);
    fireEvent.click(screen.getByRole("switch", { name: /approval gate/i }));
    expect(await screen.findByText("stage already started")).toBeInTheDocument();
  });

  it("opens the edit modal pre-filled and saves the patch", async () => {
    const onUpdateStage = vi.fn().mockResolvedValue(undefined);
    render(
      <StageFocus
        stage={{ ...pendingStage, instructions: "old text", agentModel: "haiku", maxIterations: 25 }}
        workspacePath="/tmp"
        run={runningRun}
        onUpdateStage={onUpdateStage}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit stage" }));
    const textarea = screen.getByDisplayValue("old text");
    fireEvent.change(textarea, { target: { value: "new text" } });
    fireEvent.click(screen.getByRole("button", { name: "Save these changes" }));
    await waitFor(() =>
      expect(onUpdateStage).toHaveBeenCalledWith(
        expect.objectContaining({ instructions: "new text", agentModel: "haiku", maxIterations: 25 }),
      ),
    );
  });

  it("shows an inline error banner in the modal when saving is rejected", async () => {
    const onUpdateStage = vi.fn().mockRejectedValue(new Error("only stages that haven't begun can be edited"));
    render(<StageFocus stage={pendingStage} workspacePath="/tmp" run={runningRun} onUpdateStage={onUpdateStage} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit stage" }));
    fireEvent.click(screen.getByRole("button", { name: "Save these changes" }));
    expect(await screen.findByText("only stages that haven't begun can be edited")).toBeInTheDocument();
  });

  it("shows the loop-mode control only for a stage that actually loops", () => {
    render(
      <StageFocus
        stage={{ ...pendingStage, loopTargetPosition: 0, loopMaxIterations: 3 }}
        workspacePath="/tmp"
        run={runningRun}
        onUpdateStage={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit stage" }));
    expect(screen.getByText("Loop mode")).toBeInTheDocument();
  });

  it("omits the loop-mode control for a non-looping stage", () => {
    render(<StageFocus stage={pendingStage} workspacePath="/tmp" run={runningRun} onUpdateStage={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit stage" }));
    expect(screen.queryByText("Loop mode")).not.toBeInTheDocument();
  });

  it("re-run needs an inline confirm before calling onRerunFromStage", () => {
    const onRerunFromStage = vi.fn().mockResolvedValue(undefined);
    render(<StageFocus stage={doneStage} workspacePath="/tmp" run={pausedRun} onRerunFromStage={onRerunFromStage} />);
    fireEvent.click(screen.getByRole("button", { name: "Re-run from here" }));
    expect(screen.getByText(/discards results from this stage onward/)).toBeInTheDocument();
    expect(onRerunFromStage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Re-run · discards downstream" }));
    expect(onRerunFromStage).toHaveBeenCalled();
  });

  it("cancelling the re-run confirm does not call onRerunFromStage", () => {
    const onRerunFromStage = vi.fn();
    render(<StageFocus stage={doneStage} workspacePath="/tmp" run={pausedRun} onRerunFromStage={onRerunFromStage} />);
    fireEvent.click(screen.getByRole("button", { name: "Re-run from here" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onRerunFromStage).not.toHaveBeenCalled();
  });

  it("surfaces a rejected re-run as an inline error instead of failing silently", async () => {
    const onRerunFromStage = vi.fn().mockRejectedValue(
      new Error("this run is executing — stop the current stage first"),
    );
    render(<StageFocus stage={doneStage} workspacePath="/tmp" run={pausedRun} onRerunFromStage={onRerunFromStage} />);
    fireEvent.click(screen.getByRole("button", { name: "Re-run from here" }));
    fireEvent.click(screen.getByRole("button", { name: "Re-run · discards downstream" }));
    expect(await screen.findByText("this run is executing — stop the current stage first")).toBeInTheDocument();
  });

  // ── Round 2: re-run after changes, failed/parked runs, gate-parked edits ──

  it("shows Re-run from here for a done stage on a FAILED run", () => {
    render(
      <StageFocus stage={doneStage} workspacePath="/tmp" run={{ ...runningRun, status: "failed" }} onRerunFromStage={vi.fn()} />,
    );
    expect(screen.getByRole("button", { name: "Re-run from here" })).toBeInTheDocument();
  });

  it("shows Re-run from here on a running run that is PARKED at a checkpoint (runBlocked)", () => {
    render(
      <StageFocus stage={doneStage} workspacePath="/tmp" run={runningRun} runBlocked onRerunFromStage={vi.fn()} />,
    );
    expect(screen.getByRole("button", { name: "Re-run from here" })).toBeInTheDocument();
  });

  it("still hides Re-run while the run is actively driving (runBlocked false)", () => {
    render(
      <StageFocus stage={doneStage} workspacePath="/tmp" run={runningRun} runBlocked={false} onRerunFromStage={vi.fn()} />,
    );
    expect(screen.queryByRole("button", { name: "Re-run from here" })).not.toBeInTheDocument();
  });

  it("offers field edits — but not the gate toggle — for a budget/director-parked stage that never began", () => {
    // Pre-work parks (budget park, director pause) hold the NEXT stage with
    // neither startedAt nor an artifact; "no artifact yet" is the
    // no-work-done signal (mirrors the backend guard).
    const parked = { ...baseStage, status: "awaiting_checkpoint", startedAt: null, artifact: null, checkpoint: true };
    render(<StageFocus stage={parked} workspacePath="/tmp" run={runningRun} onUpdateStage={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Edit stage" })).toBeInTheDocument();
    expect(screen.queryByRole("switch", { name: /approval gate/i })).not.toBeInTheDocument();
  });

  it("a stage parked at its checkpoint GATE (finished work, artifact set) is not field-editable", () => {
    const gateParked = {
      ...baseStage, status: "awaiting_checkpoint", startedAt: "t",
      artifact: JSON.stringify({ kind: "note", text: "verdict", payload: null, refsWorktree: false }),
    };
    render(<StageFocus stage={gateParked} workspacePath="/tmp" run={runningRun} onUpdateStage={vi.fn()} />);
    expect(screen.queryByRole("button", { name: /Edit/ })).not.toBeInTheDocument();
  });

  it("a stage parked on an ask_director BLOCK (ran, artifact null) is not field-editable", () => {
    // A block has a null artifact but DID run (startedAt stamped) — the null
    // artifact must NOT make it read as an editable un-begun park.
    const blocked = {
      ...baseStage, status: "awaiting_checkpoint", startedAt: "t", artifact: null,
      blockedQuestions: { summary: "which db?", questions: [{ question: "PG?", whyBlocked: "", recommendedDefault: "PG" }] },
    };
    render(<StageFocus stage={blocked} workspacePath="/tmp" run={runningRun} onUpdateStage={vi.fn()} />);
    expect(screen.queryByRole("button", { name: /Edit/ })).not.toBeInTheDocument();
  });

  it("edit on a finished stage becomes Edit & re-run: saving routes the patch through onRerunFromStage", async () => {
    const onRerunFromStage = vi.fn().mockResolvedValue(undefined);
    const onUpdateStage = vi.fn();
    render(
      <StageFocus
        stage={{ ...doneStage, instructions: "old text" }}
        workspacePath="/tmp"
        run={pausedRun}
        onUpdateStage={onUpdateStage}
        onRerunFromStage={onRerunFromStage}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit & re-run stage" }));
    expect(screen.getByText(/Saving re-runs from this stage/)).toBeInTheDocument();
    fireEvent.change(screen.getByDisplayValue("old text"), { target: { value: "sharper text" } });
    fireEvent.click(screen.getByRole("button", { name: "Save & re-run from here" }));
    await waitFor(() =>
      expect(onRerunFromStage).toHaveBeenCalledWith(
        expect.objectContaining({ instructions: "sharper text" }),
      ),
    );
    expect(onUpdateStage).not.toHaveBeenCalled();
  });

  it("edit & re-run can flip the gate for the re-run via the in-modal toggle", async () => {
    const onRerunFromStage = vi.fn().mockResolvedValue(undefined);
    render(
      <StageFocus
        stage={{ ...doneStage, checkpoint: false }}
        workspacePath="/tmp"
        run={pausedRun}
        onRerunFromStage={onRerunFromStage}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit & re-run stage" }));
    fireEvent.click(screen.getByRole("switch", { name: /approval gate/i }));
    fireEvent.click(screen.getByRole("button", { name: "Save & re-run from here" }));
    await waitFor(() =>
      expect(onRerunFromStage).toHaveBeenCalledWith(expect.objectContaining({ checkpoint: true })),
    );
  });

  it("the plain quick action still re-runs with no patch", () => {
    const onRerunFromStage = vi.fn().mockResolvedValue(undefined);
    render(<StageFocus stage={doneStage} workspacePath="/tmp" run={pausedRun} onRerunFromStage={onRerunFromStage} />);
    fireEvent.click(screen.getByRole("button", { name: "Re-run from here" }));
    fireEvent.click(screen.getByRole("button", { name: "Re-run · discards downstream" }));
    expect(onRerunFromStage).toHaveBeenCalledWith();
  });
});

describe("StageFocus — Atelier, refined (#1352 PR 8)", () => {
  beforeEach(() => {
    useRunsStore.setState({ liveByStage: {}, liveContextByStage: {} });
    vi.mocked(ipc.getStageLog).mockResolvedValue([]);
    vi.mocked(ipc.listStageIterations).mockResolvedValue([]);
  });

  it("heads the card with the stage's name in sans on one line, and its role only when the name is the author's own", () => {
    const { container, rerender } = render(<StageFocus stage={baseStage} workspacePath="/tmp" />);
    // No serif title, no mono caps eyebrow in brass.
    expect(container.querySelector(".font-serif")).toBeNull();
    expect(container.querySelector(".tracking-\\[0\\.25em\\]")).toBeNull();
    expect(container.querySelector(".octo-label")).toBeNull();
    rerender(<StageFocus stage={{ ...baseStage, customName: "Check the diff" }} workspacePath="/tmp" />);
    expect(screen.getByText("Check the diff")).toHaveClass("font-semibold", "text-octo-ivory");
    expect(container.querySelector(".octo-label")).toHaveTextContent(/code.review/i);
  });

  it("toggles the gate with a switch beside the ⟜ mark, not a pill", () => {
    const onUpdateStage = vi.fn().mockResolvedValue(undefined);
    render(<StageFocus stage={pendingStage} workspacePath="/tmp" run={runningRun} onUpdateStage={onUpdateStage} />);
    const sw = screen.getByRole("switch", { name: /approval gate/i });
    expect(sw.textContent).toBe("");
    expect(sw.closest("label")).toHaveTextContent("⟜Gate");
    expect(sw.className).not.toMatch(/uppercase|tracking/);
  });

  it("draws the gate mark in brass only while the gate is on (mute while off)", () => {
    const { rerender } = render(
      <StageFocus stage={{ ...pendingStage, checkpoint: false }} workspacePath="/tmp" run={runningRun} onUpdateStage={vi.fn()} />,
    );
    const mark = () => screen.getByText("⟜");
    expect(mark()).toHaveClass("text-octo-mute");
    expect(mark()).not.toHaveClass("text-octo-brass");
    rerender(<StageFocus stage={{ ...pendingStage, checkpoint: true }} workspacePath="/tmp" run={runningRun} onUpdateStage={vi.fn()} />);
    expect(mark()).toHaveClass("text-octo-brass");
  });

  it("the edit sheet's gate mark follows its switch", () => {
    render(<StageFocus stage={{ ...doneStage, checkpoint: false }} workspacePath="/tmp" run={pausedRun} onRerunFromStage={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit & re-run stage" }));
    const sheet = screen.getByRole("switch", { name: /approval gate/i }).closest("label")!;
    const mark = within(sheet).getByText("⟜");
    expect(mark).toHaveClass("text-octo-mute");
    fireEvent.click(screen.getByRole("switch", { name: /approval gate/i }));
    expect(within(sheet).getByText("⟜")).toHaveClass("text-octo-brass");
  });

  it("casts the re-run confirm: Re-run · discards downstream is ink, Cancel quiet", () => {
    render(<StageFocus stage={doneStage} workspacePath="/tmp" run={runningRun} runBlocked onRerunFromStage={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Re-run from here" }));
    expect(screen.getByRole("button", { name: "Re-run · discards downstream" })).toHaveAttribute("data-variant", "ink");
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveAttribute("data-variant", "quiet");
  });

  it("reads the journal's prose in sans and a tool call as a ledger row", () => {
    useRunsStore.setState({ liveByStage: { st1: [
      { kind: "text", text: "Looking at the totals." },
      { kind: "tool", tool: "Edit", hint: "src/cart/total.ts" },
      { kind: "tool_result", ok: true, detail: "+2 −2" },
    ] } });
    render(<StageFocus stage={baseStage} workspacePath="/tmp" />);
    expect(screen.getByText("Looking at the totals.")).toHaveClass("font-sans");
    const tool = screen.getByText("Edit");
    expect(tool).toHaveClass("uppercase", "text-octo-mute");
    expect(tool.parentElement).toHaveClass("min-h-6", "font-mono");
    expect(screen.getByText("src/cart/total.ts")).toHaveClass("text-octo-sage");
  });
});

describe("StageFocus: a stage that ran beside another (#1944)", () => {
  const coWriters = [{ stageId: "b", position: 2, name: "Build the API", beside: true }];
  const note = /Ran side by side with Build the API \(stage 3\) in one worktree: its diff, commits and checks may include that work\./;

  it("says so once it ended, not while it runs, nor of a stage that only ran after", () => {
    const at = (over: object) => <StageFocus stage={{ ...baseStage, startedAt: "t", coWriters, ...over }} workspacePath="/tmp" />;
    const { rerender } = render(at({ status: "failed", error: "it broke" }));
    expect(screen.getByText(note)).toBeInTheDocument();
    rerender(at({ status: "running" }));
    expect(screen.queryByText(note)).not.toBeInTheDocument();
    rerender(at({ status: "done", coWriters: [{ ...coWriters[0], beside: false }] }));
    expect(screen.queryByText(/side by side/)).not.toBeInTheDocument();
  });

  it("names the files it and one beside it both changed", () => {
    render(<StageFocus stage={{ ...baseStage, status: "done", startedAt: "t", coWriters }} sameFiles={["src.rs was changed by both A and B."]} workspacePath="/tmp" />);
    expect(screen.getByText("src.rs was changed by both A and B.")).toHaveClass("text-octo-warning", "octo-selectable", "line-clamp-(--lines)");
  });

  it("says it of the attempt on screen: an archived one has its own record", async () => {
    vi.mocked(ipc.listStageIterations).mockResolvedValueOnce([
      { id: "i1", runId: "r1", stageId: "st1", iteration: 1, role: "implement", agentModel: "m", status: "done", artifact: null, error: null,
        costUsd: 0, inputTokens: 0, outputTokens: 0, closingFeedback: null, createdAt: "t", diffSnapshot: null, coWriters },
    ]);
    render(<StageFocus stage={{ ...baseStage, status: "done", startedAt: "t", coWriters: [] }} workspacePath="/tmp" />);
    const previous = await screen.findByRole("button", { name: "Previous attempt" });
    expect(screen.queryByText(note)).not.toBeInTheDocument();
    fireEvent.click(previous);
    expect(screen.getByText(note)).toBeInTheDocument();
  });
});
