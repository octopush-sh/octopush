// What the production metrics say (#1869): which figures rest on enough
// missions to be shown, and each one in words. The counts come from
// `production.rs`; what every figure means is in docs/FEATURES.md.
import { estimatedCostNote, formatUsd } from "./cost";
import type { ProductionFigures, ProductionMetrics } from "./types";

/** Fewer missions than this and a figure is "—". */
export const MIN_MISSIONS = 5;
/** Fewer than this and "nine in ten" says nothing. */
export const MIN_P90 = 10;
/** Closer than this to the period before, the two are about the same. */
const ABOUT_THE_SAME = 0.1;

/** What isn't in any cost, on screen and in its definition. */
export const UNMETERED = "Other agents than Claude Code in a terminal aren't metered.";

export interface ProductionCard {
  key: "shipped" | "lead" | "cost";
  label: string;
  value: string;
  /** Its count first, then what stands beside it. */
  notes: string[];
  /** How it is computed. */
  title: string;
}

const missions = (n: number) => `${n} ${n === 1 ? "mission" : "missions"}`;
/** Missions that may have shipped or not. `reading`, here and below, is while
 *  this visit's read of GitHub runs: until it lands, any mission with no
 *  recorded merge may have one. */
const unsure = (f: ProductionFigures, reading: boolean) => (reading ? f.withoutMerge : f.notKnown);

/** A lead time: `45m` · `20h` · `1d 4h` · `12d`. */
export function fmtLead(secs: number): string {
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return mins % 60 ? `${hours}h ${mins % 60}m` : `${hours}h`;
  const [d, h] = [Math.floor(hours / 24), hours % 24];
  return h && d < 10 ? `${d}d ${h}h` : `${d}d`;
}

/** Dollars, "≈" when some of its calls may be estimates, as Usage marks them. */
const usd = (n: number, estimatedCalls: number) => `${estimatedCalls > 0 ? "≈ " : ""}${formatUsd(n)}`;

/** The figures as shown, "—" for one that rests on fewer than five missions. */
const shippedOf = (f: ProductionFigures, reading: boolean) =>
  f.missions - unsure(f, reading) >= MIN_MISSIONS ? `${f.shipped}` : "—";
const leadOf = (f: ProductionFigures) =>
  f.shipped >= MIN_MISSIONS && f.leadMedianSecs !== null ? fmtLead(f.leadMedianSecs) : "—";
const costOf = (f: ProductionFigures) =>
  f.shippedPriced >= MIN_MISSIONS ? usd(f.shippedUsd / f.shippedPriced, f.shippedEstimatedCalls) : "—";

/** Why a figure that rests on `n` missions is "—". */
function why(n: number, what: string, f: ProductionFigures, reading: boolean): string {
  if (reading && f.withoutMerge > 0) return "reading merges";
  if (n > 0) return `${n} of the ${MIN_MISSIONS} ${what} it needs`;
  return unsure(f, reading) > 0 ? "merges not known" : `no ${what} yet`;
}

/** What the missions archived with no merge cost, on a line of its own: once
 *  this visit's read says they didn't merge. */
function unmergedSpend(f: ProductionFigures, reading: boolean): string[] {
  if (reading || f.unmerged === 0 || f.missions < MIN_MISSIONS) return [];
  if (f.unmergedPriced === 0) return [`${f.unmerged} unmerged · cost unknown`];
  const part = f.unmergedPriced < f.unmerged ? ` from ${f.unmergedPriced}` : "";
  return [`${f.unmerged} unmerged · ${usd(f.unmergedUsd, f.unmergedEstimatedCalls)}${part}`];
}

function shippedNotes(f: ProductionFigures, reading: boolean, shown: boolean): string[] {
  const parts = [`${f.opened} opened`];
  if (!reading && (f.unmerged > 0 || f.notKnown === 0)) parts.push(`${f.unmerged} unmerged`);
  if (!reading && f.notKnown > 0) parts.push(`${f.notKnown} not known`);
  const first = shown ? `of ${missions(f.missions)}` : why(f.missions - unsure(f, reading), "missions", f, reading);
  return f.missions > 0 ? [first, parts.join(" · ")] : [first];
}

function costNotes(f: ProductionFigures, reading: boolean, shown: boolean): string[] {
  if (shown) return [`${f.shippedPriced} of ${missions(f.shipped)}`];
  if (f.shipped < MIN_MISSIONS) return [why(f.shipped, "shipped missions", f, reading)];
  return [`cost known for ${f.shippedPriced} of ${f.shipped}`];
}

