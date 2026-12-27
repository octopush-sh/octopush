import { describe, it, expect } from "vitest";
import {
  formatAttemptTime,
  refusalReason,
  rejectionReason,
  syncRefusedLine,
  syncRefusedTitle,
  syncHeldLine,
  syncWithheldLine,
  syncWithheldTitle,
  syncRunCapLine,
  syncStatusLine,
  syncMacs,
  syncSummaryLine,
  syncUnsentLine,
} from "./syncStatusLine";
import type { SyncAttempt, SyncSummary } from "./types";

// Local times, so the assertions hold in any time zone.
const NOW = new Date(2026, 10, 9, 18, 30);
const at = (y: number, mo: number, d: number, h: number, mi: number) =>
  new Date(y, mo, d, h, mi).toISOString();
const sent = (count: number, when = at(2026, 10, 9, 14, 2)): SyncAttempt => ({
  at: when,
  outcome: "sent",
  count,
});

describe("syncStatusLine (#518, PM-approved strings)", () => {
  it("sent: time and plural runs / items", () => {
    expect(syncStatusLine("history", true, sent(3), NOW)).toEqual({
      text: "Last sent 14:02 · 3 runs",
      tone: "mute",
    });
    expect(syncStatusLine("library", true, sent(3), NOW)?.text).toBe("Last sent 14:02 · 3 items");
  });

  it("sent: singular for one", () => {
    expect(syncStatusLine("history", true, sent(1), NOW)?.text).toBe("Last sent 14:02 · 1 run");
    expect(syncStatusLine("library", true, sent(1), NOW)?.text).toBe("Last sent 14:02 · 1 item");
  });

  it("failed: amber, with the HTTP status", () => {
    const failed: SyncAttempt = { ...sent(3), outcome: "failed", httpStatus: 503 };
    expect(syncStatusLine("history", true, failed, NOW)).toEqual({
      text: "Last attempt failed 14:02 · HTTP 503 · Octopush retries with the next run",
      tone: "warning",
      segments: [
        { text: "Last attempt failed " },
        { text: "14:02", data: true },
        { text: " · " },
        { text: "HTTP 503", data: true },
        { text: " · Octopush retries with the next run" },
      ],
    });
  });

  it("failed without a status (network error) drops only that segment", () => {
    const failed: SyncAttempt = { ...sent(3), outcome: "failed", httpStatus: null };
    const line = syncStatusLine("library", true, failed, NOW);
    expect(line?.text).toBe("Last attempt failed 14:02 · Octopush retries with the next run");
    expect(line?.segments?.filter((s) => s.data).map((s) => s.text)).toEqual(["14:02"]);
  });

  it("the failed line is a sentence with its data marked; the sent line is data whole (#1638)", () => {
    const failed: SyncAttempt = { ...sent(3, at(2026, 10, 8, 9, 5)), outcome: "failed", httpStatus: 502 };
    const line = syncStatusLine("history", true, failed, NOW)!;
    expect(line.segments!.map((s) => s.text).join("")).toBe(line.text);
    expect(line.segments!.filter((s) => s.data).map((s) => s.text)).toEqual(["Nov 8 09:05", "HTTP 502"]);
    expect(syncStatusLine("history", true, sent(3), NOW)!.segments).toBeUndefined();
  });

  it("adds the date when the attempt wasn't today", () => {
    const yesterday = sent(3, at(2026, 10, 8, 9, 5));
    expect(syncStatusLine("history", true, yesterday, NOW)?.text).toBe(
      "Last sent Nov 8 09:05 · 3 runs",
    );
    const lastYear = sent(2, at(2025, 11, 31, 23, 59));
    expect(syncStatusLine("library", true, lastYear, NOW)?.text).toBe(
      "Last sent Dec 31, 2025 23:59 · 2 items",
    );
    const failed: SyncAttempt = { ...yesterday, outcome: "failed", httpStatus: 502 };
    expect(syncStatusLine("history", true, failed, NOW)?.text).toBe(
      "Last attempt failed Nov 8 09:05 · HTTP 502 · Octopush retries with the next run",
    );
  });

  it("uses a middle dot, never an em dash", () => {
    for (const a of [sent(3), { ...sent(3), outcome: "failed" as const, httpStatus: 503 }]) {
      const text = syncStatusLine("history", true, a, NOW)!.text;
      expect(text).toContain(" · ");
      expect(text).not.toContain("—");
    }
  });

  it("shows nothing when the toggle is off, nothing is recorded, or the time is unreadable", () => {
    expect(syncStatusLine("history", false, sent(3), NOW)).toBeNull();
    expect(syncStatusLine("library", false, { ...sent(1), outcome: "failed", httpStatus: 503 }, NOW)).toBeNull();
    expect(syncStatusLine("history", true, null, NOW)).toBeNull();
    expect(syncStatusLine("history", true, undefined, NOW)).toBeNull();
    expect(syncStatusLine("history", true, { ...sent(3), at: "garbage" }, NOW)).toBeNull();
  });

  it("formatAttemptTime pads hours and minutes", () => {
    expect(formatAttemptTime(new Date(2026, 10, 9, 7, 4), NOW)).toBe("07:04");
  });
});

