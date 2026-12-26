import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ProjectContents } from "../lib/ipc";
import type { ChatMessage, ProjectInfo } from "../lib/types";

const { ipc } = vi.hoisted(() => ({ ipc: { projectContents: vi.fn(), secretScanText: vi.fn(), secretRedactText: vi.fn() } }));
vi.mock("../lib/ipc", async (original) => ({ ...(await original<object>()), ipc }));

const { MakeProjectDialog } = await import("./MakeProjectDialog");
const { DeleteProjectDialog } = await import("./DeleteProjectDialog");
const { useChatStore } = await import("../stores/chatStore");
const { useRunsStore } = await import("../stores/runsStore");

const SKETCH: ProjectInfo = { id: "p", name: "habit-tracker", path: "/Users/sample-person/Octopush/habit-tracker", jiraProjectKey: null, pinned: false, tint: null, sketch: true };
const FILES: ProjectContents = {
  folder: "~/Octopush/habit-tracker", place: "here", leadsTo: null, unread: false, files: 14, ignored: [], ignoredMore: 0, history: true, onlyWords: false,
  conversations: 1, images: 0, missions: 0, missionFolders: [], keptFolders: [], others: [], sandboxed: true, sketchbook: false,
};
const WORDS: ProjectContents = { ...FILES, files: 0, onlyWords: true };
const BOOK: ProjectContents = { ...FILES, folder: "~/.octopush/sketchbook", files: 42, conversations: 4, sandboxed: false, sketchbook: true };
const BRIEF = "A habit tracker\n\nHow the conversation went on:\n\nOctopush:\n  Phone or Mac?";

const say = (id: number, role: string, content: string) => ({ id, workspaceId: "w", role, content }) as unknown as ChatMessage;
const button = (name: string) => screen.getByRole("button", { name });

function mount(main = true, sketch = SKETCH) {
  const on = { onKeep: vi.fn(async () => {}), onBegin: vi.fn(async () => {}), onStartFresh: vi.fn(async () => {}), onClose: vi.fn() };
  render(<MakeProjectDialog sketch={sketch} workspaceId="w" main={main} {...on} />);
  return on;
}
async function open(contents: ProjectContents, main = true, sketch = SKETCH) {
  ipc.projectContents.mockResolvedValue(contents);
  const on = mount(main, sketch);
  await screen.findByText(contents.folder);
  await act(async () => {});
  return on;
}

beforeEach(() => {
  vi.resetAllMocks();
  ipc.secretScanText.mockResolvedValue({ findings: [], total: 0, partial: false });
  useChatStore.setState({ messagesByWs: { w: [say(1, "user", "A habit tracker"), say(2, "assistant", "Phone or Mac?")] }, streamingThreadsByWs: {} });
  useRunsStore.setState({ runsByWs: {} });
});

