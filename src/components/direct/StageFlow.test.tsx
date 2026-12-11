import { beforeEach, describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";

vi.mock("../ModelPicker", () => ({
  ModelPicker: ({ activeModel, onSelectModel }: { activeModel: string; onSelectModel: (m: string) => void }) => (
    <button onClick={() => onSelectModel("new-model")}>model:{activeModel}</button>
  ),
}));

const managedEffortMock = vi.hoisted(() => vi.fn());
vi.mock("../../lib/ipc", async () => {
  const actual = await vi.importActual<any>("../../lib/ipc");
  return { ...actual, ipc: { ...actual.ipc, managedClaudeEffort: managedEffortMock } };
});

const { StageFlow } = await import("./StageFlow");
const { resetManagedClaudeEffortCache } = await import("../../lib/managedEffort");

beforeEach(() => {
  resetManagedClaudeEffortCache();
  managedEffortMock.mockReset();
  managedEffortMock.mockResolvedValue({ locked: null, max: null });
});

const stages = [
  {
    id: "s0", pipelineId: "p", position: 0, role: "plan", agentModel: "m0", substrate: "api",
    checkpoint: false, loopTargetPosition: null, loopMaxIterations: 0, loopMode: null, maxIterations: 25,
    posX: null, posY: null, parents: [], tools: null, customName: null, instructions: null,
  },
  {
    id: "s1", pipelineId: "p", position: 1, role: "code_review", agentModel: "m1", substrate: "cli",
    checkpoint: true, loopTargetPosition: 0, loopMaxIterations: 2, loopMode: "gated", maxIterations: 25,
    posX: null, posY: null, parents: [0], tools: null, customName: null, instructions: null,
  },
] as any;

describe("StageFlow — quiet crew line", () => {
  it("renders one line: role names, the ⟜ gate mark, the loop badge — no romans, no arrows", () => {
    render(<StageFlow stages={stages} overrides={{}} onOverride={vi.fn()} />);
    expect(screen.getByText("Plan")).toBeInTheDocument();
    expect(screen.getByText("Code review")).toBeInTheDocument();
    expect(screen.getByText("⟜")).toBeInTheDocument();          // gate mark on the gated stage
    expect(screen.getByText("⟲ ×2")).toBeInTheDocument();       // loop badge
    expect(screen.queryByText("⟶")).not.toBeInTheDocument();
    expect(screen.queryByText("I")).not.toBeInTheDocument();
    expect(screen.queryByText("II")).not.toBeInTheDocument();
    // the crew editor is folded — no model chips at rest
    expect(screen.queryByText(/^model:/)).not.toBeInTheDocument();
  });

  it("shows the overridden model in mute on the line", () => {
    render(<StageFlow stages={stages} overrides={{ 0: "override-0" }} onOverride={vi.fn()} />);
    expect(screen.getByText("· override-0")).toBeInTheDocument();
  });

  it("unfolds the crew editor from the pencil and wires overrides", () => {
    const onOverride = vi.fn();
    render(<StageFlow stages={stages} overrides={{ 0: "override-0" }} onOverride={onOverride} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit the crew" }));
    expect(screen.getByRole("button", { name: "Close the crew editor" })).toBeInTheDocument();
    expect(screen.getByText("model:override-0")).toBeInTheDocument(); // stage 0 uses the override
    expect(screen.getByText("model:m1")).toBeInTheDocument();         // stage 1 keeps its default
    fireEvent.click(screen.getByText("model:m1"));
    expect(onOverride).toHaveBeenCalledWith(1, "new-model");
    expect(screen.getByText("⟜ gate")).toBeInTheDocument();           // gate badge inside the editor card
  });

  it("shows the effort pill on Claude Code and Codex CLI stages alike", () => {
    const cli = (agentModel: string) => [{ ...stages[1], agentModel, effort: "xhigh", loopTargetPosition: null }];
    const { unmount } = render(<StageFlow stages={cli("claude-sonnet-5-5")} overrides={{}} onOverride={vi.fn()} />);
    expect(screen.getByText("· xhigh")).toBeInTheDocument();
    unmount();
    const codex = render(<StageFlow stages={cli("gpt-5.5")} overrides={{}} onOverride={vi.fn()} />);
    expect(screen.getByText("· xhigh")).toBeInTheDocument();
    codex.unmount();
    // Codex gets no effort on a model its catalog doesn't list, so no pill.
    render(<StageFlow stages={cli("gpt-5-codex")} overrides={{}} onOverride={vi.fn()} />);
    expect(screen.queryByText("· xhigh")).toBeNull();
  });

  it("keeps a CLI stage's effort when the run overrides it onto Codex", () => {
    const cli = [{ ...stages[1], agentModel: "claude-sonnet-5-5", effort: "low", loopTargetPosition: null }];
    render(<StageFlow stages={cli} overrides={{ 1: "gpt-5.5" }} onOverride={vi.fn()} />);
    expect(screen.getByText("· low")).toBeInTheDocument();
  });

  it("shows the level an organization locked a Claude Code stage at, with its note (#1502)", async () => {
    managedEffortMock.mockResolvedValue({ locked: "medium", max: null });
    const cli = [
      { ...stages[1], agentModel: "claude-sonnet-5-5", effort: "max", loopTargetPosition: null },
      { ...stages[0], id: "s2", position: 2, substrate: "cli", agentModel: "gpt-5.5", effort: "high" },
    ];
    render(<StageFlow stages={cli} overrides={{}} onOverride={vi.fn()} />);
    const pill = await screen.findByText("· medium");
    expect(pill.getAttribute("title")).toBe("Effort set by your organization: medium");
    expect(screen.queryByText("· max")).toBeNull();
    // A Codex stage doesn't read Claude Code's managed settings.
    expect(screen.getByText("· high")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Edit the crew" }));
    // One note, on the Claude Code stage's card only.
    const notes = document.querySelectorAll('[data-tour="direct-launcher-managed-effort"]');
    expect(notes).toHaveLength(1);
    expect(notes[0].textContent).toBe("Effort set by your organization: medium");
  });

  it("caps a Claude Code stage above the organization's max and leaves Auto alone", async () => {
    managedEffortMock.mockResolvedValue({ locked: null, max: "high" });
    const cli = [
      { ...stages[1], agentModel: "claude-sonnet-5-5", effort: "xhigh", loopTargetPosition: null },
      { ...stages[0], id: "s2", position: 2, substrate: "cli", agentModel: "claude-opus-5-5", effort: null },
    ];
    render(<StageFlow stages={cli} overrides={{}} onOverride={vi.fn()} />);
    const pill = await screen.findByText("· high");
    expect(pill.getAttribute("title")).toBe("Effort capped by your organization: high");
    expect(screen.getAllByText(/^· /)).toHaveLength(1);
  });
});
