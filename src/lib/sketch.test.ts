import { beforeEach, describe, expect, it, vi } from "vitest";
import app from "../App.tsx?raw";

const { ipc, chat, pushToast } = vi.hoisted(() => ({
  ipc: { listChatThreads: vi.fn(), listChatMessages: vi.fn() },
  chat: { send: vi.fn(), seedComposer: vi.fn() },
  pushToast: vi.fn(),
}));
vi.mock("./ipc", () => ({ ipc }));
vi.mock("../stores/chatStore", () => ({ useChatStore: { getState: () => chat } }));
vi.mock("../components/Toasts", () => ({ pushToast }));

const { beginSketchTalk, offerUnsentWords } = await import("./sketch");

const thread = (id: string, title = "New conversation") => ({ id, title });

beforeEach(() => {
  vi.resetAllMocks();
  chat.send.mockResolvedValue(true);
  ipc.listChatThreads.mockResolvedValue([]);
  ipc.listChatMessages.mockResolvedValue([]);
});

describe("beginSketchTalk (#1950)", () => {
  it("sends the prompt as the first message, in the sketch's folder", () => {
    beginSketchTalk("w1", "/Users/sample-person/Octopush/habit-tracker", "a habit tracker");
    expect(chat.send).toHaveBeenCalledWith("w1", "/Users/sample-person/Octopush/habit-tracker", "a habit tracker", undefined, expect.anything());
    expect(chat.seedComposer).not.toHaveBeenCalled();
  });

  it("gives the words back when the turn is refused, and when there is no conversation to send them to", async () => {
    beginSketchTalk("w2", "/p", "refused words");
    chat.send.mock.calls[0][4].onRefused();
    expect(chat.seedComposer).toHaveBeenCalledWith("w2", "refused words");
    chat.send.mockRejectedValue("other: database is locked");
    beginSketchTalk("w3", "/p", "lost words");
    await vi.waitFor(() => expect(chat.seedComposer).toHaveBeenCalledWith("w3", "lost words"));
    expect(pushToast).toHaveBeenCalledWith(expect.objectContaining({ level: "error", body: "database is locked" }));
  });
});

describe("offerUnsentWords (#1950)", () => {
  it("puts the words of a sketch nothing was sent in back in the composer, once", async () => {
    // The app closed before the conversation was made, and after.
    expect(await offerUnsentWords({ id: "w4", task: " a habit tracker " })).toBe(true);
    ipc.listChatThreads.mockResolvedValue([thread("t")]);
    expect(await offerUnsentWords({ id: "w5", task: "a page" })).toBe(true);
    expect(chat.seedComposer.mock.calls).toEqual([["w4", "a habit tracker"], ["w5", "a page"]]);
    expect(await offerUnsentWords({ id: "w5", task: "a page" })).toBe(false);
    expect(chat.send).not.toHaveBeenCalled();
  });

  it("leaves a sketch with a message, one this session began and the old Sketchbook alone", async () => {
    ipc.listChatThreads.mockResolvedValue([thread("t", "A habit tracker")]);
    expect(await offerUnsentWords({ id: "w6", task: "x" })).toBe(false);
    ipc.listChatThreads.mockResolvedValue([thread("t")]);
    ipc.listChatMessages.mockResolvedValue([{ id: 1 }]);
    expect(await offerUnsentWords({ id: "w7", task: "x" })).toBe(false);
    beginSketchTalk("w8", "/p", "x");
    ipc.listChatMessages.mockResolvedValue([]);
    expect(await offerUnsentWords({ id: "w8", task: "x" })).toBe(false);
    expect(await offerUnsentWords({ id: "book", task: "" })).toBe(false);
    expect(chat.seedComposer).not.toHaveBeenCalled();
  });
});

/** `App` can't be mounted here, so its wiring is read in the source. */
describe("a sketch is made the way genesis makes a project", () => {
  it("through the one create call, marked, and nothing opens the shared Sketchbook", () => {
    expect(app).toContain('handleGenesis(promptText, name, location, null, null, { kind: "talk" })');
    expect(app).toContain("create(location, name, template ? null : promptText, template, sketch)");
    expect(app.match(/getState\(\)\.create\(/g)).toHaveLength(1);
    expect(app).toContain("onMakeProject={activeProject?.sketch ? handleMakeProject : undefined}");
    expect(app).not.toMatch(/sketchbook/i);
  });
});
