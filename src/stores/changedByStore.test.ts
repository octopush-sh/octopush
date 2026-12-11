import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";

const h = vi.hoisted(() => ({
  handlers: {} as Record<string, (ev: { payload: unknown }) => void>,
  load: vi.fn(),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, cb: (ev: { payload: unknown }) => void) => {
    h.handlers[name] = cb;
    return () => {};
  }),
  once: vi.fn(async () => () => {}),
  emit: vi.fn(async () => {}),
}));

vi.mock("../lib/changedBy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/changedBy")>()),
  loadCrewAttribution: h.load,
}));

import { resetChangedBy, useChangedBy } from "./changedByStore";
import { useChangedByView } from "../hooks/useChangedByView";
import { RUN_EVENTS } from "../lib/ipc";
import type { CrewAttribution } from "../lib/changedBy";

const record: CrewAttribution = { snapshots: {}, trailers: {}, crew: false };

function mountView() {
  return renderHook(() => useChangedByView("w1", "/repo", 0, ["a.ts"], "working"));
}

describe("changedByStore (#1477)", () => {
  beforeEach(() => {
    resetChangedBy();
    h.load.mockReset();
    h.load.mockResolvedValue(record);
  });

  it("reads again when Review is opened again with the same files", async () => {
    const first = mountView();
    await waitFor(() => expect(h.load).toHaveBeenCalledTimes(1));
    // The same files while it stays on screen ask nothing again.
    first.rerender();
    first.unmount();
    mountView();
    await waitFor(() => expect(h.load).toHaveBeenCalledTimes(2));
  });

  it("reads again when a crew stage of the workspace updates, with the same files", async () => {
    mountView();
    await waitFor(() => expect(h.load).toHaveBeenCalledTimes(1));
    // Another workspace's stage changes nothing here.
    act(() => h.handlers[RUN_EVENTS.stageUpdate]({ payload: { runId: "r2", run: { workspaceId: "w2" } } }));
    expect(h.load).toHaveBeenCalledTimes(1);
    act(() => h.handlers[RUN_EVENTS.stageUpdate]({ payload: { runId: "r1", run: { workspaceId: "w1" } } }));
    await waitFor(() => expect(h.load).toHaveBeenCalledTimes(2));
  });

  it("asks again after a failed read", async () => {
    h.load.mockRejectedValueOnce(new Error("ipc down"));
    const { load } = useChangedBy.getState();
    await load("w1", "/repo", 0, "k");
    expect(useChangedBy.getState().dataByWs.w1).toBeUndefined();
    await load("w1", "/repo", 0, "k");
    expect(h.load).toHaveBeenCalledTimes(2);
    expect(useChangedBy.getState().dataByWs.w1?.data).toBe(record);
    // A key that was read asks nothing again.
    await load("w1", "/repo", 0, "k");
    expect(h.load).toHaveBeenCalledTimes(2);
  });
});
