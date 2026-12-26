/**
 * "Think it through" on the real `App` (#1950), over the clips' mocked IPC
 * with a small backend that remembers what it is asked: one project per idea,
 * its Talk open with the prompt sent once, the rail's label, the words of a
 * sketch nothing was ever sent in, and "Make it a project" where it is.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { createDispatcher } from "./clips/dispatcher";
import { defaultScenario } from "../scripts/clips/scenarios/default";
import { firstBuild } from "../scripts/clips/scenarios/first-build";
import type { Connections, ProjectContents } from "./lib/ipc";
import type { ChatThread, ProjectInfo, Workspace } from "./lib/types";
import App from "./App";
import { useChatStore } from "./stores/chatStore";
import { useConnectionStore } from "./stores/connectionStore";
import { usePipelineStore } from "./stores/pipelineStore";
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
let kept: Record<string, unknown>[];
/** What the projects hold. */
let contents: Partial<ProjectContents>;
/** Every command asked, in order. */
let asked: string[];
/** The model the connection runs, when it runs one. */
let oneModel: string | null;
/** Refuses the next turn before its message is stored. */
let refuse: string | null;
/** Why no project can be made. */
let full: string | null;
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
      open_project: (a: Record<string, unknown>) => ({ ...projects.find((p) => p.path === a.path) }),
      create_project: (a: Record<string, unknown>) => {
        if (full) throw full;
        made.push(a);
        return add(`p${++n}`, String(a.name), String(a.task ?? ""), !!a.sketch);
      },
      project_contents: (a: Record<string, unknown>) => ({ folder: `~/Octopush/${projects.find((p) => p.id === a.projectId)?.name}`, place: "here", leadsTo: null, unread: false, files: 3, ignored: [], ignoredMore: 0, history: true, onlyWords: false, conversations: 1, images: 0, missions: 0, missionFolders: [], keptFolders: [], others: [], sandboxed: true, sketchbook: false, ...contents }),
      keep_sketch: (a: Record<string, unknown>) => {
        kept.push(a);
        const project = projects.find((p) => p.id === a.projectId)!;
        if (!project.sketch) throw `other: “${project.name}” is a project already.`;
        Object.assign(project, { name: String(a.name), sketch: false });
        return { ...project };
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
  const { handle } = createDispatcher(scenario as never);
  mockIPC(((cmd: string, args: unknown) => (asked.push(cmd), handle(cmd, args))) as never);
}

/** What waits in the composer, which may not be mounted yet. */
const draft = () => (screen.queryByPlaceholderText(/Ask anything/) as HTMLTextAreaElement | null)?.value ?? "";
const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 60))));
const inTalk = () => expect(document.querySelector('[data-tour="mode-talk"]')).toHaveAttribute("aria-selected", "true");

/** Press "Think it through" on the Welcome screen, `times` before it answers. */
async function think(times = 1) {
  render(<App />);
  fireEvent.click(await screen.findByRole("radio", { name: "Think it through" }));
  await waitFor(() => expect(useConnectionStore.getState().ready).toBe(true));
  fireEvent.change(screen.getByLabelText("What do you want to think through"), { target: { value: PROMPT } });
  expect(made).toEqual([]);
  const press = screen.getByRole("button", { name: "Think it through" });
  for (let i = 0; i < times; i++) fireEvent.click(press);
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
  [oneModel, refuse, full, hold, lists] = [null, null, null, null, 0];
  [kept, contents, asked] = [[], {}, []];
  localStorage.clear();
  backend();
  forget();
  useChatStore.setState({ streamingThreadsByWs: {}, streamingByWs: {} });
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

  it("pressed twice at once, makes one project", async () => {
    await think(2);
    await waitFor(() => expect(sent).toHaveLength(1));
    await settle();
    expect([made.length, projects.length, sent.length]).toEqual([1, 1, 1]);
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
    useWorkspacePrefs.setState({ defaultMode: "talk" });
    await relaunch(add("plain", "plain", PROMPT, false));
    inTalk();
    expect(draft()).toBe("");
    expect(screen.queryByRole("button", { name: "Make it a project" })).toBeNull();
    const line = document.querySelector<HTMLElement>('[data-rail-project="plain"]')!;
    expect(within(line).queryByText("Sketch")).toBeNull();
  }, 30_000);
});

