import type { Budget, BudgetPeriod, BudgetScope, SpendSnapshot } from "./types";
import type { BudgetExceededInfo } from "./budgetError";
import { formatUsd } from "./cost";

/** One answer to "which cap blocks this send?", shared by the Talk send gate,
 *  the line beside the Composer and the Companion's budget meter, so the
 *  three can never name different caps (#1309).
 *
 *  The backend gate (`Db::check_budget`) is the authority; this mirrors its
 *  rules on the figures the client has cached: every cap that covers the
 *  workspace counts (global, the workspace's own project, the workspace
 *  itself; daily and monthly), widest scope first, and a cap whose limit is
 *  not reached never blocks. */

/** A spend figure as the budgets store caches it, with when it was read. */
export interface CachedSpend extends SpendSnapshot {
  /** Epoch ms of the read. A figure read in a period that has since ended
   *  (before local midnight for a daily cap, before the 1st for a monthly
   *  one) says nothing about the new period. Absent: taken as current. */
  asOf?: number;
}

/** Whose caps are checked: the workspace on screen and the project it
 *  belongs to. Another project's or workspace's cap never covers it. */
export interface CapTarget {
  workspaceId?: string | null;
  projectId?: string | null;
}

/** A cap covering the target and where its spend stands. */
export interface CapStanding {
  scope: BudgetScope;
  scopeId: string;
  period: BudgetPeriod;
  spentUsd: number;
  limitUsd: number;
  /** The period the figure belongs to: local `YYYY-MM-DD` for a daily cap,
   *  `YYYY-MM` for a monthly one. A day or month rollover ends it. */
  periodKey: string;
}

const PERIODS: readonly BudgetPeriod[] = ["daily", "monthly"];

export function spendKey(scope: BudgetScope, scopeId: string, period: BudgetPeriod): string {
  return `${scope}:${scopeId}:${period}`;
}

/** The local day or month `at` falls in. Budgets reset at local midnight and
 *  on the 1st (`period_since_utc` in `db.rs`), so the key is local too. */
export function periodKey(period: BudgetPeriod, at: Date): string {
  const y = at.getFullYear();
  const m = String(at.getMonth() + 1).padStart(2, "0");
  if (period === "monthly") return `${y}-${m}`;
  return `${y}-${m}-${String(at.getDate()).padStart(2, "0")}`;
}

/** Whether a cached figure was read in an earlier period than `now`'s. */
export function isStale(snap: CachedSpend | undefined, period: BudgetPeriod, now: Date): boolean {
  return !!snap && snap.asOf !== undefined && periodKey(period, new Date(snap.asOf)) !== periodKey(period, now);
}

/** Every cap covering the target, in the backend gate's order
 *  (`Db::budget_spend`): global, the target's project, the workspace; daily
 *  before monthly. A limit of zero or less is no cap. Spend read in a period
 *  that has ended counts as nothing spent in this one; no figure at all
 *  counts as nothing spent too (the backend gate still checks the send). */
export function capsCovering(
  budgets: Budget[],
  spend: Record<string, CachedSpend>,
  target: CapTarget,
  now: Date = new Date(),
): CapStanding[] {
  const scopes: Array<[BudgetScope, string]> = [["global", ""]];
  if (target.projectId) scopes.push(["project", target.projectId]);
  if (target.workspaceId) scopes.push(["workspace", target.workspaceId]);
  const out: CapStanding[] = [];
  for (const [scope, scopeId] of scopes) {
    for (const period of PERIODS) {
      const budget = budgets.find((b) => b.scopeType === scope && b.scopeId === scopeId && b.period === period);
      if (!budget || !(budget.limitUsd > 0)) continue;
      const snap = spend[spendKey(scope, scopeId, period)];
      const spentUsd = !snap || isStale(snap, period, now) ? 0 : snap.costUsd;
      out.push({ scope, scopeId, period, spentUsd, limitUsd: budget.limitUsd, periodKey: periodKey(period, now) });
    }
  }
  return out;
}

