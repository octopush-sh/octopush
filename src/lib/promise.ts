// The promise strip (#1318, slice B3; first-run spec, moment 4): one promise
// in three clauses (how the build ends, the most it may cost, where it runs).
// It is made under the prompt, kept in the run header while the crew works,
// and comes back as the result card's receipt. Pure helpers and the copy; the
// strip itself is `components/PromiseStrip.tsx`.
import type { ActiveConnection, BoundaryProofEntry, Connections, DirectRunUsage, RunDetail, RunEstimate } from "./ipc";
import { candidate, isCli } from "./connections";
import { estimateRangeText } from "./cost";
import type { ReceiptRow } from "./resultCard";
import { firstBuildOnItsOwn, proofTitle } from "./firstBuild";

/** The three clauses, as the strip and the receipt label them. */
export const CLAUSE_ENDS_WITH = "Ends with";
export const CLAUSE_AT_MOST = "At most";
export const CLAUSE_RUNS_IN = "Runs in";

/** Where a First build runs: the first-build boundary. */
export const RUNS_IN_SANDBOX = "a sandbox on this Mac";
/** Where a crew that stops at each gate runs: today's sandbox, for writes. */
export const RUNS_IN_WRITES = "a sandbox for writes";
/** The third clause when the crew can't hold a budget and stops at each gate. */
export const RUNS_STEP_BY_STEP = "step by step";

/**
 * Which promise the genesis block makes:
 * - `first_build`: the crew builds on its own inside the first-build boundary;
 * - `cli`: a CLI sign-in (Claude Code, Codex): Greenfield, step by step, for
 *   good (#1318: a CLI's sign-in can't be carried inside the boundary);
 * - `unpriced`: a model Octopush can't price, so no budget can hold: step by step;
 * - `gated`: no First build crew to run (an older catalog): step by step.
 */
export type PromiseKind = "first_build" | "cli" | "unpriced" | "gated";

/** The budget field's empty-or-zero refusal, as the CTA's title. */
export const NEEDS_BUDGET = "A first build needs a budget";
/** Under the field when the budget is below the estimate's low end. The CTA
 *  stays enabled: it is the user's money. */
export const UNDER_ESTIMATE = "Under the estimate. The crew will stop when it is spent and ask you.";
/** The line a model Octopush can't price gives. */
export const UNPRICED_LINE =
  "Octopush can't price one of these models, so it can't hold a budget. You will approve each stage.";
/** In the **At most** popover of a build that runs on its own. */
export const BUDGET_STOPS = "The crew stops and asks when it reaches this.";
/** The same place, for a crew that stops at each gate. */
export const BUDGET_CHECKED = "The budget is checked at every stage.";
/** The launcher's own copy once Free's Direct runs are used up. */
export const QUOTA_USED_UP = "Monthly Direct runs are used up.";
/** The estimate's cold-start note, as the launcher titles it. */
export const ROUGH_TITLE =
  "Fewer than 3 past runs of a stage's role and effort on this Mac — its figure is a built-in guess.";

/** Where a connection's model calls go, in the consent's own words. */
export function modelCallsGoTo(active: ActiveConnection, report: Connections | null): string {
  switch (active.id) {
    case "anthropic-key":
    case "claude-code":
      return "Anthropic";
    case "openai-key":
    case "codex":
      return "OpenAI";
    case "deepseek-key":
      return "DeepSeek";
    case "ollama":
      return "Ollama on this Mac";
    case "compatible":
      return candidate(report, "compatible")?.detail ?? "your provider";
  }
}

/** The consent (the **Runs in** disclosure) of a First build: what the
 *  first-build boundary holds, line by line. Shown only for a build that
 *  boundary covers. `template`: a template was chosen (each one's brief asks
 *  for no downloads). */
export function consentLines(modelCalls: string, template: boolean): string[] {
  const lines = [
    "Writes stay in the project folder, temp files and the build's cache.",
    "It can't read your keys, tokens or keychains outside the project folder.",
    `Its commands have no network except services on this Mac (localhost). If you run a local proxy or Docker's TCP API, they can reach it. Model calls go to ${modelCalls}, as always.`,
    "Nothing is pushed, published or deployed.",
    "If the crew needs a credential or anything outside this, it stops and asks you.",
    "Octopush tests this boundary before the crew starts, and shows you the result.",
  ];
  if (template) lines.push("This template needs no downloads.");
  return lines;
}

/** The disclosure of a crew that stops at each gate on a CLI sign-in: only
 *  what its sandbox holds. Claude Code also writes its session records. */
