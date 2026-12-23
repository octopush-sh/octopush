/** The secret guard (#730). The Rust core refuses a commit, push or pull
 *  request whose change holds a possible credential — or that it couldn't
 *  scan to the end — with a structured error
 *  `{ kind: "SecretsFound", message, findings, total, partial, fingerprint }`.
 *  A finding names the file, the line and the kind, and may carry a masked
 *  `preview` (`sk-ant-…9fQ2`, #820) — never the value. `findings` is capped;
 *  `total` counts all of them. The override
 *  echoes `fingerprint` back, so it covers exactly what the dialog showed:
 *  the core rescans and refuses again if anything changed. */
export interface SecretFinding {
  file: string;
  /** 1-based line in the new file; null for a whole-file finding. */
  line: number | null;
  /** Stable rule id (`anthropic-key`, `your-credential`, …). */
  rule: string;
  /** For people: "Anthropic API key", "your OpenAI API key". */
  kind: string;
  /** Matched a credential configured in Octopush itself. */
  yours: boolean;
  /** `sk-ant-…9fQ2`: the provider prefix (provider token rules only; other
   *  rules show `…4bYw`) and the last four characters, to tell two keys
   *  apart. Absent for a whole-file finding, a private key, a
   *  short value and a persisted Direct hold. Only the confirm dialog and
   *  the branch scan show it; summaries never do. */
  preview?: string | null;
}

/** The action the guard held: it names the confirm CTA and the copy.
 *  `command` is a Talk `$` command that commits, pushes or opens a PR (#819);
 *  `message` a Talk message whose `@` context blocks hold one (#1046), where
 *  a finding's `file` names the block. */
export type GuardedAction = "commit" | "push" | "pr" | "command" | "message";

/** One refusal: what to show, and the fingerprint an override must echo. */
export interface SecretRefusal {
  findings: SecretFinding[];
  /** Every finding, including those past the cap. */
  total: number;
  /** The 16 MB budget ran out: the rest of the change wasn't checked. For a
   *  Talk message: a block couldn't be scanned (see `unchecked`). */
  partial: boolean;
  fingerprint: string;
  /** A Talk message's `@` blocks whose scan couldn't run, by token
   *  (`@diff`), held like a finding (#1046). */
  unchecked?: string[];
  /** Part of it couldn't be read here, so the scan is partial for that
   *  reason, not the 16 MB budget: a blob a partial clone never fetched, a
   *  pull from another remote, a scan of a Talk command that failed (#1917). */
  unread?: boolean;
}