describe("syncUnsentLine (#799)", () => {
  const r = (kind: string, id: string, reason: string, name?: string | null) => ({ kind, id, reason, name });

  it("names up to two items with the reason, then counts the rest", () => {
    expect(syncUnsentLine(true, [r("pipeline", "p1", "oversize", "Big crew")])).toEqual({
      text: 'Not synced · pipeline "Big crew" (over the 64,000-byte limit)',
      tone: "warning",
    });
    const line = syncUnsentLine(true, [
      r("role", "my-role", "bad_stamp", "Mine"),
      r("pipeline", "p1", "future_stamp", "Big crew"),
      r("pipeline", "p2", "oversize", "A"),
      r("pipeline", "p3", "oversize", "B"),
    ]);
    expect(line?.text).toBe(
      'Not synced · role "Mine" (unreadable edit time) · pipeline "Big crew" (edit time over a day ahead of the sync service) · +2 more',
    );
  });

  it("falls back to the id, and to a plain reason for codes it doesn't know", () => {
    expect(syncUnsentLine(true, [r("role", "my-role", "something_new", null)])?.text).toBe(
      'Not synced · role "my-role" (refused by the sync service)',
    );
  });

  it("shows nothing when off or empty", () => {
    expect(syncUnsentLine(false, [r("pipeline", "p1", "oversize", "X")])).toBeNull();
    expect(syncUnsentLine(true, [])).toBeNull();
    expect(syncUnsentLine(true, undefined)).toBeNull();
  });

  it("reasons", () => {
    expect(rejectionReason("oversize")).toBe("over the 64,000-byte limit");
    expect(rejectionReason("bad_stamp")).toBe("unreadable edit time");
    expect(rejectionReason("future_stamp")).toBe("edit time over a day ahead of the sync service");
    expect(rejectionReason("missing_data")).toBe("it had no content to save");
    expect(rejectionReason("id_mismatch")).toBe("its saved name didn't match its contents");
    expect(rejectionReason("something_new")).toBe("refused by the sync service");
  });

  it("names the two inconsistent-item reasons (#1622)", () => {
    expect(
      syncUnsentLine(true, [
        r("pipeline", "p1", "missing_data", "Big crew"),
        r("role", "my-role", "id_mismatch", "Mine"),
      ])?.text,
    ).toBe(
      'Not synced · pipeline "Big crew" (it had no content to save) · role "Mine" (its saved name didn\'t match its contents)',
    );
  });
});

