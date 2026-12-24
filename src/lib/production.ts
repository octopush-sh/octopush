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

/** Where this visit's read of GitHub stands. Until it lands, a mission with
 *  no recorded merge may have one. */
export interface MergeRead {
  reading: boolean;
  /** The projects that couldn't be read. */
  failed: string[];
}

/** What the figures are of. */
export interface ProductionScope {
  /** One project, or all of them. */
  oneProject: boolean;
  crew: boolean;
}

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
const settled = (read: MergeRead) => !read.reading && read.failed.length === 0;
/** Missions that may have shipped for all this visit knows. */
const unsure = (f: ProductionFigures, read: MergeRead) => (settled(read) ? f.unchecked : f.withoutMerge);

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
const shippedOf = (f: ProductionFigures, read: MergeRead) =>
  f.missions - unsure(f, read) >= MIN_MISSIONS ? `${f.shipped}` : "—";
const leadOf = (f: ProductionFigures) =>
  f.shipped >= MIN_MISSIONS && f.leadMedianSecs !== null ? fmtLead(f.leadMedianSecs) : "—";
const costOf = (f: ProductionFigures) =>
  f.shippedPriced >= MIN_MISSIONS ? usd(f.shippedUsd / f.shippedPriced, f.shippedEstimatedCalls) : "—";

/** Why a figure of `n` missions is "—". */
function why(n: number, what: string, f: ProductionFigures, read: MergeRead): string {
  if (n > 0) return `${n} of the ${MIN_MISSIONS} ${what} it needs`;
  if (f.missions === 0 && f.outOfReach > 0) return "merges out of reach";
  if (unsure(f, read) > 0) return read.reading ? "reading merges" : "merges not read";
  return `no ${what} yet`;
}

/** What the missions archived with no merge cost, on a line of its own: once
 *  this visit's read says they didn't merge. */
function unmergedSpend(f: ProductionFigures, read: MergeRead): string[] {
  if (!settled(read) || f.unmerged === 0 || f.missions < MIN_MISSIONS) return [];
  if (f.unmergedPriced === 0) return [`${f.unmerged} unmerged · cost unknown`];
  const part = f.unmergedPriced < f.unmerged ? ` from ${f.unmergedPriced}` : "";
  return [`${f.unmerged} unmerged · ${usd(f.unmergedUsd, f.unmergedEstimatedCalls)}${part}`];
}

function shippedNotes(f: ProductionFigures, read: MergeRead, shown: boolean): string[] {
  const unmerged = settled(read) ? ` · ${f.unmerged} unmerged` : "";
  if (shown) return [`of ${missions(f.missions)}`, `${f.opened} opened${unmerged}`];
  if (f.missions < MIN_MISSIONS) return [why(f.missions, "missions", f, read)];
  return [read.reading ? "reading merges" : "merges not read", `${f.opened} opened`];
}

function costNotes(f: ProductionFigures, read: MergeRead, shown: boolean): string[] {
  if (shown) return [`${f.shippedPriced} of ${missions(f.shipped)}`];
  if (f.shipped < MIN_MISSIONS) return [why(f.shipped, "shipped missions", f, read)];
  return [`cost known for ${f.shippedPriced} of ${f.shipped}`];
}

export function productionCards(f: ProductionFigures, read: MergeRead, scope: ProductionScope): ProductionCard[] {
  const [shipped, lead, cost] = [shippedOf(f, read), leadOf(f), costOf(f)];
  const estimated = estimatedCostNote(f.shippedEstimatedCalls + f.unmergedEstimatedCalls);
  return [
    {
      key: "shipped",
      label: "Shipped",
      value: shipped,
      notes: shippedNotes(f, read, shipped !== "—"),
      title:
        "Missions whose pull request merged in this period, of those opened, merged or archived in it. Reviews, spikes and tests ship nothing, so they aren't counted, and a deleted mission no longer is. Unmerged: archived with no merged pull request from its own branch.",
    },
    {
      key: "lead",
      label: "Lead time",
      value: lead,
      notes:
        lead === "—"
          ? [why(f.shipped, "shipped missions", f, read)]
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
      notes: [...costNotes(f, read, cost !== "—"), ...(scope.crew ? ["this crew's part"] : []), ...unmergedSpend(f, read)],
      title: [
        scope.crew
          ? "What this crew's own runs spent on the shipped missions it ran in, divided by their number: Talk, terminals and other crews are left out."
          : "Everything recorded on the shipped missions, divided by their number.",
        "Work your Claude plan covers counts at API rates, as in Usage. A mission with any spend that is unpriced or was never reported is left out. What the unmerged ones cost stands apart.",
        estimated,
      ]
        .filter(Boolean)
        .join(" "),
    },
  ];
}

const list = (names: string[]) =>
  names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;

/** What the figures leave out or can't tell, one sentence each. */
export function productionNotes(
  m: ProductionMetrics,
  read: MergeRead,
  scope: ProductionScope & { before: string },
): string[] {
  const { current: f, previous } = m;
  const out: string[] = [];
  const mayHave = (n: number) => `${missions(n)} may have shipped or not`;
  const older = "older than one read of GitHub reaches. Octopush asks about 20 such missions each time you open the Logbook";
  if (read.failed.length > 0) {
    const where = scope.oneProject ? "" : ` in ${list(read.failed)}`;
    out.push(
      `Octopush couldn't read which pull requests merged${where}, so newer merges are missing. It asks GitHub through the gh command line tool.`,
    );
    if (f.withoutMerge > 0) out.push(`${mayHave(f.withoutMerge)}.`);
  } else if (!read.reading && f.unchecked > 0) {
    out.push(`${mayHave(f.unchecked)}: ${older}.`);
  } else if (!read.reading && previous && previous.unchecked > 0) {
    out.push(`No comparison yet. In the ${scope.before} before, ${mayHave(previous.unchecked)}: ${older}.`);
  }
  if (f.outOfReach > 0) {
    out.push(
      scope.oneProject
        ? "This project isn't on GitHub, so nothing says which of its missions shipped."
        : `${missions(f.outOfReach)} left out: in a project that is closed or isn't on GitHub, where nothing says what shipped.`,
    );
  }
  const unknown = f.shipped - f.shippedPriced;
  if (unknown > 0) {
    out.push(
      `${unknown} shipped ${unknown === 1 ? "mission is" : "missions are"} left out of the cost: part of the spend has no price or was never reported, or none was recorded.`,
    );
  }
  return out;
}

/** The change against the period before, in words. Only figures that rest on
 *  enough missions in both periods, and none until every mission of both can
 *  be told shipped from not. */
export function productionComparison(m: ProductionMetrics, read: MergeRead, before: string): string | null {
  const { current: now, previous: then } = m;
  if (!then || !settled(read) || now.unchecked > 0 || then.unchecked > 0) return null;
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
  compare((f) => shippedOf(f, read), (f) => f.shipped, ["more shipped", "fewer shipped", "about as many shipped"]);
  return clauses.length > 0 ? `Against the ${before} before: ${clauses.join(", ")}.` : null;
}
