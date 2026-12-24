import { describe, expect, it } from "vitest";
import {
  fmtLead,
  productionCards,
  productionComparison,
  productionNotes,
  type MergeRead,
  type ProductionScope,
} from "./production";
import type { ProductionFigures, ProductionMetrics } from "./types";

const f = (over: Partial<ProductionFigures> = {}): ProductionFigures => ({
  missions: 12, opened: 11, shipped: 10, unmerged: 1, withoutMerge: 2, unchecked: 0, outOfReach: 0,
  leadMedianSecs: 28 * 3600, leadP90Secs: 74 * 3600,
  shippedPriced: 10, shippedUsd: 12.1, shippedEstimatedCalls: 0,
  unmergedPriced: 1, unmergedUsd: 3.1, unmergedEstimatedCalls: 0,
  ...over,
});
const none = f({
  missions: 0, opened: 0, shipped: 0, unmerged: 0, withoutMerge: 0, leadMedianSecs: null, leadP90Secs: null,
  shippedPriced: 0, shippedUsd: 0, unmergedPriced: 0, unmergedUsd: 0,
});
const LANDED: MergeRead = { reading: false, failed: [] };
const READING: MergeRead = { reading: true, failed: [] };
const FAILED: MergeRead = { reading: false, failed: ["atlas"] };
const ONE: ProductionScope = { oneProject: true, crew: false };

const cards = (x: ProductionFigures, read = LANDED, scope = ONE) =>
  Object.fromEntries(productionCards(x, read, scope).map((c) => [c.key, [c.value, ...c.notes]]));
const metrics = (current: ProductionFigures, previous: ProductionFigures | null = null): ProductionMetrics => ({
  crews: [], toRead: [], current, previous,
});
const notes = (x: ProductionFigures, read = LANDED, scope = ONE, before: ProductionFigures | null = null) =>
  productionNotes(metrics(x, before), read, { ...scope, before: "30 days" });
const against = (current: ProductionFigures, previous: ProductionFigures | null, read = LANDED) =>
  productionComparison(metrics(current, previous), read, "30 days");

describe("productionCards", () => {
  it("gives every figure its count", () => {
    expect(cards(f())).toEqual({
      shipped: ["10", "of 12 missions", "11 opened · 1 unmerged"],
      lead: ["1d 4h", "median of 10 missions", "p90 3d 2h"],
      cost: ["$1.21", "10 of 10 missions", "1 unmerged · $3.10"],
    });
  });

  it("shows no p90 under ten missions", () => {
    expect(cards(f({ shipped: 9 })).lead).toEqual(["1d 4h", "median of 9 missions", "p90 needs 10 missions"]);
  });

  it("shows — under five missions, and says why for each", () => {
    expect(cards(f({ missions: 4, opened: 4, shipped: 3, unmerged: 0, shippedPriced: 3 }))).toEqual({
      shipped: ["—", "4 of the 5 missions it needs"],
      lead: ["—", "3 of the 5 shipped missions it needs"],
      cost: ["—", "3 of the 5 shipped missions it needs"],
    });
    expect(Object.values(cards(none)).map((c) => c[1])).toEqual([
      "no missions yet", "no shipped missions yet", "no shipped missions yet",
    ]);
    // Six shipped and two unchecked: what the cost lacks is a price.
    const unpriced = cards(f({ missions: 9, shipped: 6, unchecked: 2, shippedPriced: 0, unmerged: 0 }));
    expect(unpriced.cost).toEqual(["—", "cost known for 0 of 6"]);
    expect(unpriced.shipped[0]).toBe("6");
  });

  it("never says 0 shipped while a merge may be unread (case A)", () => {
    // Six open missions a read of a week ago had covered.
    const six = f({
      missions: 6, opened: 6, shipped: 0, unmerged: 0, withoutMerge: 6, leadMedianSecs: null, shippedPriced: 0,
    });
    expect(cards(six, READING)).toEqual({
      shipped: ["—", "reading merges", "6 opened"],
      lead: ["—", "reading merges"],
      cost: ["—", "reading merges"],
    });
    expect(cards(six, FAILED).shipped).toEqual(["—", "merges not read", "6 opened"]);
    expect(cards(six).shipped).toEqual(["0", "of 6 missions", "6 opened · 0 unmerged"]);
  });

  it("calls nothing unmerged before this visit's read says so (case B)", () => {
    for (const read of [READING, FAILED]) {
      expect(cards(f(), read).shipped).toEqual(["10", "of 12 missions", "11 opened"]);
      expect(cards(f(), read).cost).toEqual(["$1.21", "10 of 10 missions"]);
    }
  });

  it("never shows an unknown cost as $0, and names what it left out", () => {
    const part = f({ shippedPriced: 9, shippedUsd: 10.89, unmerged: 3, unmergedPriced: 1 });
    expect(cards(part).cost).toEqual(["$1.21", "9 of 10 missions", "3 unmerged · $3.10 from 1"]);
    expect(notes(part)).toEqual([
      "1 shipped mission is left out of the cost: part of the spend has no price or was never reported, or none was recorded.",
    ]);
    expect(cards(f({ unmergedPriced: 0, unmergedUsd: 0 })).cost).toContain("1 unmerged · cost unknown");
    expect(notes(f())).toEqual([]);
  });

  it("marks a cost with early-ended replies in it with ≈, as Usage does", () => {
    const early = f({ shippedEstimatedCalls: 2, unmergedEstimatedCalls: 1 });
    expect(cards(early).cost).toEqual(["≈ $1.21", "10 of 10 missions", "1 unmerged · ≈ $3.10"]);
    expect(productionCards(early, LANDED, ONE)[2].title).toContain("Approximate: 3 model calls ended early");
  });

  it("says a crew's cost is its own part", () => {
    const [, , cost] = productionCards(f(), LANDED, { oneProject: true, crew: true });
    expect(cost.notes).toContain("this crew's part");
    expect(cost.title).toContain("What this crew's own runs spent");
    expect(cards(f()).cost).not.toContain("this crew's part");
  });

  it("ends the first definition on what unmerged means", () => {
    expect(productionCards(f(), LANDED, ONE)[0].title).toMatch(/no merged pull request from its own branch\.$/);
  });
});