export function isReached(cap: CapStanding): boolean {
  return cap.limitUsd > 0 && cap.spentUsd >= cap.limitUsd;
}

/** The cap that blocks a send: the first reached one in the gate's order, or
 *  `null`. A cap that isn't reached never blocks. */
export function reachedCap(
  budgets: Budget[],
  spend: Record<string, CachedSpend>,
  target: CapTarget,
  now: Date = new Date(),
): CapStanding | null {
  return capsCovering(budgets, spend, target, now).find(isReached) ?? null;
}

/** A block recorded earlier (the backend's, or the client's at send time),
 *  if it still stands now: the same day or month (a rollover ends it), and
 *  its cap still configured at or under what was spent (a raised or removed
 *  cap ends it). Returned with the cap's current limit. */
export function stillStanding(cap: CapStanding, budgets: Budget[], now: Date = new Date()): CapStanding | null {
  if (periodKey(cap.period, now) !== cap.periodKey) return null;
  const budget = budgets.find(
    (b) => b.scopeType === cap.scope && b.scopeId === cap.scopeId && b.period === cap.period,
  );
  if (!budget || !(budget.limitUsd > 0) || cap.spentUsd < budget.limitUsd) return null;
  return { ...cap, limitUsd: budget.limitUsd };
}

/** The cap Talk shows as blocking: one the cached figures say is reached,
 *  else a recorded block that still stands. */
export function blockingCap(
  budgets: Budget[],
  spend: Record<string, CachedSpend>,
  target: CapTarget,
  recorded: CapStanding | null,
  now: Date = new Date(),
): CapStanding | null {
  return reachedCap(budgets, spend, target, now) ?? (recorded ? stillStanding(recorded, budgets, now) : null);
}

/** The Companion meter's rows, one per period with a cap: the cap that
 *  blocks, when one in that period is reached (so the meter shows the same
 *  scope as the line beside the Composer); otherwise the narrowest cap of
 *  that period, the one the next turn reaches first in the usual setup. */
export function meterCaps(
  budgets: Budget[],
  spend: Record<string, CachedSpend>,
  target: CapTarget,
  now: Date = new Date(),
): CapStanding[] {
  const all = capsCovering(budgets, spend, target, now);
  const rows: CapStanding[] = [];
  for (const period of PERIODS) {
    const inPeriod = all.filter((c) => c.period === period);
    if (inPeriod.length === 0) continue;
    rows.push(inPeriod.find(isReached) ?? inPeriod[inPeriod.length - 1]);
  }
  return rows;
}

/** "Today's global cap of $0.10 is spent." — the scope (`global`, `project`
 *  or `workspace`) and the amount that block, never just "a cap". */
export function capSentence(cap: Pick<CapStanding, "scope" | "period" | "limitUsd">): string {
  const when = cap.period === "daily" ? "Today's" : "This month's";
  return `${when} ${cap.scope} cap of ${formatUsd(cap.limitUsd)} is spent.`;
}

/** A backend block (`AppError::BudgetExceeded`, scope like `"project daily"`)
 *  as a standing. The backend only checks the target's own project and
 *  workspace, so the ids come from the target. `null` for a scope it can't
 *  read. */
export function capFromBackend(
  info: BudgetExceededInfo,
  target: CapTarget,
  now: Date = new Date(),
): CapStanding | null {
  const [scope, period] = info.scope.trim().split(/\s+/);
  if (scope !== "global" && scope !== "project" && scope !== "workspace") return null;
  if (period !== "daily" && period !== "monthly") return null;
  const scopeId = scope === "global" ? "" : scope === "project" ? target.projectId ?? "" : target.workspaceId ?? "";
  if (scope !== "global" && !scopeId) return null;
  return { scope, scopeId, period, spentUsd: info.spent, limitUsd: info.limit, periodKey: periodKey(period, now) };
}

/** Milliseconds from `now` to the next local midnight, when daily caps reset. */
export function msUntilNextLocalMidnight(now: Date): number {
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 0, 0);
  return Math.max(1, next.getTime() - now.getTime());
}
