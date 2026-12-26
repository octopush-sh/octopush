import type {
  HistoryRefusal,
  HistoryWithheld,
  LibraryRejection,
  SyncAttempt,
  SyncKind,
  SyncSummary,
  SyncSummaryMachine,
} from "./types";

/** One run of a line's text. A `data` run (a time, an HTTP status) is set
 *  in mono inside a sans sentence. */
export interface LineSegment {
  text: string;
  data?: boolean;
}

/** The line under an enabled Settings › Account › Sync toggle (#518).
 *  Wording approved by the PM on the issue; keep it exact. */
export interface SyncStatusLine {
  text: string;
  /** `warning` (a failed attempt) renders amber (`text-octo-warning`);
   *  `mute` is the default. */
  tone: "mute" | "warning";
  /** A sentence with data in it, cut into runs whose texts join to `text`:
   *  the failed-attempt line is sans, with its time and HTTP status in mono
   *  (#1638). Absent on a line set whole in one voice: the sent line is mono
   *  data. */
  segments?: LineSegment[];
}

const pad = (n: number) => String(n).padStart(2, "0");

/** Local `HH:mm`, prefixed with the date (`Nov 7`, plus the year when it
 *  isn't this year) when the attempt wasn't today. */
export function formatAttemptTime(at: Date, now: Date): string {
  const time = `${pad(at.getHours())}:${pad(at.getMinutes())}`;
  const sameDay =
    at.getFullYear() === now.getFullYear() &&
    at.getMonth() === now.getMonth() &&
    at.getDate() === now.getDate();
  if (sameDay) return time;
  const date = at.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    ...(at.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  });
  return `${date} ${time}`;
}

/** What to show for one kind's last attempt. `null` (show nothing) when the
 *  toggle is off, nothing was recorded, or the record is unreadable. */
export function syncStatusLine(
  kind: SyncKind,
  enabled: boolean,
  attempt: SyncAttempt | null | undefined,
  now: Date = new Date(),
): SyncStatusLine | null {
  if (!enabled || !attempt) return null;
  const at = new Date(attempt.at);
  if (Number.isNaN(at.getTime())) return null;
  const when = formatAttemptTime(at, now);
  if (attempt.outcome === "failed") {
    const segments: LineSegment[] = [
      { text: "Last attempt failed " },
      { text: when, data: true },
      ...(attempt.httpStatus
        ? [{ text: " · " }, { text: `HTTP ${attempt.httpStatus}`, data: true }]
        : []),
      { text: " · Octopush retries with the next run" },
    ];
    return { text: segments.map((s) => s.text).join(""), tone: "warning", segments };
  }
  if (attempt.outcome === "sent") {
    const noun = kind === "history" ? "run" : "item";
    const count = attempt.count;
    return { text: `Last sent ${when} · ${count} ${noun}${count === 1 ? "" : "s"}`, tone: "mute" };
  }
  return null;
}

/** Why the sync service refused a library item, in a few words (#799).
 *  `oversize` is the service's 64,000-byte limit, which this Mac also
 *  enforces before sending. `missing_data` and `id_mismatch` (octopush-api#48)
 *  are an item this app never sends: a live item without content, or one whose
 *  `item_id` isn't its pipeline's id or role's key (#1622). */
export function rejectionReason(reason: string): string {
  switch (reason) {
    case "oversize":
      return "over the 64,000-byte limit";
    case "bad_stamp":
      return "unreadable edit time";
    case "future_stamp":
      return "edit time over a day ahead of the sync service";
    case "missing_data":
      return "it had no content to save";
    case "id_mismatch":
      return "its saved name didn't match its contents";
    default:
      return "refused by the sync service";
  }
}

/** How many unsent items the line names before "+N more". */
export const UNSENT_NAMED = 2;

/** The amber line under the library toggle naming the items that are not
 *  synced and why. `null` when the toggle is off or nothing is unsent. */
export function syncUnsentLine(
  enabled: boolean,
  rejected: LibraryRejection[] | null | undefined,
): SyncStatusLine | null {
  if (!enabled || !rejected || rejected.length === 0) return null;
  const named = rejected.slice(0, UNSENT_NAMED).map((r) => {
    const noun = r.kind === "role" ? "role" : "pipeline";
    const name = r.name?.trim() || r.id;
    return `${noun} "${name}" (${rejectionReason(r.reason)})`;
  });
  const more = rejected.length - named.length;
  const tail = more > 0 ? ` · +${more} more` : "";
  return { text: `Not synced · ${named.join(" · ")}${tail}`, tone: "warning" };
}