/** The refusal when a thrown value is the guard's, else `null`. */
export function secretRefusal(err: unknown): SecretRefusal | null {
  let obj: unknown = err;
  if (typeof err === "string") {
    try {
      obj = JSON.parse(err);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== "object") return null;
  const e = obj as Record<string, unknown>;
  if (e.kind !== "SecretsFound" || !Array.isArray(e.findings) || typeof e.fingerprint !== "string") return null;
  const findings = e.findings.filter(
    (f): f is SecretFinding =>
      !!f && typeof f === "object" && typeof (f as SecretFinding).file === "string" && typeof (f as SecretFinding).kind === "string",
  );
  const total = typeof e.total === "number" ? Math.max(e.total, findings.length) : findings.length;
  const refusal: SecretRefusal = { findings, total, partial: e.partial === true, fingerprint: e.fingerprint };
  if (e.unread === true) refusal.unread = true;
  return refusal;
}

/** The masked preview's tooltip, wherever a finding shows one. */
export const PREVIEW_TIP = "Only a provider's prefix and the last four characters, to tell keys apart";

/** Shown whenever a scan didn't reach the end of the change. */
export const PARTIAL_NOTE = "Scanned the first 16 MB; the rest wasn't checked.";

/** Shown instead when part of it couldn't be read here (`unread`). */
export const UNREAD_NOTE = "Part of it couldn't be read here, so it wasn't checked.";

/** `tests/fixtures.ts:12`, or the file alone for a whole-file finding. */
export function findingLocation(f: SecretFinding): string {
  return f.line == null ? f.file : `${f.file}:${f.line}`;
}

/** "an Anthropic API key", "a GitHub token", "your OpenAI API key". */
function withArticle(kind: string): string {
  if (kind.startsWith("your ")) return kind;
  return /^[aeiouAEIOU]/.test(kind) ? `an ${kind}` : `a ${kind}`;
}

const NOUN: Record<GuardedAction, string> = {
  commit: "change",
  push: "push",
  pr: "pull request",
  command: "command",
  message: "message",
};

/** "@diff", "@diff and @src/a.ts", "@diff, @src/a.ts and 2 more". */
function blockNames(tokens: string[]): string {
  if (tokens.length <= 2) return tokens.join(" and ");
  return `${tokens[0]}, ${tokens[1]} and ${tokens.length - 2} more`;
}

/** Under the lead, when a message's findings come with blocks the guard
 *  couldn't scan: "@diff couldn't be checked." */
export function uncheckedNote(tokens: string[]): string {
  return `${blockNames(tokens)} couldn't be checked.`;
}

/** The dialog's lead sentence: "This change adds what looks like an Anthropic
 *  API key in tests/fixtures.ts:12." (a message "attaches" it). `total`
 *  defaults to the list's length. With nothing found but Talk blocks the
 *  guard couldn't scan (`unchecked`): "This message's @diff couldn't be
 *  checked."; with nothing found in what could be read (`unread`): "This
 *  command couldn't be checked in full." */
export function guardHeadline(
  action: GuardedAction,
  findings: SecretFinding[],
  total = findings.length,
  unchecked: string[] = [],
  unread = false,
): string {
  const noun = NOUN[action];
  const verb = action === "message" ? "attaches" : "adds";
  if (total === 0 && unchecked.length > 0) return `This ${noun}'s ${blockNames(unchecked)} couldn't be checked.`;
  if (total === 0 && unread) return `This ${noun} couldn't be checked in full.`;
  if (total === 0) return `This ${noun} is too large to check in full.`;
  if (total === 1 && findings.length === 1) {
    const f = findings[0];
    return `This ${noun} ${verb} what looks like ${withArticle(f.kind)} in ${findingLocation(f)}.`;
  }
  return `This ${noun} ${verb} ${total} things that look like secrets.`;
}

/** The explicit-override CTA, one per action. */
export function overrideLabel(action: GuardedAction): string {
  if (action === "command") return "Run regardless";
  if (action === "message") return "Send regardless";
  return action === "commit" ? "Commit regardless" : action === "push" ? "Push regardless" : "Open it regardless";
}

/** "possible secret · GitHub token in tests/fixtures.ts:12" (+ "and N more"),
 *  counted against `total` when it's larger than the capped list. */
export function secretSummary(findings: SecretFinding[], total = findings.length): string {
  const n = Math.max(total, findings.length);
  if (findings.length === 0) return "possible secret";
  const f = findings[0];
  const lead = `${n === 1 ? "possible secret" : "possible secrets"} · ${f.kind} in ${findingLocation(f)}`;
  return n > 1 ? `${lead} and ${n - 1} more` : lead;
}

/** What the guard would find before an action runs (the Review Companion's
 *  preview of the staged diff). No fingerprint: only the dialog confirms. */
export interface SecretPreview {
  findings: SecretFinding[];
  total: number;
  partial: boolean;
}

/** The preview's one-liner ("possible secret · GitHub token in a.ts:3"), or
 *  `null` when Commit wouldn't ask. */
export function previewSummary(p: SecretPreview | null): string | null {
  if (!p) return null;
  const total = Math.max(p.total, p.findings.length);
  if (total === 0 && !p.partial) return null;
  return holdSummary({ acknowledged: false, fingerprint: "", findings: p.findings, total, partial: p.partial });
}

/** The branch scan's verdict (#820): "No possible secrets in 3 commits.",
 *  "2 possible secrets in this branch's commits.", or the partial note when
 *  nothing was found in what was read. `commits` is how many were scanned. */
export function branchScanSummary(p: SecretPreview, commits: number): string {
  const total = Math.max(p.total, p.findings.length);
  if (total === 0) {
    return p.partial
      ? "Nothing found in the first 16 MB; the rest wasn't checked."
      : `No possible secrets in ${commits === 1 ? "1 commit" : `${commits} commits`}.`;
  }
  return `${total} possible secret${total === 1 ? "" : "s"} in this branch's commits.`;
}

/** A Direct stage's persisted hold (`run_stages.secret_hold`). */
export interface SecretHold {
  acknowledged: boolean;
  fingerprint: string;
  findings: SecretFinding[];
  total?: number;
  partial?: boolean;
  /** The worktree couldn't be read: nothing was checked. */
  unreadable?: boolean;
}

/** The held stage's one-liner, including why nothing (or not all) was checked. */
export function holdSummary(hold: SecretHold): string {
  if (hold.unreadable) return "couldn't read the worktree's changes, so nothing was checked";
  const total = Math.max(hold.total ?? 0, hold.findings.length);
  const note = hold.partial ? "scanned the first 16 MB; the rest wasn't checked" : "";
  if (total === 0) return note || "possible secret";
  return note ? `${secretSummary(hold.findings, total)} · ${note}` : secretSummary(hold.findings, total);
}