describe("syncRefusedLine (#1603)", () => {
  const r = (kind: string, id: string, reason: string) => ({ kind, id, reason });

  it("counts refused runs and runs' journals, grouped by what and why", () => {
    expect(syncRefusedLine(true, [r("detail", "run-1", "too_large")])).toEqual({
      text: "Not synced · 1 run's journals, artifacts and diffs (over the size limit)",
      tone: "warning",
    });
    const refused = [
      r("run", "run-1", "invalid_value"),
      r("detail", "run-2", "too_large"),
      r("run", "run-3", "invalid_value"),
      r("detail", "run-4", "too_large"),
      r("run", "run-5", "too_large"),
    ];
    expect(syncRefusedLine(true, refused)?.text).toBe(
      "Not synced · 2 runs (invalid cost or token count) · 2 runs' journals, artifacts and diffs (over the size limit) · 1 run (over the size limit)",
    );
    expect(syncRefusedTitle(refused.slice(0, 2))).toBe(
      "Run run-1: invalid cost or token count\nRun run-2, its journals, artifacts and diffs: over the size limit",
    );
  });

  it("reads a reason it doesn't know plainly, and groups by what it shows", () => {
    expect(syncRefusedLine(true, [r("run", "a", "new_code"), r("run", "b", "other_code")])?.text).toBe(
      "Not synced · 2 runs (refused by the sync service)",
    );
    expect(refusalReason("too_large")).toBe("over the size limit");
    expect(refusalReason("invalid_value")).toBe("invalid cost or token count");
  });

  it("a detail waiting for its run says so, singular or plural (#1624)", () => {
    expect(refusalReason("unknown_run")).toBe("waiting for its run");
    expect(refusalReason("unknown_run", 2)).toBe("waiting for their runs");
    const waiting = [r("detail", "run-1", "unknown_run"), r("detail", "run-2", "unknown_run")];
    expect(syncRefusedLine(true, waiting.slice(0, 1))?.text).toBe(
      "Not synced · 1 run's journals, artifacts and diffs (waiting for its run)",
    );
    expect(syncRefusedLine(true, [...waiting, r("detail", "run-3", "too_large")])?.text).toBe(
      "Not synced · 2 runs' journals, artifacts and diffs (waiting for their runs) · 1 run's journals, artifacts and diffs (over the size limit)",
    );
    expect(syncRefusedTitle(waiting)).toBe(
      "Run run-1, its journals, artifacts and diffs: waiting for its run\nRun run-2, its journals, artifacts and diffs: waiting for its run",
    );
  });

  it("leaves out a detail whose run is listed, whatever the run's reason (#1624)", () => {
    const refused = [
      r("run", "run-1", "run_cap"),
      r("run", "run-2", "invalid_value"),
      r("detail", "run-1", "unknown_run"),
      r("detail", "run-2", "invalid_value"),
      r("detail", "run-3", "unknown_run"),
    ];
    expect(syncRefusedLine(true, refused)?.text).toBe(
      "Not synced · 1 run (invalid cost or token count) · 1 run's journals, artifacts and diffs (waiting for its run)",
    );
    expect(syncRefusedTitle(refused)).toBe(
      "Run run-2: invalid cost or token count\nRun run-3, its journals, artifacts and diffs: waiting for its run",
    );
    // Only details of runs at the cap: the cap line says it all.
    expect(syncRefusedLine(true, refused.filter((x) => x.id === "run-1"))).toBeNull();
  });

  it("a detail that still held a credential names it and its stage, counted from 1 (#1818)", () => {
    const held = (id: string, rule?: string, stage?: number) => ({ ...r("detail", id, "secret_in_detail"), rule, stage });
    expect(syncRefusedLine(true, [held("run-1", "github-token", 1)])?.text).toBe(
      "Not synced · 1 run's journals, artifacts and diffs (still held a GitHub token in stage 2)",
    );
    // Grouped only with the same credential in the same stage.
    const refused = [held("run-1", "private-key", 0), held("run-2", "private-key", 0), held("run-3", "aws-access-key", 0)];
    expect(syncRefusedLine(true, refused)?.text).toBe(
      "Not synced · 2 runs' journals, artifacts and diffs (still held a private key in stage 1) · 1 run's journals, artifacts and diffs (still held an AWS access key in stage 1)",
    );
    expect(syncRefusedTitle([held("run-1", "openai-key", 2), held("run-2", "anthropic-key")])).toBe(
      "Run run-1, its journals, artifacts and diffs: still held an OpenAI API key in stage 3\nRun run-2, its journals, artifacts and diffs: still held an Anthropic API key",
    );
    // A rule this build doesn't know, or none.
    expect(refusalReason("secret_in_detail", 1, { rule: "new-rule", stage: null })).toBe("still held a credential");
    expect(refusalReason("secret_in_detail")).toBe("still held a credential");
  });

  it("shows nothing when off or empty", () => {
    expect(syncRefusedLine(false, [r("run", "a", "too_large")])).toBeNull();
    expect(syncRefusedLine(true, [])).toBeNull();
    expect(syncRefusedLine(true, undefined)).toBeNull();
  });
});

