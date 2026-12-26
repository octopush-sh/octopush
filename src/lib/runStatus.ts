import type { Run, RunStageStatus, RunStatus } from "./ipc";
import {
  isAccountSwitchRefused,
  isCompactionThrash,
  isDeferredToolHalt,
  isGatewayKeyRefused,
  isModelRuleRefused,
  isRepoHooksOn,
  isSignInExpired,
  isSkillPromptFailed,
} from "./stageHalt";
import { isPlanLimitHalt, isPlanWaiting } from "./planWait";

const TERMINAL: ReadonlySet<string> = new Set(["completed", "aborted", "failed"]);

/** A run that has ended: nothing in it waits for a decision any more, even
 *  when a stage row still reads `awaiting_checkpoint` (an abort leaves the
 *  parked stage as it was). The run bar and Review's comment tray both read
 *  this, so they can't disagree. */
export const isTerminalRun = (status: string): boolean => TERMINAL.has(status);

export interface StatusMeta {
  label: string;
  className: string;
}

/** Status glyph for a Direct run-track stage card. */
export function stageStatusGlyph(status: RunStageStatus | string): StatusMeta {
  switch (status) {
    case "running": return { label: "●", className: "text-octo-verdigris" };
    case "done": return { label: "✓", className: "text-octo-verdigris" };
    case "failed": return { label: "✕", className: "text-octo-rouge" };
    case "awaiting_checkpoint": return { label: "◆", className: "text-octo-brass" };
    default: return { label: "○", className: "text-octo-mute" };
  }
}

/** Status word shown beside the glyph on a stage card. */
export function stageStatusWord(status: RunStageStatus | string): string {
  switch (status) {
    case "running": return "running";
    case "done": return "done";
    case "failed": return "halted";
    case "awaiting_checkpoint": return "review";
    default: return "pending";
  }
}

export interface RunStatusMeta {
  /** Single status glyph — rendered in a row's fixed glyph slot. */
  glyph: string;
  /** Status word — rendered beside the glyph, never carrying its own glyph. */
  word: string;
  className: string;
}

/** Run status glyph/word/colour. Running is verdigris, like the run-track
 *  card's running stage: brass marks the active thing (the viewed row, the
 *  one beacon), never a status. */
export function runStatusMeta(status: RunStatus | string): RunStatusMeta {
  switch (status) {
    case "running": return { glyph: "●", word: "running", className: "text-octo-verdigris" };
    case "paused": return { glyph: "◆", word: "paused", className: "text-octo-brass" };
    case "completed": return { glyph: "✓", word: "done", className: "text-octo-verdigris" };
    case "aborted": return { glyph: "■", word: "aborted", className: "text-octo-mute" };
    case "failed": return { glyph: "✕", word: "failed", className: "text-octo-rouge" };
    default: return { glyph: "○", word: status, className: "text-octo-mute" };
  }
}

/** Whether a run needs the director's attention right now. `paused` always
 *  means a human must act in this engine (gate / halted stage / budget park /
 *  director pause), except a Claude plan park with an automatic resume
 *  scheduled (`isPlanWaiting`), which is in flight. The fleet chip (`RunsTray`) reads this predicate; Mission
 *  Control inlines the same `status === "paused"` check on the run side of its
 *  discriminated-union board (it also folds in non-run attention items), so keep
 *  the two definitions of "a paused run needs you" in lockstep. */
export function needsYou(run: Pick<Run, "status" | "planWait">): boolean {
  // A run waiting for its Claude plan to reset, with an automatic resume
  // scheduled, needs nobody: it is in flight (#731).
  return run.status === "paused" && !isPlanWaiting(run);
}

/** The fleet split the chip shows: runs that need you, and runs in flight
 *  (running, nobody waiting). The Dock badge counts the same `needsYou` in
 *  Rust (`fleet_status::derive`); `needsYou.fixtures.json` pins the two. */
export function fleetCounts(runs: Pick<Run, "status" | "planWait">[]): { needsYou: number; inFlight: number } {
  let needs = 0;
  let inFlight = 0;
  for (const r of runs) {
    if (needsYou(r)) needs += 1;
    else if (r.status === "running" || isPlanWaiting(r)) inFlight += 1;
  }
  return { needsYou: needs, inFlight };
}

/** The Settled band split the fleet chip shows (#845): runs that completed
 *  (`done`) versus runs that ended any other way (`ended` — aborted or
 *  failed). An aborted run is never "done". Front-end only: the Dock badge
 *  counts needs-you alone, so there is no Rust twin to keep in parity. */
