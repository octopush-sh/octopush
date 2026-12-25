/**
 * "Think it through" on the real `App` (#1950), over the clips' mocked IPC
 * with a small backend that remembers what it is asked: one project per idea,
 * its Talk open with the prompt sent once, the rail's label, and the words of
 * a sketch nothing was ever sent in.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { createDispatcher } from "./clips/dispatcher";
import { defaultScenario } from "../scripts/clips/scenarios/default";
import { firstBuild } from "../scripts/clips/scenarios/first-build";
import type { Connections } from "./lib/ipc";
import type { ChatThread, ProjectInfo, Workspace } from "./lib/types";
import App from "./App";
import { useChatStore } from "./stores/chatStore";
import { useConnectionStore } from "./stores/connectionStore";
import { useProjectStore } from "./stores/projectStore";
import { useWorkspacePrefs } from "./stores/workspacePrefsStore";
import { useWorkspaceStore } from "./stores/workspaceStore";

const PROMPT = "A habit tracker that shows my week";
const CONNECTIONS = firstBuild.commands.detect_connections as Connections;
const TEMPLATE = (defaultScenario.commands.list_workspaces as Workspace[])[0];

/** What the backend holds, and what it was asked to make or send. */
let projects: ProjectInfo[];
let workspaces: Workspace[];
let threads: ChatThread[];
let messages: { id: number; threadId: string; role: string; content: string }[];
let made: Record<string, unknown>[];
let sent: Record<string, unknown>[];
/** The model the connection runs, when it runs one. */
let oneModel: string | null;
/** Refuses the next turn before its message is stored. */
let refuse: string | null;
/** Holds every workspace list but the first, until released. */
let hold: Promise<void> | null;
let lists: number;

function add(id: string, name: string, task: string, sketch: boolean): ProjectInfo {
  const path = `/Users/sample-person/Octopush/${name}`;
  const project: ProjectInfo = { id, name, path, jiraProjectKey: null, pinned: false, tint: null, groupId: null, sketch };
  projects.push(project);
  workspaces.push({ ...TEMPLATE, id: `${id}-main`, projectId: id, name: "main", branch: "main", task, worktreePath: path });
  return project;
}

let n = 0;
function backend() {
  const scenario = {
    ...firstBuild,
    commands: {
      ...firstBuild.commands,
      get_git_diff: "",
      get_staged_diff: "",
      detect_connections: () => ({ ...CONNECTIONS, active: oneModel ? { id: "ollama", model: oneModel, unattendedCapable: true } : CONNECTIONS.active }),
      create_terminal: { id: "term", workspaceId: "", label: "zsh" },
      list_recent_projects: () => projects.map((p) => ({ ...p })),
      open_project: (a: Record<string, unknown>) => projects.find((p) => p.path === a.path),
      create_project: (a: Record<string, unknown>) => {
        made.push(a);
        return add(`p${++n}`, String(a.name), String(a.task ?? ""), !!a.sketch);
      },
      list_workspaces: async (a: Record<string, unknown>) => {
        if (++lists > 1) await hold;
        return workspaces.filter((w) => w.projectId === a.projectId);
      },
      list_chat_threads: (a: Record<string, unknown>) => threads.filter((t) => t.workspaceId === a.workspaceId),
      create_chat_thread: (a: Record<string, unknown>) => {
        const t = { id: `t${++n}`, workspaceId: String(a.workspaceId), title: String(a.title), createdAt: "2026-12-24T10:00:00Z", updatedAt: "2026-12-24T10:00:00Z" } as ChatThread;
        threads.push(t);
        return t;
      },
      delete_chat_thread: (a: Record<string, unknown>) => {
        threads = threads.filter((t) => t.id !== a.threadId);
        messages = messages.filter((m) => m.threadId !== a.threadId);
        return null;
      },
      list_chat_messages: (a: Record<string, unknown>) => messages.filter((m) => m.threadId === a.threadId),
      send_chat_message: (a: Record<string, unknown>) => {
        const request = (a.request ?? a) as Record<string, unknown>;
        sent.push(request);
        if (refuse) throw refuse;
        messages.push({ id: ++n, threadId: String(request.threadId), role: "user", content: String(request.userMessage) });
        return null;
      },
    },
  };
  mockWindows("main");
  mockIPC(createDispatcher(scenario as never).handle as never);
}

/** What waits in the composer, which may not be mounted yet. */
const draft = () => (screen.queryByPlaceholderText(/Ask anything/) as HTMLTextAreaElement | null)?.value ?? "";
const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 60))));
const inTalk = () => expect(document.querySelector('[data-tour="mode-talk"]')).toHaveAttribute("aria-selected", "true");

/** Press "Think it through" on the Welcome screen. */
async function think() {
  render(<App />);
  fireEvent.click(await screen.findByRole("radio", { name: "Think it through" }));
  await waitFor(() => expect(useConnectionStore.getState().ready).toBe(true));
  fireEvent.change(screen.getByLabelText("What do you want to think through"), { target: { value: PROMPT } });
  expect(made).toEqual([]);
  fireEvent.click(screen.getByRole("button", { name: "Think it through" }));
}