describe("syncWithheldLine (#1818)", () => {
  it("says how many secrets were withheld, and from how many runs, with its numbers as data", () => {
    expect(syncWithheldLine(true, [{ id: "run-1", count: 1 }])).toEqual({
      text: "1 secret withheld from 1 run",
      tone: "mute",
      segments: [
        { text: "1", data: true },
        { text: " secret withheld from " },
        { text: "1", data: true },
        { text: " run" },
      ],
    });
    const two = [{ id: "run-1", count: 2 }, { id: "run-2", count: 1 }];
    expect(syncWithheldLine(true, two)?.text).toBe("3 secrets withheld from 2 runs");
    expect(syncWithheldTitle(two)).toBe(
      "Run run-1: 2 secrets\nRun run-2: 1 secret\nCounted since Octopush started. Each is written as [redacted] in what was uploaded. This Mac keeps the original.",
    );
  });

  it("shows nothing when off or when nothing was withheld", () => {
    expect(syncWithheldLine(false, [{ id: "run-1", count: 1 }])).toBeNull();
    expect(syncWithheldLine(true, [])).toBeNull();
    expect(syncWithheldLine(true, undefined)).toBeNull();
  });
});

describe("syncHeldLine", () => {
  const line = {
    text: "A credential you saved couldn't be read, so runs from this Mac wait for the next launch.",
    tone: "warning",
  };

  it("says that runs wait, or the details of some", () => {
    expect(syncHeldLine(true, true, [])).toEqual(line);
    expect(syncHeldLine(true, false, ["r1"])).toEqual(line);
  });

  it("shows nothing when off or when nothing waits", () => {
    expect(syncHeldLine(false, true, ["r1"])).toBeNull();
    expect(syncHeldLine(true, false, [])).toBeNull();
    expect(syncHeldLine(true, undefined, undefined)).toBeNull();
  });
});

describe("syncRunCapLine (octopush-api#49)", () => {
  const r = (kind: string, id: string, reason: string) => ({ kind, id, reason });

  it("says the account is at its run cap and how many of this Mac's runs aren't synced", () => {
    const refused = [r("run", "a", "run_cap"), r("run", "b", "too_large"), r("run", "c", "run_cap")];
    expect(syncRunCapLine(true, refused, 10000)).toEqual({
      text: "Your account is at its 10,000-run limit; 2 runs from this Mac aren't synced.",
      tone: "warning",
    });
    expect(syncRunCapLine(true, [r("run", "a", "run_cap")], 10000)?.text).toBe(
      "Your account is at its 10,000-run limit; 1 run from this Mac isn't synced.",
    );
    // The other refusals keep their own line, without the runs at the cap.
    expect(syncRefusedLine(true, refused)?.text).toBe("Not synced · 1 run (over the size limit)");
    expect(syncRefusedTitle(refused)).toBe("Run b: over the size limit");
    expect(syncRefusedLine(true, [r("run", "a", "run_cap")])).toBeNull();
  });

  it("an answer without a cap still says so, without the number", () => {
    expect(syncRunCapLine(true, [r("run", "a", "run_cap")], null)?.text).toBe(
      "Your account is at its run limit; 1 run from this Mac isn't synced.",
    );
  });

  it("shows nothing when off, or with no run refused at the cap", () => {
    expect(syncRunCapLine(false, [r("run", "a", "run_cap")], 10000)).toBeNull();
    expect(syncRunCapLine(true, [r("run", "a", "too_large")], 10000)).toBeNull();
    expect(syncRunCapLine(true, undefined, 10000)).toBeNull();
  });
});