/** The three figures. `crew`: only what one crew did. */
export function productionCards(f: ProductionFigures, reading: boolean, crew: boolean): ProductionCard[] {
  const [shipped, lead, cost] = [shippedOf(f, reading), leadOf(f), costOf(f)];
  const estimated = estimatedCostNote(f.shippedEstimatedCalls + f.unmergedEstimatedCalls);
  return [
    {
      key: "shipped",
      label: "Shipped",
      value: shipped,
      notes: shippedNotes(f, reading, shipped !== "—"),
      title:
        "Missions whose pull request merged in this period, of those opened, merged or archived in it. Reviews, spikes and tests ship nothing, so they aren't counted, and a deleted mission no longer is. Unmerged: archived with no merged pull request from its own branch.",
    },
    {
      key: "lead",
      label: "Lead time",
      value: lead,
      notes:
        lead === "—"
          ? [why(f.shipped, "shipped missions", f, reading)]
          : [
              `median of ${missions(f.shipped)}`,
              f.shipped >= MIN_P90 ? `p90 ${fmtLead(f.leadP90Secs ?? 0)}` : `p90 needs ${MIN_P90} missions`,
            ],
      title:
        "From the moment a mission was created to its first merge, nights included. The median is the one in the middle; nine in ten took the p90 or less.",
    },
    {
      key: "cost",
      label: "Cost per change",
      value: cost,
      notes: [...costNotes(f, reading, cost !== "—"), ...(crew ? ["this crew's part"] : []), ...unmergedSpend(f, reading)],
      title: [
        crew
          ? "What this crew's own runs spent on the shipped missions it ran in, divided by their number: Talk, terminals and other crews are left out."
          : `Everything recorded on the shipped missions, divided by their number. ${UNMETERED}`,
        "Work your Claude plan covers counts at API rates, as in Usage. A mission with any spend that is unpriced or was never reported is left out. What the unmerged ones cost stands apart.",
        estimated,
      ]
        .filter(Boolean)
        .join(" "),
    },
  ];
}

const list = (names: string[]) => {
  const shown = names.length > 4 ? [...names.slice(0, 3), `${names.length - 3} more`] : names;
  return shown.length < 2 ? shown.join("") : `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}`;
};

const WHY = {
  closed: "closed",
  notOnGithub: "not on GitHub",
  failed: "gh couldn't read it",
  unfinished: "not every merge was read",
};

/** What the figures leave out or can't tell, one sentence each. */
export function productionNotes({ current: f, leftOut }: ProductionMetrics, reading: boolean, crew: boolean): string[] {
  const out: string[] = [];
  if (!reading && leftOut.length > 0) {
    const which = f.notKnown > 0 ? missions(f.notKnown) : "Earlier missions";
    out.push(`${which} may have shipped or not, in ${list(leftOut.map((p) => `${p.name} (${WHY[p.why]})`))}.`);
  }
  const unknown = f.shipped - f.shippedPriced;
  if (unknown > 0) {
    out.push(
      `${unknown} shipped ${unknown === 1 ? "mission is" : "missions are"} left out of the cost: part of the spend has no price or was never reported, or none was recorded.`,
    );
  }
  if (!crew) out.push(UNMETERED);
  return out;
}

/** The change against the period before, in words. Only figures that rest on
 *  enough missions in both periods, and none until this visit's read lands. A
 *  project with missions nobody can place is in neither period. */
export function productionComparison(m: ProductionMetrics, reading: boolean, before: string): string | null {
  if (!m.compared || reading) return null;
  const { now, before: then } = m.compared;
  const clauses: string[] = [];
  const compare = (shown: (f: ProductionFigures) => string, raw: (f: ProductionFigures) => number, [up, down, same]: string[]) => {
    const [a, b] = [shown(now), shown(then)];
    if (a === "—" || b === "—") return;
    const change = raw(now) - raw(then);
    const word = Math.abs(change) <= ABOUT_THE_SAME * raw(then) ? same : change > 0 ? up : down;
    clauses.push(a === b ? `${word} (${a})` : `${word} (${a}, was ${b})`);
  };
  compare(leadOf, (f) => f.leadMedianSecs ?? 0, ["slower", "faster", "about as fast"]);
  compare(costOf, (f) => f.shippedUsd / f.shippedPriced, ["costlier", "cheaper", "about the same cost"]);
  compare((f) => shippedOf(f, false), (f) => f.shipped, ["more shipped", "fewer shipped", "about as many shipped"]);
  const without = m.leftOut.length > 0 ? `, without ${list(m.leftOut.map((p) => p.name))}` : "";
  return clauses.length > 0 ? `Against the ${before} before${without}: ${clauses.join(", ")}.` : null;
}
