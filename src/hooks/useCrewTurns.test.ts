import { afterEach, describe, expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { ipc } from "../lib/ipc";
import { newStageData, type StageEdge, type StageNode } from "../components/builder/graph";
import { useCrewTurns } from "./useCrewTurns";

const node = (id: string, x: number, over: Partial<StageNode["data"]> = {}): StageNode => ({
  id, type: "stage", position: { x, y: id === "root" ? 0 : 100 }, data: { ...newStageData("implement"), customName: id, ...over },
});
const edges = ["a", "b"].map((id) => ({ id, source: "root", target: id, type: "flow", data: { kind: "flow" } })) as StageEdge[];
const crew = (over: { bx?: number; b?: Partial<StageNode["data"]> } = {}) => [node("root", 0), node("a", 0), node("b", over.bx ?? 200, over.b)];

describe("useCrewTurns (#1944)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("asks again when the crew changes, not when a card moves or a stage is told something else", async () => {
    const ask = vi.spyOn(ipc, "crewTurns").mockResolvedValue([{ waits: [2], text: "b will wait", mark: true }]);
    const { result, rerender } = renderHook(({ nodes }) => useCrewTurns(nodes, edges, true), { initialProps: { nodes: crew() } });
    await waitFor(() => expect(result.current).toEqual([{ ids: ["b"], text: "b will wait", mark: true }]));
    rerender({ nodes: crew({ bx: 400 }) });
    rerender({ nodes: crew({ b: { instructions: "Only docs/" } }) });
    await Promise.resolve();
    expect(ask).toHaveBeenCalledTimes(1);
    // Past its sibling, the card is numbered before it: another crew.
    rerender({ nodes: crew({ bx: -200 }) });
    await waitFor(() => expect(result.current[0].ids).toEqual(["a"]));
    rerender({ nodes: crew({ b: { parallelSafe: true } }) });
    await waitFor(() => expect(ask).toHaveBeenCalledTimes(3));
  });

  it("asks nothing and says nothing while the crew can't be saved", async () => {
    const ask = vi.spyOn(ipc, "crewTurns").mockResolvedValue([{ waits: [2], text: "b will wait", mark: true }]);
    const { result, rerender } = renderHook(({ ok }) => useCrewTurns(crew(), edges, ok), { initialProps: { ok: false } });
    await Promise.resolve();
    expect([ask.mock.calls.length, result.current]).toEqual([0, []]);
    rerender({ ok: true });
    await waitFor(() => expect(result.current).toHaveLength(1));
    rerender({ ok: false });
    expect(result.current).toEqual([]);
  });
});
