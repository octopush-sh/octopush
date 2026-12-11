import { beforeEach, describe, expect, it, vi } from "vitest";

const managedEffortMock = vi.hoisted(() => vi.fn());
vi.mock("./ipc", async () => {
  const actual = await vi.importActual<any>("./ipc");
  return { ...actual, ipc: { ...actual.ipc, managedClaudeEffort: managedEffortMock } };
});

const {
  effectiveClaudeEffort,
  loadManagedClaudeEffort,
  managedEffortBinds,
  managedEffortNote,
  resetManagedClaudeEffortCache,
} = await import("./managedEffort");

beforeEach(() => {
  resetManagedClaudeEffortCache();
  managedEffortMock.mockReset();
});

describe("effectiveClaudeEffort — mirrors ManagedEffort::effective", () => {
  it("runs at the locked level, whatever the stage asks for", () => {
    const lock = { locked: "medium" as const, max: "high" as const };
    expect(effectiveClaudeEffort(lock, "max")).toBe("medium");
    expect(effectiveClaudeEffort(lock, null)).toBe("medium");
  });

  it("caps a level above the max and leaves the rest, Auto included", () => {
    const cap = { locked: null, max: "high" as const };
    expect(effectiveClaudeEffort(cap, "max")).toBe("high");
    expect(effectiveClaudeEffort(cap, "xhigh")).toBe("high");
    expect(effectiveClaudeEffort(cap, "high")).toBe("high");
    expect(effectiveClaudeEffort(cap, "low")).toBe("low");
    expect(effectiveClaudeEffort(cap, null)).toBeNull();
    expect(effectiveClaudeEffort(null, "max")).toBe("max");
  });
});

describe("managedEffortNote", () => {
  it("names the locked level, or the cap only when it lowers the stage", () => {
    expect(managedEffortNote({ locked: "medium", max: null }, "low")).toBe("Effort set by your organization: medium");
    expect(managedEffortNote({ locked: null, max: "high" }, "max")).toBe("Effort capped by your organization: high");
    expect(managedEffortNote({ locked: null, max: "high" }, "medium")).toBeNull();
    expect(managedEffortNote(null, "max")).toBeNull();
  });
});

describe("managedEffortBinds", () => {
  it("binds Claude Code CLI stages only", () => {
    expect(managedEffortBinds("cli", "claude-opus-5-5")).toBe(true);
    expect(managedEffortBinds("cli", "gpt-5.5")).toBe(false);
    expect(managedEffortBinds("api", "claude-opus-5-5")).toBe(false);
  });
});

describe("loadManagedClaudeEffort", () => {
  it("reads once, and reads nothing set as null", async () => {
    managedEffortMock.mockResolvedValue({ locked: null, max: null });
    expect(await loadManagedClaudeEffort()).toBeNull();
    expect(await loadManagedClaudeEffort()).toBeNull();
    expect(managedEffortMock).toHaveBeenCalledTimes(1);
  });

  it("retries after a failed read", async () => {
    managedEffortMock.mockRejectedValueOnce(new Error("no")).mockResolvedValue({ locked: "low", max: null });
    expect(await loadManagedClaudeEffort()).toBeNull();
    expect(await loadManagedClaudeEffort()).toEqual({ locked: "low", max: null });
  });
});
