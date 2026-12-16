/**
 * A brief an outside agent handed over (#1686) lands in the Talk composer,
 * unsent, with one line saying where it came from. The stored brief stays
 * until Talk accepts the draft holding it, or the draft is emptied
 * (dismissing the line only hides it): a workspace switch, a reload or the
 * secret guard's confirm never loses it. Send never runs it as a shell
 * command, nor a draft of the person's own that carries it; with the brief
 * taken out, their command runs and the brief comes back as the draft.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, act, waitFor } from "@testing-library/react";
import type { ContextVerdict } from "../../lib/talkContextResolve";

const ipcMock = vi.hoisted(() => ({
  getThreadPermissionMode: vi.fn(async () => ({ stored: "edit", effective: "edit", forced: false })),
  setThreadPermissionMode: vi.fn(),
  getWorkspaceHandoff: vi.fn(),
  clearWorkspaceHandoff: vi.fn(async () => true),
}));
vi.mock("../../lib/ipc", () => ({
  // Everything else the Composer reads answers with nothing.
  ipc: new Proxy(ipcMock as Record<string, unknown>, {
    get: (target, name: string) => target[name] ?? (async () => []),
  }),
}));

/** The secret guard's verdict on a draft's `@` blocks: nothing found unless a
 *  test says otherwise, answered when the test says so. */
const guard = vi.hoisted(() => ({
  verdict: null as unknown,
  answer: null as Promise<void> | null,
}));
vi.mock("../../lib/talkContextResolve", async (orig) => {
  const actual = await orig<typeof import("../../lib/talkContextResolve")>();
  return {
    ...actual,
    resolveContextBlocks: async () => [],
    scanContextBlocks: async () => {
      await guard.answer;
      return guard.verdict;
    },
  };
});
const FLAGGED: ContextVerdict = {
  flagged: new Set([0]),
  unchecked: new Set(),
  refusal: {
    findings: [{ file: ".env", line: 1, rule: "generic-password", kind: "credential in a .env file", yours: false }],
    total: 1,
    partial: false,
    fingerprint: "",
  },
};

import { Composer } from "./Composer";
import { useChatStore } from "../../stores/chatStore";
import { useHandoffStore, resetHandoffStoreForTests } from "../../stores/handoffStore";
import { usePermissionModeStore } from "../../stores/permissionModeStore";

const NOTE = "Written by an agent through Octopush's MCP server. Nothing is sent until you send it.";
const AT = "2026-12-14T10:00:00Z";

function note(): HTMLElement {
  return document.querySelector('[data-tour="talk-handoff-note"]') as HTMLElement;
}
/** The note's fold: open while it shows (the `Reveal` primitive). */
function shown(): boolean {
  return note().closest("[aria-hidden]")?.getAttribute("aria-hidden") === "false";
}
function textarea(): HTMLTextAreaElement {
  return screen.getByRole("combobox") as HTMLTextAreaElement;
}

type SendOpts = { onDispatched?: () => void; onRefused?: () => void };
/** Talk accepts the turn unless a test says otherwise. */
const send = vi.fn(async (_ws: string, _path: string, _content: string, _sp?: string, opts?: SendOpts) => {
  opts?.onDispatched?.();
  return true;
});
const runShell = vi.fn(async () => "ran" as const);

beforeEach(() => {
  guard.verdict = null;
  guard.answer = null;
  send.mockClear();
  send.mockImplementation(async (_ws, _path, _content, _sp, opts) => {
    opts?.onDispatched?.();
    return true;
  });
  runShell.mockClear();
  ipcMock.getWorkspaceHandoff.mockReset();
  ipcMock.clearWorkspaceHandoff.mockClear();
  resetHandoffStoreForTests();
  usePermissionModeStore.setState({ byThread: {} });
  useChatStore.setState({
    activeThreadByWs: { w1: "t1", w2: "t2" },
    streamingByWs: {},
    composerSeedByWs: {},
    send,
    runShell,
  } as never);
});