export function settledCounts(
  runs: Pick<Run, "id" | "status">[],
  settledAt: Record<string, number>,
): { done: number; ended: number } {
  let done = 0;
  let ended = 0;
  for (const r of runs) {
    if (!(r.id in settledAt)) continue;
    if (r.status === "completed") done += 1;
    else if (r.status === "aborted" || r.status === "failed") ended += 1;
  }
  return { done, ended };
}

/** Whether a halted stage's error is a *transient* substrate fault (rate
 *  limit, overload, 5xx, dropped connection) — recoverable by simply waiting
 *  and resuming — versus a standing fault the work itself caused.
 *
 *  Mirrors the backend's `ProviderErrorKind::is_transient` taxonomy, read off
 *  the persisted error string (the only failure signal the row carries). The
 *  backend already auto-retries transient calls in-loop, so a stage only halts
 *  *transient* after retries are exhausted — a sustained outage, where Resume is
 *  the right affordance rather than Re-run-from-scratch or accept-partial-work. */
export function isTransientHalt(error: string | null): boolean {
  if (!error) return false;
  // A hook-deferred tool halt is never transient, whatever its tool name or
  // stderr tail says ("cloudflare-dns", "timed out"): re-run is the way on.
  if (isDeferredToolHalt(error)) return false;
  // Nor is a compaction thrash: the same context thrashes again until trimmed.
  if (isCompactionThrash(error)) return false;
  // Nor is an expired sign-in: it stops again until you sign in.
  if (isSignInExpired(error)) return false;
  // Nor is a resume refused for another account's session: the director chooses.
  if (isAccountSwitchRefused(error)) return false;
  // Nor is a skill that can't build its prompt: it fails again until fixed.
  if (isSkillPromptFailed(error)) return false;
  // Nor is a gateway refusing the token on 2.1.353+: it answers 401 until a key is set.
  if (isGatewayKeyRefused(error)) return false;
  // Nor is a model's rule (Opus 5.6's retention, Sonnet 5.6's thinking): it
  // refuses again until the setting or the stage's model changes.
  if (isModelRuleRefused(error)) return false;
  // Nor are repo hooks you weren't asked about: they wait for "Run with these".
  if (isRepoHooksOn(error)) return false;
  // A Claude plan limit is the clearest wait-and-resume there is.
  if (isPlanLimitHalt(error)) return true;
  const e = error.toLowerCase();
  return (
    // Startup recovery stamps "interrupted — Octopush closed while…" on stages
    // orphaned by a crash/quit: the work isn't wrong, Resume is the affordance.
    e.startsWith("interrupted") ||
    /\brate[\s_-]?limit/.test(e) ||
    /\boverloaded\b/.test(e) ||
    // HTTP status codes, but ONLY inside our providers' "… API error <code> …"
    // framing. Matching a bare number would misread byte/line/token counts in a
    // FATAL error as transient — hiding "Accept & continue" behind "Resume".
    /api error (429|529|50[0-4])\b/.test(e) ||
    // Connection-level failures (reqwest "request failed", timeouts, DNS).
    /\brequest failed\b/.test(e) ||
    /\btimed?\s?out\b|\btimeout\b/.test(e) ||
    /\bconnection (reset|closed|refused)\b|\bdns\b/.test(e)
  );
}

export function savingsVsBaseline(
  costUsd: number,
  baselineUsd: number,
): { saved: number; pct: number } {
  const saved = Math.max(0, baselineUsd - costUsd);
  const pct = baselineUsd > 0 ? Math.round((saved / baselineUsd) * 100) : 0;
  return { saved, pct };
}

/** Aggregate savings across a workspace's runs: total dollars saved vs baseline
 *  and `n`, the count of runs that actually came in under baseline. The single
 *  source the Direct overview and the Companion runs ledger both read, so the
 *  two never disagree on the same workspace's figure. */
export function aggregateSavings(
  runs: { costUsd: number; baselineUsd: number }[],
): { saved: number; n: number } {
  let saved = 0;
  let n = 0;
  for (const r of runs) {
    if (r.baselineUsd > 0) {
      const s = savingsVsBaseline(r.costUsd, r.baselineUsd).saved;
      saved += s;
      if (s > 0) n += 1;
    }
  }
  return { saved, n };
}
