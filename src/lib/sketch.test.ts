import { beforeEach, describe, expect, it, vi } from "vitest";

const { ipc, chat, deleted, settle } = vi.hoisted(() => ({
  ipc: { listChatThreads: vi.fn(), listChatMessages: vi.fn() },
  chat: { send: vi.fn(), seedComposer: vi.fn() },
  deleted: new Set<string>(),
  settle: vi.fn(),
}));
vi.mock("./ipc", () => ({ ipc }));
vi.mock("./talkStart", () => ({ settleTalkModel: settle }));
vi.mock("../stores/chatStore", () => ({ useChatStore: { getState: () => chat }, talkDeletedIn: (id: string) => deleted.has(id) }));

const { beginSketchTalk, offerUnsentWords } = await import("./sketch");

beforeEach(() => {
  vi.resetAllMocks();
  chat.send.mockResolvedValue(true);
  ipc.listChatThreads.mockResolvedValue([]);
  ipc.listChatMessages.mockResolvedValue([]);
});

describe("beginSketchTalk (#1950)", () => {
  it("sends the prompt as the first message, in the sketch's folder", async () => {
    await beginSketchTalk("w1", "/Users/sample-person/Octopush/habit-tracker", "a habit tracker");
    expect(chat.send.mock.calls).toEqual([["w1", "/Users/sample-person/Octopush/habit-tracker", "a habit tracker"]]);
    expect(chat.seedComposer).not.toHaveBeenCalled();
  });

  it("settles Talk's model on what is connected before it sends (#2042)", async () => {
    const order: string[] = [];
    settle.mockImplementation(async () => void order.push("settle"));
    chat.send.mockImplementation(async () => (order.push("send"), true));
    await beginSketchTalk("w10", "/p", "an idea");
    expect(settle).toHaveBeenCalledWith("w10");
    expect(order).toEqual(["settle", "send"]);
  });

  it("gives the words back when the turn failed with nothing stored, and only then", async () => {
    chat.send.mockResolvedValue(false);
    ipc.listChatThreads.mockResolvedValue([{ id: "t" }]);
    await beginSketchTalk("w2", "/p", "no key for the model");
    expect(chat.seedComposer).toHaveBeenLastCalledWith("w2", "no key for the model");
    ipc.listChatThreads.mockRejectedValue("other: database is locked");
    await beginSketchTalk("w3", "/p", "no conversation");
    expect(chat.seedComposer).toHaveBeenLastCalledWith("w3", "no conversation");
    // Stored, then failed: the message is in the conversation.
    ipc.listChatThreads.mockResolvedValue([{ id: "t" }]);
    ipc.listChatMessages.mockResolvedValue([{ id: 1 }, { id: 2 }]);
    await beginSketchTalk("w4", "/p", "the provider was down");
    expect(chat.seedComposer).toHaveBeenCalledTimes(2);
  });
});

describe("offerUnsentWords (#1950)", () => {
  it("puts the words of a sketch nothing was sent in back in the composer, once", async () => {
    // The app closed before the conversation was made, and after it was named.
    expect(await offerUnsentWords({ id: "w5", task: " a habit tracker " })).toBe(true);
    ipc.listChatThreads.mockResolvedValue([{ id: "t", title: "a page" }]);
    expect(await offerUnsentWords({ id: "w6", task: "a page" })).toBe(true);
    expect(chat.seedComposer.mock.calls).toEqual([["w5", "a habit tracker"], ["w6", "a page"]]);
    expect(await offerUnsentWords({ id: "w6", task: "a page" })).toBe(false);
  });

  it("leaves alone a sketch with a message, one this session began, one emptied by hand and the old Sketchbook", async () => {
    ipc.listChatThreads.mockResolvedValue([{ id: "t" }]);
    ipc.listChatMessages.mockResolvedValue([{ id: 1 }]);
    expect(await offerUnsentWords({ id: "w7", task: "x" })).toBe(false);
    ipc.listChatMessages.mockResolvedValue([]);
    await beginSketchTalk("w8", "/p", "x");
    expect(await offerUnsentWords({ id: "w8", task: "x" })).toBe(false);
    deleted.add("w9");
    expect(await offerUnsentWords({ id: "w9", task: "x" })).toBe(false);
    expect(await offerUnsentWords({ id: "book", task: "" })).toBe(false);
    expect(chat.seedComposer).not.toHaveBeenCalled();
  });
});
