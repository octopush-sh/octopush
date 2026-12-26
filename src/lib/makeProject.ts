// "Make it a project" and "Delete from disk…" (#1950): what the two dialogs say
// a project holds, and the brief a conversation makes. Pure.
import type { ProjectContents } from "./ipc";
import { parseSentContext, typedText } from "./sentContext";
import type { ChatMessage } from "./types";

const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

function listed(parts: string[]): string {
  return parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

/** The first few, and how many more. */
const some = (names: string[], more = 0, max = 3) => {
  const rest = names.length - max + more;
  return rest > 0 && names.length + more > max ? listed([...names.slice(0, max), `${rest} more`]) : listed(names);
};

/** What the folder holds: `14 files, their git history and what git ignores
 *  there (.env and data/)`. Empty when it holds nothing. */
function inFolder(c: ProjectContents): string[] {
  const parts: string[] = [];
  if (c.files === null) parts.push("more than 10,000 files");
  else if (c.files > 0) parts.push(count(c.files, "file"));
  if (c.history) parts.push(c.files === 0 || c.files === 1 ? "its git history" : "their git history");
  if (c.ignored.length > 0) parts.push(`what git ignores there (${some(c.ignored, c.ignoredMore)})`);
  return parts;
}

/** What Octopush keeps of it. `here`: a conversation is on screen. */
function inOctopush(c: ProjectContents, here: boolean): string[] {
  const parts: string[] = [];
  if (here && c.conversations === 1) parts.push("this conversation");
  else if (c.conversations > 0) parts.push(count(c.conversations, "conversation"));
  if (c.missions > 0) parts.push(count(c.missions, "other mission"));
  return parts;
}

const CANT_READ = "Octopush can't read all of the folder, so it can't say what is in it";

/** The line under the name: everything stays where it is. `here`: a
 *  conversation is on screen. */
export function staysLine(c: ProjectContents, here: boolean): string {
  const kept = inOctopush(c, here);
  if (c.place === "gone") return `The folder isn't there now.${kept.length > 0 ? ` What Octopush keeps of it stays: ${listed(kept)}.` : ""}`;
  const all = c.sketchbook ? "Everything in the Sketchbook becomes this one project, every idea in it" : "Everything stays where it is";
  if (c.unread) return `${all}. ${CANT_READ}.`;
  const held = [...inFolder(c), ...kept];
  return held.length > 0 ? `${all}: ${listed(held)}.` : `${all}.`;
}

/** Where it stays, under its path. */
export function placeLine(c: ProjectContents): string {
  if (c.place === "gone") return "Put it back at this path and the project finds it.";
  if (c.place === "link") return `This is a link to ${c.leadsTo}. Both keep their names; only what Octopush calls the project changes.`;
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
  /** The first message, or the latest, is there only as far as it fits. */
  cutFirst: boolean;
  cutLast: boolean;
}

const CUT = "(The rest of this message is in the conversation.)";
const WENT_ON = "How the conversation went on:";

/** The first message, as a brief holds it. Read from a brief without its
 *  secrets it is without them too, one that only a later message names
 *  included. */
export const openingOf = (brief: string) => brief.split(`\n\n${WENT_ON}`)[0].replace(`\n\n${CUT}`, "");

/** `text` up to `max` characters, ending with a whole word: half a word may be
 *  half a key, which nothing would know for one. Of one endless word, what fits. */
const upTo = (text: string, max: number) =>
  text.length <= max ? text : text.slice(0, max).replace(/\S+$/, "").trimEnd() || text.slice(0, max).replace(/[\uD800-\uDBFF]$/, "");

/** A message under its speaker, indented: a line it quotes ("Me: …") stays
 *  inside it. */
const quoted = (text: string) => text.split(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/).map((line) => (line.trim() ? `  ${line}` : "")).join("\n");

/** One message as the brief tells it: what was typed, with what was attached
 *  named (its files are in the folder). */
function told(m: ChatMessage): string {
  const blocks = m.role === "user" ? parseSentContext(m.contextBlocks, m.content) : null;
  if (!blocks) return m.content.trim();
  return `${typedText(m.content, blocks).trim()}\n\n(Attached: ${blocks.map((b) => b.label).join(", ")})`;
}

/** A conversation as a crew's brief: the first message, since it is the idea
 *  and what every list calls the run by, then the rest as it was said, you and
 *  Octopush. What tools returned, errors and stops stay in Talk. Past `max`,
 *  the messages between the first and the latest are left out, and the first
 *  or the latest is cut when it alone is too long; the brief says so where. */
export function conversationBrief(messages: readonly ChatMessage[], max = BRIEF_MAX): ConversationBrief {
  const said = messages.filter((m) => (m.role === "user" || m.role === "assistant") && m.content.trim() !== "");
  const [first, ...rest] = said;
  if (!first) return { idea: "", text: "", said: 0, kept: 0, cutFirst: false, cutLast: false };
  const turns = rest.map((m) => `${m.role === "user" ? "Me" : "Octopush"}:\n${quoted(told(m))}`);
  // The latest has a quarter of the room at least, or all it needs.
  const whole = told(first);
  const idea = upTo(whole, max - Math.min(turns.reduce((n, t) => n + t.length, 0), max / 4));
  const cutFirst = idea.length < whole.length;
  let room = max - idea.length;
  let cutLast = false;
  const kept: string[] = [];
  for (const turn of [...turns].reverse()) {
    if (turn.length > room) {
      if (kept.length > 0) break;
      cutLast = true;
      kept.unshift(upTo(turn, room), CUT);
      break;
    }
    kept.unshift(turn);
    room -= turn.length;
  }
  const turnsKept = cutLast ? 1 : kept.length;
  const left = turns.length - turnsKept;
  const gap = left > 0 ? [`(${count(left, "message")} between these ${left === 1 ? "is" : "are"} left out. The conversation holds ${left === 1 ? "it" : "them"}.)`] : [];
  return {
    idea,
    text: [idea, ...(cutFirst ? [CUT] : []), ...(turns.length > 0 ? [WENT_ON, ...gap, ...kept] : [])].join("\n\n"),
    said: said.length,
    kept: turnsKept + 1,
    cutFirst,
    cutLast,
  };
}

/** What a crew would start from, in a sketch that holds only words. */
export function briefLine(b: ConversationBrief, images: number): string {
  const long = b.cutFirst || b.cutLast || b.said > b.kept;
  const opening = b.cutFirst ? "the start of your first message" : "your first message";
  const latest = b.cutLast ? `the start of the last of ${b.said}` : `the last ${b.kept - 1} of ${b.said}`;
  const what =
    b.said === 1
      ? b.cutFirst
        ? "with the start of your message as its brief: all of it is too long for one"
        : "with your message as its brief"
      : long
        ? `with this conversation as its brief. It is long, so the brief holds ${opening} and ${latest}`
        : `with this whole conversation as its brief, ${b.said} messages`;
  const pictures = images > 0 ? ` ${images === 1 ? "The image" : "The images"} you sent ${images === 1 ? "stays" : "stay"} in Talk, where the crew can't see ${images === 1 ? "it" : "them"}.` : "";
  return `No files yet. A crew can start here ${what}. You can change it before the crew begins.${pictures}`;
}

/** Said when the secret guard finds something in the brief: who would read it. */
export const secretsLine = (n: number) =>
  `This conversation holds ${count(n, "possible secret")}. A brief goes to the crew's models and is kept with its run.`;

export const SECRETS_UNCHECKED = "Octopush couldn't check this conversation for secrets. Read the brief before a crew begins: it goes to the crew's models.";

const folders = (at: string[]) => {
  const parents = new Set(at.map((p) => p.slice(0, p.lastIndexOf("/"))));
  return at.length > 1 && parents.size === 1 ? [...parents][0] : some(at);
};

/** What the delete dialog says goes for good: the first line, and the rest
 *  under it. Everything a delete removes is here, and what it leaves. */
export function deleteLines(name: string, c: ProjectContents): string[] {
  const inside = inFolder(c);
  const lines = [
    c.place === "gone"
      ? `“${name}” goes for good. Its folder, ${c.folder}, isn't there now, so nothing there is deleted.`
      : c.place === "link"
        ? `“${name}” goes for good. ${c.folder} is a link and only the link goes: the folder it leads to, ${c.leadsTo}, stays.`
        : c.unread
          ? `“${name}” and its folder ${c.folder} go for good, with everything in it. ${CANT_READ}.`
          : `“${name}” and its folder ${c.folder} go for good, with everything in it${inside.length > 0 ? `: ${listed(inside)}` : ""}.`,
  ];
  const made = c.missionFolders.length;
  if (made > 0) {
    // Behind a link the repository stays, less the branches made for them.
    const branches = c.place === "link" ? ", and so do the branches Octopush made for them" : "";
    lines.push(made === 1 ? `The folder of 1 other mission goes too: ${folders(c.missionFolders)}${branches}.` : `The folders of ${made} other missions go too, in ${folders(c.missionFolders)}${branches}.`);
  }
  if (c.others.length > 0) {
    const names = some(c.others.map((o) => `“${o}”`));
    lines.push(c.others.length === 1 ? `${names} is another project in Octopush, and it loses the files it has there.` : `${names} are other projects in Octopush, and they lose the files they have there.`);
  }
  if (c.keptFolders.length > 0) {
    const one = c.keptFolders.length === 1;
    // Its files stay, but it is a checkout of this repository: the commits
    // live in the project's folder, unless that is a checkout itself, a link
    // or gone.
    const history = c.place !== "here" || !c.history ? "" : ` ${one ? "Its" : "Their"} git history is kept in this project's folder, so it goes: a commit you haven't pushed is lost.`;
    lines.push(`Octopush didn't make ${folders(c.keptFolders)}, so ${one ? "that folder stays" : "those folders stay"}.${history}`);
  }
  if (c.conversations > 0) lines.push(`${count(c.conversations, "conversation")} ${c.conversations === 1 ? "goes" : "go"} too.`);
  if (c.sketchbook) lines.push("This is the Sketchbook, hidden in Finder: every idea thought through there goes too.");
  lines.push("Nothing goes to the Trash.");
  return lines;
}