describe("productionNotes", () => {
  it("tells a failed read from missions no read reaches", () => {
    expect(notes(f(), FAILED)).toEqual([
      "Octopush couldn't read which pull requests merged, so newer merges are missing. It asks GitHub through the gh command line tool.",
      "2 missions may have shipped or not.",
    ]);
    const several = { reading: false, failed: ["atlas", "beacon", "cobalt"] };
    expect(notes(f(), several, { ...ONE, oneProject: false })[0]).toContain("merged in atlas, beacon and cobalt, so");
    const [older] = notes(f({ unchecked: 2 }));
    expect(older).toMatch(/^2 missions may have shipped or not: older than one read of GitHub reaches/);
    expect(older).not.toMatch(/couldn't|gh command/);
  });

  it("claims neither while the read runs", () => {
    expect(notes(f({ unchecked: 2 }), READING)).toEqual([]);
  });

  it("says why there is no comparison when only the period before is unchecked", () => {
    expect(notes(f(), LANDED, ONE, f({ unchecked: 1 }))[0]).toMatch(
      /^No comparison yet\. In the 30 days before, 1 mission may have shipped or not/,
    );
  });

  it("sets apart what no read can settle", () => {
    const outside = f({ outOfReach: 3 });
    expect(notes(outside)).toEqual(["This project isn't on GitHub, so nothing says which of its missions shipped."]);
    expect(notes(outside, LANDED, { ...ONE, oneProject: false })[0]).toMatch(/^3 missions left out: in a project that is closed/);
    expect(cards({ ...none, outOfReach: 3 }).shipped).toEqual(["—", "merges out of reach"]);
  });
});

describe("productionComparison", () => {
  const before = f({ leadMedianSecs: 41 * 3600, shippedUsd: 16, shipped: 7, missions: 9 });

  it("says the change in words", () => {
    expect(against(f(), before)).toBe(
      "Against the 30 days before: faster (1d 4h, was 1d 17h), cheaper ($1.21, was $1.60), more shipped (10, was 7).",
    );
    expect(against(before, f())).toContain("slower (1d 17h, was 1d 4h), costlier ($1.60, was $1.21), fewer shipped");
  });

  it("makes no trend of noise: within a tenth, the two are about the same", () => {
    const [now, then] = [
      f({ leadMedianSecs: 100 * 3600, shippedUsd: 14.4 }),
      f({ leadMedianSecs: 101 * 3600, shippedUsd: 14.3, shipped: 11 }),
    ];
    expect(against(now, then)).toBe(
      "Against the 30 days before: about as fast (4d 4h, was 4d 5h), about the same cost ($1.44, was $1.43), about as many shipped (10, was 11).",
    );
    expect(against(f(), f())).toContain("about as fast (1d 4h), about the same cost ($1.21), about as many shipped (10).");
    expect(against(f({ shipped: 11 }), f({ shipped: 9 }))).toContain("more shipped (11, was 9)");
  });

  it("compares only figures with enough missions in both periods", () => {
    expect(against(f(), f({ shipped: 4, shippedPriced: 4 }))).toBe("Against the 30 days before: more shipped (10, was 4).");
    expect(against(f(), none)).toBeNull();
    expect(against(f(), null)).toBeNull();
  });

  it("waits for the read, and for every mission of both periods", () => {
    expect(against(f(), before, READING)).toBeNull();
    expect(against(f(), before, FAILED)).toBeNull();
    expect(against(f({ unchecked: 1 }), before)).toBeNull();
    expect(against(f(), { ...before, unchecked: 1 })).toBeNull();
    // Missions no read can settle don't hold it back.
    expect(against(f({ outOfReach: 1 }), { ...before, outOfReach: 2 })).not.toBeNull();
  });
});

describe("fmtLead", () => {
  it("reads in the largest units that matter", () => {
    expect([59, 45 * 60, 20 * 3600, 90 * 60, 28 * 3600, 48 * 3600, 300 * 3600].map(fmtLead)).toEqual([
      "1m", "45m", "20h", "1h 30m", "1d 4h", "2d", "12d",
    ]);
  });
});