describe("Make it a project (#1950)", () => {
  const onRail = (id: string) => within(document.querySelector<HTMLElement>(`[data-rail-project="${id}"]`)!);

  /** Press what waits for the brief to be read for secrets. */
  async function press(name: string) {
    const button = await screen.findByRole("button", { name });
    await waitFor(() => expect(button).not.toHaveAttribute("aria-disabled", "true"));
    fireEvent.click(button);
  }

  /** A sketch that has been talked in, on screen in Talk. */
  async function talked(id = "idea") {
    const sketch = add(id, "habit-tracker", PROMPT, true);
    threads.push({ id: "t-idea", workspaceId: `${id}-main`, title: "A habit tracker", createdAt: "", updatedAt: "" } as ChatThread);
    messages.push({ id: ++n, threadId: "t-idea", role: "user", content: PROMPT }, { id: ++n, threadId: "t-idea", role: "assistant", content: "Phone or Mac?" });
    useWorkspacePrefs.setState({ defaultMode: "talk" });
    await relaunch(sketch);
    asked = [];
    fireEvent.click(await screen.findByRole("button", { name: "Make it a project" }));
    return screen.findByLabelText("Name");
  }

  it("keeps the folder, the workspace and the conversation, a turn still running, under the new name", async () => {
    const name = await talked();
    act(() => useChatStore.setState({ streamingThreadsByWs: { "idea-main": ["t-idea"] }, streamingByWs: { "idea-main": true } }));
    expect(onRail("idea").getByText("Sketch")).toBeInTheDocument();
    fireEvent.change(name, { target: { value: "Habits" } });
    await screen.findByText("Everything stays where it is: 3 files, their git history and this conversation.");
    fireEvent.click(screen.getByRole("button", { name: "Keep it as a project" }));
    await waitFor(() => expect(kept).toEqual([{ projectId: "idea", name: "Habits" }]));
    await settle();
    expect(screen.queryByLabelText("Name")).toBeNull();
    expect(useProjectStore.getState().current).toMatchObject({ id: "idea", name: "Habits", sketch: false });
    expect(onRail("idea").getByText("Habits")).toBeInTheDocument();
    expect(onRail("idea").queryByText("Sketch")).toBeNull();
    expect(screen.queryByRole("button", { name: "Make it a project" })).toBeNull();
    expect(screen.getByText("Habits is a project now")).toBeInTheDocument();
    // Nothing was made, moved, stopped or started for it.
    inTalk();
    expect(screen.getByText("Phone or Mac?")).toBeInTheDocument();
    expect(useChatStore.getState().streamingThreadsByWs["idea-main"]).toEqual(["t-idea"]);
    expect([made, sent, projects.length, threads.length]).toEqual([[], [], 1, 1]);
    expect(asked.filter((c) => /^(create|delete|cancel|stop|start|launch|update)_/.test(c) && c !== "create_terminal")).toEqual([]);
  }, 30_000);

  it("with only words, stages the crew right there, the conversation as its brief", async () => {
    contents = { files: 0, onlyWords: true };
    await talked();
    await press("Begin step by step");
    await waitFor(() => expect(document.querySelector('[data-tour="mode-direct"]')).toHaveAttribute("aria-selected", "true"));
    await settle();
    // The brief takes the keyboard, from its top.
    const brief = document.activeElement as HTMLTextAreaElement;
    expect([brief.getAttribute("aria-label"), brief.selectionStart]).toEqual(["The brief", 0]);
    expect(brief.value).toBe(`${PROMPT}\n\nHow the conversation went on:\n\nOctopush:\n  Phone or Mac?`);
    expect(kept).toHaveLength(1);
    expect(made).toEqual([]);
    expect(useWorkspaceStore.getState().activeId).toBe("idea-main");
  }, 30_000);

  it("from a mission of the sketch, keeps it and begins no crew in the mission's folder", async () => {
    contents = { files: 0, onlyWords: true, missions: 1 };
    add("idea", "habit-tracker", PROMPT, true);
    workspaces[0].worktreePath = "/Users/sample-person/.octopush/worktrees/idea/second";
    threads.push({ id: "t-idea", workspaceId: "idea-main", title: "A habit tracker", createdAt: "", updatedAt: "" } as ChatThread);
    messages.push({ id: ++n, threadId: "t-idea", role: "user", content: PROMPT });
    useWorkspacePrefs.setState({ defaultMode: "talk" });
    await relaunch(projects[0]);
    fireEvent.click(await screen.findByRole("button", { name: "Make it a project" }));
    expect(await screen.findByText(/its git history, this conversation and 1 other mission/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Begin step by step" })).toBeNull();
  }, 30_000);

  it("made a project from elsewhere meanwhile, it says so, names nothing and stages nothing", async () => {
    contents = { files: 0, onlyWords: true };
    await talked();
    await screen.findByRole("button", { name: "Begin step by step" });
    Object.assign(projects[0], { name: "Named elsewhere", sketch: false });
    await press("Begin step by step");
    expect(await screen.findByText("“Named elsewhere” is a project already.")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByLabelText("Name")).toBeNull());
    expect(onRail("idea").getByText("Named elsewhere")).toBeInTheDocument();
    inTalk();
  }, 30_000);

  it("the Sketchbook gives the idea on screen a project of its own, and stays as it is", async () => {
    contents = { folder: "~/.octopush/sketchbook", sandboxed: false, sketchbook: true, conversations: 4 };
    fireEvent.change(await talked("book"), { target: { value: "My week" } });
    await press("Start fresh from this idea");
    await waitFor(() => expect(made).toEqual([expect.objectContaining({ path: "~/Octopush", name: "My week", task: PROMPT, sketch: false })]));
    await settle();
    expect(kept).toEqual([]);
    expect(projects[0]).toMatchObject({ id: "book", sketch: true });
    expect([...document.querySelectorAll("textarea")].map((t) => t.value)).toContain(`${PROMPT}\n\nHow the conversation went on:\n\nOctopush:\n  Phone or Mac?`);
  }, 30_000);

  it("a crew that can't be readied leaves the project kept, and says where its words are", async () => {
    contents = { files: 0, onlyWords: true };
    await talked();
    const { load } = usePipelineStore.getState();
    usePipelineStore.setState({ pipelines: [], load: async () => {} });
    await press("Begin step by step");
    expect(await screen.findByText("The crew isn't ready")).toBeInTheDocument();
    expect(screen.getByText("habit-tracker is a project, and its conversation is in Talk. The crews couldn't be read.")).toBeInTheDocument();
    usePipelineStore.setState({ load });
    expect(projects[0].sketch).toBe(false);
    expect(messages).toHaveLength(2);
  }, 30_000);

  it("a fresh project that can't be made says why in the dialog, and the Sketchbook stays", async () => {
    contents = { sandboxed: false, sketchbook: true };
    await talked("book");
    full = "other: No space left on device";
    await press("Start fresh from this idea");
    expect(await within(screen.getByRole("dialog", { name: "Make it a project" })).findByRole("alert")).toHaveTextContent("No space left on device");
    expect(projects).toHaveLength(1);
    expect(screen.getByLabelText("Name")).toBeInTheDocument();
  }, 30_000);

  it("Delete from disk… names the folder and what goes with it", async () => {
    await relaunch(add("idea", "habit-tracker", "", true));
    fireEvent.contextMenu(screen.getAllByTestId("project-line")[0]);
    fireEvent.click(await screen.findByRole("menuitem", { name: /Delete from disk/ }));
    expect(await screen.findByText("Delete this sketch from disk?")).toBeInTheDocument();
    expect(await screen.findByText(/its folder ~\/Octopush\/habit-tracker go for good, with everything in it: 3 files/)).toBeInTheDocument();
  }, 30_000);
});
