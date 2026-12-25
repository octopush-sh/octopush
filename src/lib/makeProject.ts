// "Make it a project" and "Delete from disk…" (#1950): what the two dialogs say
// a project holds, and the brief a conversation makes. Pure.
import type { ProjectContents } from "./ipc";
import { parseSentContext, typedText } from "./sentContext";
import type { ChatMessage } from "./types";

const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

function listed(parts: string[]): string {
  return parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

/** What a project holds: `14 files, their git history and 2 conversations`.
 *  `here` says the one conversation is the one on screen. */
export function holds(c: ProjectContents, here = false): string {
  const parts: string[] = [];
  if (c.files === null) parts.push("more than 10,000 files", "their git history");
  else if (c.files > 0) parts.push(count(c.files, "file"), c.files === 1 ? "its git history" : "their git history");
  else parts.push("its git history");
  if (here && c.conversations === 1) parts.push("this conversation");
  else if (c.conversations > 0) parts.push(count(c.conversations, "conversation"));
  if (c.missions > 0) parts.push(count(c.missions, "other mission"));
  return listed(parts);
}

/** The line under the name: everything stays where it is. `here`: a
 *  conversation is on screen. */
export function staysLine(c: ProjectContents, here: boolean): string {
  return c.sketchbook
    ? `Everything in the Sketchbook becomes this one project, every idea in it: ${holds(c)}.`
    : `Everything stays in this folder: ${holds(c, here)}.`;
}

/** Where it stays, under its path. */
export function placeLine(c: ProjectContents): string {
  return c.sketchbook
    ? "The folder stays where it is and keeps its name. It is hidden in Finder."
    : "The folder keeps its name. Only what Octopush calls it changes.";
}

/** Said only of a project whose commands aren't sandboxed (the Sketchbook's
 *  aren't): becoming a project doesn't change that. */
export const NOT_SANDBOXED =
  "What Talk and crews run there isn't sandboxed, and this doesn't change that. The Shield in the window bar does.";

/** Characters of a conversation a brief holds: every stage of the crew reads
 *  it, so a long talk is shortened rather than paid for five times over. */
export const BRIEF_MAX = 24_000;

export interface ConversationBrief {
  /** The first message: what the idea is called by. */
  idea: string;
  /** The first message, then what was said after it. */
  text: string;
  /** Messages said, and how many of them the brief holds. */
  said: number;
  kept: number;
}

const CUT = "\n\n(The rest of this message is in the conversation.)";

/** One message as the brief tells it: what was typed, with what was attached
 *  named (its files are in the folder). */
function told(m: ChatMessage): string {
  const blocks = m.role === "user" ? parseSentContext(m.contextBlocks, m.content) : null;
  if (!blocks) return m.content.trim();
  return `${typedText(m.content, blocks).trim()}\n\n(Attached: ${blocks.map((b) => b.label).join(", ")})`;
}

/** A conversation as a crew's brief: the first message whole, since it is the
 *  idea and what every list calls the run by, then the rest as it was said,
 *  you and Octopush. What tools returned, errors and stops stay in Talk. Past
 *  `max`, the messages between the first and the latest are left out, and the
 *  brief says so where they were. */
export function conversationBrief(messages: readonly ChatMessage[], max = BRIEF_MAX): ConversationBrief {
  const said = messages.filter((m) => (m.role === "user" || m.role === "assistant") && m.content.trim() !== "");
  const [first, ...rest] = said;
  if (!first) return { idea: "", text: "", said: 0, kept: 0 };
  const opening = told(first);
  if (rest.length === 0) return { idea: opening, text: opening, said: 1, kept: 1 };
  let room = max - opening.length;
  const kept: string[] = [];
  for (const m of [...rest].reverse()) {
    const line = `${m.role === "user" ? "Me" : "Octopush"}: ${told(m)}`;
    if (line.length > room) {
      // The latest is never lost: it is cut instead.
      if (kept.length === 0) kept.unshift(line.slice(0, Math.max(room, max / 4)).trimEnd() + CUT);
      break;
    }
    kept.unshift(line);
    room -= line.length;
  }
  const left = rest.length - kept.length;
  const gap = left > 0 ? [`(${count(left, "message")} between these ${left === 1 ? "is" : "are"} left out. The conversation holds ${left === 1 ? "it" : "them"}.)`] : [];
  return {
    idea: opening,
    text: [opening, "How the conversation went on:", ...gap, ...kept].join("\n\n"),
    said: said.length,
    kept: kept.length + 1,
  };
}

/** What a crew would start from, in a sketch that holds only words. */
export function briefLine(b: ConversationBrief, images: number): string {
  const whole = b.said === b.kept;
  const what =
    b.said === 1
      ? "with your message as its brief"
      : whole
        ? `with this whole conversation as its brief, ${b.said} messages`
        : `with this conversation as its brief. It is long, so the brief holds your first message and the last ${b.kept - 1} of ${b.said}`;
  const pictures = images > 0 ? ` ${images === 1 ? "The image" : "The images"} you sent ${images === 1 ? "stays" : "stay"} in Talk, where the crew can't see ${images === 1 ? "it" : "them"}.` : "";
  return `No files yet. A crew can start here ${what}. You can change it before the crew begins.${pictures}`;
}

/** The delete dialog's sentence: the folder, and what goes with it. */
export function deleteBody(name: string, c: ProjectContents): string {
  const book = c.sketchbook ? " This is the Sketchbook's hidden folder, so every idea thought through there goes too." : "";
  return `“${name}” and its folder ${c.folder} go for good, with everything in it: ${holds(c)}.${book} Nothing goes to the Trash.`;
}
