/** What the New mission sheet's Setup row says of a script at rest: the first
 *  command it runs and how many more lines follow it, so a script is never
 *  taken for its first line alone. Blank and comment lines run nothing; a
 *  script of comments shows its first. `null`: there is no script. Pure. */
export function scriptSummary(script: string): { first: string; more: number } | null {
  const lines = script
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const commands = lines.filter((l) => !l.startsWith("#"));
  const shown = commands.length > 0 ? commands : lines;
  return shown.length > 0 ? { first: shown[0], more: shown.length - 1 } : null;
}