describe("Make it a project (#1950)", () => {
  it("with files, says what stays and where, and keeps them under the name given", async () => {
    const on = await open(FILES);
    expect(screen.getByText("Everything stays where it is: 14 files, their git history and this conversation.")).toBeInTheDocument();
    expect(screen.getByText(/The folder keeps its name/)).toBeInTheDocument();
    expect(screen.queryByText(/isn't sandboxed/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Begin step by step" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Start fresh/ })).toBeNull();
    // No brief is offered, so nothing is read for secrets.
    expect(ipc.secretScanText).not.toHaveBeenCalled();
    const name = screen.getByLabelText("Name");
    expect(name).toHaveValue("habit-tracker");
    expect(name).toHaveAttribute("maxlength", "80");
    fireEvent.change(name, { target: { value: "  " } });
    fireEvent.click(button("Keep it as a project"));
    expect(on.onKeep).not.toHaveBeenCalled();
    fireEvent.change(name, { target: { value: " Habits " } });
    fireEvent.click(button("Keep it as a project"));
    await waitFor(() => expect(on.onKeep).toHaveBeenCalledWith("Habits"));
  });

  it("with only words, a crew begins from the whole conversation; it can still just be kept", async () => {
    const on = await open(WORDS);
    expect(screen.getByText(/this whole conversation as its brief, 2 messages/)).toBeInTheDocument();
    expect(ipc.secretScanText).toHaveBeenCalledWith([{ label: "conversation", text: BRIEF }]);
    expect(screen.queryByRole("switch")).toBeNull();
    fireEvent.click(button("Begin step by step"));
    await waitFor(() => expect(on.onBegin).toHaveBeenCalledWith("habit-tracker", BRIEF));
    expect(on.onKeep).not.toHaveBeenCalled();
    expect(ipc.secretRedactText).not.toHaveBeenCalled();
  });

  it("in a mission of the sketch, no crew begins the project there", async () => {
    await open(WORDS, false);
    expect(screen.queryByRole("button", { name: "Begin step by step" })).toBeNull();
    expect(button("Keep it as a project")).toBeInTheDocument();
  });

  it("while Talk answers or a crew works, no crew is staged, and the sketch can still be kept", async () => {
    const on = await open(WORDS);
    act(() => useChatStore.setState({ streamingThreadsByWs: { w: ["t"] } }));
    expect(button("Begin step by step")).toHaveAttribute("title", expect.stringContaining("Talk is still answering"));
    fireEvent.click(button("Begin step by step"));
    fireEvent.submit(document.querySelector("form")!);
    act(() => useChatStore.setState({ streamingThreadsByWs: {} }));
    act(() => useRunsStore.setState({ runsByWs: { w: [{ id: "r", status: "running" } as never] } }));
    expect(button("Begin step by step")).toHaveAttribute("title", "A crew is already at work here");
    fireEvent.click(button("Begin step by step"));
    expect(on.onBegin).not.toHaveBeenCalled();
    fireEvent.click(button("Keep it as a project"));
    await waitFor(() => expect(on.onKeep).toHaveBeenCalledTimes(1));
  });

  it("the Sketchbook says it is hidden, holds every idea and isn't sandboxed, and offers the idea on screen its own project", async () => {
    const on = await open({ ...BOOK, onlyWords: true });
    expect(screen.getByText(/Everything in the Sketchbook becomes this one project, every idea in it: 42 files/)).toBeInTheDocument();
    expect(screen.getByText(/hidden in Finder/)).toBeInTheDocument();
    expect(screen.getByText(/isn't sandboxed, and this doesn't change that\. The Shield/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Begin step by step" })).toBeNull();
    // Not while Talk is answering: the brief would miss the answer.
    act(() => useChatStore.setState({ streamingThreadsByWs: { w: ["t"] } }));
    fireEvent.click(button("Start fresh from this idea"));
    expect(on.onStartFresh).not.toHaveBeenCalled();
    act(() => useChatStore.setState({ streamingThreadsByWs: {} }));
    fireEvent.click(button("Start fresh from this idea"));
    await waitFor(() => expect(on.onStartFresh).toHaveBeenCalledWith("habit-tracker", "A habit tracker", BRIEF));
    expect(on.onKeep).not.toHaveBeenCalled();
  });

  it("starts fresh by the name typed, and by the idea's own while it is the Sketchbook's or blank", async () => {
    const on = await open(BOOK, true, { ...SKETCH, name: "Sketchbook" });
    on.onStartFresh.mockRejectedValue("other: no");
    for (const [typed, name] of [["Sketchbook", "habit-tracker"], [" ", "habit-tracker"], [" My week ", "My week"]]) {
      fireEvent.change(screen.getByLabelText("Name"), { target: { value: typed } });
      expect(button("Start fresh from this idea")).toHaveAttribute("title", expect.stringContaining(`A new project, ${name}, in ~/Octopush`));
      fireEvent.click(button("Start fresh from this idea"));
      await waitFor(() => expect(on.onStartFresh).toHaveBeenLastCalledWith(name, "A habit tracker", BRIEF));
      await screen.findByRole("alert");
    }
  });

  it("pressed twice while it is being done, does it once", async () => {
    for (const [contents, label, call] of [[FILES, "Keep it as a project", "onKeep"], [WORDS, "Begin step by step", "onBegin"], [BOOK, "Start fresh from this idea", "onStartFresh"]] as const) {
      const on = await open(contents);
      on[call].mockReturnValue(new Promise(() => {}));
      fireEvent.click(button(label));
      fireEvent.click(button(label));
      if (call !== "onStartFresh") fireEvent.submit(document.querySelector("form")!);
      expect(on[call]).toHaveBeenCalledTimes(1);
      expect(button(label)).toHaveAttribute("title", "Saving…");
      cleanup();
    }
  });

  it("the Enter still held from the button that opened it doesn't answer it", async () => {
    await open(FILES);
    const name = screen.getByLabelText("Name");
    expect(fireEvent.keyDown(name, { key: "Enter", repeat: true })).toBe(false);
    for (const key of [{ key: "Enter" }, { key: "Backspace", repeat: true }]) expect(fireEvent.keyDown(name, key)).toBe(true);
  });

  it("a step that fails says why, keeps the name and can be pressed again", async () => {
    const on = await open(FILES);
    on.onKeep.mockRejectedValueOnce("other: database is locked");
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Habits" } });
    fireEvent.click(button("Keep it as a project"));
    expect(await screen.findByRole("alert")).toHaveTextContent("database is locked");
    expect(screen.getByLabelText("Name")).toHaveValue("Habits");
    fireEvent.click(button("Keep it as a project"));
    await waitFor(() => expect(on.onKeep).toHaveBeenCalledTimes(2));
  });

  it("can be kept when what it holds can't be read, and says so", async () => {
    let fail!: (e: unknown) => void;
    ipc.projectContents.mockReturnValue(new Promise((_, no) => (fail = no)));
    const on = mount();
    fireEvent.click(button("Keep it as a project"));
    expect(on.onKeep).not.toHaveBeenCalled();
    await act(async () => fail("other: database is locked"));
    expect(screen.getByRole("alert")).toHaveTextContent("database is locked");
    fireEvent.click(button("Keep it as a project"));
    await waitFor(() => expect(on.onKeep).toHaveBeenCalledWith("habit-tracker"));
  });
});

describe("a brief with secrets in it (#1950)", () => {
  const CLEAN = "My [redacted] page\n\nHow the conversation went on:\n\nOctopush:\n  clean or Mac?";
  beforeEach(() => {
    ipc.secretScanText.mockResolvedValue({ findings: [], total: 2, partial: false });
    ipc.secretRedactText.mockImplementation(async (text: string) => text.replace("A habit tracker", "My [redacted] page").replace("Phone", "clean"));
  });

  it("says how many, and goes without them unless the person keeps them", async () => {
    const on = await open(WORDS);
    on.onBegin.mockRejectedValue("other: no");
    expect(await screen.findByText(/holds 2 possible secrets\. A brief goes to the crew's models/)).toBeInTheDocument();
    expect(ipc.secretRedactText).toHaveBeenCalledWith(BRIEF);
    const without = screen.getByRole("switch", { name: /Replace them with \[redacted\]/ });
    expect(without).toBeChecked();
    fireEvent.click(button("Begin step by step"));
    await waitFor(() => expect(on.onBegin).toHaveBeenLastCalledWith("habit-tracker", CLEAN));
    await screen.findByRole("alert");
    fireEvent.click(without);
    fireEvent.click(button("Begin step by step"));
    await waitFor(() => expect(on.onBegin).toHaveBeenLastCalledWith("habit-tracker", BRIEF));
  });

  it("starts fresh without them too, the first message as the cleaned brief has it", async () => {
    ipc.secretScanText.mockResolvedValue({ findings: [], total: 1, partial: false });
    const on = await open(BOOK);
    await screen.findByRole("switch", { name: "Replace it with [redacted] in the brief" });
    fireEvent.click(button("Start fresh from this idea"));
    await waitFor(() => expect(on.onStartFresh).toHaveBeenCalledWith(expect.stringMatching(/redacted/), "My [redacted] page", CLEAN));
  });

  it("no crew is staged before the brief was read, nor from a brief that changed since", async () => {
    let answer!: (v: unknown) => void;
    ipc.secretScanText.mockReturnValue(new Promise((yes) => (answer = yes)));
    const on = await open(WORDS);
    expect(button("Begin step by step")).toHaveAttribute("title", "Checking the conversation for secrets…");
    fireEvent.click(button("Begin step by step"));
    await act(async () => answer({ findings: [], total: 0, partial: false }));
    expect(button("Begin step by step")).not.toHaveAttribute("title", "Checking the conversation for secrets…");
    act(() => useChatStore.setState((s) => ({ messagesByWs: { w: [...s.messagesByWs.w, say(3, "user", "key: x")] } })));
    fireEvent.click(button("Begin step by step"));
    expect(on.onBegin).not.toHaveBeenCalled();
  });

  it("says when it couldn't be checked or cleared, and lets the person read it first", async () => {
    for (const fail of [ipc.secretScanText, ipc.secretRedactText]) {
      fail.mockRejectedValueOnce("other: stopped");
      const on = await open(WORDS);
      expect(await screen.findByText(/couldn't check this conversation for secrets\. Read the brief before a crew begins/)).toBeInTheDocument();
      expect(screen.queryByRole("switch")).toBeNull();
      fireEvent.click(button("Begin step by step"));
      await waitFor(() => expect(on.onBegin).toHaveBeenCalledWith("habit-tracker", BRIEF));
      cleanup();
    }
  });
});

describe("Delete from disk… (#1950)", () => {
  const mountDelete = (project: ProjectInfo) => {
    const on = { onConfirm: vi.fn(), onCancel: vi.fn() };
    const view = render(<DeleteProjectDialog project={project} {...on} />);
    return { ...on, ...view };
  };
  const typeName = (value: string) => fireEvent.change(screen.getByRole("textbox"), { target: { value } });

  it("names the sketch, its folder and what goes, then the Sketchbook's", async () => {
    ipc.projectContents.mockResolvedValue({ ...FILES, others: ["Shop"] });
    const { rerender } = mountDelete(SKETCH);
    expect(screen.getByText("Delete this sketch from disk?")).toBeInTheDocument();
    expect(await screen.findByText(/its folder ~\/Octopush\/habit-tracker go for good, with everything in it: 14 files/)).toBeInTheDocument();
    for (const line of [/“Shop” is another project in Octopush/, "1 conversation goes too.", "Nothing goes to the Trash."]) expect(screen.getByText(line)).toBeInTheDocument();
    ipc.projectContents.mockResolvedValue(BOOK);
    rerender(<DeleteProjectDialog project={{ ...SKETCH, id: "book", name: "Ideas", sketch: false }} onConfirm={vi.fn()} onCancel={vi.fn()} />);
    expect(screen.getByText("Delete this project from disk?")).toBeInTheDocument();
    expect(screen.queryByText(/Shop/)).toBeNull();
    expect(await screen.findByText(/~\/\.octopush\/sketchbook go for good/)).toBeInTheDocument();
    expect(screen.getByText(/every idea thought through there goes too/)).toBeInTheDocument();
  });

  it("deletes only once the project's whole name is typed, by a click or by Enter", async () => {
    ipc.projectContents.mockResolvedValue(FILES);
    const { onConfirm } = mountDelete(SKETCH);
    await screen.findByText(/go for good/);
    for (const typed of ["", "habit", "Habit-tracker", "habit-tracker "]) {
      typeName(typed);
      expect(button("Delete it for good")).toHaveAttribute("title", 'Type "habit-tracker" first');
      fireEvent.click(button("Delete it for good"));
      fireEvent.keyDown(window, { key: "Enter" });
    }
    expect(onConfirm).not.toHaveBeenCalled();
    typeName("habit-tracker");
    fireEvent.click(button("Delete it for good"));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("waits until it can say what goes, or that it can't", async () => {
    let fail!: (e: unknown) => void;
    ipc.projectContents.mockReturnValue(new Promise((_, no) => (fail = no)));
    const { onConfirm } = mountDelete(SKETCH);
    typeName("habit-tracker");
    fireEvent.click(button("Delete it for good"));
    fireEvent.keyDown(window, { key: "Enter" });
    expect(onConfirm).not.toHaveBeenCalled();
    await act(async () => fail("other: database is locked"));
    expect(screen.getByText(/its folder \/Users\/sample-person\/Octopush\/habit-tracker go for good, with everything in it\./)).toBeInTheDocument();
    expect(screen.getByText("Octopush couldn't read what that is: database is locked")).toBeInTheDocument();
    fireEvent.click(button("Delete it for good"));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });
});
