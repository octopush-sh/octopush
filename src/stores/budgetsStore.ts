import { create } from "zustand";
import { ipc } from "../lib/ipc";
import type { Budget, BudgetPeriod, BudgetScope } from "../lib/types";
import {
  capsCovering,
  isStale,
  reachedCap as reachedCapOf,
  spendKey,
  type CachedSpend,
  type CapStanding,
  type CapTarget,
} from "../lib/budgetCaps";

/** `chatStore.errorByWs`'s marker for a send a budget cap refused. The cap
 *  itself is in `chatStore.budgetCapByWs`; Talk shows it beside the Composer,
 *  never as this text. */
export const BUDGET_CAP_MSG = "Budget cap reached.";

interface BudgetsStore {
  budgets: Budget[];
  /** Cached spend per scope key, with when it was read. Key: `${scopeType}:${scopeId}:${period}`. */
  spend: Record<string, CachedSpend>;
  /**
   * Thresholds already toasted this session so we don't repeat.
   * Key: `${scopeType}:${scopeId}:${period}:${thresholdPct}`.
   */
  notifiedThresholds: Set<string>;
  /** Per-turn override — set when the user chooses "Send this turn anyway". */
  overrideActive: boolean;

  loadAll(): Promise<void>;
  setBudget(scope: BudgetScope, scopeId: string, period: BudgetPeriod, limitUsd: number): Promise<void>;
  clearBudget(scope: BudgetScope, scopeId: string, period: BudgetPeriod): Promise<void>;
  refreshSpend(scope: BudgetScope, scopeId: string, period: BudgetPeriod): Promise<void>;
  refreshAllSpend(): Promise<void>;
  /** The cap that blocks a send for this workspace and project, if one is
   *  reached (`lib/budgetCaps.ts`). A figure read before a day or month
   *  rollover never counts as reached, and is re-read in the background. */
  reachedCap(target: CapTarget): CapStanding | null;
  /** Whether any cap covering this scope (and global) is reached. */
  isOverBudget(scope: BudgetScope, scopeId: string): boolean;
  /** Returns true if override was active (consuming it), false otherwise. */
  consumeOverride(): boolean;
  enableOverride(): void;
}

export const useBudgetsStore = create<BudgetsStore>((set, get) => ({
  budgets: [],
  spend: {},
  notifiedThresholds: new Set(),
  overrideActive: false,

  async loadAll() {
    const budgets = await ipc.listBudgets();
    set({ budgets });
    await get().refreshAllSpend();
  },

  async setBudget(scope, scopeId, period, limitUsd) {
    await ipc.setBudget(scope, scopeId, period, limitUsd);
    const budgets = await ipc.listBudgets();
    set({ budgets });
    await get().refreshSpend(scope, scopeId, period);
  },

  async clearBudget(scope, scopeId, period) {
    await ipc.clearBudget(scope, scopeId, period);
    const budgets = await ipc.listBudgets();
    set({ budgets });
  },

  async refreshSpend(scope, scopeId, period) {
    try {
      const snap = await ipc.currentSpend(scope, scopeId, period);
      const key = spendKey(scope, scopeId, period);
      set((s) => {
        const prevSnap = s.spend[key];
        // If spend dropped (period rolled over), clear notified thresholds for this key
        let notifiedThresholds = s.notifiedThresholds;
        if (prevSnap && snap.costUsd < prevSnap.costUsd) {
          notifiedThresholds = new Set(
            [...notifiedThresholds].filter(
              (k) => !k.startsWith(`${scope}:${scopeId}:${period}:`),
            ),
          );
        }
        return {
          spend: { ...s.spend, [key]: { ...snap, asOf: Date.now() } },
          notifiedThresholds,
        };
      });
    } catch {
      // Non-fatal: spend stays at last known value
    }
  },

  async refreshAllSpend() {
    const { budgets } = get();
    const seen = new Set<string>();
    const promises: Promise<void>[] = [];
    for (const b of budgets) {
      const key = spendKey(b.scopeType as BudgetScope, b.scopeId, b.period as BudgetPeriod);
      if (!seen.has(key)) {
        seen.add(key);
        promises.push(get().refreshSpend(b.scopeType as BudgetScope, b.scopeId, b.period as BudgetPeriod));
      }
    }
    // Also refresh global daily + monthly if not already
    for (const period of ["daily", "monthly"] as BudgetPeriod[]) {
      const key = spendKey("global", "", period);
      if (!seen.has(key)) {
        seen.add(key);
        promises.push(get().refreshSpend("global", "", period));
      }
    }
    await Promise.allSettled(promises);
  },

  reachedCap(target) {
    const { budgets, spend } = get();
    const now = new Date();
    // A figure from before the rollover says nothing about today: it never
    // blocks, and the fresh one is fetched so the meter catches up.
    const stale = capsCovering(budgets, spend, target, now).some((c) =>
      isStale(spend[spendKey(c.scope, c.scopeId, c.period)], c.period, now),
    );
    if (stale) void get().refreshAllSpend();
    return reachedCapOf(budgets, spend, target, now);
  },

  isOverBudget(scope, scopeId) {
    const target: CapTarget =
      scope === "workspace" ? { workspaceId: scopeId } : scope === "project" ? { projectId: scopeId } : {};
    return get().reachedCap(target) !== null;
  },

  consumeOverride() {
    const active = get().overrideActive;
    if (active) {
      set({ overrideActive: false });
    }
    return active;
  },

  enableOverride() {
    set({ overrideActive: true });
  },
}));
