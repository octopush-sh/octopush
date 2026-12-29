import { beforeEach, describe, it, expect, vi } from "vitest";
import { act, render, screen, fireEvent } from "@testing-library/react";

vi.mock("../ModelPicker", () => ({
  ModelPicker: ({ activeModel, onSelectModel }: { activeModel: string; onSelectModel: (m: string) => void }) => (
    <button onClick={() => onSelectModel("new-model")}>model:{activeModel}</button>
  ),
}));

const managedEffortMock = vi.hoisted(() => vi.fn());
const cliVersionMock = vi.hoisted(() => vi.fn());
vi.mock("../../lib/ipc", async () => {
  const actual = await vi.importActual<any>("../../lib/ipc");
  return { ...actual, ipc: { ...actual.ipc, managedClaudeEffort: managedEffortMock, claudeCliVersion: cliVersionMock } };
});

const { StageFlow } = await import("./StageFlow");
const { resetManagedClaudeEffortCache } = await import("../../lib/managedEffort");
const { resetClaudeCliVersionCache } = await import("../../lib/claudeCli");

beforeEach(() => {
  resetManagedClaudeEffortCache();
  resetClaudeCliVersionCache();
  managedEffortMock.mockReset();
  managedEffortMock.mockResolvedValue({ locked: null, max: null });
  cliVersionMock.mockReset();
  cliVersionMock.mockResolvedValue({ version: "2.1.354", floor: "2.1.300", belowFloor: false });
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

  it("marks a stage that goes without MCP servers, and says which in its card (#2044)", () => {
    const line = "MCP tools are off for this read-only stage; Claude Code can't tell which ones only read. Withheld: github.";
    const mcpWithheld = vi.fn((s: { position: number }) => (s.position === 1 ? line : null));
    render(<StageFlow stages={stages} overrides={{}} onOverride={vi.fn()} mcpWithheld={mcpWithheld} />);
    const marks = screen.getAllByTestId("launcher-mcp-withheld");
    expect(marks).toHaveLength(1);
    expect(marks[0]).toHaveAttribute("title", line);
    expect(screen.queryByTestId("crew-card-mcp-withheld")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Edit the crew" }));
    expect(screen.getByTestId("crew-card-mcp-withheld")).toHaveTextContent(line);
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

describe("StageFlow — an effort left to Claude Code on 5.6 (#1895)", () => {
  const cli = (agentModel: string, effort: string | null) => [
    { ...stages[1], agentModel, effort, loopTargetPosition: null },
  ];

  it("says a stage with no effort on Sonnet 5.6 leaves it to Claude Code, and pins it", async () => {
    const save = vi.fn().mockResolvedValue(true);
    const saved = cli("claude-sonnet-5-6", null);
    render(<StageFlow stages={saved} overrides={{}} onOverride={vi.fn()} pin={{ savedStages: saved, save }} />);
    const mark = await screen.findByText("· auto");
    expect(mark.getAttribute("title")).toBe("Effort: left to Claude Code (medium unless set elsewhere)");
    fireEvent.click(screen.getByRole("button", { name: "Edit the crew" }));
    const line = document.querySelector('[data-tour="direct-launcher-default-effort"]');
    expect(line?.textContent).toContain("Effort: left to Claude Code (medium unless set elsewhere)");
    // It can lower a stage, so the button and its tooltip name the level.
    const pin = screen.getByRole("button", { name: "Pin medium" });
    expect(pin.title).toBe("Save medium as this stage's own effort, even if Claude Code is set higher");
    fireEvent.click(pin);
    expect(save).toHaveBeenCalledWith(saved[0], "medium");
  });

  it("offers no pin for a choice made only for this run", async () => {
    const pin = (savedStages: any[]) => ({ savedStages, save: vi.fn() });
    const note = () => document.querySelector('[data-tour="direct-launcher-default-effort"]');
    // Sonnet picked in the launcher: the saved crew runs Sonnet 5.5.
    const on55 = cli("claude-sonnet-5-5", null);
    const picked = render(<StageFlow stages={on55} overrides={{ 1: "sonnet" }} onOverride={vi.fn()} pin={pin(on55)} />);
    await screen.findByText("· auto");
    fireEvent.click(screen.getByRole("button", { name: "Edit the crew" }));
    expect(note()).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Pin medium" })).toBeNull();
    picked.unmount();
    // A connection runs a saved API stage on Claude Code: pinning would switch thinking on in the crew.
    const asRun = cli("claude-sonnet-5-6", null);
    render(<StageFlow stages={asRun} overrides={{}} onOverride={vi.fn()} pin={pin([{ ...asRun[0], substrate: "api" }])} />);
    await screen.findByText("· auto");
    fireEvent.click(screen.getByRole("button", { name: "Edit the crew" }));
    expect(note()).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Pin medium" })).toBeNull();
  });

  it("says when only the retry, onto Opus 5.6 with no level, leaves it to Claude Code", async () => {
    const escalating = (over: object) => [{ ...cli("claude-haiku-5-5", null)[0], escalateModel: "claude-opus-5-6", escalateEffort: null, ...over }];
    const saved = escalating({});
    const shown = render(<StageFlow stages={saved} overrides={{}} onOverride={vi.fn()} pin={{ savedStages: saved, save: vi.fn() }} />);
    const mark = await screen.findByTitle(/^Escalates to claude-opus-5-6 if this stage fails\. Effort if it escalates: left to Claude Code \(medium unless set elsewhere\)$/);
    expect(mark.textContent).toBe("·  opus-5-6");
    fireEvent.click(screen.getByRole("button", { name: "Edit the crew" }));
    expect(screen.getByText("Effort if it escalates: left to Claude Code (medium unless set elsewhere)")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Pin medium" })).toBeNull();
    shown.unmount();
    // Either level reaches the retry.
    for (const over of [{ escalateEffort: "high" }, { effort: "low" }]) {
      const quiet = render(<StageFlow stages={escalating(over)} overrides={{}} onOverride={vi.fn()} />);
      await act(() => new Promise((r) => setTimeout(r, 0)));
      expect(screen.queryByText(/auto/)).toBeNull();
      quiet.unmount();
    }
  });

  it("follows a launcher pick onto the sonnet alias", async () => {
    render(<StageFlow stages={cli("claude-sonnet-5-5", null)} overrides={{ 1: "sonnet" }} onOverride={vi.fn()} />);
    expect(await screen.findByText("· auto")).toBeInTheDocument();
  });

  it("says nothing for a pinned stage, a 5.5 model or an older Claude Code", async () => {
    const pinned = render(<StageFlow stages={cli("claude-opus-5-6", "high")} overrides={{}} onOverride={vi.fn()} />);
    expect(await screen.findByText("· high")).toBeInTheDocument();
    expect(screen.queryByText("· auto")).toBeNull();
    pinned.unmount();
    const older = render(<StageFlow stages={cli("claude-sonnet-5-5", null)} overrides={{}} onOverride={vi.fn()} />);
    await Promise.resolve();
    expect(screen.queryByText("· auto")).toBeNull();
    older.unmount();
    resetClaudeCliVersionCache();
    cliVersionMock.mockResolvedValue({ version: "2.1.353", floor: "2.1.300", belowFloor: false });
    render(<StageFlow stages={cli("claude-sonnet-5-6", null)} overrides={{}} onOverride={vi.fn()} />);
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByText("· auto")).toBeNull();
  });
});
