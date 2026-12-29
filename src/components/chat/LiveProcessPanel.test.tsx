/**
 * The live process panel (#1160): the agent's background processes, every
 * conversation's in the workspace, each with who started it, its command,
 * workspace and conversation, uptime, port and status; its Stop, its port's
 * link and its output; the `$` process's terminal marked as yours; the
 * notice a mode switch leaves; and what it shows when nothing runs or the
 * list can't be read.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, act, cleanup, waitFor } from "@testing-library/react";
import type { BackgroundProcess } from "../../lib/ipc";

type EventHandler = (ev: { payload: unknown }) => void;
const handlers: Record<string, EventHandler> = {};
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn((eventName: string, handler: EventHandler) => {
    handlers[eventName] = handler;
    return Promise.resolve(() => {});
  }),
}));

vi.mock("../../lib/ipc", () => ({
  ipc: {
    listWorkspaceBackgroundProcesses: vi.fn(),
    listBackgroundProcesses: vi.fn(),
    readBackgroundOutput: vi.fn(),
    stopBackgroundProcess: vi.fn(),
    openFileInSystem: vi.fn(),
    stopShellCommand: vi.fn().mockResolvedValue(undefined),
    sendShellInput: vi.fn().mockResolvedValue(undefined),
    resizeShell: vi.fn().mockResolvedValue(undefined),
  },
}));

// xterm needs a canvas; the views it draws are tested by what they're given.
vi.mock("./XtermSurface", () => ({
  XtermSurface: ({ output, ariaLabel }: { output: { text: string } | null; ariaLabel?: string }) => (
    <pre data-testid="xterm" aria-label={ariaLabel}>
      {output?.text}
    </pre>
  ),
}));

const { ipc } = await import("../../lib/ipc");
const { useChatStore } = await import("../../stores/chatStore");
const { useWorkspaceStore } = await import("../../stores/workspaceStore");
const { useBackgroundProcessStore, BACKGROUND_STOPPED_EVENT, BACKGROUND_OUTPUT_EVENT } = await import("../../stores/backgroundProcessStore");
const { LiveProcessPanel } = await import("./LiveProcessPanel");

const NOW = 1_800_000_000;

function proc(over: Partial<BackgroundProcess> = {}): BackgroundProcess {
  return {
    id: "proc-1",
    kind: "background",
    command: "npm run dev",
    cwd: "/ws/web",
    startedAt: NOW - 12 * 60,
    running: true,
    exitCode: null,
    stopped: false,
    lost: false,
    unknown: false,
    threadId: "t-1",
    workspaceId: "w-1",
    endedAt: null,
    port: null,
    ...over,
  };
}

function seed(processes: BackgroundProcess[]) {
  vi.mocked(ipc.listWorkspaceBackgroundProcesses).mockResolvedValue(processes);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW * 1000);
  for (const fn of Object.values(ipc)) vi.mocked(fn as (...a: unknown[]) => unknown).mockReset();
  useBackgroundProcessStore.setState({ byThread: {}, loadErrorByWs: {}, stopping: {}, errorByProc: {}, outputs: {}, noticeByWs: {} });
  useChatStore.setState({
    activeThreadByWs: { "w-1": "t-1" },
    liveProcessByThread: {},
    liveOutputByCallId: {},
    threadsByWs: {
      "w-1": [
        { id: "t-1", workspaceId: "w-1", title: "Fix the login", createdAt: "", updatedAt: "" },
        { id: "t-2", workspaceId: "w-1", title: "Docs pass", createdAt: "", updatedAt: "" },
      ],
    },
  });
  useWorkspaceStore.setState({ workspaces: [{ id: "w-1", name: "run-history-sync" } as never] });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

async function mount() {
  render(<LiveProcessPanel workspaceId="w-1" />);
  await act(async () => {});
}

describe("LiveProcessPanel", () => {
  it("shows nothing when nothing runs", async () => {
    seed([]);
    await mount();
    expect(ipc.listWorkspaceBackgroundProcesses).toHaveBeenCalledWith("w-1");
    expect(document.querySelector('[data-tour="talk-process-panel"]')).toBeNull();
  });

  it("lists every conversation's processes, with who started each, its workspace and conversation, uptime, port and status", async () => {
    seed([
      proc({ port: 40020 }),
      proc({ id: "proc-2", threadId: "t-2", command: "tsc --watch", startedAt: NOW - 3 * 3600 - 5 * 60 }),
      proc({ id: "proc-3", command: "npm test", running: false, exitCode: 1, endedAt: NOW - 60 }),
      proc({ id: "proc-4", command: "old", running: false, stopped: true, endedAt: NOW - 3600 }),
    ]);
    await mount();
    const rows = document.querySelectorAll('[data-tour="talk-process-row"]');
    expect(rows).toHaveLength(3);
    const first = rows[0] as HTMLElement;
    expect(first.textContent).toContain("proc-2");
    expect(first.textContent).toContain("tsc --watch");
    expect(first.textContent).toContain("run-history-sync · Docs pass");
    expect(first.textContent).toContain("up 3h 05m");
    const dev = rows[1] as HTMLElement;
    expect(dev.textContent).toContain("run-history-sync · Fix the login");
    expect(dev.textContent).toContain("up 12m");
    expect(dev.querySelector('[data-tour="talk-process-status"]')?.textContent).toBe("running");
    expect(dev.querySelector('[data-origin="agent"]')).toHaveAttribute("title", "Started by the agent · kept running in the background");
    expect(screen.getByRole("button", { name: "Open http://localhost:40020" })).toHaveTextContent(":40020");
    // Ended a minute ago: its status, no Stop, no port.
    const ended = rows[2] as HTMLElement;
    expect(ended.querySelector('[data-tour="talk-process-status"]')?.textContent).toBe("exit 1");
    expect(ended.querySelector('[data-tour="talk-process-stop"]')).toBeNull();
    expect(ended.textContent).toContain("ran 11m");
  });

  it("stops a process, opens its port, and shows what went wrong on its row", async () => {
    seed([proc({ port: 5173 })]);
    await mount();
    vi.mocked(ipc.stopBackgroundProcess).mockRejectedValueOnce(new Error("busy"));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Stop proc-1" }));
    });
    expect(ipc.stopBackgroundProcess).toHaveBeenCalledWith("t-1", "proc-1");
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't stop it: busy");
    vi.mocked(ipc.openFileInSystem).mockResolvedValueOnce(undefined);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Open http://localhost:5173" }));
    });
    expect(ipc.openFileInSystem).toHaveBeenCalledWith("http://localhost:5173");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows what a process printed in a terminal view, its empty state, and new output as it comes", async () => {
    seed([proc(), proc({ id: "proc-2", command: "quiet" })]);
    await mount();
    vi.mocked(ipc.readBackgroundOutput).mockResolvedValueOnce({ text: "\u001b[32mready\u001b[0m in 300 ms\r\n", total: 26 });
    const toggle = screen.getByRole("button", { name: "Show the output of proc-1" });
    await act(async () => {
      fireEvent.click(toggle);
    });
    expect(ipc.readBackgroundOutput).toHaveBeenCalledWith("t-1", "proc-1");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    // Raw, its colours kept: xterm draws them, as for a `$` process.
    expect(screen.getByLabelText("Output of proc-1").textContent).toContain("\u001b[32mready\u001b[0m in 300 ms");
    act(() => handlers[BACKGROUND_OUTPUT_EVENT]({ payload: { workspaceId: "w-1", threadId: "t-1", id: "proc-1", chunk: "GET / 200", start: 26, total: 35 } }));
    expect(screen.getByLabelText("Output of proc-1")).toHaveTextContent("GET / 200");

    vi.mocked(ipc.readBackgroundOutput).mockResolvedValueOnce({ text: "", total: 0 });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Show the output of proc-2" }));
    });
    expect(screen.getByText("Nothing printed yet.")).toBeInTheDocument();
  });

  it("an output that can't be read says so", async () => {
    seed([proc()]);
    await mount();
    vi.mocked(ipc.readBackgroundOutput).mockRejectedValueOnce(new Error("gone"));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Show the output of proc-1" }));
    });
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't read what it printed.");
  });

  it("marks the live terminal as yours or the agent's, and doesn't list the agent's twice", async () => {
    seed([proc({ id: "proc-2", kind: "promoted", command: "cargo test" })]);
    useChatStore.setState({
      liveProcessByThread: { "t-1": { callId: "shell-9", command: "cargo test", workspaceId: "w-1", threadId: "t-1", origin: "agent", procId: "proc-2" } },
    });
    await mount();
    const origin = document.querySelector('[data-tour="talk-live-origin"] [data-origin]');
    expect(origin).toHaveAttribute("data-origin", "agent");
    expect(origin).toHaveAttribute("title", "Started by the agent · proc-2, moved here at its timeout");
    expect(document.querySelectorAll('[data-tour="talk-process-row"]')).toHaveLength(0);
    cleanup();
    useChatStore.setState({
      liveProcessByThread: { "t-1": { callId: "shell-10", command: "npm run dev", workspaceId: "w-1", threadId: "t-1", origin: "you" } },
    });
    await mount();
    expect(document.querySelector('[data-tour="talk-live-origin"] [data-origin]')).toHaveAttribute("title", "Started by you");
    expect(document.querySelectorAll('[data-tour="talk-process-row"]')).toHaveLength(1);
  });

  it("shows a mode switch's notice until dismissed", async () => {
    seed([]);
    await mount();
    act(() =>
      handlers[BACKGROUND_STOPPED_EVENT]({
        payload: { workspaceId: "w-1", threadId: "t-1", ids: ["proc-1"], notice: "Switching to Ask first stopped background process proc-1, which the agent can start again if you ask." },
      }),
    );
    expect(screen.getByRole("status")).toHaveTextContent("Switching to Ask first stopped background process proc-1, which the agent can start again if you ask.");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss this notice" }));
    expect(screen.queryByRole("status")).toBeNull();
    expect(document.querySelector('[data-tour="talk-process-panel"]')).toBeNull();
  });

  it("says when the list can't be read, and reads it again", async () => {
    vi.mocked(ipc.listWorkspaceBackgroundProcesses).mockRejectedValueOnce(new Error("daemon gone"));
    await mount();
    expect(screen.getByRole("alert")).toHaveTextContent("The agent's background processes couldn't be listed.");
    // What went wrong was only in the tooltip (#1898).
    expect(screen.getByRole("alert")).not.toHaveTextContent("daemon gone");
    fireEvent.click(screen.getByRole("button", { name: "Whole message" }));
    expect(screen.getByRole("alert")).toHaveTextContent("daemon gone");
    expect(screen.getByRole("button", { name: "Copy this error" })).toBeInTheDocument();
    seed([proc()]);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Look again" }));
    });
    await waitFor(() => expect(document.querySelectorAll('[data-tour="talk-process-row"]')).toHaveLength(1));
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
