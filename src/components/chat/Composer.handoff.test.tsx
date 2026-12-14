/**
 * A brief an outside agent handed over (#1686) lands in the Talk composer,
 * unsent, with one line saying where it came from.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, act } from "@testing-library/react";

const ipcMock = vi.hoisted(() => ({
  getThreadPermissionMode: vi.fn(async () => ({ stored: "edit", effective: "edit", forced: false })),
  setThreadPermissionMode: vi.fn(),
  takeWorkspaceHandoff: vi.fn(),
}));
vi.mock("../../lib/ipc", () => ({
  // Everything else the Composer reads answers with nothing.
  ipc: new Proxy(ipcMock as Record<string, unknown>, {
    get: (target, name: string) => target[name] ?? (async () => []),
  }),
}));

import { Composer } from "./Composer";
import { useChatStore } from "../../stores/chatStore";
import { useHandoffStore, resetHandoffStoreForTests } from "../../stores/handoffStore";
import { usePermissionModeStore } from "../../stores/permissionModeStore";

const NOTE = "Written by an agent through Octopush's MCP server. Nothing is sent until you send it.";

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

const send = vi.fn(async () => {});

beforeEach(() => {
  send.mockClear();
  ipcMock.takeWorkspaceHandoff.mockReset();
  resetHandoffStoreForTests();
  usePermissionModeStore.setState({ byThread: {} });
  useChatStore.setState({
    activeThreadByWs: { w1: "t1" },
    streamingByWs: {},
    composerSeedByWs: {},
    send,
  } as never);
});

async function handOver(brief: string) {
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
        handoffAt: "2026-12-14T10:00:00Z",
      },
    ],
    runs: [],
  });
  ipcMock.takeWorkspaceHandoff.mockResolvedValueOnce(brief);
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

  it("can be dismissed, and goes once the draft is sent", async () => {
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    await handOver("The brief");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss this note" }));
    expect(shown()).toBe(false);

    await handOver("Another brief");
    expect(shown()).toBe(true);
    await act(async () => {
      fireEvent.keyDown(textarea(), { key: "Enter" });
    });
    expect(shown()).toBe(false);
  });

  it("goes with the draft when the composer moves to another workspace", async () => {
    const { rerender } = render(<Composer workspaceId="w1" workspacePath="/ws" />);
    await handOver("The brief");
    expect(shown()).toBe(true);
    rerender(<Composer workspaceId="w2" workspacePath="/ws2" />);
    expect(shown()).toBe(false);
  });
});
