import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ModelRetirement, PipelineStage, PipelineWithStages } from "../../lib/ipc";

const ipcMock = vi.hoisted(() => ({
  savePipeline: vi.fn(),
  listPipelines: vi.fn(),
  modelRetirements: vi.fn(),
}));
vi.mock("../../lib/ipc", () => ({ ipc: ipcMock }));
const toastMock = vi.hoisted(() => ({ pushToast: vi.fn() }));
vi.mock("../Toasts", () => toastMock);

const { RetiringModelLine } = await import("./RetiringModelLine");
const { resetModelRetirementCache } = await import("../../lib/modelRetirement");

const retirement = (model: string): ModelRetirement => ({
  model, label: "Sonnet 4.5", platform: "firstParty", retires: "2026-11-30", replacement: "claude-sonnet-5-5", replacementLabel: "Sonnet 5.5",
});

const VERTEX_OPUS_41 = "claude-opus-4-1@20250805";
const vertexOpus41 = (model: string): ModelRetirement => ({
  model, label: "Opus 4.1", platform: "vertex", retires: "2026-09-14", replacement: null, replacementLabel: null,
});

function stage(position: number, agentModel: string, escalateModel: string | null = null): PipelineStage {
  return {
    id: `s${position}`, pipelineId: "p", position, role: "implement", agentModel, escalateModel,
    substrate: "api", checkpoint: false, loopTargetPosition: null, loopMaxIterations: 0, loopMode: null,
    maxIterations: 25, posX: null, posY: null, parents: [], tools: null, customName: null, instructions: null,
  };
}

function crew(id: string, stages: PipelineStage[], isBuiltin = false): PipelineWithStages {
  return { pipeline: { id, name: "Relay", description: "", isBuiltin, createdAt: "t" }, stages };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-14T12:00:00Z"));
  vi.clearAllMocks();
  resetModelRetirementCache();
  ipcMock.savePipeline.mockResolvedValue("p");
  ipcMock.listPipelines.mockResolvedValue([]);
  ipcMock.modelRetirements.mockImplementation(async (models: string[]) =>
    models.filter((m) => m.startsWith("claude-sonnet-4-5")).map(retirement),
  );
});

afterEach(() => {
  vi.useRealTimers();
});

