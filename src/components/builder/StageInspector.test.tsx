import { beforeEach, describe, it, expect, vi } from "vitest";
import { act, cleanup, render, screen, fireEvent, within, waitFor } from "@testing-library/react";

// ModelPicker (rendered by the escalate-model control) fetches providers on
// mount — stub it so these tests don't reach real Tauri IPC.
const cliVersionMock = vi.hoisted(() => vi.fn());
const managedEffortMock = vi.hoisted(() => vi.fn());
vi.mock("../../lib/ipc", async () => {
  const actual = await vi.importActual<any>("../../lib/ipc");
  return {
    ...actual,
    ipc: {
      ...actual.ipc,
      listProviders: vi.fn().mockResolvedValue([]),
      claudeCliVersion: cliVersionMock,
      managedClaudeEffort: managedEffortMock,
    },
  };
});

const { StageInspector } = await import("./StageInspector");
const { newStageData, setArchetypes } = await import("./graph");
const { resetClaudeCliVersionCache } = await import("../../lib/claudeCli");
const { loadManagedClaudeEffort, resetManagedClaudeEffortCache } = await import("../../lib/managedEffort");

beforeEach(() => {
  resetClaudeCliVersionCache();
  resetManagedClaudeEffortCache();
  cliVersionMock.mockReset();
  cliVersionMock.mockResolvedValue({ version: "2.1.316", floor: "2.1.314", belowFloor: false });
  managedEffortMock.mockReset();
  managedEffortMock.mockResolvedValue({ locked: null, max: null });
});
import type { StageNode, StageNodeData } from "./graph";
import type { Role } from "../../lib/ipc";

function mkNode(over: Partial<StageNodeData>): StageNode {
  return { id: "n1", type: "stage", position: { x: 0, y: 0 }, data: { ...newStageData("implement"), ...over } };
}

const noopLoop = { target: null, max: 2, mode: "gated" as const };

function renderInspector(over: Partial<StageNodeData>, onPatch = vi.fn()) {
  render(
    <StageInspector
      node={mkNode(over)}
      ancestors={[]}
      loop={noopLoop}
      onPatch={onPatch}
      onSetLoop={vi.fn()}
      onClose={vi.fn()}
    />,
  );
  return onPatch;
}

describe("StageInspector — escalate on failure", () => {
  it("shows 'None' when no escalation model is set", () => {
    renderInspector({ escalateModel: null });
    expect(screen.getByText("None")).toBeTruthy();
  });

  it("clears the escalation model back to none", () => {
    const onPatch = renderInspector({ escalateModel: "claude-opus-4-6" });
    fireEvent.click(screen.getByLabelText("Clear escalation model"));
    expect(onPatch).toHaveBeenCalledWith({ escalateModel: null });
  });

  it("round-trips the escalate effort on an API stage", () => {
    const onPatch = renderInspector({ substrate: "api", escalateEffort: null });
    fireEvent.click(screen.getByRole("button", { name: /escalate on failure/i }));
    const group = screen.getByRole("radiogroup", { name: "Escalation effort" });
    fireEvent.click(within(group).getByText("High"));
    expect(onPatch).toHaveBeenCalledWith({ escalateEffort: "high" });
  });

  it("reflects the active escalate effort", () => {
    renderInspector({ substrate: "api", escalateEffort: "max" });
    const group = screen.getByRole("radiogroup", { name: "Escalation effort" });
    expect(within(group).getByText("Max").getAttribute("aria-checked")).toBe("true");
  });

  it("enables the escalate effort on a Claude Code CLI stage", () => {
    const onPatch = renderInspector({ substrate: "cli", agentModel: "claude-sonnet-5-5" });
    fireEvent.click(screen.getByRole("button", { name: /escalate on failure/i }));
    const group = screen.getByRole("radiogroup", { name: "Escalation effort" });
    expect(group.getAttribute("aria-disabled")).not.toBe("true");
    fireEvent.click(within(group).getByText("Max"));
    expect(onPatch).toHaveBeenCalledWith({ escalateEffort: "max" });
  });

  it("enables the escalate effort on a Codex CLI stage", () => {
    const onPatch = renderInspector({ substrate: "cli", agentModel: "gpt-5.5" });
    fireEvent.click(screen.getByRole("button", { name: /escalate on failure/i }));
    const group = screen.getByRole("radiogroup", { name: "Escalation effort" });
    expect(group.getAttribute("aria-disabled")).not.toBe("true");
    fireEvent.click(within(group).getByText("High"));
    expect(onPatch).toHaveBeenCalledWith({ escalateEffort: "high" });
  });

  it("judges the escalate effort on the escalation model", () => {
    renderInspector({ substrate: "cli", agentModel: "claude-sonnet-5-5", escalateModel: "gpt-5.5" });
    const group = screen.getByRole("radiogroup", { name: "Escalation effort" });
    expect(group.getAttribute("aria-disabled")).not.toBe("true");
    expect(group.querySelector("[title=\"Codex's own default effort for this model\"]")).not.toBeNull();
  });
});