describe("syncSummaryLine (#1633)", () => {
  const summary = (
    runs: number,
    details: number,
    items: number,
    newest: string | null = at(2026, 11, 12, 9, 15),
  ): SyncSummary => ({
    runs: { count: runs, details, lastUpdatedAt: newest },
    library: { count: items, lastUpdatedAt: null },
  });
  const DEC = new Date(2026, 11, 12, 18, 30);
  const data = (s: SyncSummary, now = DEC) =>
    syncSummaryLine(s, now)
      ?.segments?.filter((x) => x.data)
      .map((x) => x.text);

  it("counts runs, details and the library, with the newest run's date", () => {
    expect(syncSummaryLine(summary(312, 290, 14), DEC)).toEqual({
      text: "On Octopush's servers: 312 runs (290 with details), 14 pipelines & roles · newest run Dec 12",
      tone: "mute",
      segments: [
        { text: "On Octopush's servers: " },
        { text: "312", data: true },
        { text: " runs (" },
        { text: "290", data: true },
        { text: " with details), " },
        { text: "14", data: true },
        { text: " pipelines & roles · newest run " },
        { text: "Dec 12", data: true },
      ],
    });
  });

  it("is a sentence with only its numbers and date as data", () => {
    const line = syncSummaryLine(summary(1234, 1000, 2), DEC);
    expect(line?.text).toBe(
      "On Octopush's servers: 1,234 runs (1,000 with details), 2 pipelines & roles · newest run Dec 12",
    );
    expect(line?.segments?.map((s) => s.text).join("")).toBe(line?.text);
    expect(data(summary(1234, 1000, 2))).toEqual(["1,234", "1,000", "2", "Dec 12"]);
  });

  it("pluralises one run and one pipeline or role", () => {
    expect(syncSummaryLine(summary(1, 1, 1), DEC)?.text).toBe(
      "On Octopush's servers: 1 run (with details), 1 pipeline or role · newest run Dec 12",
    );
    expect(syncSummaryLine(summary(1, 0, 2), DEC)?.text).toBe(
      "On Octopush's servers: 1 run (without details), 2 pipelines & roles · newest run Dec 12",
    );
  });

  it("says when every run, or none, has its details", () => {
    expect(syncSummaryLine(summary(3, 3, 2), DEC)?.text).toBe(
      "On Octopush's servers: 3 runs (all with details), 2 pipelines & roles · newest run Dec 12",
    );
    expect(syncSummaryLine(summary(3, 0, 2), DEC)?.text).toBe(
      "On Octopush's servers: 3 runs (none with details), 2 pipelines & roles · newest run Dec 12",
    );
    expect(data(summary(3, 3, 2))).toEqual(["3", "2", "Dec 12"]);
  });

  it("reads zero naturally", () => {
    expect(syncSummaryLine(summary(0, 0, 0, null), DEC)?.text).toBe("On Octopush's servers: nothing stored yet");
    expect(syncSummaryLine(summary(0, 0, 14, null), DEC)?.text).toBe(
      "On Octopush's servers: no runs, 14 pipelines & roles",
    );
    expect(syncSummaryLine(summary(5, 5, 0), DEC)?.text).toBe(
      "On Octopush's servers: 5 runs (all with details), no pipelines or roles · newest run Dec 12",
    );
  });

  it("labels the time as the newest run, never as a sync, and only with a run held", () => {
    const text = syncSummaryLine(summary(2, 1, 0), DEC)?.text ?? "";
    expect(text).toContain("newest run Dec 12");
    expect(text).not.toMatch(/synced|sync /i);
    // No time, an unreadable one, or a time with no run: no date at all.
    expect(syncSummaryLine(summary(2, 1, 0, null), DEC)?.text).toBe(
      "On Octopush's servers: 2 runs (1 with details), no pipelines or roles",
    );
    expect(syncSummaryLine(summary(2, 1, 0, "soon"), DEC)?.text).not.toContain("newest");
    expect(syncSummaryLine(summary(0, 0, 3), DEC)?.text).toBe("On Octopush's servers: no runs, 3 pipelines & roles");
  });

  it("adds the year to a run from another year", () => {
    expect(data(summary(2, 2, 0, at(2025, 10, 3, 8, 0)))).toEqual(["2", "Nov 3, 2025"]);
  });

  it("shows nothing without a summary, or with counts it can't read", () => {
    expect(syncSummaryLine(null, DEC)).toBeNull();
    expect(syncSummaryLine(undefined, DEC)).toBeNull();
    const bad = { runs: { count: "many", details: 0, lastUpdatedAt: null }, library: { count: 1, lastUpdatedAt: null } };
    expect(syncSummaryLine(bad as unknown as SyncSummary, DEC)).toBeNull();
    expect(syncSummaryLine({ runs: { count: 1, details: 0 } } as unknown as SyncSummary, DEC)).toBeNull();
    expect(syncSummaryLine(summary(-1, 0, 0), DEC)).toBeNull();
  });
});

