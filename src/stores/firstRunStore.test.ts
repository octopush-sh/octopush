/**
 * firstRunStore — the one-shot "put a crew on it" invite.
 *
 * 1. never-ran → eligible; any prior run → not
 * 2. a failed count read never nags (treated as "ran")
 * 3. dismissed short-circuits the backend check entirely
 * 4. dismiss persists across a store rehydrate; markUsed is session-only
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const hasEverStartedRunMock = vi.fn();
const detectConnectionsMock = vi.fn();

vi.mock("../lib/ipc", () => ({
  ipc: {
    hasEverStartedRun: hasEverStartedRunMock,
    detectConnections: detectConnectionsMock,
  },
}));
vi.mock("../lib/claudeCli", () => ({ resetClaudeCliVersionCache: vi.fn() }));

const { useFirstRunStore, crewProviderReady } = await import("./firstRunStore");
const { useConnectionStore } = await import("./connectionStore");

beforeEach(() => {
  localStorage.clear();
  useFirstRunStore.setState({ dismissed: false, usedThisSession: false, everRan: null });
  hasEverStartedRunMock.mockReset();
});

describe("firstRunStore", () => {
  it("marks eligible only when the user has NEVER started a run", async () => {
    hasEverStartedRunMock.mockResolvedValue(false);
    await useFirstRunStore.getState().checkEligibility();
    expect(useFirstRunStore.getState().everRan).toBe(false);

    useFirstRunStore.setState({ everRan: null });
    hasEverStartedRunMock.mockResolvedValue(true);
    await useFirstRunStore.getState().checkEligibility();
    expect(useFirstRunStore.getState().everRan).toBe(true);
  });

  it("a failed read never nags", async () => {
    hasEverStartedRunMock.mockRejectedValue(new Error("offline"));
    await useFirstRunStore.getState().checkEligibility();
    expect(useFirstRunStore.getState().everRan).toBe(true);
  });

  it("dismissed short-circuits the backend check", async () => {
    useFirstRunStore.setState({ dismissed: true });
    await useFirstRunStore.getState().checkEligibility();
    expect(hasEverStartedRunMock).not.toHaveBeenCalled();
  });

  it("checkEligibility reads the signal only once per session", async () => {
    hasEverStartedRunMock.mockResolvedValue(false);
    await useFirstRunStore.getState().checkEligibility();
    await useFirstRunStore.getState().checkEligibility();
    expect(hasEverStartedRunMock).toHaveBeenCalledTimes(1);
  });

  it("a run started via ANY path retires the invite immediately", async () => {
    hasEverStartedRunMock.mockResolvedValue(false);
    await useFirstRunStore.getState().checkEligibility();
    expect(useFirstRunStore.getState().everRan).toBe(false);
    useFirstRunStore.getState().noteRunStarted();
    expect(useFirstRunStore.getState().everRan).toBe(true);
  });
});

describe("crewProviderReady", () => {
  const report = (active: { id: string; unattendedCapable: boolean } | null) => ({
    providers: [],
    active: active && { ...active, model: null },
    git: "found",
  });

  beforeEach(() => {
    detectConnectionsMock.mockReset();
    useConnectionStore.setState({ phase: "idle", report: null, active: null, ready: false, unattendedCapable: false });
  });

  it("is a read of the connection store: any active connection counts (#1319)", async () => {
    detectConnectionsMock.mockResolvedValue(report({ id: "anthropic-key", unattendedCapable: true }));
    expect(await crewProviderReady()).toBe(true);
    // A signed-in CLI counts too: the handoff puts every stage on the CLI.
    useConnectionStore.setState({ phase: "idle" });
    detectConnectionsMock.mockResolvedValue(report({ id: "claude-code", unattendedCapable: false }));
    expect(await crewProviderReady()).toBe(true);
  });

  it("false with nothing connected, and detects only once a session", async () => {
    detectConnectionsMock.mockResolvedValue(report(null));
    expect(await crewProviderReady()).toBe(false);
    expect(await crewProviderReady()).toBe(false);
    expect(detectConnectionsMock).toHaveBeenCalledTimes(1);
  });

  it("false when detection fails (never crash)", async () => {
    detectConnectionsMock.mockRejectedValue(new Error("boom"));
    expect(await crewProviderReady()).toBe(false);
  });
});
