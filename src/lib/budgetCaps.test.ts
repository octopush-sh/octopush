import { describe, it, expect } from "vitest";
import type { Budget } from "./types";
import {
  blockingCap,
  capFromBackend,
  capSentence,
  meterCaps,
  msUntilNextLocalMidnight,
  periodKey,
  reachedCap,
  stillStanding,
  type CapStanding,
} from "./budgetCaps";

const b = (scopeType: Budget["scopeType"], scopeId: string, period: Budget["period"], limitUsd: number): Budget => ({
  scopeType, scopeId, period, limitUsd, updatedAt: "",
});
const NOW = new Date(2026, 10, 28, 9, 0);
const target = { workspaceId: "ws-1", projectId: "p-1" };

describe("budgetCaps", () => {
  it("names the scope and the amount that block", () => {
    expect(capSentence({ scope: "global", period: "daily", limitUsd: 0.1 })).toBe("Today's global cap of $0.10 is spent.");
    expect(capSentence({ scope: "project", period: "monthly", limitUsd: 1250 })).toBe(
      "This month's project cap of $1,250.00 is spent.",
    );
  });

  it("checks in the backend gate's order: global, project, workspace; daily before monthly", () => {
    const budgets = [b("workspace", "ws-1", "daily", 1), b("project", "p-1", "monthly", 1), b("global", "", "monthly", 1)];
    const spend = {
      "workspace:ws-1:daily": { costUsd: 2, tokens: 0 },
      "project:p-1:monthly": { costUsd: 2, tokens: 0 },
      "global::monthly": { costUsd: 2, tokens: 0 },
    };
    expect(reachedCap(budgets, spend, target, NOW)).toMatchObject({ scope: "global", period: "monthly" });
  });

  it("never blocks on an unreached cap, a zero limit or a missing figure", () => {
    const budgets = [b("global", "", "daily", 0.1), b("workspace", "ws-1", "daily", 0)];
    expect(reachedCap(budgets, { "global::daily": { costUsd: 0.09, tokens: 0 } }, target, NOW)).toBeNull();
    expect(reachedCap(budgets, { "workspace:ws-1:daily": { costUsd: 9, tokens: 0 } }, target, NOW)).toBeNull();
    expect(reachedCap(budgets, {}, target, NOW)).toBeNull();
  });

  it("the meter shows the reached cap of a period, else its narrowest", () => {
    const budgets = [b("global", "", "daily", 0.1), b("workspace", "ws-1", "daily", 0.1), b("global", "", "monthly", 5)];
    const reached = { "global::daily": { costUsd: 0.12, tokens: 0 } };
    expect(meterCaps(budgets, reached, target, NOW).map((c) => `${c.scope} ${c.period}`)).toEqual([
      "global daily",
      "global monthly",
    ]);
    expect(meterCaps(budgets, {}, target, NOW).map((c) => `${c.scope} ${c.period}`)).toEqual([
      "workspace daily",
      "global monthly",
    ]);
  });

  it("reads a backend refusal with the target's own ids", () => {
    expect(capFromBackend({ scope: "project daily", spent: 0.2, limit: 0.1 }, target, NOW)).toEqual({
      scope: "project", scopeId: "p-1", period: "daily", spentUsd: 0.2, limitUsd: 0.1, periodKey: "2026-11-28",
    });
    expect(capFromBackend({ scope: "global monthly", spent: 6, limit: 5 }, {}, NOW)).toMatchObject({
      scope: "global", scopeId: "", periodKey: "2026-11",
    });
    expect(capFromBackend({ scope: "project daily", spent: 1, limit: 1 }, { workspaceId: "ws-1" }, NOW)).toBeNull();
    expect(capFromBackend({ scope: "team weekly", spent: 1, limit: 1 }, target, NOW)).toBeNull();
  });

  it("a recorded refusal stands until its cap is raised or removed, or the period ends", () => {
    const cap: CapStanding = {
      scope: "global", scopeId: "", period: "daily", spentUsd: 0.12, limitUsd: 0.1, periodKey: periodKey("daily", NOW),
    };
    expect(stillStanding(cap, [b("global", "", "daily", 0.1)], NOW)).toMatchObject({ limitUsd: 0.1 });
    expect(stillStanding(cap, [b("global", "", "daily", 0.11)], NOW)).toMatchObject({ limitUsd: 0.11 });
    expect(stillStanding(cap, [b("global", "", "daily", 1)], NOW)).toBeNull();
    expect(stillStanding(cap, [], NOW)).toBeNull();
    expect(stillStanding(cap, [b("global", "", "daily", 0.1)], new Date(2026, 10, 29, 0, 1))).toBeNull();
    // A live reached cap wins over the recorded one.
    const live = blockingCap(
      [b("global", "", "daily", 0.1), b("workspace", "ws-1", "monthly", 1)],
      { "workspace:ws-1:monthly": { costUsd: 2, tokens: 0 } },
      target,
      cap,
      NOW,
    );
    expect(live).toMatchObject({ scope: "workspace", period: "monthly" });
  });

  it("knows when the next local midnight is", () => {
    expect(msUntilNextLocalMidnight(new Date(2026, 10, 28, 23, 59, 0))).toBe(60_000);
    expect(msUntilNextLocalMidnight(new Date(2026, 10, 30, 0, 0, 0))).toBe(24 * 3600_000);
  });
});
