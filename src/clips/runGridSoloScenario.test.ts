// The `run-grid-solo` clip scenario: its changeset points at a grid tab's slot
// glyph, clicks the first session off the grid, then reads the solo strip and
// goes back. That needs a four-pane grid stored for the active workspace, with
// a fifth session outside it.
import { describe, expect, it } from "vitest";
import { createDispatcher } from "./dispatcher";
import { SCENARIOS } from "../../scripts/clips/scenarios";
import { DEFAULT_FIXTURES } from "../../scripts/clips/scenarios/default";
import { LAYOUTS_KEY, readLayouts } from "../stores/terminalLayoutStore";
import type { TerminalRecord } from "../lib/types";

const scenario = SCENARIOS["run-grid-solo"];
const { handle } = createDispatcher(scenario);
const WS = DEFAULT_FIXTURES.WORKSPACES[1].id;

describe("run-grid-solo scenario", () => {
  it("stores a well-formed 2×2 grid of four of the workspace's five sessions", () => {
    expect(scenario.name).toBe("run-grid-solo");
    const sessions = handle("list_terminals", { workspaceId: WS }) as TerminalRecord[];
    expect(sessions).toHaveLength(5);
    const stored = readLayouts(JSON.parse(scenario.localStorage?.[LAYOUTS_KEY] ?? "null"));
    const grid = stored.run[WS];
    expect(grid.slots).toHaveLength(4);
    expect(grid.slots.every((id) => sessions.some((s) => s.id === id))).toBe(true);
    // One session is left off the grid, for the click that shows it on its own.
    expect(sessions.filter((s) => !grid.slots.includes(s.id))).toHaveLength(1);
    // The default scenario's project and workspace still open.
    expect(scenario.localStorage?.lastOpenedProjectPath).toBe(SCENARIOS.default.localStorage?.lastOpenedProjectPath);
    expect(handle("list_terminals", { workspaceId: "elsewhere" })).toEqual([]);
  });
});
