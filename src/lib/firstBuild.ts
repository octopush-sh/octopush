// The First build (#1318, slice B2): what Direct shows of a run that builds
// on its own inside a proven sandbox. The copy follows the first-run spec
// (docs/superpowers/specs/2026-11-28-first-run-design.md, moment 5).
import type { BoundaryProofEntry, Run, RunDetail, RunStage } from "./ipc";
import { formatUsd } from "./cost";

/** The decision bar while a First build runs and nothing needs the user. */
export const FIRST_BUILD_IDLE_LINE =
  "Nothing to approve. You can leave this window; Octopush will tell you when there is something to look at.";

/** The run header's first clause when no template says how the build ends. */
export const FIRST_BUILD_ENDS_WITH = "a first working slice";

/** The first clause's tooltip. */
export const FIRST_BUILD_ENDS_WITH_TITLE =
  "Octopush will look for a way to run it and say so plainly if it finds none.";

/** The run is of the First build crew (its posture may have ended). */
export function isFirstBuild(detail: RunDetail | undefined | null): boolean {
  return detail?.firstBuild === true;
}

/** The First build still runs on its own. */
export function firstBuildOnItsOwn(detail: RunDetail | undefined | null): boolean {
  return isFirstBuild(detail) && detail?.posture === "first_build";
}

/** `14:02`, the local time of an RFC 3339 stamp; "" when it doesn't parse. */
export function clockTime(at: string, locale?: string): string {
  const t = Date.parse(at);
  if (Number.isNaN(t)) return "";
  return new Date(t).toLocaleTimeString(locale ?? [], { hour: "2-digit", minute: "2-digit", hour12: false });
}

/** The budget clause: `$0.31 of $2.00`, or the spend alone with no budget. */
export function budgetClause(costUsd: number, budgetUsd: number | null): string {
  return budgetUsd != null && budgetUsd > 0 ? `${formatUsd(costUsd)} of ${formatUsd(budgetUsd)}` : formatUsd(costUsd);
}

/** The sandbox clause: `sandbox proven 14:02` while the build runs on its
 *  own under a proof that held, `step by step` once its posture ended, and
 *  nothing before the first proof. */
export function sandboxClause(onItsOwn: boolean, proof: BoundaryProofEntry | null | undefined, locale?: string): string | null {
  if (!onItsOwn) return "step by step";
  if (!proof || !proof.proven) return null;
  const time = clockTime(proof.at, locale);
  return time ? `sandbox proven ${time}` : "sandbox proven";
}

/** The sandbox clause's tooltip: each check of the latest proof and how it
 *  came out, one per line. */
export function proofTitle(proof: BoundaryProofEntry | null | undefined): string | undefined {
  if (!proof || proof.probes.length === 0) return undefined;
  return proof.probes.map((p) => `${p.label} · ${p.outcome}`).join("\n");
}

/** `3 files exist`, for the halt bar; null when the count wasn't read. */
export function filesExist(count: number | null | undefined): string | null {
  if (count == null) return null;
  if (count === 0) return "no files yet";
  return count === 1 ? "1 file exists" : `${count} files exist`;
}

/** The builtin crew a First build runs (`first_build::PIPELINE_NAME`). */
export const FIRST_BUILD_PIPELINE = "First build";

/** The crews a launcher or a Routine may start: every one but the First
 *  build builtin, which runs only as a new project's first build. */
export function launchablePipelines<T extends { pipeline: { name: string; isBuiltin: boolean } }>(list: T[]): T[] {
  return list.filter((p) => !(p.pipeline.isBuiltin && p.pipeline.name === FIRST_BUILD_PIPELINE));
}

// ─── The end of a First build (#1318, slice B4; spec moments 5 to 8) ──────

/** `3 steps continued on their own`, `1 step continued on its own`; null
 *  when the build decided nothing on its own. */
export function continuedClause(n: number): string | null {
  if (n <= 0) return null;
  return n === 1 ? "1 step continued on its own" : `${n} steps continued on their own`;
}

/** How many stages ran (done, or at their gate) and how many review loops
 *  the run's reviews took. */
export function runShape(stages: RunStage[]): { stages: number; loops: number } {
  return {
    stages: stages.filter((s) => s.status === "done" || s.status === "awaiting_checkpoint").length,
    loops: stages.reduce((n, s) => n + (s.loopTargetPosition != null ? s.loopIterations : 0), 0),
  };
}

/** The final decision bar's line (spec moment 6): `First build · 5 stages ·
 *  1 review loop · 3 steps continued on their own · $0.62 of $2.00`. A
 *  build that no longer ran on its own reads `Build`. */
export function finalLine(run: Run, stages: RunStage[], onItsOwn: boolean, autoDecisions: number, earlierLoops = 0): string {
  const shape = runShape(stages);
  const ran = shape.stages;
  // Every loop the run took: a round of changes resets the review's count.
  const loops = shape.loops + Math.max(0, earlierLoops);
  const parts = [
    onItsOwn ? "First build" : "Build",
    `${ran} ${ran === 1 ? "stage" : "stages"}`,
    `${loops} review ${loops === 1 ? "loop" : "loops"}`,
  ];
  const continued = onItsOwn ? continuedClause(autoDecisions) : null;
  if (continued) parts.push(continued);
  parts.push(budgetClause(run.costUsd, run.budgetUsd));
  return parts.join(" · ");
}