/** What a rule of the Secret guard matched, in a sentence. */
function credentialNamed(rule: string | null | undefined): string {
  switch (rule) {
    case "private-key":
      return "a private key";
    case "anthropic-key":
      return "an Anthropic API key";
    case "openai-key":
      return "an OpenAI API key";
    case "github-token":
      return "a GitHub token";
    case "aws-access-key":
      return "an AWS access key";
    default:
      return "a credential";
  }
}

/** Why the sync service refused a run or a run's detail, in a few words
 *  (#1603), for `count` entries. This Mac trims both under the service's size
 *  limits, so `too_large` is rare. `unknown_run` is no refusal for good: the
 *  account doesn't hold the detail's run yet, and the detail goes once it
 *  does (#1624). `secret_in_detail` names what was found and where: this Mac
 *  withholds what its own rules know before it uploads (#1818), so it is a
 *  credential only the service recognised. */
export function refusalReason(reason: string, count = 1, found: Pick<HistoryRefusal, "rule" | "stage"> = {}): string {
  switch (reason) {
    case "secret_in_detail": {
      const where = typeof found.stage === "number" ? ` in stage ${found.stage + 1}` : "";
      return `still held ${credentialNamed(found.rule)}${where}`;
    }
    case "too_large":
      return "over the size limit";
    case "invalid_value":
      return "invalid cost or token count";
    case "run_cap":
      return "the account is at its run limit";
    case "unknown_run":
      return count === 1 ? "waiting for its run" : "waiting for their runs";
    default:
      return "refused by the sync service";
  }
}

const runs = (n: number) => `${n} run${n === 1 ? "" : "s"}`;

/** What one refused entry is, for the line and its tooltip. */
const refusedWhat = (detail: boolean, count: number) =>
  detail ? `${runs(count)}${count === 1 ? "'s" : "'"} journals, artifacts and diffs` : runs(count);

/** A new run the service refused because the account holds its run cap
 *  (octopush-api#49). */
const atRunCap = (r: HistoryRefusal) => r.kind !== "detail" && r.reason === "run_cap";

/** The entries worth a word: a detail whose run is itself listed as refused
 *  is left out, since the run's entry (or the run cap line) already says the
 *  run isn't synced, and the service refuses its detail for that (#1624). */
function worthSaying(refused: HistoryRefusal[]): HistoryRefusal[] {
  const runs = new Set(refused.filter((r) => r.kind !== "detail").map((r) => r.id));
  return refused.filter((r) => r.kind !== "detail" || !runs.has(r.id));
}

/** The amber line under the run-history toggle when the account is at its run
 *  cap: how many of this Mac's runs the service refused for it. The service
 *  keeps the runs it received first, so the line doesn't say which runs.
 *  `null` when the toggle is off or no run was refused for the cap. */
export function syncRunCapLine(
  enabled: boolean,
  refused: HistoryRefusal[] | null | undefined,
  cap: number | null | undefined,
): SyncStatusLine | null {
  if (!enabled || !refused) return null;
  const n = refused.filter(atRunCap).length;
  if (n === 0) return null;
  const limit = typeof cap === "number" ? `${cap.toLocaleString("en-US")}-run limit` : "run limit";
  const which = n === 1 ? "1 run from this Mac isn't synced" : `${n} runs from this Mac aren't synced`;
  return { text: `Your account is at its ${limit}; ${which}.`, tone: "warning" };
}

/** The amber line under the run-history toggle saying how many runs, or runs'
 *  journals, artifacts and diffs, are not synced and why (#1603), grouped by
 *  what and why. `refused` holds runs and details alike. Runs refused at the
 *  run cap have their own line (`syncRunCapLine`), and a detail whose run is
 *  listed is left out. `null` when the toggle is off or nothing else was
 *  refused. */
