/** Detect a `$`-direct / `/run` command in composer input.
 *
 * Returns the command to execute (LLM bypassed), or `null` when the input is a
 * normal chat message. Two equivalent triggers:
 *   - `$ <cmd>`   — a space after `$` is required, so a question to the agent
 *                   that merely starts with `$` (e.g. "$PATH is empty, help")
 *                   isn't intercepted.
 *   - `/run <cmd>` — explicit alias, discoverable via the `/` menu.
 *
 * A leading `\$` or `\/run` is an escape hatch (`isShellEscape`, stripped by
 * the caller) for sending the literal text to the agent; it is NOT treated as
 * a command here.
 */
export function parseShellCommand(input: string): string | null {
  const t = input.trim();
  if (isShellEscape(t)) return null; // escaped — literal message
  const run = /^\/run\s+([\s\S]+)$/.exec(t);
  if (run) return run[1].trim();
  const dollar = /^\$\s+([\s\S]+)$/.exec(t);
  if (dollar) return dollar[1].trim();
  return null;
}

/** Whether the input starts with the escape hatch: a backslash before what
 *  would otherwise run (`\$ …`, `\/run …`). The backslash goes; the rest is
 *  sent to the agent as written. Like `/run` itself, `\/run` needs
 *  whitespace after it: `\/runtime …` is not an escape. */
export function isShellEscape(input: string): boolean {
  const t = input.trimStart();
  return t.startsWith("\\$") || /^\\\/run\s/.test(t);
}