/** Open the app where the last launch left it. */
async function relaunch(project: ProjectInfo, on = `${project.id}-main`) {
  cleanup();
  forget();
  useWorkspaceStore.setState({ lastActiveByProject: { [project.id]: on } });
  localStorage.setItem("lastOpenedProjectPath", project.path);
  render(<App />);
  await waitFor(() => expect(useWorkspaceStore.getState().activeId).toBe(on));
  await settle();
}

/** What a new launch starts from. */
function forget() {
  useProjectStore.setState({ current: null, recent: [], closed: [], loading: false, error: null });
  useWorkspaceStore.setState({ workspaces: [], activeId: null, workspacesByProjectId: {}, lastActiveByProject: {} });
  useConnectionStore.setState({ phase: "idle", report: null, active: null, ready: false });
}

beforeEach(() => {
  [projects, workspaces, threads, messages, made, sent] = [[], [], [], [], [], []];
  [oneModel, refuse, hold, lists] = [null, null, null, 0];
  localStorage.clear();
  backend();
  forget();
  // Not Talk, so opening there is the app's doing.
  useWorkspacePrefs.setState({ defaultMode: "review" });
});
afterEach(() => {
  cleanup();
  clearMocks();
});

describe("Think it through (#1950)", () => {
  it("makes one project, marked, and opens its Talk with the prompt sent once", async () => {
    await think();
    await waitFor(() => expect(sent).toHaveLength(1));
    await settle();
    expect(made).toEqual([{ path: "~/Octopush", name: "habit-tracker-shows-week", task: PROMPT, template: null, sketch: true }]);
    expect(threads).toHaveLength(1);
    expect(sent).toEqual([expect.objectContaining({ workspaceId: `${projects[0].id}-main`, threadId: threads[0].id, userMessage: PROMPT, workspacePath: projects[0].path })]);
    inTalk();
    const line = document.querySelector<HTMLElement>(`[data-rail-project="${projects[0].id}"]`)!;
    expect(within(line).getByText("Sketch")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Make it a project" })).toBeInTheDocument();
    expect(draft()).toBe("");
  }, 30_000);

  it("talks on the model its connection runs", async () => {
    oneModel = "qwen3-coder:30b";
    await think();
    await waitFor(() => expect(sent).toEqual([expect.objectContaining({ model: "qwen3-coder:30b" })]));
  }, 30_000);

  it("never offers the words back while it is still sending them", async () => {
    // The rail's list answers first, so the workspace shows; the one the
    // press waits for doesn't yet.
    let release!: () => void;
    hold = new Promise((r) => (release = r));
    await think();
    await waitFor(() => expect(useWorkspaceStore.getState().activeId).not.toBeNull());
    await settle();
    expect(sent).toEqual([]);
    expect(draft()).toBe("");
    await act(async () => release());
    await waitFor(() => expect(sent).toHaveLength(1));
    await settle();
    expect(draft()).toBe("");
  }, 30_000);

  it("gives the words back when the turn fails before they are stored", async () => {
    refuse = "other: No API key for Anthropic";
    await think();
    await waitFor(() => expect(draft()).toBe(PROMPT));
    expect(sent).toHaveLength(1);
    expect(messages).toEqual([]);
  }, 30_000);

  it("opens a sketch nothing was sent in on Talk, its words in the composer, unsent", async () => {
    await relaunch(add("idea", "habit-tracker", PROMPT, true));
    inTalk();
    expect(draft()).toBe(PROMPT);
    expect(sent).toEqual([]);
  }, 30_000);

  it("offers nothing in a sketch that has a message, one whose Talk the person emptied, one's mission, or an ordinary project", async () => {
    const talked = (id: string) => {
      const project = add(id, id, PROMPT, true);
      threads.push({ id: `t-${id}`, workspaceId: `${id}-main`, title: "New conversation", createdAt: "", updatedAt: "" } as ChatThread);
      messages.push({ id: ++n, threadId: `t-${id}`, role: "user", content: PROMPT });
      return project;
    };
    await relaunch(talked("begun"));
    expect(draft()).toBe("");
    // Every conversation deleted, then the next launch.
    const emptied = talked("emptied");
    await useChatStore.getState().deleteThread("emptied-main", "t-emptied");
    expect(messages.filter((m) => m.threadId === "t-emptied")).toEqual([]);
    await relaunch(emptied);
    expect(draft()).toBe("");
    const other = add("other", "other", "", true);
    workspaces.push({ ...TEMPLATE, id: "other-mission", projectId: "other", task: PROMPT, worktreePath: "/Users/sample-person/Octopush/.octopus-worktrees/m1" });
    await relaunch(other, "other-mission");
    expect(draft()).toBe("");
    await relaunch(add("plain", "plain", PROMPT, false));
    expect(draft()).toBe("");
    const line = document.querySelector<HTMLElement>('[data-rail-project="plain"]')!;
    expect(within(line).queryByText("Sketch")).toBeNull();
  }, 30_000);
});