export function syncRefusedLine(
  enabled: boolean,
  refused: HistoryRefusal[] | null | undefined,
): SyncStatusLine | null {
  const rest = refused && worthSaying(refused).filter((r) => !atRunCap(r));
  if (!enabled || !rest || rest.length === 0) return null;
  // Grouped by the one-entry wording, so every reason this build doesn't know
  // shares one group; the group's own count words it.
  const groups: { detail: boolean; why: string; first: HistoryRefusal; count: number }[] = [];
  for (const r of rest) {
    const detail = r.kind === "detail";
    const why = refusalReason(r.reason, 1, r);
    const group = groups.find((g) => g.detail === detail && g.why === why);
    if (group) group.count += 1;
    else groups.push({ detail, why, first: r, count: 1 });
  }
  const parts = groups.map(
    (g) => `${refusedWhat(g.detail, g.count)} (${refusalReason(g.first.reason, g.count, g.first)})`,
  );
  return { text: `Not synced · ${parts.join(" · ")}`, tone: "warning" };
}

/** The tooltip of that line: every entry it counts, by run id. */
export function syncRefusedTitle(refused: HistoryRefusal[]): string {
  return worthSaying(refused)
    .filter((r) => !atRunCap(r))
    .map((r) =>
      r.kind === "detail"
        ? `Run ${r.id}, its journals, artifacts and diffs: ${refusalReason(r.reason, 1, r)}`
        : `Run ${r.id}: ${refusalReason(r.reason)}`,
    )
    .join("\n");
}

/** The line under the run-history toggle saying how many credentials this
 *  Mac withheld from the runs it uploaded (#1818): "3 secrets withheld from
 *  2 runs", whether they were in a brief, a journal or a diff. A sentence, so
 *  sans, with its numbers as data. `null` when the toggle is off or nothing
 *  was withheld. */
export function syncWithheldLine(
  enabled: boolean,
  withheld: HistoryWithheld[] | null | undefined,
): SyncStatusLine | null {
  const total = (withheld ?? []).reduce((n, w) => n + w.count, 0);
  if (!enabled || !withheld || total === 0) return null;
  const n = withheld.length;
  const segments: LineSegment[] = [
    { text: String(total), data: true },
    { text: ` secret${total === 1 ? "" : "s"} withheld from ` },
    { text: String(n), data: true },
    { text: ` run${n === 1 ? "" : "s"}` },
  ];
  return { text: segments.map((s) => s.text).join(""), tone: "mute", segments };
}

/** The tooltip of that line: each run by its id, since when it counts (the
 *  core keeps it in memory only), and what it means. */
export function syncWithheldTitle(withheld: HistoryWithheld[]): string {
  return [
    ...withheld.map((w) => `Run ${w.id}: ${w.count} secret${w.count === 1 ? "" : "s"}`),
    "Counted since Octopush started. Each is written as [redacted] in what was uploaded. This Mac keeps the original.",
  ].join("\n");
}

/** The amber line under the run-history toggle while anything waits because a
 *  credential saved in Octopush couldn't be read: runs (`runsHeld`), or the
 *  details of the runs in `heldDetails`, which a later launch may still have
 *  to send. `null` when the toggle is off or nothing waits. */
export function syncHeldLine(
  enabled: boolean,
  runsHeld: boolean | null | undefined,
  heldDetails: string[] | null | undefined,
): SyncStatusLine | null {
  if (!enabled || !(runsHeld || heldDetails?.length)) return null;
  return {
    text: "A credential you saved couldn't be read, so runs from this Mac wait for the next launch.",
    tone: "warning",
  };
}

/** The tooltip of that line: why, what to do and what waits. */
export const SYNC_HELD_TITLE = [
  "Octopush looks for the credentials you saved so an upload never carries one. One in the Keychain couldn't be read, or the list of your MCP servers in ~/.claude/mcp.json couldn't.",
  "Open Octopush again and let it read the Keychain, or save that credential again in Settings › Integrations. If it is ~/.claude/mcp.json, correct the file.",
  "Until it can be read, runs aren't uploaded: not their briefs and figures, nor their journals, artifacts and diffs. They stay on this Mac, and the next launch sends what waits.",
].join("\n");

/** The newest run's date on the summary line: local `Dec 12`, plus the year
 *  when it isn't this year. A day is enough: it says how recent the history
 *  is, not when anything was sent. */
export function formatRunDate(at: Date, now: Date): string {
  return at.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    ...(at.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  });
}

/** A count as the summary reads it: a whole number of at least 0, or null. */
const held = (n: unknown): number | null =>
  typeof n === "number" && Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;

/** Joins neighbouring sentence runs, so only data stands apart. */
function joinText(segments: LineSegment[]): LineSegment[] {
  const out: LineSegment[] = [];
  for (const s of segments) {
    const last = out[out.length - 1];
    if (last && !last.data && !s.data) last.text += s.text;
    else out.push({ ...s });
  }
  return out;
}