export function cliLines(cli: ActiveConnection["id"], template: boolean): string[] {
  const lines = [
    cli === "claude-code"
      ? "Writes stay in the project folder, temp files, the build's cache and Claude Code's session records."
      : "Writes stay in the project folder, temp files and the build's cache.",
    "With a CLI sign-in, reads and the network are not confined. So the crew stops after each stage and you approve it.",
    "The budget is checked at every stage.",
  ];
  if (template) lines.push("This template needs no downloads.");
  return lines;
}

/** Which promise the block makes for the connection `active`, whether a
 *  First build crew exists, and the estimate (null while it comes). */
export function promiseKind(active: ActiveConnection, hasFirstBuild: boolean, estimate: RunEstimate | null): PromiseKind {
  if (!active.unattendedCapable || isCli(active.id)) return "cli";
  if (!hasFirstBuild) return "gated";
  if (estimate && (estimate.unpricedStages ?? 0) > 0) return "unpriced";
  return "first_build";
}

/** The least a First build may be given by default. */
export const BUDGET_FLOOR = 1;
/** The most a First build is given by default. */
export const BUDGET_CAP = 5;

/** A First build's default budget (#1318): twice the estimate's high end,
 *  rounded up to the next $0.50, at least $1.00 and at most $5.00. With no
 *  estimate (unavailable, or nothing priced) the floor. */
export function defaultBudget(estimate: RunEstimate | null): number {
  if (!estimate || estimateRangeText(estimate) === "unpriced") return BUDGET_FLOOR;
  const high = estimate.highUsd ?? estimate.estimateUsd;
  if (!Number.isFinite(high) || high <= 0) return BUDGET_FLOOR;
  const doubled = Math.ceil((2 * high) / 0.5 - 1e-9) * 0.5;
  return Math.min(BUDGET_CAP, Math.max(BUDGET_FLOOR, doubled));
}

/** `2.00`, as the field holds an amount. */
export function budgetText(usd: number): string {
  return usd.toFixed(2);
}

/** A budget is a positive finite dollar amount; anything else is none. */
export function parseBudget(text: string): number | null {
  const v = Number.parseFloat(text.trim().replace(/^\$/, ""));
  return Number.isFinite(v) && v > 0 ? v : null;
}

/** Whether `budget` is under the estimate's low end (or its one figure). */
export function underEstimate(budget: number | null, estimate: RunEstimate | null): boolean {
  if (budget == null || !estimate || estimateRangeText(estimate) === "unpriced") return false;
  const low = estimate.lowUsd ?? estimate.estimateUsd;
  return Number.isFinite(low) && low > 0 && budget < low;
}

/** The line under the budget: `est. $0.30–$0.90`, `local model · est. $0.00`,
 *  `est. unavailable`, or `estimating…` while it comes. */
export function estimateLine(estimate: RunEstimate | null, failed: boolean, local: boolean): string {
  if (local) return "local model · est. $0.00";
  if (failed) return "est. unavailable";
  if (!estimate) return "estimating…";
  return `est. ${estimateRangeText(estimate)}`;
}

/** The quota line on Free: `1 of your 25 Free runs this month` (the run
 *  this CTA starts, of the plan's cap), or the launcher's own copy once the
 *  cap is reached. Null on a plan without a cap, or before usage is read. */
export function quotaLine(usage: DirectRunUsage | null): { text: string; usedUp: boolean } | null {
  if (!usage || usage.limit == null) return null;
  if (usage.used >= usage.limit) return { text: QUOTA_USED_UP, usedUp: true };
  return { text: `${usage.used + 1} of your ${usage.limit} Free runs this month`, usedUp: false };
}

/** `4 approvals`, under a step-by-step third clause: the gated crew's gates. */
export function approvalsLine(gates: number): string {
  return gates === 1 ? "1 approval" : `${gates} approvals`;
}

/**
 * The receipt's third row for a First build that ran on its own to its end
 * (spec moment 6): `a sandbox on this Mac`, held under a proof, with what it
 * refused. Null when the build no longer runs on its own, or no proof held:
 * the receipt then says what the gated run did.
 */
export function firstBuildRanIn(detail: RunDetail | null | undefined): ReceiptRow | null {
  if (!detail || !firstBuildOnItsOwn(detail)) return null;
  const proof: BoundaryProofEntry | null | undefined = detail.boundaryProof;
  if (!proof?.proven) return null;
  const refused = detail.boundaryRefusals ?? 0;
  const how = refused > 0 ? `✓ held · ${refused} ${refused === 1 ? "attempt" : "attempts"} refused` : "✓ held";
  return { label: "Ran in", value: RUNS_IN_SANDBOX, how, tone: "kept", title: proofTitle(proof) };
}
