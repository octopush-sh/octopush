// What **Copy** puts on the clipboard beside an error (#1898): the whole
// message, then what it is about, as plain text that can go to an agent, an
// issue or a search as it is.

/** `label: value`; a fact with no value is left out. */
export type ReportFact = readonly [label: string, value: string | null | undefined];

/** The message, a blank line, then one `label: value` line per fact. A
 *  fact's value is one line: a crew's task can be a whole brief. */
export function statusReport(message: string, facts: readonly ReportFact[]): string {
  const lines = facts.flatMap(([label, value]) => {
    const line = firstLineOf(value ?? "");
    return line ? [`${label}: ${line}`] : [];
  });
  return [message.trim(), lines.join("\n")].filter(Boolean).join("\n\n");
}

/** The first line of `text` that says something, trimmed; "" when none does. */
export function firstLineOf(text: string): string {
  return text.trim().split("\n")[0].trim();
}

/** The first `n` lines of `text`, as they are, without the blank ones at
 *  either end. */
export function firstLinesOf(text: string, n: number): string {
  return text.trim().split("\n").slice(0, n).join("\n").trimEnd();
}

const two = (n: number) => String(n).padStart(2, "0");

/** When it happened, in this Mac's time with its offset ("2026-12-22 08:00
 *  (UTC-05:00)"): "5m ago" says nothing once pasted. "" for no date. */
export function reportTime(at: string | number | null | undefined): string {
  if (at === null || at === undefined || at === "") return "";
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return "";
  const offset = -d.getTimezoneOffset();
  const abs = Math.abs(offset);
  const zone = `UTC${offset < 0 ? "-" : "+"}${two(Math.floor(abs / 60))}:${two(abs % 60)}`;
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())} (${zone})`;
}

/** An error as the person reads it, whole: its message, without the
 *  `other: ` a backend error may start with. */
export function errorText(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).replace(/^other: /, "").trim();
}