/** The line under Settings › Account › Sync saying what Octopush's servers
 *  hold for the account (#1633): "On Octopush's servers: 312 runs (290 with
 *  details), 14 pipelines & roles · newest run Dec 12". A sentence, so sans,
 *  with its numbers and date as data. The date is the newest run's own, never
 *  "last synced": the service reports when that run was made, not when
 *  anything was pushed, so it is left out when no run is held. `null` (show
 *  nothing) without a summary, or with one whose counts can't be read. */
export function syncSummaryLine(
  summary: SyncSummary | null | undefined,
  now: Date = new Date(),
): SyncStatusLine | null {
  if (!summary) return null;
  const runs = held(summary.runs?.count);
  const details = held(summary.runs?.details);
  const items = held(summary.library?.count);
  if (runs === null || details === null || items === null) return null;
  const num = (n: number): LineSegment => ({ text: n.toLocaleString("en-US"), data: true });
  const segments: LineSegment[] = [{ text: "On Octopush's servers: " }];
  if (runs === 0 && items === 0) {
    segments.push({ text: "nothing stored yet" });
  } else {
    if (runs === 0) {
      segments.push({ text: "no runs" });
    } else {
      segments.push(num(runs), { text: runs === 1 ? " run" : " runs" });
      if (details >= runs) {
        segments.push({ text: runs === 1 ? " (with details)" : " (all with details)" });
      } else if (details === 0) {
        segments.push({ text: runs === 1 ? " (without details)" : " (none with details)" });
      } else {
        segments.push({ text: " (" }, num(details), { text: " with details)" });
      }
    }
    segments.push({ text: ", " });
    if (items === 0) segments.push({ text: "no pipelines or roles" });
    else segments.push(num(items), { text: items === 1 ? " pipeline or role" : " pipelines & roles" });
    const newest = runs > 0 && summary.runs.lastUpdatedAt ? new Date(summary.runs.lastUpdatedAt) : null;
    if (newest && !Number.isNaN(newest.getTime())) {
      segments.push({ text: " · newest run " }, { text: formatRunDate(newest, now), data: true });
    }
  }
  const joined = joinText(segments);
  return { text: joined.map((s) => s.text).join(""), tone: "mute", segments: joined };
}

/** One row of the list of Macs: what it is called, whether it is this one,
 *  and what the service holds of it ("41 runs · newest run Dec 21"). */
export interface SyncMacRow {
  key: string;
  name: string;
  thisMac: boolean;
  segments: LineSegment[];
}

/** The Macs the account's runs came from (#1940), so one that still sends its
 *  runs isn't forgotten: a row each, in the service's order (the newest run
 *  first), and how many more there are. `others`: whether any of them isn't
 *  this Mac. `null` (show nothing) when there is none to list. */
export function syncMacs(
  summary: SyncSummary | null | undefined,
  now: Date = new Date(),
): { rows: SyncMacRow[]; more: number; others: boolean } | null {
  const macs = summary?.runs?.machines;
  if (!Array.isArray(macs)) return null;
  const rows = macs.flatMap((mac, at): SyncMacRow[] => {
    const runs = held(mac?.count);
    if (runs === null || runs === 0) return [];
    const segments: LineSegment[] = [
      { text: runs.toLocaleString("en-US"), data: true },
      { text: runs === 1 ? " run" : " runs" },
    ];
    const newest = mac.newestCreatedAt ? new Date(mac.newestCreatedAt) : null;
    if (newest && !Number.isNaN(newest.getTime())) {
      segments.push({ text: " · newest run " }, { text: formatRunDate(newest, now), data: true });
    }
    return [{ key: mac.machineId || `none-${at}`, name: macName(mac), thisMac: mac.thisMac === true, segments: joinText(segments) }];
  });
  if (rows.length === 0) return null;
  const more = held(summary?.runs?.machinesMore) ?? 0;
  return { rows, more, others: more > 0 || rows.some((r) => !r.thisMac) };
}

/** What a row is called: the name the Mac's runs carry, never one made up. The
 *  runs with no Mac's id may come from several, so a name one of them carries
 *  isn't theirs. */
function macName(mac: SyncSummaryMachine): string {
  if (!mac.machineId) return "Runs that don't say which Mac";
  return mac.machineName?.trim() || "A Mac with no name";
}
