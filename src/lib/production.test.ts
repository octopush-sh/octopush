import { describe, expect, it } from "vitest";
import { fmtLead, productionCards, productionComparison, productionNotes } from "./production";
import type { ProductionFigures, ProductionMetrics } from "./types";

const f = (over: Partial<ProductionFigures> = {}): ProductionFigures => ({
  missions: 9, opened: 8, shipped: 6, unmerged: 1, unchecked: 0,
  leadMedianSecs: 28 * 3600, leadP90Secs: 74 * 3600,
  crewed: 6, firstPass: 4, sendBacks: 3,
  shippedPriced: 6, shippedUsd: 7.26, unmergedPriced: 1, unmergedUsd: 3.1,
  ...over,
});
const none = f({
  missions: 0, opened: 0, shipped: 0, unmerged: 0, leadMedianSecs: null, leadP90Secs: null, crewed: 0, firstPass: 0,
  sendBacks: 0, shippedPriced: 0, shippedUsd: 0, unmergedPriced: 0, unmergedUsd: 0,
});
const cards = (x: ProductionFigures) => Object.fromEntries(productionCards(x).map((c) => [c.key, [c.value, ...c.notes]]));
const against = (current: ProductionFigures, previous: ProductionFigures | null) =>
  productionComparison({ crews: [], current, previous } as ProductionMetrics, "30 days");

describe("productionCards", () => {
  it("gives every figure its count", () => {
    expect(cards(f())).toEqual({
      shipped: ["6", "of 9 missions", "8 opened · 1 unmerged"],
      lead: ["1d 4h", "median of 6 missions", "p90 3d 2h"],
      firstPass: ["67%", "4 of 6 missions", "0.5 loops a mission"],
      cost: ["$1.21", "6 of 6 missions", "1 unmerged · $3.10"],
    });
  });

  it("shows — under five missions, and says why", () => {
    expect(cards(f({ missions: 4, opened: 4, shipped: 3, crewed: 0, shippedPriced: 3 }))).toEqual({
      shipped: ["—", "4 of the 5 missions it needs"],
      lead: ["—", "3 of the 5 shipped missions it needs"],
      firstPass: ["—", "no crew missions yet"],
      cost: ["—", "3 of the 5 priced missions it needs"],
    });
    // Each figure by what it rests on: five shipped, four of them priced.
    const each = cards(f({ shipped: 5, crewed: 4, shippedPriced: 4 }));
    expect([each.shipped[0], each.lead[0], each.firstPass[0], each.cost[0]]).toEqual(["5", "1d 4h", "—", "—"]);
    expect(Object.values(cards(none)).every(([value]) => value === "—")).toBe(true);
  });

  it("never reads merges that weren't read as none shipped", () => {
    const unread = f({ shipped: 0, unmerged: 0, unchecked: 9, crewed: 0, shippedPriced: 0, leadMedianSecs: null });
    expect(cards(unread)).toEqual({
      shipped: ["—", "merges not read", "8 opened"],
      lead: ["—", "merges not read"],
      firstPass: ["—", "merges not read"],
      cost: ["—", "merges not read"],
    });
    expect(productionNotes(unread)[0]).toMatch(/^9 missions may have shipped or not: .*their pull requests merged/);
  });

  it("never shows an unknown cost as $0, and names what it left out", () => {
    const part = f({ shipped: 7, unmerged: 3, unmergedPriced: 1 });
    expect(cards(part).cost).toEqual(["$1.21", "6 of 7 missions", "3 unmerged · $3.10 from 1"]);
    expect(productionNotes(part)).toEqual([
      "1 shipped mission is left out of the cost: part of the spend has no price, or none was recorded.",
    ]);
    expect(cards(f({ unmergedPriced: 0, unmergedUsd: 0 })).cost).toContain("1 unmerged · cost unknown");
    expect(productionNotes(f())).toEqual([]);
  });
});

describe("productionComparison", () => {
  const before = f({ leadMedianSecs: 41 * 3600, shippedUsd: 9.6, firstPass: 3, shipped: 5, crewed: 6 });

  it("says the change in words", () => {
    expect(against(f(), { ...before, shippedPriced: 6 })).toBe(
      "Against the 30 days before: faster (1d 4h, was 1d 17h), cheaper ($1.21, was $1.60), more first passes (67%, was 50%), more shipped (6, was 5).",
    );
    expect(against(before, f())).toContain("slower (1d 17h, was 1d 4h), costlier ($1.60, was $1.21), fewer first passes");
    expect(against(f(), f())).toBe(
      "Against the 30 days before: as fast (1d 4h), the same cost ($1.21), as many first passes (67%), as many shipped (6).",
    );
  });

  it("compares only figures with enough missions in both periods", () => {
    expect(against(f(), f({ shipped: 4, crewed: 4, shippedPriced: 4 }))).toBe("Against the 30 days before: more shipped (6, was 4).");
    expect(against(f(), none)).toBeNull();
    expect(against(f(), null)).toBeNull();
  });

  it("compares nothing while a mission can't be told shipped from not", () => {
    expect(against(f({ unchecked: 1 }), f())).toBeNull();
    expect(against(f(), f({ unchecked: 1 }))).toBeNull();
  });
});

describe("fmtLead", () => {
  it("reads in the largest units that matter", () => {
    expect([59, 45 * 60, 20 * 3600, 90 * 60, 28 * 3600, 48 * 3600, 300 * 3600].map(fmtLead)).toEqual([
      "1m", "45m", "20h", "1h 30m", "1d 4h", "2d", "12d",
    ]);
  });
});
