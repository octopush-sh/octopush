// What a tool row calls a shell command. Models start most commands with a
// `cd` to the workspace they are already in, so every row of a turn read the
// same (`cd /Users/…/sketchbook && …`) and hid what ran (#1948).
import { shortPath } from "./sessionHeader";

/** A leading `cd <word>` and what joins it to the next command: `&&`, `;` or a
 *  line break. The word is one plain shell word: in double quotes with nothing
 *  to expand, in single quotes, or bare with backslash escapes. */
const LEADING_CD =
  /^\s*cd[ \t]+(?:"([^"$`\\\n]+)"|'([^'\n]+)'|((?:[^\s"'$`\\;&|<>()*?[\]{}]|\\[^\n])+))[ \t]*(?:&&|;|\r?\n)\s*(?=[^\s;&|)])/;

const withoutEndSlash = (path: string) => path.replace(/(?!^)\/+$/, "");

/**
 * `command` without a leading `cd <workspacePath> &&` (also `;` or a line
 * break). Only when the folder is exactly the workspace, spelled in full or
 * from `~`, quoted or not; a `cd` anywhere else, or one this can't read with
 * certainty, stays. For a label only: what runs, the opened row and the
 * approval card keep the whole command.
 */
export function withoutWorkspaceCd(command: string, workspacePath?: string): string {
  if (!workspacePath) return command;
  const m = LEADING_CD.exec(command);
  if (!m) return command;
  const [whole, inDouble, inSingle, bare] = m;
  const word = withoutEndSlash(inDouble ?? inSingle ?? (bare ?? "").replace(/\\(.)/g, "$1"));
  const workspace = withoutEndSlash(workspacePath);
  // The shell expands `~` only outside quotes.
  const same = word === workspace || (bare?.startsWith("~") === true && word === shortPath(workspace));
  return same ? command.slice(whole.length) : command;
}
