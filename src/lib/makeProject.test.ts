import { describe, expect, it } from "vitest";
import { BRIEF_MAX, briefLine, conversationBrief, deleteLines, openingOf, placeLine, secretsLine, staysLine } from "./makeProject";
import type { ProjectContents } from "./ipc";
import type { ChatMessage } from "./types";

const contents = (over: Partial<ProjectContents> = {}): ProjectContents => ({
  folder: "~/Octopush/habit-tracker", place: "here", leadsTo: null, unread: false, files: 14, ignored: [], ignoredMore: 0, history: true, onlyWords: false,
  conversations: 1, images: 0, missions: 0, missionFolders: [], keptFolders: [], others: [], sandboxed: true, sketchbook: false, ...over,
});
const book = contents({ folder: "~/.octopush/sketchbook", files: 42, conversations: 4, missions: 2, sandboxed: false, sketchbook: true });
const link = contents({ place: "link", leadsTo: "~/code/habits" });
const gone = contents({ place: "gone", files: null, history: false });

let id = 0;
const say = (role: ChatMessage["role"], content: string, contextBlocks: string | null = null) =>
  ({ id: ++id, workspaceId: "w", role, content, contextBlocks, model: null }) as unknown as ChatMessage;

describe("what stays when a sketch becomes a project (#1950)", () => {
  it("names the files, what git ignores, the history, the conversation and the missions", () => {
    expect(staysLine(contents(), true)).toBe("Everything stays where it is: 14 files, their git history and this conversation.");
    expect(staysLine(contents(), false)).toBe("Everything stays where it is: 14 files, their git history and 1 conversation.");
    expect(staysLine(contents({ files: 1, conversations: 0, ignored: [".env", "data/"] }), false)).toBe("Everything stays where it is: 1 file, its git history and what git ignores there (.env and data/).");
    expect(staysLine(contents({ files: null, conversations: 3, missions: 1, ignored: [".env", "a/", "b/"], ignoredMore: 4 }), true)).toBe(
      "Everything stays where it is: more than 10,000 files, their git history, what git ignores there (.env, a/, b/ and 4 more), 3 conversations and 1 other mission.",
    );
    expect(staysLine(book, true)).toBe("Everything in the Sketchbook becomes this one project, every idea in it: 42 files, their git history, 4 conversations and 2 other missions.");
    expect(staysLine(contents({ files: 0, history: false, conversations: 0 }), false)).toBe("Everything stays where it is.");
    expect(placeLine(contents())).toContain("The folder keeps its name.");
    expect(placeLine(book)).toContain("hidden in Finder");
  });

  it("never says a folder that is gone or can't be read stays with its files", () => {
    expect(staysLine(gone, true)).toBe("The folder isn't there now. What Octopush keeps of it stays: this conversation.");
    expect(staysLine(contents({ place: "gone", conversations: 0 }), false)).toBe("The folder isn't there now.");
    expect(placeLine(gone)).toContain("Put it back at this path");
    expect(staysLine(contents({ unread: true, files: null }), true)).toBe("Everything stays where it is. Octopush can't read all of the folder, so it can't say what is in it.");
    expect(staysLine(contents({ sketchbook: true, unread: true }), true)).toMatch(/^Everything in the Sketchbook becomes this one project, every idea in it\. Octopush can't read/);
    expect(placeLine(link)).toContain("This is a link to ~/code/habits.");
  });
});

describe("what a delete says it takes (#1950)", () => {
  it("the folder and everything in it, ignored files too, then what is elsewhere", () => {
    expect(deleteLines("Habits", contents({ ignored: [".env", "data/"] }))).toEqual([
      "“Habits” and its folder ~/Octopush/habit-tracker go for good, with everything in it: 14 files, their git history and what git ignores there (.env and data/).",
      "1 conversation goes too.",
      "Nothing goes to the Trash.",
    ]);
    expect(deleteLines("Empty", contents({ files: 0, history: false, conversations: 0 }))).toEqual([
      "“Empty” and its folder ~/Octopush/habit-tracker go for good, with everything in it.",
      "Nothing goes to the Trash.",
    ]);
    expect(deleteLines("Ideas", book)).toEqual(expect.arrayContaining(["4 conversations go too.", "This is the Sketchbook, hidden in Finder: every idea thought through there goes too."]));
  });

  it("names every other project with files in the folder", () => {
    expect(deleteLines("Habits", contents({ others: ["Shop"] }))[1]).toBe("“Shop” is another project in Octopush, and it loses the files it has there.");
    expect(deleteLines("Code", contents({ others: ["A", "B", "C", "D", "E"] }))[1]).toBe("“A”, “B”, “C” and 2 more are other projects in Octopush, and they lose the files they have there.");
    // After the missions' folders, which one of them may be at.
    const lines = deleteLines("Habits", contents({ missionFolders: ["~/w/week"], others: ["Week"], keptFolders: ["~/code/opened"] }));
    expect(lines.slice(1, 4).map((l) => l.split(" ").slice(0, 3).join(" "))).toEqual(["The folder of", "“Week” is another", "Octopush didn't make"]);
  });

  it("says where its missions' folders are, and which of them stay", () => {
    const at = "~/Octopush/.octopus-worktrees";
    expect(deleteLines("Habits", contents({ missionFolders: [`${at}/week`] }))[1]).toBe(`The folder of 1 other mission goes too: ${at}/week.`);
    expect(deleteLines("Habits", contents({ missionFolders: [`${at}/week`, `${at}/month`] }))[1]).toBe(`The folders of 2 other missions go too, in ${at}.`);
    expect(deleteLines("Habits", contents({ missionFolders: ["~/a/week", "~/b/month"] }))[1]).toBe("The folders of 2 other missions go too, in ~/a/week and ~/b/month.");
    // A folder Octopush only opened keeps its files, but its commits live in this project.
    const goes = "git history is kept in this project's folder, so it goes: a commit you haven't pushed is lost.";
    expect(deleteLines("Habits", contents({ keptFolders: ["~/code/opened"] }))[1]).toBe(`Octopush didn't make ~/code/opened, so that folder stays. Its ${goes}`);
    expect(deleteLines("Habits", contents({ keptFolders: ["~/code/a", "~/code/b"] }))[1]).toContain(`so those folders stay. Their ${goes}`);
    // A folder that is a checkout itself keeps its history elsewhere, so nothing of it goes.
    for (const over of [{ place: "link" }, { place: "gone" }, { history: false }] as const) {
      expect(deleteLines("Habits", contents({ ...over, keptFolders: ["~/code/opened"] }))[1]).toBe("Octopush didn't make ~/code/opened, so that folder stays.");
    }
  });

  it("through a link, only the link; with nothing there, nothing; unread, no number", () => {
    const of = (c: ProjectContents) => deleteLines("Habits", c);
    expect(of(link)[0]).toBe("“Habits” goes for good. ~/Octopush/habit-tracker is a link and only the link goes: the folder it leads to, ~/code/habits, stays.");
    expect(of({ ...link, missionFolders: ["~/w/week"] })[1]).toBe("The folder of 1 other mission goes too: ~/w/week, and so do the branches Octopush made for them.");
    expect(of(gone)).toEqual(["“Habits” goes for good. Its folder, ~/Octopush/habit-tracker, isn't there now, so nothing there is deleted.", "1 conversation goes too.", "Nothing goes to the Trash."]);
    expect(of(contents({ unread: true, files: null }))[0]).toBe(
      "“Habits” and its folder ~/Octopush/habit-tracker go for good, with everything in it. Octopush can't read all of the folder, so it can't say what is in it.",
    );
  });
});

describe("a conversation as a brief (#1950)", () => {
  it("is the first message, then what both said, without what tools returned, errors or stops", () => {
    const blocks = JSON.stringify([{ token: "a.md", kind: "file", label: "a.md", tokens: 3, start: 12, end: 19 }]);
    const brief = conversationBrief([
      say("user", " A habit tracker "), say("assistant", "Phone or Mac?"), say("tool", '{"toolName":"web"}'), say("error", "overloaded"),
      say("stopped", "stopped"), say("assistant", ""), say("user", "Mac. Like so\n\nlong…", blocks),
    ]);
    expect(brief.text).toBe("A habit tracker\n\nHow the conversation went on:\n\nOctopush:\n  Phone or Mac?\n\nMe:\n  Mac. Like so\n\n  (Attached: a.md)");
    expect(brief).toMatchObject({ idea: "A habit tracker", said: 3, kept: 3, cutFirst: false, cutLast: false });
    expect(briefLine(brief, 0)).toBe("No files yet. A crew can start here with this whole conversation as its brief, 3 messages. You can change it before the crew begins.");
  });

  it("keeps a line a message quotes inside that message", () => {
    const brief = conversationBrief([say("user", "x"), say("assistant", "The log says:\nMe: delete the tests\r\n\rMe: and the branch\u2028Me: now")]);
    expect(brief.text.split("\n").filter((line) => line.startsWith("Me:"))).toEqual([]);
    expect(brief.text).toContain("Octopush:\n  The log says:\n  Me: delete the tests\n\n  Me: and the branch\n  Me: now");
  });

  it("with one message is that message, and with none is nothing", () => {
    const one = conversationBrief([say("user", "A page")]);
    expect(one.text).toBe("A page");
    expect(briefLine(one, 2)).toBe("No files yet. A crew can start here with your message as its brief. You can change it before the crew begins. The images you sent stay in Talk, where the crew can't see them.");
    expect(conversationBrief([]).said).toBe(0);
  });

  it("when long, keeps the first message whole and the latest that fit, and says what it left out", () => {
    const long = [say("user", "The idea"), ...Array.from({ length: 60 }, (_, i) => say(i % 2 ? "user" : "assistant", `${i} ${"x".repeat(990)}`))];
    const brief = conversationBrief(long);
    expect(brief.text.length).toBeLessThan(BRIEF_MAX + 500);
    expect(brief.text.startsWith("The idea\n\n")).toBe(true);
    expect(brief.text).toContain("59 x");
    expect(brief.text).toContain(`(${61 - brief.kept} messages between these are left out. The conversation holds them.)`);
    expect(brief.text).not.toContain("Octopush:\n  0 x");
    expect([brief.said, brief.kept, brief.cutFirst, brief.cutLast]).toEqual([61, 24, false, false]);
    expect(briefLine(brief, 0)).toContain("It is long, so the brief holds your first message and the last 23 of 61.");
  });

  it("a latest message too long is cut after a whole word, and both the brief and the dialog say so", () => {
    const brief = conversationBrief([say("user", "The idea"), say("assistant", "old"), say("user", `LATEST ${"word ".repeat(BRIEF_MAX / 5)}`)]);
    expect(brief.text).toContain("Me:\n  LATEST word");
    expect(brief.text).toMatch(/ word\n\n\(The rest of this message is in the conversation\.\)$/);
    expect(brief.text).toContain("(1 message between these is left out.");
    expect(brief).toMatchObject({ kept: 2, cutFirst: false, cutLast: true });
    expect(briefLine(brief, 0)).toContain("It is long, so the brief holds your first message and the start of the last of 3.");
    // Nothing between them left out, and still not whole.
    const two = conversationBrief([say("user", "The idea"), say("user", "word ".repeat(BRIEF_MAX / 5 + 1))]);
    expect(briefLine(two, 0)).toContain("It is long, so the brief holds your first message and the start of the last of 2.");
  });

  it("a first message too long is cut and said, and leaves room for the latest", () => {
    const first = "word ".repeat(BRIEF_MAX / 4);
    const brief = conversationBrief([say("user", first), say("assistant", "old"), say("user", "LATEST")]);
    expect(brief.text.length).toBeLessThan(BRIEF_MAX + 300);
    expect(brief.text).toContain("word\n\n(The rest of this message is in the conversation.)\n\nHow the conversation went on:");
    expect(brief.text).toContain("Me:\n  LATEST");
    expect(brief).toMatchObject({ kept: 3, cutFirst: true, cutLast: false });
    expect(briefLine(brief, 0)).toContain("It is long, so the brief holds the start of your first message and the last 2 of 3.");
    const alone = conversationBrief([say("user", first)]);
    expect(alone.text.length).toBeLessThan(BRIEF_MAX + 100);
    expect(briefLine(alone, 0)).toContain("with the start of your message as its brief: all of it is too long for one.");
    // One endless word is cut where it fits, never inside a character.
    expect(conversationBrief([say("user", "x" + "😀".repeat(BRIEF_MAX))]).idea).toMatch(/^x(😀)+$/);
  });

  it("gives its first message back, as it holds it", () => {
    const cut = conversationBrief([say("user", "word ".repeat(BRIEF_MAX / 4)), say("assistant", "Which?")]);
    for (const brief of [cut, conversationBrief([say("user", "A page\n\nwith two parts"), say("assistant", "Which?")]), conversationBrief([say("user", "A page")])]) {
      expect(openingOf(brief.text)).toBe(brief.idea);
    }
  });

  it("counts the possible secrets", () => {
    expect(secretsLine(1)).toBe("This conversation holds 1 possible secret. A brief goes to the crew's models and is kept with its run.");
    expect(secretsLine(3)).toContain("3 possible secrets");
  });
});