describe("RetiringModelLine", () => {
  it("stays out of the way for a crew on current models", async () => {
    render(<RetiringModelLine pipeline={crew("p", [stage(0, "claude-sonnet-5-5")])} overrides={{}} onSwitched={vi.fn()} />);
    await waitFor(() => expect(ipcMock.modelRetirements).toHaveBeenCalled());
    expect(screen.queryByTestId("launcher-model-retirement")).not.toBeInTheDocument();
  });

  it("warns in amber within 30 days, the dated id and escalations included", async () => {
    const p = crew("p", [stage(0, "claude-sonnet-4-5-20250929"), stage(1, "claude-opus-5-5", "claude-sonnet-4-5")]);
    render(<RetiringModelLine pipeline={p} overrides={{}} onSwitched={vi.fn()} />);
    const line = await screen.findByTestId("launcher-model-retirement");
    expect(line).toHaveAttribute("data-phase", "soon");
    expect(screen.getByText("Sonnet 4.5 retires Nov 30, so 2 stages on it will fail from then on.")).toHaveClass("text-octo-warning");
    expect(screen.getByRole("button", { name: "Switch to Sonnet 5.5" })).toBeInTheDocument();
  });

  it("turns rouge once the model has retired", async () => {
    vi.setSystemTime(new Date("2026-12-01T09:00:00Z"));
    render(<RetiringModelLine pipeline={crew("p", [stage(0, "claude-sonnet-4-5")])} overrides={{}} onSwitched={vi.fn()} />);
    expect(await screen.findByText("Sonnet 4.5 retired Nov 30, so a stage on it will fail.")).toHaveClass("text-octo-rouge");
  });

  it("says nothing before the 30-day window", async () => {
    vi.setSystemTime(new Date("2026-10-15T09:00:00Z"));
    render(<RetiringModelLine pipeline={crew("p", [stage(0, "claude-sonnet-4-5")])} overrides={{}} onSwitched={vi.fn()} />);
    await waitFor(() => expect(ipcMock.modelRetirements).toHaveBeenCalled());
    expect(screen.queryByTestId("launcher-model-retirement")).not.toBeInTheDocument();
  });

  it("switches only after the user confirms, and saves only that crew", async () => {
    const onSwitched = vi.fn();
    const p = crew("p", [stage(0, "claude-sonnet-4-5-20250929"), stage(1, "claude-opus-5-5", "claude-sonnet-4-5")]);
    ipcMock.listPipelines.mockResolvedValue([p]);
    render(<RetiringModelLine pipeline={p} overrides={{}} onSwitched={onSwitched} />);
    fireEvent.click(await screen.findByRole("button", { name: "Switch to Sonnet 5.5" }));
    expect(ipcMock.savePipeline).not.toHaveBeenCalled();
    expect(screen.getByText("Every stage of this crew on Sonnet 4.5, escalations included, moves to Sonnet 5.5.")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Switch this crew" }));
    await waitFor(() => expect(onSwitched).toHaveBeenCalledWith(
      "p", expect.arrayContaining(["claude-sonnet-4-5-20250929", "claude-sonnet-4-5"]), "claude-sonnet-5-5",
    ));
    // Read again before the save; unchanged, so it goes through.
    expect(ipcMock.listPipelines).toHaveBeenCalled();
    expect(ipcMock.savePipeline).toHaveBeenCalledTimes(1);
    const draft = ipcMock.savePipeline.mock.calls[0][0];
    expect(draft.pipelineId).toBe("p");
    expect(draft.stages.map((s: { agentModel: string; escalateModel: string | null }) => [s.agentModel, s.escalateModel]))
      .toEqual([["claude-sonnet-5-5", null], ["claude-opus-5-5", "claude-sonnet-5-5"]]);
  });

  it("Not now backs out without saving", async () => {
    render(<RetiringModelLine pipeline={crew("p", [stage(0, "claude-sonnet-4-5")])} overrides={{}} onSwitched={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Switch to Sonnet 5.5" }));
    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    expect(screen.getByRole("button", { name: "Switch to Sonnet 5.5" })).toBeInTheDocument();
    expect(ipcMock.savePipeline).not.toHaveBeenCalled();
  });

  it("a builtin is forked and the new crew reported", async () => {
    ipcMock.savePipeline.mockResolvedValue("fork-1");
    ipcMock.listPipelines.mockResolvedValue([crew("b", [stage(0, "claude-sonnet-4-5")], true)]);
    const onSwitched = vi.fn();
    render(<RetiringModelLine pipeline={crew("b", [stage(0, "claude-sonnet-4-5")], true)} overrides={{}} onSwitched={onSwitched} />);
    fireEvent.click(await screen.findByRole("button", { name: "Switch to Sonnet 5.5" }));
    fireEvent.click(screen.getByRole("button", { name: "Switch this crew" }));
    await waitFor(() => expect(onSwitched).toHaveBeenCalledWith("fork-1", ["claude-sonnet-4-5"], "claude-sonnet-5-5"));
    expect(ipcMock.savePipeline.mock.calls[0][0]).toMatchObject({ pipelineId: "b", name: "Relay (custom)" });
  });

  it("a refused save says so and keeps the line", async () => {
    ipcMock.savePipeline.mockRejectedValue(new Error("other: a stage needs a model"));
    ipcMock.listPipelines.mockResolvedValue([crew("p", [stage(0, "claude-sonnet-4-5")])]);
    render(<RetiringModelLine pipeline={crew("p", [stage(0, "claude-sonnet-4-5")])} overrides={{}} onSwitched={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Switch to Sonnet 5.5" }));
    fireEvent.click(screen.getByRole("button", { name: "Switch this crew" }));
    await waitFor(() => expect(toastMock.pushToast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Couldn't switch this crew", body: "a stage needs a model" }),
    ));
    expect(screen.getByTestId("launcher-model-retirement")).toBeInTheDocument();
  });

  it("writes nothing over a crew changed or deleted since the launcher read it, and keeps the confirm", async () => {
    const resaved = { ...stage(0, "claude-sonnet-4-5"), id: "resaved", customName: "Build" };
    for (const [list, body] of [
      [[crew("p", [resaved])], "This crew changed since the launcher read it. Check it and switch it again."],
      [[], "This crew was deleted since the launcher read it."],
    ] as const) {
      vi.clearAllMocks();
      ipcMock.listPipelines.mockResolvedValue(list);
      const onSwitched = vi.fn();
      const { unmount } = render(<RetiringModelLine pipeline={crew("p", [stage(0, "claude-sonnet-4-5")])} overrides={{}} onSwitched={onSwitched} />);
      fireEvent.click(await screen.findByRole("button", { name: "Switch to Sonnet 5.5" }));
      fireEvent.click(screen.getByRole("button", { name: "Switch this crew" }));
      await waitFor(() => expect(toastMock.pushToast).toHaveBeenCalledWith({ level: "error", title: "Couldn't switch this crew", body }));
      expect(ipcMock.savePipeline).not.toHaveBeenCalled();
      expect(onSwitched).not.toHaveBeenCalled();
      await waitFor(() => expect(screen.getByRole("button", { name: "Switch this crew" })).toBeEnabled());
      unmount();
    }
  });

  it("a Vertex model past its date names the platform, offers no switch and says Begin waits", async () => {
    vi.setSystemTime(new Date("2026-12-24T09:00:00Z"));
    ipcMock.modelRetirements.mockImplementation(async (models: string[]) =>
      models.filter((m) => m === VERTEX_OPUS_41).map(vertexOpus41),
    );
    render(<RetiringModelLine pipeline={crew("p", [stage(0, VERTEX_OPUS_41)])} overrides={{}} onSwitched={vi.fn()} />);
    const text = await screen.findByText("Opus 4.1 retired on Vertex on Sep 14, so a stage on it will fail.");
    expect(text).toHaveClass("text-octo-rouge");
    expect(text.getAttribute("title")).toContain("can't begin");
    expect(screen.getByTestId("launcher-model-retirement-ask")).toHaveTextContent(
      "Pick another model on Vertex for that stage in the crew builder; Octopush won't move it to another provider.",
    );
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("a launcher pick alone warns but offers no switch of the saved crew", async () => {
    render(
      <RetiringModelLine pipeline={crew("p", [stage(0, "claude-sonnet-5-5")])} overrides={{ 0: "claude-sonnet-4-5" }} onSwitched={vi.fn()} />,
    );
    expect(await screen.findByTestId("launcher-model-retirement")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Switch to Sonnet 5.5" })).not.toBeInTheDocument();
  });
});
