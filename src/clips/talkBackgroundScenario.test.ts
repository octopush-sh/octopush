// The `talk-background` clip scenario (#1160): its changeset points at the
// live process panel's rows, port and output view, which render only when
// the active workspace has background processes. The scenario must give the
// panel a running server with a port, another conversation's process, and
// output for each.
import { describe, expect, it } from "vitest";
import { createDispatcher } from "./dispatcher";
import { SCENARIOS } from "../../scripts/clips/scenarios";
import { DEFAULT_FIXTURES } from "../../scripts/clips/scenarios/default";
import type { BackgroundOutput, BackgroundProcess } from "../lib/ipc";
import type { ChatThread } from "../lib/types";

const scenario = SCENARIOS["talk-background"];
const { handle } = createDispatcher(scenario);
const WS = DEFAULT_FIXTURES.THREAD.workspaceId;

describe("talk-background scenario", () => {
  it("lists the workspace's processes: a server with a port, another conversation's, one that ended", () => {
    expect(scenario.name).toBe("talk-background");
    const listed = handle("list_workspace_background_processes", { workspaceId: WS }) as BackgroundProcess[];
    expect(listed.some((p) => p.running && p.port === 40020)).toBe(true);
    expect(new Set(listed.map((p) => p.threadId)).size).toBe(2);
    expect(listed.some((p) => !p.running && p.exitCode === 1)).toBe(true);
    expect(handle("list_workspace_background_processes", { workspaceId: "elsewhere" })).toEqual([]);
    const threads = handle("list_chat_threads", { workspaceId: WS }) as ChatThread[];
    expect(threads[0].id).toBe(DEFAULT_FIXTURES.THREAD.id);
    expect(listed.every((p) => threads.some((t) => t.id === p.threadId))).toBe(true);
  });

  it("gives each one output to read, and a stop that ends it", () => {
    for (const p of handle("list_workspace_background_processes", { workspaceId: WS }) as BackgroundProcess[]) {
      const out = handle("read_background_output", { threadId: p.threadId, id: p.id }) as BackgroundOutput;
      expect(out.text.length).toBeGreaterThan(0);
      expect(out.total).toBeGreaterThanOrEqual(out.text.length);
    }
    const stopped = handle("stop_background_process", { threadId: DEFAULT_FIXTURES.THREAD.id, id: "proc-1" }) as BackgroundProcess;
    expect(stopped).toMatchObject({ running: false, stopped: true, command: "npm run dev" });
  });
});
