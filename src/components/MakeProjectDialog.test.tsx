import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ProjectContents } from "../lib/ipc";
import type { ChatMessage, ProjectInfo } from "../lib/types";

const { ipc } = vi.hoisted(() => ({ ipc: { projectContents: vi.fn() } }));
vi.mock("../lib/ipc", async (original) => ({ ...(await original<object>()), ipc }));

const { MakeProjectDialog } = await import("./MakeProjectDialog");
const { DeleteProjectDialog } = await import("./DeleteProjectDialog");
const { useChatStore } = await import("../stores/chatStore");
const { useRunsStore } = await import("../stores/runsStore");

const SKETCH: ProjectInfo = { id: "p", name: "habit-tracker", path: "/Users/sample-person/Octopush/habit-tracker", jiraProjectKey: null, pinned: false, tint: null, sketch: true };
const FILES: ProjectContents = { folder: "~/Octopush/habit-tracker", files: 14, onlyWords: false, conversations: 1, images: 0, missions: 0, sandboxed: true, sketchbook: false };
const WORDS: ProjectContents = { ...FILES, files: 0, onlyWords: true };
const BOOK: ProjectContents = { ...FILES, folder: "~/.octopush/sketchbook", files: 42, conversations: 4, sandboxed: false, sketchbook: true };

const say = (id: number, role: string, content: string) => ({ id, workspaceId: "w", role, content }) as unknown as ChatMessage;
const button = (name: string) => screen.getByRole("button", { name });

async function open(contents: ProjectContents, main = true) {
  ipc.projectContents.mockResolvedValue(contents);
  const on = { onKeep: vi.fn(async () => {}), onBegin: vi.fn(async () => {}), onStartFresh: vi.fn(async () => {}), onClose: vi.fn() };
  render(<MakeProjectDialog sketch={SKETCH} workspaceId="w" main={main} {...on} />);
  await screen.findByText(contents.folder);
  return on;
}

beforeEach(() => {
  useChatStore.setState({ messagesByWs: { w: [say(1, "user", "A habit tracker"), say(2, "assistant", "Phone or Mac?")] }, streamingThreadsByWs: {} });
  useRunsStore.setState({ runsByWs: {} });
});

describe("Make it a project (#1950)", () => {
  it("with files, says what stays and where, and keeps them under the name given", async () => {
    const on = await open(FILES);
    expect(screen.getByText("Everything stays in this folder: 14 files, their git history and this conversation.")).toBeInTheDocument();
    expect(screen.getByText(/The folder keeps its name/)).toBeInTheDocument();
    expect(screen.queryByText(/isn't sandboxed/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Begin step by step" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Start fresh/ })).toBeNull();
    const name = screen.getByLabelText("Name");
    expect(name).toHaveValue("habit-tracker");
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
    fireEvent.click(button("Begin step by step"));
    await waitFor(() => expect(on.onBegin).toHaveBeenCalledWith("habit-tracker", "A habit tracker\n\nHow the conversation went on:\n\nOctopush: Phone or Mac?"));
    expect(on.onKeep).not.toHaveBeenCalled();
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
    fireEvent.click(button("Start fresh from this idea"));
    expect(on.onStartFresh).toHaveBeenCalledWith("A habit tracker", expect.stringContaining("Phone or Mac?"));
    expect(on.onKeep).not.toHaveBeenCalled();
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
});

describe("Delete from disk… (#1950)", () => {
  it("names the sketch, its folder and what goes, then the Sketchbook's", async () => {
    ipc.projectContents.mockResolvedValue(FILES);
    const { rerender } = render(<DeleteProjectDialog project={SKETCH} onConfirm={vi.fn()} onCancel={vi.fn()} />);
    expect(screen.getByText("Delete this sketch from disk?")).toBeInTheDocument();
    expect(screen.getByText(/its folder \/Users\/sample-person\/Octopush\/habit-tracker go for good/)).toBeInTheDocument();
    expect(await screen.findByText(/its folder ~\/Octopush\/habit-tracker go for good, with everything in it: 14 files/)).toBeInTheDocument();
    ipc.projectContents.mockResolvedValue(BOOK);
    rerender(<DeleteProjectDialog project={{ ...SKETCH, id: "book", name: "Ideas", sketch: false }} onConfirm={vi.fn()} onCancel={vi.fn()} />);
    expect(screen.getByText("Delete this project from disk?")).toBeInTheDocument();
    expect(await screen.findByText(/~\/\.octopush\/sketchbook go for good.*every idea thought through there goes too/)).toBeInTheDocument();
  });
});
