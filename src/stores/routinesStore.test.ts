import { describe, it, expect, vi, beforeEach } from "vitest";
import type { RoutinePhaseEvent } from "../lib/ipc";

// Mock the ipc + toast layer so the store runs without Tauri.
const runRoutineNow = vi.fn();
let phaseHandler: ((ev: RoutinePhaseEvent) => void) | null = null;
const unlistenPhase = vi.fn();
vi.mock("../lib/ipc", () => ({
  ipc: {
    listRoutines: vi.fn().mockResolvedValue([]),
    runRoutineNow: (...a: unknown[]) => runRoutineNow(...a),
    onRoutinePhase: (handler: (ev: RoutinePhaseEvent) => void) => {
      phaseHandler = handler;
      return Promise.resolve(() => {
        phaseHandler = null;
        unlistenPhase();
      });
    },
  },
}));
const pushToast = vi.fn();
vi.mock("../components/Toasts", () => ({ pushToast: (t: unknown) => pushToast(t) }));

const { useRoutinesStore, describeRoutinePhase } = await import("./routinesStore");

describe("routinesStore — run-now pending state", () => {
  beforeEach(() => {
    runRoutineNow.mockReset();
    pushToast.mockReset();
    unlistenPhase.mockReset();
    useRoutinesStore.setState({ routines: [], runningNow: [], phaseById: {} });
  });

  it("marks a routine pending while its fire is in flight, and clears it after", async () => {
    let resolve!: (v: { outcome: string }) => void;
    runRoutineNow.mockReturnValue(new Promise((r) => { resolve = r; }));

    const p = useRoutinesStore.getState().runNow("r1");
    // In flight ⇒ the Run-now button is disabled off this list.
    expect(useRoutinesStore.getState().runningNow).toContain("r1");

    await vi.waitFor(() => expect(runRoutineNow).toHaveBeenCalled());
    resolve({ outcome: "dispatched" });
    await p;
    expect(useRoutinesStore.getState().runningNow).not.toContain("r1");
  });

  it("says a skip's first line in the sentence, and hands the toast all of it (#1898)", async () => {
    const reason = "condition error: exit 2 · gh: command not found\nchecking…\ngh: command not found";
    runRoutineNow.mockResolvedValue({ outcome: "skipped", skip: "condition_error", reason });
    await useRoutinesStore.getState().runNow("r1");
    expect(pushToast).toHaveBeenCalledWith(expect.objectContaining({
      body: "The window was skipped — condition error: exit 2 · gh: command not found.", detail: reason,
    }));
    pushToast.mockReset();
    runRoutineNow.mockResolvedValue({ outcome: "skipped", skip: "condition_not_met", reason: "condition not met" });
    await useRoutinesStore.getState().runNow("r1");
    expect(pushToast.mock.calls[0][0].detail).toBeUndefined();
  });

  it("a setup that failed gets its own toast: the summary in the sentence, all it printed in its detail (#1898)", async () => {
    const reason = "setup failed: exit 1 · npm error 403\n+ npm ci\nnpm error 403";
    runRoutineNow.mockResolvedValue({ outcome: "skipped", skip: "setup_failed", reason });
    await useRoutinesStore.getState().runNow("r1");
    expect(pushToast).toHaveBeenCalledWith(expect.objectContaining({
      level: "error", title: "Setup failed", detail: reason,
      body: "The project's setup script failed in the fresh workspace, so no crew ran (exit 1 · npm error 403).",
    }));
  });

  it("ignores a re-click for the same routine while it is still running", async () => {
    let resolve!: (v: { outcome: string }) => void;
    runRoutineNow.mockReturnValue(new Promise((r) => { resolve = r; }));

    const first = useRoutinesStore.getState().runNow("r1");
    // A second click while pending is a no-op — no duplicate concurrent fire.
    await useRoutinesStore.getState().runNow("r1");
    await vi.waitFor(() => expect(runRoutineNow).toHaveBeenCalled());
    expect(runRoutineNow).toHaveBeenCalledTimes(1);

    resolve({ outcome: "dispatched" });
    await first;
  });

  it("clears the pending flag even when the fire rejects", async () => {
    runRoutineNow.mockRejectedValue(new Error("boom"));
    await useRoutinesStore.getState().runNow("r1");
    expect(useRoutinesStore.getState().runningNow).not.toContain("r1");
  });

  it("follows the fire's phases while it runs, then forgets them", async () => {
    let resolve!: (v: { outcome: string }) => void;
    runRoutineNow.mockReturnValue(new Promise((r) => { resolve = r; }));

    const p = useRoutinesStore.getState().runNow("r1");
    await vi.waitFor(() => expect(runRoutineNow).toHaveBeenCalled());
    phaseHandler?.({ routineId: "r1", phase: "setup" });
    // Another routine's fire is not this row's progress.
    phaseHandler?.({ routineId: "r2", phase: "condition" });
    expect(useRoutinesStore.getState().phaseById).toEqual({ r1: "setup" });
    expect(describeRoutinePhase("setup")).toBe("running the setup script…");

    resolve({ outcome: "dispatched" });
    await p;
    expect(useRoutinesStore.getState().phaseById).toEqual({});
    expect(unlistenPhase).toHaveBeenCalledTimes(1);
  });

  it("gives a failed setup its own error toast", async () => {
    runRoutineNow.mockResolvedValue({ outcome: "skipped", skip: "setup_failed", reason: "setup failed: exit 1" });
    await useRoutinesStore.getState().runNow("r1");
    expect(pushToast).toHaveBeenCalledTimes(1);
    const toast = pushToast.mock.calls[0][0] as { level: string; title: string; body: string };
    expect(toast.level).toBe("error");
    expect(toast.title).toBe("Setup failed");
    expect(toast.body).not.toContain("window was skipped");
    expect(toast.body).toContain("exit 1");
  });

  it("says how to sign in again when an expired Claude sign-in held the fire (#1501)", async () => {
    runRoutineNow.mockResolvedValue({
      outcome: "skipped",
      skip: "sign_in_expired",
      reason: "Claude sign-in expired · run claude auth login",
    });
    await useRoutinesStore.getState().runNow("r1");
    expect(pushToast).toHaveBeenCalledTimes(1);
    const toast = pushToast.mock.calls[0][0] as { title: string; body: string; command?: string };
    expect(toast.title).toBe("Claude sign-in expired");
    expect(toast.body).toContain("Run claude auth login in a terminal, then run it again.");
    expect(toast.command).toBe("claude auth login");
    expect(toast.body).not.toContain("window was skipped");
  });

  it("says a fire is already in progress when the schedule started one first (#1943)", async () => {
    runRoutineNow.mockResolvedValue({ outcome: "skipped", skip: "still_firing", reason: "condition still running" });
    await useRoutinesStore.getState().runNow("r1");
    expect(pushToast).toHaveBeenCalledTimes(1);
    expect(pushToast).toHaveBeenCalledWith(expect.objectContaining({
      title: "Already firing",
      body: "Nothing new was started: condition still running.",
    }));
  });

  it("says how long a condition with its own limit may take (#1943)", () => {
    expect(describeRoutinePhase("condition")).toBe("checking its condition…");
    expect(describeRoutinePhase("condition", null)).toBe("checking its condition…");
    expect(describeRoutinePhase("condition", 90)).toBe("checking its condition, up to 90s…");
    expect(describeRoutinePhase("condition", 600)).toBe("checking its condition, up to 10 min…");
    expect(describeRoutinePhase("setup", 600)).toBe("running the setup script…");
  });

  it("keeps the skip toast for an empty window", async () => {
    runRoutineNow.mockResolvedValue({ outcome: "skipped", skip: "condition_not_met", reason: "condition not met" });
    await useRoutinesStore.getState().runNow("r1");
    expect(pushToast).toHaveBeenCalledWith(expect.objectContaining({ title: "Nothing to run" }));
  });
});