/** What is left of the budget, never below zero; null with no budget. */
export function budgetLeft(run: Run): number | null {
  return run.budgetUsd != null ? Math.max(0, run.budgetUsd - run.costUsd) : null;
}

/** The ledger's phrase once the build is kept (spec moment 7): `Kept. $0.62
 *  spent; $1.38 of your budget untouched.` */
export function keptPhrase(run: Run): string {
  const left = budgetLeft(run);
  return left != null
    ? `Kept. ${formatUsd(run.costUsd)} spent; ${formatUsd(left)} of your budget untouched.`
    : `Kept. ${formatUsd(run.costUsd)} spent.`;
}

/** A stage parked before it started because the run spent its own budget
 *  (`pause_for_budget`): no question, no secret hold, and the spend at the
 *  budget. */
export function isBudgetPark(run: Run, stage: RunStage | null): boolean {
  return (
    !!stage &&
    stage.status === "awaiting_checkpoint" &&
    stage.startedAt == null &&
    !stage.blockedQuestions &&
    !stage.secretHold &&
    run.budgetUsd != null &&
    run.costUsd >= run.budgetUsd
  );
}

/** The amount **Raise it to … and continue** offers first: a dollar more. */
export function raisedBudget(run: Run): number {
  return Math.round(((run.budgetUsd ?? run.costUsd) + 1) * 100) / 100;
}

/** The budget park's line (spec moment 5): `The budget is spent: $2.00 of
 *  $2.00.` */
export function budgetSpentLine(run: Run): string {
  return `The budget is spent: ${budgetClause(run.costUsd, run.budgetUsd)}.`;
}

/** Whether a halt is the provider out of reach (a dropped connection, a
 *  timeout, a server error), the spec's "offline" state. */
export function isUnreachable(error: string | null): boolean {
  if (!error) return false;
  const e = error.toLowerCase();
  return (
    /\brequest failed\b/.test(e) ||
    /\btimed?\s?out\b|\btimeout\b/.test(e) ||
    /\bconnection (reset|closed|refused)\b|\bdns\b/.test(e) ||
    /api error (50[0-4])\b/.test(e)
  );
}

/** Who a stage's model calls go to, by its id: `Anthropic`, `OpenAI`,
 *  `DeepSeek`, `Ollama`; `the model's provider` when the id doesn't say. */
export function providerOf(model: string): string {
  const m = model.toLowerCase();
  // A local model's tag comes first: `gpt-oss:20b` runs on this Mac.
  if (m.includes(":")) return "Ollama";
  if (m.startsWith("claude")) return "Anthropic";
  if (/^(gpt|o\d|chatgpt|codex)/.test(m)) return "OpenAI";
  if (m.startsWith("deepseek")) return "DeepSeek";
  return "the model's provider";
}

/** The reviewer's open notes in its findings (`text`): the bullet or
 *  numbered items, at most six, each at most 200 characters. Pure. */
export function reviewerNotes(text: string): string[] {
  const notes: string[] = [];
  for (const raw of text.split("\n")) {
    const item = /^\s*(?:[-*•+]|\d+[.)])\s+(.+?)\s*$/.exec(raw);
    if (!item) continue;
    const note = item[1].replace(/^\[[ x]\]\s*/i, "").trim();
    if (!note || notes.includes(note)) continue;
    notes.push(note.length > 200 ? `${note.slice(0, 199)}…` : note);
    if (notes.length === 6) break;
  }
  return notes;
}

/** Whether a review's journal ends with changes still asked: its last
 *  `Verdict:` notice. Pure. */
export function changesStillAsked(entries: { kind?: string; text?: string }[]): boolean {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e.kind === "notice" && typeof e.text === "string" && e.text.startsWith("Verdict: ")) {
      return e.text === "Verdict: changes requested";
    }
  }
  return false;
}

/** How the chosen notes are introduced, so the crew reads them as the
 *  reviewer's words, not the director's. */
export const CHOSEN_NOTES_LEAD = "Reviewer's notes the director chose:";

/** The feedback a send-back carries: what the user typed, then the notes
 *  they chose, verbatim, each on its own line under [`CHOSEN_NOTES_LEAD`]. */
export function changesFeedback(typed: string, chosen: string[]): string {
  const notes = chosen.length > 0 ? [CHOSEN_NOTES_LEAD, ...chosen.map((n) => `- ${n}`)].join("\n") : "";
  return [typed.trim(), notes].filter(Boolean).join("\n\n");
}

/** A dollar amount as typed, strictly: digits with at most two decimals
 *  (`5e2` and `3,50` are not amounts). Null when it isn't one. */
export function strictAmount(text: string): number | null {
  const t = text.trim().replace(/^\$/, "");
  return /^\d+(\.\d{1,2})?$/.test(t) ? Number(t) : null;
}

/** A round of changes' estimate: the stages from First increment on, from
 *  the run's estimate; null when they aren't priced. */
export function roundEstimate(perStage: { position: number; lowUsd: number | null; highUsd: number | null }[], from: number): { low: number; high: number } | null {
  const round = perStage.filter((s) => s.position >= from);
  if (round.length === 0 || round.some((s) => s.lowUsd == null || s.highUsd == null)) return null;
  return { low: round.reduce((n, s) => n + (s.lowUsd ?? 0), 0), high: round.reduce((n, s) => n + (s.highUsd ?? 0), 0) };
}

/** The position Ask for changes sends a First build back to
 *  (`first_build::CHANGES_FROM_POSITION`, First increment). */
export const CHANGES_FROM_POSITION = 2;