describe("StageInspector — reasoning on CLI stages", () => {
  it("passes a Claude Code stage's effort, with Auto for the CLI's default", () => {
    const onPatch = renderInspector({ substrate: "cli", agentModel: "claude-opus-5-5", effort: null });
    const group = screen.getByRole("radiogroup", { name: "Reasoning effort" });
    expect(group.getAttribute("aria-disabled")).not.toBe("true");
    expect(within(group).getByText("Auto").getAttribute("aria-checked")).toBe("true");
    expect(within(group).queryByText("Off")).toBeNull();
    fireEvent.click(within(group).getByText("High"));
    expect(onPatch).toHaveBeenCalledWith({ effort: "high" });
  });

  it("keeps Off on an API stage", () => {
    renderInspector({ substrate: "api", effort: null });
    const group = screen.getByRole("radiogroup", { name: "Reasoning effort" });
    expect(within(group).getByText("Off").getAttribute("aria-checked")).toBe("true");
    expect(group.querySelector("[title=\"No extra thinking (fastest, cheapest)\"]")).not.toBeNull();
  });

  it("says what Off does on each GPT-6 model", () => {
    renderInspector({ substrate: "api", agentModel: "gpt-6-astra", effort: null });
    let group = screen.getByRole("radiogroup", { name: "Reasoning effort" });
    expect(group.querySelector("[title=\"OpenAI has no off level for this model, so it reasons at its default: medium\"]")).not.toBeNull();
    expect(screen.getByText("Reasoning").getAttribute("title")).toMatch(/Off: OpenAI has no off level/);
    cleanup();
    renderInspector({ substrate: "api", agentModel: "gpt-6-sol", effort: null });
    group = screen.getByRole("radiogroup", { name: "Reasoning effort" });
    expect(group.querySelector("[title^=\"No reasoning (effort none on OpenAI\"]")).not.toBeNull();
  });

  it("passes a Codex stage's effort, with Auto for Codex's default", () => {
    const onPatch = renderInspector({ substrate: "cli", agentModel: "gpt-5.5", effort: null });
    const group = screen.getByRole("radiogroup", { name: "Reasoning effort" });
    expect(group.getAttribute("aria-disabled")).not.toBe("true");
    expect(within(group).getByText("Auto").getAttribute("aria-checked")).toBe("true");
    expect(within(group).queryByText("Off")).toBeNull();
    expect(group.querySelector("[title=\"Codex's own default effort for this model\"]")).not.toBeNull();
    expect(group.querySelector("[title=\"Claude Code's own default effort for this model\"]")).toBeNull();
    // gpt-5.5 lists no max in Codex's catalog: the segment says what it runs as.
    expect(
      group.querySelector("[title=\"Runs as XHi on this model in Codex, the highest level it lists below Max\"]"),
    ).not.toBeNull();
    // An enabled control carries no wrapper reason.
    expect(group.parentElement?.getAttribute("title")).toBeNull();
    fireEvent.click(within(group).getByText("High"));
    expect(onPatch).toHaveBeenCalledWith({ effort: "high" });
  });

  it("keeps Max as max on a Codex model that lists it", () => {
    for (const model of ["gpt-6.1-terra", "gpt-5.6-sol"]) {
      renderInspector({ substrate: "cli", agentModel: model });
      const group = screen.getByRole("radiogroup", { name: "Reasoning effort" });
      expect(group.querySelector("[title*=\"Runs as\"]")).toBeNull();
      expect(group.querySelector("[title=\"Maximum reasoning depth\"]")).not.toBeNull();
      cleanup();
    }
  });

  it("disables reasoning on a Codex model its catalog doesn't list", () => {
    renderInspector({ substrate: "cli", agentModel: "gpt-5-codex", effort: null });
    const group = screen.getByRole("radiogroup", { name: "Reasoning effort" });
    expect(group.getAttribute("aria-disabled")).toBe("true");
    const why = "This model isn't in Octopush's copy of Codex's model catalog, so it runs at Codex's own default";
    expect(group.querySelector(`[title="${why}"]`)).not.toBeNull();
    // The disabled buttons may never hover in WebKit: the enabled wrapper says why.
    const wrapper = group.parentElement!;
    expect(wrapper.getAttribute("title")).toBe(why);
    expect(wrapper.hasAttribute("disabled")).toBe(false);
    expect(wrapper.className).toContain("*:pointer-events-none");
  });

  it("gives a dated Codex id its catalog slug's levels", () => {
    renderInspector({ substrate: "cli", agentModel: "gpt-5.5-2026-03-01", effort: null });
    const group = screen.getByRole("radiogroup", { name: "Reasoning effort" });
    expect(group.getAttribute("aria-disabled")).not.toBe("true");
    expect(group.querySelector("[title^=\"Runs as XHi\"]")).not.toBeNull();
  });

  it("never shows the Claude Code update hint on a Codex stage", async () => {
    cliVersionMock.mockResolvedValue({ version: "2.1.307", floor: "2.1.314", belowFloor: true });
    renderInspector({ substrate: "cli", agentModel: "gpt-5-codex" });
    await waitFor(() => expect(cliVersionMock).toHaveBeenCalled());
    const group = screen.getByRole("radiogroup", { name: "Reasoning effort" });
    expect(group.closest("[aria-hidden='true']")).toBeNull();
  });

  it("hides reasoning on a Claude Code older than the floor, folding the hint in", async () => {
    const hint = "Update Claude Code (2.1.314 or newer) to set reasoning on this stage.";
    cliVersionMock.mockResolvedValue({ version: "2.1.307", floor: "2.1.314", belowFloor: true });
    renderInspector({ substrate: "cli", agentModel: "claude-opus-5-5" });
    // Mounted from the start inside a Reveal, so it folds in rather than appearing.
    await waitFor(() => expect(screen.getAllByText(hint)[0].closest("[aria-hidden='true']")).toBeNull());
    const group = screen.getByRole("radiogroup", { name: "Reasoning effort", hidden: true });
    expect(group.closest("[aria-hidden='true']")).not.toBeNull();
  });

  it("keeps the old-CLI hint folded away on a current Claude Code", async () => {
    renderInspector({ substrate: "cli", agentModel: "claude-opus-5-5" });
    await waitFor(() => expect(cliVersionMock).toHaveBeenCalled());
    const hint = screen.getAllByText(/to set reasoning on this stage\./)[0];
    expect(hint.closest("[aria-hidden='true']")).not.toBeNull();
  });
});