describe("syncMacs (#1940)", () => {
  const DEC = new Date(2026, 11, 26, 12);
  const at = (month: number, day: number, year = 2026) => new Date(year, month - 1, day, 9).toISOString();
  const mac = (machineId: string | null, machineName: string | null, count: number, newestCreatedAt: string | null, thisMac = false) => ({
    machineId, machineName, count, details: 0, newestCreatedAt, thisMac,
  });
  const summary = (machines: unknown, machinesMore?: unknown) =>
    ({ runs: { count: 1, details: 0, lastUpdatedAt: null, machines, machinesMore }, library: { count: 0, lastUpdatedAt: null } }) as SyncSummary;
  const text = (s: SyncSummary) =>
    syncMacs(s, DEC)?.rows.map((r) => [r.name, r.thisMac, r.segments.map((x) => x.text).join("")]);

  it("is a row for each Mac, in the service's order, with this one marked", () => {
    const s = summary([
      mac("a", "Sample Laptop", 1234, at(12, 21), true),
      mac("b", "Old work Mac", 1, at(3, 2, 2025)),
    ]);
    expect(text(s)).toEqual([
      ["Sample Laptop", true, "1,234 runs · newest run Dec 21"],
      ["Old work Mac", false, "1 run · newest run Mar 2, 2025"],
    ]);
    expect(syncMacs(s, DEC)?.rows[0].segments.filter((x) => x.data).map((x) => x.text)).toEqual(["1,234", "Dec 21"]);
    expect(syncMacs(s, DEC)).toMatchObject({ more: 0, others: true });
  });

  it("never makes a name up", () => {
    const s = summary([
      mac("a", null, 2, null), mac("b", "  ", 3, "soon"),
      // Runs with no id may come from several Macs, whatever one is called.
      mac(null, null, 4, null), mac("", "Sample Laptop", 5, null), mac("", null, 6, null),
    ]);
    expect(text(s)).toEqual([
      ["A Mac with no name", false, "2 runs"],
      ["A Mac with no name", false, "3 runs"],
      ["Runs that don't say which Mac", false, "4 runs"],
      ["Runs that don't say which Mac", false, "5 runs"],
      ["Runs that don't say which Mac", false, "6 runs"],
    ]);
    const keys = syncMacs(s, DEC)?.rows.map((r) => r.key) ?? [];
    expect(new Set(keys).size).toBe(5);
  });

  it("knows whether another Mac is among them, the ones not listed included", () => {
    expect(syncMacs(summary([mac("a", "Sample Laptop", 3, null, true)], 0), DEC)).toMatchObject({ more: 0, others: false });
    expect(syncMacs(summary([mac("a", "Sample Laptop", 3, null, true)], 4), DEC)).toMatchObject({ more: 4, others: true });
  });

  it("is nothing when no Mac is listed or the service doesn't say", () => {
    for (const machines of [undefined, null, "a", [], [null], [mac("a", "Sample Laptop", 0, null)]]) {
      expect(syncMacs(summary(machines), DEC)).toBeNull();
    }
    expect(syncMacs(null, DEC)).toBeNull();
  });
});