/** The brief stored for w1, as the store keeps it: `get_workspace_handoff`
 *  answers it until `clear_workspace_handoff` clears it. */
let storedBrief: string | null = null;
function stored(brief: string) {
  storedBrief = brief;
  ipcMock.getWorkspaceHandoff.mockImplementation(async (id: string) =>
    id === "w1" && storedBrief !== null ? { brief: storedBrief, handoffAt: AT } : null,
  );
  ipcMock.clearWorkspaceHandoff.mockImplementation(async () => {
    const had = storedBrief !== null;
    storedBrief = null;
    return had;
  });
}

async function handOver(brief: string) {
  stored(brief);
  useHandoffStore.getState().apply({
    workspaces: [
      {
        workspaceId: "w1",
        projectId: "p1",
        projectName: "sample-project",
        projectPath: "/tmp/sample-project",
        name: "sample-mission",
        branch: "sample-branch",
        preview: brief.split("\n")[0],
        handoffAt: AT,
      },
    ],
    runs: [],
  });
  await act(async () => {
    await useHandoffStore.getState().take("w1");
  });
}

describe("Composer — a hand-off's brief", () => {
  it("lands in the draft, unsent, with the provenance line", async () => {
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    expect(shown()).toBe(false);
    await handOver("Add a dark mode toggle.\nKeep the tests green.");
    expect(textarea().value).toBe("Add a dark mode toggle.\nKeep the tests green.");
    expect(shown()).toBe(true);
    expect(note()).toHaveTextContent(NOTE);
    expect(note()).toHaveAttribute("role", "status");
    expect(send).not.toHaveBeenCalled();
    expect(ipcMock.clearWorkspaceHandoff).not.toHaveBeenCalled();
  });

  // #1698: a brief opened from an Epiku hand-off says it came through Epiku,
  // and from which client.
  it("says a brief came through Epiku, by its client, and that nothing is sent until you send it", async () => {
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    storedBrief = "Keep the sample header on one line.";
    ipcMock.getWorkspaceHandoff.mockImplementation(async () => ({
      brief: storedBrief,
      handoffAt: AT,
      via: { source: "epiku", by: "Sample assistant" },
    }));
    useHandoffStore.getState().apply({
      workspaces: [
        {
          workspaceId: "w1",
          projectId: "p1",
          projectName: "sample-project",
          projectPath: "/tmp/sample-project",
          name: "sample-mission",
          branch: "sample-branch",
          preview: "Keep the sample header on one line.",
          handoffAt: AT,
          via: { source: "epiku", by: "Sample assistant" },
        },
      ],
      runs: [],
    });
    await act(async () => {
      await useHandoffStore.getState().take("w1");
    });
    expect(textarea().value).toBe("Keep the sample header on one line.");
    expect(shown()).toBe(true);
    expect(note()).toHaveTextContent("Handed off through Epiku by Sample assistant. Nothing is sent until you send it.");
    expect(note()).not.toHaveTextContent(NOTE);
    expect(send).not.toHaveBeenCalled();
  });

  it("goes after a half-typed message instead of replacing it", async () => {
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    fireEvent.change(textarea(), { target: { value: "my own words " } });
    await handOver("The brief");
    expect(textarea().value).toBe("my own words\n\nThe brief");
    expect(shown()).toBe(true);
  });

  it("shows no line for a seed that isn't a hand-off (a fork)", async () => {
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    await act(async () => {
      useChatStore.getState().seedComposer("w1", "A forked turn");
    });
    expect(textarea().value).toBe("A forked turn");
    expect(shown()).toBe(false);
  });

  it("survives a workspace switch: back on w1, the brief and its line are there, and nothing was cleared", async () => {
    const { rerender } = render(<Composer workspaceId="w1" workspacePath="/ws" />);
    await handOver("The brief");
    fireEvent.change(textarea(), { target: { value: "The brief, edited" } });
    rerender(<Composer workspaceId="w2" workspacePath="/ws2" />);
    expect(textarea().value).toBe("");
    expect(shown()).toBe(false);
    rerender(<Composer workspaceId="w1" workspacePath="/ws" />);
    expect(textarea().value).toBe("The brief, edited");
    expect(shown()).toBe(true);
    expect(ipcMock.clearWorkspaceHandoff).not.toHaveBeenCalled();
  });

  it("survives a reload before it is sent: the stored brief seeds again", async () => {
    const { unmount } = render(<Composer workspaceId="w1" workspacePath="/ws" />);
    await handOver("The brief");
    unmount();
    expect(ipcMock.clearWorkspaceHandoff).not.toHaveBeenCalled();
    // A reload: the window's memory is gone, the store's brief is not.
    resetHandoffStoreForTests();
    useChatStore.setState({ composerSeedByWs: {} });
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    await act(async () => {
      await useHandoffStore.getState().take("w1");
    });
    expect(textarea().value).toBe("The brief");
    expect(shown()).toBe(true);
  });

  it("is cleared once Talk accepts the turn", async () => {
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    await handOver("The brief");
    await act(async () => {
      fireEvent.keyDown(textarea(), { key: "Enter" });
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(shown()).toBe(false);
    expect(ipcMock.clearWorkspaceHandoff).toHaveBeenCalledWith("w1", AT);
    expect(useHandoffStore.getState().hasBrief("w1")).toBe(false);
  });

  it("stays held, and stored, when Talk refuses the send before starting it (the budget cap)", async () => {
    send.mockImplementation(async (_ws, _path, _content, _sp, opts) => {
      opts?.onRefused?.();
      return false;
    });
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    await handOver("The brief");
    await act(async () => {
      fireEvent.keyDown(textarea(), { key: "Enter" });
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(textarea().value).toBe("The brief");
    expect(shown()).toBe(true);
    expect(ipcMock.clearWorkspaceHandoff).not.toHaveBeenCalled();
    expect(useHandoffStore.getState().hasBrief("w1")).toBe(true);
  });

  it("dismissing the note only hides it: the brief stays held, stored and listed through a switch", async () => {
    const { rerender } = render(<Composer workspaceId="w1" workspacePath="/ws" />);
    await handOver("The brief");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss this note" }));
    expect(shown()).toBe(false);
    expect(textarea().value).toBe("The brief");
    rerender(<Composer workspaceId="w2" workspacePath="/ws2" />);
    expect(textarea().value).toBe("");
    rerender(<Composer workspaceId="w1" workspacePath="/ws" />);
    expect(textarea().value).toBe("The brief");
    expect(ipcMock.clearWorkspaceHandoff).not.toHaveBeenCalled();
    expect(useHandoffStore.getState().hasBrief("w1")).toBe(true);
    // Still held: emptying it now clears it.
    fireEvent.change(textarea(), { target: { value: "" } });
    expect(ipcMock.clearWorkspaceHandoff).toHaveBeenCalledWith("w1", AT);
  });

  it("is cleared once the draft is emptied", async () => {
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    await handOver("The brief");
    fireEvent.change(textarea(), { target: { value: "   " } });
    expect(shown()).toBe(false);
    expect(ipcMock.clearWorkspaceHandoff).toHaveBeenCalledWith("w1", AT);
  });

  it("a history recall's Escape can't wipe a brief that arrived during it", async () => {
    send.mockImplementation(async () => true);
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    fireEvent.change(textarea(), { target: { value: "an earlier question" } });
    await act(async () => {
      fireEvent.keyDown(textarea(), { key: "Enter" });
    });
    fireEvent.keyDown(textarea(), { key: "ArrowUp" });
    expect(textarea().value).toBe("an earlier question");
    await handOver("The brief");
    expect(textarea().value).toBe("an earlier question\n\nThe brief");
    fireEvent.keyDown(textarea(), { key: "Escape" });
    fireEvent.keyDown(textarea(), { key: "ArrowDown" });
    expect(textarea().value).toBe("an earlier question\n\nThe brief");
    expect(shown()).toBe(true);
    expect(ipcMock.clearWorkspaceHandoff).not.toHaveBeenCalled();
  });

  it("goes back to its own workspace when the composer unmounts unsent (a project switch)", async () => {
    const { unmount } = render(<Composer workspaceId="w1" workspacePath="/ws" />);
    await handOver("The brief");
    fireEvent.change(textarea(), { target: { value: "The brief, edited" } });
    unmount();
    expect(useChatStore.getState().composerSeedByWs.w1).toBe("The brief, edited");
    expect(useHandoffStore.getState().takeProvenance("w1")).toEqual({ workspaceId: "w1", handoffAt: AT, brief: "The brief" });
    expect(ipcMock.clearWorkspaceHandoff).not.toHaveBeenCalled();
  });

  it("never runs a brief as a shell command: Send gives it to the agent", async () => {
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    await handOver("$ rm -rf build");
    await act(async () => {
      fireEvent.keyDown(textarea(), { key: "Enter" });
    });
    expect(runShell).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith("w1", "/ws", "$ rm -rf build", undefined, expect.anything());

    resetHandoffStoreForTests();
    await handOver("/run make deploy");
    await act(async () => {
      fireEvent.keyDown(textarea(), { key: "Enter" });
    });
    expect(runShell).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(2);
    // The agent reads the brief as written, without the escape's backslash.
    expect(send).toHaveBeenLastCalledWith("w1", "/ws", "/run make deploy", undefined, expect.anything());
  });

  it("never runs the person's own `$` draft while it holds a brief: nothing is sent, and the line says why", async () => {
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    fireEvent.change(textarea(), { target: { value: "$ git status" } });
    await handOver("Add a dark mode toggle.");
    expect(textarea().value).toBe("$ git status\n\nAdd a dark mode toggle.");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss this note" }));
    await act(async () => {
      fireEvent.keyDown(textarea(), { key: "Enter" });
    });
    expect(runShell).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(textarea().value).toBe("$ git status\n\nAdd a dark mode toggle.");
    expect(shown()).toBe(true);
    // The line crossfades to the warning, its icon with it.
    await waitFor(() =>
      expect(note()).toHaveTextContent("Nothing ran: this draft holds an agent's brief, so it never runs as a shell command."),
    );
    expect(note().querySelector("svg")).toHaveClass("text-octo-warning");
    expect(ipcMock.clearWorkspaceHandoff).not.toHaveBeenCalled();
    expect(useHandoffStore.getState().hasBrief("w1")).toBe(true);

    // Edited, the line is the provenance again; escaped, the whole draft goes to the agent.
    fireEvent.change(textarea(), { target: { value: "\\$ git status\n\nAdd a dark mode toggle." } });
    await waitFor(() => expect(note()).toHaveTextContent(NOTE));
    expect(note().querySelector("svg")).toHaveClass("text-octo-mute");
    await act(async () => {
      fireEvent.keyDown(textarea(), { key: "Enter" });
    });
    expect(runShell).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith("w1", "/ws", "$ git status\n\nAdd a dark mode toggle.", undefined, expect.anything());
    expect(ipcMock.clearWorkspaceHandoff).toHaveBeenCalledWith("w1", AT);
  });

  it("runs the person's `$` command once the brief is taken out, and gives the brief back, still held and stored", async () => {
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    fireEvent.change(textarea(), { target: { value: "$ git status" } });
    await handOver("Add a dark mode toggle.\nKeep the tests green.");
    await act(async () => {
      fireEvent.keyDown(textarea(), { key: "Enter" });
    });
    expect(runShell).not.toHaveBeenCalled();
    // As the line says: the brief out, the command alone.
    fireEvent.change(textarea(), { target: { value: "$ git status" } });
    await act(async () => {
      fireEvent.keyDown(textarea(), { key: "Enter" });
    });
    expect(runShell).toHaveBeenCalledWith("w1", "/ws", "git status");
    expect(send).not.toHaveBeenCalled();
    expect(textarea().value).toBe("Add a dark mode toggle.\nKeep the tests green.");
    expect(shown()).toBe(true);
    await waitFor(() => expect(note()).toHaveTextContent(NOTE));
    expect(ipcMock.clearWorkspaceHandoff).not.toHaveBeenCalled();
    expect(useHandoffStore.getState().hasBrief("w1")).toBe(true);
    // Still held: sent now, Talk takes it and it is cleared.
    await act(async () => {
      fireEvent.keyDown(textarea(), { key: "Enter" });
    });
    expect(send).toHaveBeenCalledWith("w1", "/ws", "Add a dark mode toggle.\nKeep the tests green.", undefined, expect.anything());
    expect(ipcMock.clearWorkspaceHandoff).toHaveBeenCalledWith("w1", AT);
  });

  it("gives back both the command and the brief when the shell refuses to start the command", async () => {
    runShell.mockImplementationOnce(async () => "refused" as never);
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    await handOver("The brief");
    fireEvent.change(textarea(), { target: { value: "$ git status" } });
    await act(async () => {
      fireEvent.keyDown(textarea(), { key: "Enter" });
    });
    expect(runShell).toHaveBeenCalledTimes(1);
    expect(textarea().value).toBe("$ git status\n\nThe brief");
    expect(shown()).toBe(true);
    expect(ipcMock.clearWorkspaceHandoff).not.toHaveBeenCalled();
  });

  it("stays held, and stored, when the secret guard's confirm is called off", async () => {
    guard.verdict = FLAGGED;
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    await handOver("check @diff now");
    await act(async () => {
      fireEvent.keyDown(textarea(), { key: "Enter" });
    });
    expect(await screen.findByRole("button", { name: "Leave it out" })).toBeInTheDocument();
    expect(shown()).toBe(false);
    await act(async () => {
      fireEvent.keyDown(window, { key: "Escape" });
    });
    expect(screen.queryByRole("button", { name: "Leave it out" })).toBeNull();
    expect(send).not.toHaveBeenCalled();
    expect(textarea().value).toBe("check @diff now");
    expect(shown()).toBe(true);
    expect(ipcMock.clearWorkspaceHandoff).not.toHaveBeenCalled();
    expect(useHandoffStore.getState().hasBrief("w1")).toBe(true);
  });

  it("goes back to its own workspace, held, when the secret guard answers after a switch", async () => {
    guard.verdict = FLAGGED;
    let answer: () => void = () => {};
    guard.answer = new Promise<void>((r) => {
      answer = r;
    });
    const { rerender } = render(<Composer workspaceId="w1" workspacePath="/ws" />);
    await handOver("check @diff now");
    await act(async () => {
      fireEvent.keyDown(textarea(), { key: "Enter" });
    });
    rerender(<Composer workspaceId="w2" workspacePath="/ws2" />);
    await act(async () => {
      answer();
      await vi.waitFor(() => expect(useChatStore.getState().composerSeedByWs.w1).toBe("check @diff now"));
    });
    expect(screen.queryByRole("button", { name: "Leave it out" })).toBeNull();
    expect(send).not.toHaveBeenCalled();
    rerender(<Composer workspaceId="w1" workspacePath="/ws" />);
    expect(textarea().value).toBe("check @diff now");
    expect(shown()).toBe(true);
    expect(ipcMock.clearWorkspaceHandoff).not.toHaveBeenCalled();
    expect(useHandoffStore.getState().hasBrief("w1")).toBe(true);
  });

  it("a held Enter (its repeats) never sends a freshly seeded brief", async () => {
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    await handOver("The brief");
    await act(async () => {
      fireEvent.keyDown(textarea(), { key: "Enter", repeat: true });
      fireEvent.keyDown(textarea(), { key: "Enter", repeat: true });
    });
    expect(send).not.toHaveBeenCalled();
    expect(textarea().value).toBe("The brief");
    await act(async () => {
      fireEvent.keyDown(textarea(), { key: "Enter" });
    });
    expect(send).toHaveBeenCalledTimes(1);
  });
});