describe("StageInspector — escalation disclosure", () => {
  it("collapses escalation by default on an unconfigured stage", () => {
    renderInspector({ escalateModel: null, escalateEffort: null });
    const toggle = screen.getByRole("button", { name: /escalate on failure/i });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });

  it("opens when the stage already has an escalation model", () => {
    renderInspector({ escalateModel: "claude-opus-4-6" });
    const toggle = screen.getByRole("button", { name: /escalate on failure/i });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
  });

  it("toggles open on click", () => {
    renderInspector({ escalateModel: null, escalateEffort: null });
    const toggle = screen.getByRole("button", { name: /escalate on failure/i });
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
  });
});

describe("StageInspector — Atelier, refined (#1352 PR 8)", () => {
  it("names its fields in the label voice, never mono caps, and rests its inputs on border-strong", () => {
    renderInspector({});
    for (const name of ["Name", "Archetype", "Model", "Reasoning", "Substrate", "Approval", "Tools", "Max turns", "Instructions"]) {
      const label = screen.getByText(name, { selector: "span" });
      expect(label).toHaveClass("octo-label");
      expect(label.className).not.toMatch(/font-mono|tracking-\[/);
    }
    expect(screen.getByLabelText("Stage name")).toHaveClass("border-octo-border-strong", "rounded-control");
    expect(screen.getByLabelText("Stage name").className).not.toContain("font-serif");
  });

  it("draws the gate mark in brass only on a gated stage", () => {
    renderInspector({ checkpoint: false });
    expect(screen.getByText("⟜")).toHaveClass("text-octo-mute");
    expect(screen.getByText("⟜")).not.toHaveClass("text-octo-brass");
    cleanup();
    renderInspector({ checkpoint: true });
    expect(screen.getByText("⟜")).toHaveClass("text-octo-brass");
  });

  it("gates the stage with a switch beside the ⟜ mark", () => {
    const onPatch = renderInspector({ checkpoint: false });
    const sw = screen.getByRole("switch", { name: "Approval gate" });
    expect(sw.textContent).toBe("");
    expect(sw.closest("label")).toHaveTextContent("⟜Gate");
    fireEvent.click(sw);
    expect(onPatch).toHaveBeenCalledWith({ checkpoint: true });
  });

  it("offers each tool as a 6px chip, on in the chosen-thing pattern, never in brass ink", () => {
    renderInspector({ tools: ["read_file"] });
    const read = screen.getByRole("switch", { name: "Read" });
    const write = screen.getByRole("switch", { name: "Write" });
    expect(read).toHaveAttribute("aria-checked", "true");
    expect(read).toHaveClass("rounded-control", "font-mono", "border-[var(--brass-dim)]", "text-octo-ivory");
    expect(read.className).not.toMatch(/uppercase|text-octo-brass/);
    expect(write).toHaveClass("border-octo-border-strong", "text-octo-mute");
  });

  it("closes with a named 28px icon button", () => {
    renderInspector({});
    const close = screen.getByRole("button", { name: "Close inspector" });
    expect(close).toHaveAttribute("title", "Close inspector");
    expect(close).toHaveClass("h-7", "w-7");
  });
});

describe("StageInspector — effort set by an organization (#1502)", () => {
  it("shows a Claude Code stage's locked level, disabled, with the note", async () => {
    managedEffortMock.mockResolvedValue({ locked: "medium", max: null });
    const onPatch = renderInspector({ substrate: "cli", agentModel: "claude-opus-5-5", effort: "max" });
    const note = await screen.findByText("Effort set by your organization: medium");
    expect(note.getAttribute("data-tour")).toBe("builder-stage-managed-effort");
    const group = screen.getByRole("radiogroup", { name: "Reasoning effort" });
    expect(group.getAttribute("aria-disabled")).toBe("true");
    expect(within(group).getByText("Med").getAttribute("aria-checked")).toBe("true");
    fireEvent.click(within(group).getByText("Low"));
    expect(onPatch).not.toHaveBeenCalledWith({ effort: "low" });
  });

  it("notes a cap below the stage's level and keeps the control", async () => {
    managedEffortMock.mockResolvedValue({ locked: null, max: "high" });
    renderInspector({ substrate: "cli", agentModel: "claude-opus-5-5", effort: "max" });
    await screen.findByText("Effort capped by your organization: high");
    const group = screen.getByRole("radiogroup", { name: "Reasoning effort" });
    expect(group.getAttribute("aria-disabled")).not.toBe("true");
    expect(within(group).getByText("Max").getAttribute("aria-checked")).toBe("true");
  });

  it("leaves API and Codex stages alone", async () => {
    managedEffortMock.mockResolvedValue({ locked: "medium", max: null });
    // The same lock reaches a Claude Code stage, so the read has landed …
    renderInspector({ substrate: "cli", agentModel: "claude-opus-5-5", effort: "high" });
    await screen.findByText("Effort set by your organization: medium");
    cleanup();
    // … and binds neither a Codex nor an API stage.
    for (const over of [
      { substrate: "cli" as const, agentModel: "gpt-5.5" },
      { substrate: "api" as const, agentModel: "claude-opus-5-5" },
    ]) {
      renderInspector({ ...over, effort: "high" });
      await act(() => loadManagedClaudeEffort());
      expect(screen.queryByText(/by your organization/)).toBeNull();
      const group = screen.getByRole("radiogroup", { name: "Reasoning effort" });
      expect(group.getAttribute("aria-disabled")).not.toBe("true");
      expect(within(group).getByText("High").getAttribute("aria-checked")).toBe("true");
      cleanup();
    }
  });
});

describe("StageInspector — an effort left to Claude Code on 5.6 (#1895)", () => {
  beforeEach(() => {
    cliVersionMock.mockResolvedValue({ version: "2.1.354", floor: "2.1.314", belowFloor: false });
  });

  it("says a Claude Code stage on Auto leaves its level to Claude Code, and pins it in one click", async () => {
    const onPatch = renderInspector({ substrate: "cli", agentModel: "claude-sonnet-5-6", effort: null });
    const pin = await screen.findByRole("button", { name: "Pin medium" });
    const line = document.querySelector('[data-tour="builder-stage-default-effort"]');
    expect(line?.textContent).toContain("Effort: left to Claude Code (medium unless set elsewhere)");
    fireEvent.click(pin);
    expect(onPatch).toHaveBeenCalledWith({ effort: "medium" });
  });

  it("moves the focus from the pin to the level it chose", async () => {
    const props = { ancestors: [], loop: noopLoop, onSetLoop: vi.fn(), onClose: vi.fn() };
    const stage = { substrate: "cli" as const, agentModel: "claude-sonnet-5-6", effort: null };
    const onPatch = vi.fn((p: Partial<StageNodeData>) => view.rerender(<StageInspector node={mkNode({ ...stage, ...p })} onPatch={onPatch} {...props} />));
    const view = render(<StageInspector node={mkNode(stage)} onPatch={onPatch} {...props} />);
    const pin = await screen.findByRole("button", { name: "Pin medium" });
    pin.focus();
    fireEvent.click(pin);
    const reasoning = screen.getByRole("radiogroup", { name: "Reasoning effort" });
    expect(document.activeElement).toBe(within(reasoning).getByRole("radio", { checked: true }));
    expect(document.activeElement?.textContent).toMatch(/^Med/);
  });

  it("stays out of the way for a stage with its own level, a 5.5 model or an API stage", async () => {
    for (const over of [
      { substrate: "cli" as const, agentModel: "claude-opus-5-6", effort: "high" as const },
      { substrate: "cli" as const, agentModel: "claude-opus-5-5", effort: null },
      { substrate: "api" as const, agentModel: "claude-opus-5-6", effort: null },
    ]) {
      renderInspector(over);
      await act(() => Promise.resolve());
      expect(screen.queryByRole("button", { name: "Pin medium" })).toBeNull();
      cleanup();
    }
  });
});

describe("StageInspector: side by side (#1944)", () => {
  const role = (key: string, environment: "worktree" | "action"): Role =>
    ({ key, label: key, description: "", promptBody: "x", artifactKind: "diff", environment, canLoop: false, defaultTools: [], defaultSubstrate: "cli", defaultCheckpoint: false, tokenEstIn: 1, tokenEstOut: 1, isBuiltin: true });
  const theSwitch = () => screen.getByRole("switch", { name: "Run side by side with other writers" });

  it("is the author's word: off until switched on", () => {
    setArchetypes([role("implement", "worktree")]);
    const onPatch = renderInspector({});
    expect(theSwitch()).toHaveAttribute("aria-checked", "false");
    expect(theSwitch().title).toMatch(/You say that this stage and the ones beside it won't touch the same files/);
    expect(theSwitch().title).toMatch(/When a review sends work back, the stages beside the one it goes to keep what they did/);
    fireEvent.click(theSwitch());
    expect(onPatch).toHaveBeenCalledWith({ parallelSafe: true });
  });

  it("isn't for a role that ships, and says why", () => {
    setArchetypes([role("pull_request", "action")]);
    renderInspector({ role: "pull_request", parallelSafe: true });
    expect(theSwitch()).toBeDisabled();
    expect(theSwitch()).toHaveAttribute("aria-checked", "false");
    expect(theSwitch().title).toMatch(/commits or ships/);
  });
});
