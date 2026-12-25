import { describe, expect, it } from "vitest";
import { BRIEF_MAX, briefLine, conversationBrief, deleteBody, holds, placeLine, staysLine } from "./makeProject";
import type { ProjectContents } from "./ipc";
import type { ChatMessage } from "./types";

const contents = (over: Partial<ProjectContents> = {}): ProjectContents => ({
  folder: "~/Octopush/habit-tracker", files: 14, onlyWords: false, conversations: 1, images: 0, missions: 0, sandboxed: true, sketchbook: false, ...over,
});
const book = contents({ folder: "~/.octopush/sketchbook", files: 42, conversations: 4, missions: 2, sandboxed: false, sketchbook: true });

let id = 0;
const say = (role: ChatMessage["role"], content: string, contextBlocks: string | null = null) =>
  ({ id: ++id, workspaceId: "w", role, content, contextBlocks, model: null }) as unknown as ChatMessage;

describe("what a project holds (#1950)", () => {
  it("counts files, conversations and missions, and names what is there", () => {
    expect(holds(contents(), true)).toBe("14 files, their git history and this conversation");
    expect(holds(contents())).toBe("14 files, their git history and 1 conversation");
    expect(holds(contents({ files: 1, conversations: 0 }))).toBe("1 file and its git history");
    expect(holds(contents({ files: 0, conversations: 0 }))).toBe("its git history");
    expect(holds(contents({ files: null, conversations: 3, missions: 1 }), true)).toBe("more than 10,000 files, their git history, 3 conversations and 1 other mission");
  });

  it("says a sketch stays in its folder, and the Sketchbook with every idea in it, hidden", () => {
    expect(staysLine(contents(), true)).toBe("Everything stays in this folder: 14 files, their git history and this conversation.");
    expect(staysLine(book, true)).toBe("Everything in the Sketchbook becomes this one project, every idea in it: 42 files, their git history, 4 conversations and 2 other missions.");
    expect(placeLine(contents())).toContain("The folder keeps its name.");
    expect(placeLine(book)).toContain("hidden in Finder");
  });

  it("names the folder a delete removes, which a name may not be, and every idea in the Sketchbook's", () => {
    expect(deleteBody("Habits", contents())).toBe(
      "“Habits” and its folder ~/Octopush/habit-tracker go for good, with everything in it: 14 files, their git history and 1 conversation. Nothing goes to the Trash.",
    );
    expect(deleteBody("Ideas", book)).toContain("This is the Sketchbook's hidden folder, so every idea thought through there goes too.");
  });
});

describe("a conversation as a brief (#1950)", () => {
  it("is the first message, then what both said, without what tools returned, errors or stops", () => {
    const blocks = JSON.stringify([{ token: "a.md", kind: "file", label: "a.md", tokens: 3, start: 12, end: 19 }]);
    const brief = conversationBrief([
      say("user", " A habit tracker "), say("assistant", "Phone or Mac?"), say("tool", '{"toolName":"web"}'), say("error", "overloaded"),
      say("stopped", "stopped"), say("assistant", ""), say("user", "Mac. Like so\n\nlong…", blocks),
    ]);
    expect(brief.text).toBe("A habit tracker\n\nHow the conversation went on:\n\nOctopush: Phone or Mac?\n\nMe: Mac. Like so\n\n(Attached: a.md)");
    expect([brief.idea, brief.said, brief.kept]).toEqual(["A habit tracker", 3, 3]);
    expect(briefLine(brief, 0)).toBe("No files yet. A crew can start here with this whole conversation as its brief, 3 messages. You can change it before the crew begins.");
  });

  it("with one message is that message, and with none is nothing", () => {
    const one = conversationBrief([say("user", "A page")]);
    expect(one.text).toBe("A page");
    expect(briefLine(one, 2)).toBe("No files yet. A crew can start here with your message as its brief. You can change it before the crew begins. The images you sent stay in Talk, where the crew can't see them.");
    expect(conversationBrief([]).said).toBe(0);
  });

  it("when long, keeps the first message whole and the latest that fit, and says what it left out", () => {
    const long = [say("user", "The idea"), ...Array.from({ length: 60 }, (_, i) => say(i % 2 ? "user" : "assistant", `${i} ${"x".repeat(997)}`))];
    const brief = conversationBrief(long);
    expect(brief.text.length).toBeLessThan(BRIEF_MAX + 500);
    expect(brief.text.startsWith("The idea\n\n")).toBe(true);
    expect(brief.text).toContain("59 x");
    expect(brief.text).toContain(`(${61 - brief.kept} messages between these are left out. The conversation holds them.)`);
    expect(brief.text).not.toContain("\n\nOctopush: 0 x");
    expect([brief.said, brief.kept]).toEqual([61, 24]);
    expect(briefLine(brief, 0)).toContain("It is long, so the brief holds your first message and the last 23 of 61.");
  });

  it("never loses the latest message: one too long for the room is cut, and says so", () => {
    const brief = conversationBrief([say("user", "y".repeat(BRIEF_MAX)), say("assistant", "old"), say("user", `LATEST ${"z".repeat(BRIEF_MAX)}`)]);
    expect(brief.text).toContain("y".repeat(BRIEF_MAX));
    expect(brief.text).toContain("Me: LATEST z");
    expect(brief.text).toContain("(The rest of this message is in the conversation.)");
    expect(brief.text).toContain("(1 message between these is left out.");
  });
});
