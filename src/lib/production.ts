// What the production metrics say (#1869): which figures rest on enough
// missions to be shown, and each one in words. The counts come from
// `production.rs`; what every figure means is in docs/FEATURES.md.
import { formatUsd } from "./cost";
import type { ProductionFigures, ProductionMetrics } from "./types";

/** Fewer missions than this and a figure is "—". */
export const MIN_MISSIONS = 5;

export interface ProductionCard {
  key: "shipped" | "lead" | "firstPass" | "cost";
  label: string;
  value: string;
  /** Its count first, then what stands beside it. */
  notes: string[];
  /** How it is computed. */
  title: string;
}

const missions = (n: number) => `${n} ${n === 1 ? "mission" : "missions"}`;

/** A lead time: `45m` · `20h` · `1d 4h` · `12d`. */
export function fmtLead(secs: number): string {
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return mins % 60 ? `${hours}h ${mins % 60}m` : `${hours}h`;
  const [d, h] = [Math.floor(hours / 24), hours % 24];
  return h && d < 10 ? `${d}d ${h}h` : `${d}d`;
}

/** Why a figure is "—": too few of what it counts, or none known to have
 *  shipped only because nobody could read the merges. */
function tooFew(n: number, what: string, unchecked = 0): string {
  if (n > 0) return `${n} of the ${MIN_MISSIONS} ${what} it needs`;
  return unchecked > 0 ? "merges not read" : `no ${what} yet`;
}

/** The figures as shown, "—" for one that rests on fewer than five missions. */
const shippedOf = (f: ProductionFigures) => (f.missions - f.unchecked >= MIN_MISSIONS ? `${f.shipped}` : "—");
const leadOf = (f: ProductionFigures) =>
  f.shipped >= MIN_MISSIONS && f.leadMedianSecs !== null ? fmtLead(f.leadMedianSecs) : "—";
const firstPassOf = (f: ProductionFigures) =>
  f.crewed >= MIN_MISSIONS ? `${Math.round((100 * f.firstPass) / f.crewed)}%` : "—";
const costOf = (f: ProductionFigures) =>
  f.shippedPriced >= MIN_MISSIONS ? formatUsd(f.shippedUsd / f.shippedPriced) : "—";

/** What the missions archived with no merge cost, on a line of its own. */
function unmergedSpend(f: ProductionFigures): string[] {
  if (f.unmerged === 0 || f.missions < MIN_MISSIONS) return [];
  if (f.unmergedPriced === 0) return [`${f.unmerged} unmerged · cost unknown`];
  const part = f.unmergedPriced < f.unmerged ? ` from ${f.unmergedPriced}` : "";
  return [`${f.unmerged} unmerged · ${formatUsd(f.unmergedUsd)}${part}`];
}

export function productionCards(f: ProductionFigures): ProductionCard[] {
  const [shipped, lead, firstPass, cost] = [shippedOf(f), leadOf(f), firstPassOf(f), costOf(f)];
  return [
    {
      key: "shipped",
      label: "Shipped",
      value: shipped,
      notes:
        f.missions < MIN_MISSIONS
          ? [tooFew(f.missions, "missions")]
          : shipped === "—"
            ? ["merges not read", `${f.opened} opened`]
            : [`of ${missions(f.missions)}`, `${f.opened} opened · ${f.unmerged} unmerged`],
      title:
        "Missions whose pull request merged in this period, of those opened, merged or archived in it. Unmerged: archived with no merged pull request. Reviews, spikes and tests ship nothing, so they aren't counted.",
    },
    {
      key: "lead",
      label: "Lead time",
      value: lead,
      notes:
        lead === "—"
          ? [tooFew(f.shipped, "shipped missions", f.unchecked)]
          : [`median of ${missions(f.shipped)}`, `p90 ${fmtLead(f.leadP90Secs ?? 0)}`],
      title:
        "From the moment a mission was created to its first merge: half took less than the median, nine in ten less than the p90.",
    },
    {
      key: "firstPass",
      label: "First pass",
      value: firstPass,
      notes:
        firstPass === "—"
          ? [tooFew(f.crewed, "crew missions", f.unchecked)]
          : [`${f.firstPass} of ${missions(f.crewed)}`, `${(f.sendBacks / f.crewed).toFixed(1)} loops a mission`],
      title:
        "Shipped missions a crew worked on where neither a review nor you sent finished work back with notes. Each time that happened is one loop.",
    },
    {
      key: "cost",
      label: "Cost per change",
      value: cost,
      notes: [
        cost === "—" ? tooFew(f.shippedPriced, "priced missions", f.unchecked) : `${f.shippedPriced} of ${missions(f.shipped)}`,
        ...unmergedSpend(f),
      ],
      title:
        "Everything spent on the shipped missions, divided by their number. Work your Claude plan covers counts at API rates, as in Usage. A mission with unpriced spend is left out. What the unmerged ones cost stands apart.",
    },
  ];
}

/** What the figures leave out, one sentence each. */
export function productionNotes(f: ProductionFigures): string[] {
  const out: string[] = [];
  if (f.unchecked > 0) {
    const it = f.unchecked === 1;
    out.push(
      `${missions(f.unchecked)} may have shipped or not: Octopush hasn't been able to read whether ${it ? "its pull request" : "their pull requests"} merged. It asks GitHub through the gh command line tool.`,
    );
  }
  const unknown = f.shipped - f.shippedPriced;
  if (unknown > 0) {
    out.push(
      `${unknown} shipped ${unknown === 1 ? "mission is" : "missions are"} left out of the cost: part of the spend has no price, or none was recorded.`,
    );
  }
  return out;
}

/** The change against the period before, in words. Only figures that rest on
 *  enough missions in both periods, and none while a mission of either can't
 *  be told shipped from not. */
export function productionComparison(m: ProductionMetrics, before: string): string | null {
  const { current: now, previous: then } = m;
  if (!then || now.unchecked > 0 || then.unchecked > 0) return null;
  const clauses: string[] = [];
  const compare = (of: (f: ProductionFigures) => string, raw: (f: ProductionFigures) => number, [up, down, same]: string[]) => {
    const [a, b] = [of(now), of(then)];
    if (a === "—" || b === "—") return;
    clauses.push(a === b ? `${same} (${a})` : `${raw(now) > raw(then) ? up : down} (${a}, was ${b})`);
  };
  compare(leadOf, (f) => f.leadMedianSecs ?? 0, ["slower", "faster", "as fast"]);
  compare(costOf, (f) => f.shippedUsd / f.shippedPriced, ["costlier", "cheaper", "the same cost"]);
  compare(firstPassOf, (f) => f.firstPass / f.crewed, ["more first passes", "fewer first passes", "as many first passes"]);
  compare(shippedOf, (f) => f.shipped, ["more shipped", "fewer shipped", "as many shipped"]);
  return clauses.length > 0 ? `Against the ${before} before: ${clauses.join(", ")}.` : null;
}
