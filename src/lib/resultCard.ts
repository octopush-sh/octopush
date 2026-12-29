// The result card (#1321, slice A2 of #1310): what a build ends with, and the
// one way to look at it. Pure: which recipe the card offers, whether one click
// may run it, the copy, the window's URL and the receipt's rows. The card adds
// no trust path of its own: it runs only what the "Open it" engine (#1312)
// already lets run, and sends everything else through its dialog.

import type { Run, RunStage } from "./ipc";
import { formatUsd } from "./cost";
import { diffHeaderPath } from "./gitPath";
import { downloadsFirst, recipeChoices, recipeOrigin, sameRecipe, type RecipeKind, type RecipeReport, type RunRecipe } from "./runRecipe";

/** The recipe the card offers: the dialog's first choice (the one chosen in
 *  Octopush, else the one the project's template promised (#1320), else the
 *  first inferred, else the repo's suggestion, else the `unknown` one). */
export function primaryRecipe(report: RecipeReport | null): RunRecipe | null {
  if (!report) return null;
  return recipeChoices(report)[0] ?? null;
}

/**
 * Whether one click on the card may run `recipe`, and why: `kept` when it is
 * the one the user chose in Octopush and nothing it runs changed since
 * (`report.saved`), `automatic` for a static page, which runs no command (the
 * read-only loopback preview). `null` sends it through the "Open it" dialog,
 * with every script and setting shown. A repo's suggestion is never either,
 * and neither is a recipe that downloads, kept or not.
 */
export function oneClick(recipe: RunRecipe | null, report: RecipeReport | null): "kept" | "automatic" | null {
  if (!recipe || !report || recipe.kind === "unknown") return null;
  if (recipeOrigin(recipe, report) === "suggested") return null;
  // A recipe that downloads shows its confirm step every time (#1314).
  if (downloadsFirst(recipe)) return null;
  if (report.saved && sameRecipe(recipe, report.saved)) return "kept";
  if (recipe.kind === "static") return "automatic";
  return null;
}

/** Whether the card serves `recipe` without a click: a static page on one
 *  click's terms (#1318's exception: it runs no command). */
export function servesWithoutClick(recipe: RunRecipe | null, report: RecipeReport | null): boolean {
  return recipe?.kind === "static" && oneClick(recipe, report) !== null;
}

/** The window's upright-serif CTA, per kind. */
export function windowCta(kind: RecipeKind): string {
  switch (kind) {
    case "static":
      return "Serve it again";
    case "web-dev":
      return "Start it";
    case "cli":
      return "Run it";
    case "tests":
      return "Run its tests";
    default:
      return "Tell it how to run it";
  }
}

/** The template a project was made from (#1320), as the receipt's first
 *  clause names it: the template's own "ends with", and whether the build
 *  kept it, which is when the card offers the template's recipe. `null` with
 *  no template, or when the card offers another recipe the user chose. */
export function templatePromise(
  report: RecipeReport | null,
  recipe: RunRecipe | null,
): { name: string; endsWith: string; kind: RecipeKind | null; kept: boolean; why: string | null } | null {
  const t = report?.template;
  if (!report || !t?.endsWith) return null;
  const kind = t.kind ?? null;
  if (report.expected) {
    if (!recipe || !sameRecipe(recipe, report.expected)) return null;
    return { name: t.name, endsWith: t.endsWith, kind, kept: true, why: null };
  }
  return { name: t.name, endsWith: t.endsWith, kind, kept: false, why: report.expectedMismatch ?? null };
}

/** What the receipt says when the build doesn't end the way its template
 *  promised: the recipe Octopush found instead, by its own label ("Vite dev
 *  server"). When that recipe is of the promised kind (a page, but in
 *  `docs/`; a server, but on Express), naming it would read as the promise
 *  kept, so the row gives the reason it wasn't instead. */
export function templateMissed(recipe: RunRecipe | null, promisedKind: RecipeKind | null, why: string | null): string {
  if (!recipe || recipe.kind === "unknown") return "Octopush found no way to run what the crew built";
  if (promisedKind && recipe.kind === promisedKind) return why ?? "it isn't run the way the template said";
  return `the crew built something else: ${recipe.label}`;
}

/** The receipt's "Ends with" value: what the build ends with, by its kind. */
export function endsWith(kind: RecipeKind): string {
  switch (kind) {
    case "static":
      return "a page you can open";
    case "web-dev":
      return "a dev server you can start";
    case "cli":
      return "a command line you can run";
    case "tests":
      return "tests you can run";
    default:
      return "nothing Octopush can run yet";
  }
}

/** How the Recent list names what a kept recipe opens as. */
export function opensAs(kind: RecipeKind): string {
  switch (kind) {
    case "static":
      return "a page";
    case "web-dev":
      return "a dev server";
    case "cli":
      return "a command line";
    case "tests":
      return "its tests";
    default:
      return "nothing yet";
  }
}

/** What Octopush looked for, said plainly when it found nothing. */
export const LOOKED_FOR = "looked for · an index.html · a dev script with a known framework · a declared program · a test script";

/** `kept today`, `kept yesterday`, `kept 3 days ago`, `kept on 2 Nov`, or
 *  `kept` when the time isn't known (a choice made before it was recorded). */
export function keptWhen(keptAtSecs: number | null | undefined, now: Date = new Date()): string {
  if (keptAtSecs == null || !Number.isFinite(keptAtSecs) || keptAtSecs <= 0) return "kept";
  const at = new Date(keptAtSecs * 1000);
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((day(now) - day(at)) / 86_400_000);
  if (days <= 0) return "kept today";
  if (days === 1) return "kept yesterday";
  if (days < 7) return `kept ${days} days ago`;
  const month = at.toLocaleString("en-US", { month: "short" });
  return `kept on ${at.getDate()} ${month}`;
}

/** The query the preview server answers with its window policy
 *  (`run_recipe::preview::WINDOW_QUERY`). */
export const WINDOW_QUERY = "octopush-window=1";

/**
 * The URL the window frames for a preview at `url` on `port`, or `null` when
 * it isn't the workspace's own loopback preview: `http://127.0.0.1:<port>`,
 * nothing else. The query asks the server for the window's policy (no
 * scripts; styles, images, fonts and media from the preview only).
 */
export function windowUrl(url: string, port: number): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1" || parsed.port !== String(port)) return null;
  if (parsed.username || parsed.password) return null;
  parsed.hash = "";
  parsed.search = WINDOW_QUERY;
  return parsed.toString();
}

/** The window's caption for a page it shows. */
export function windowCaption(port: number): string {
  return `127.0.0.1:${port} · live · scripts are off in this window`;
}

/**
 * Whether a Direct run is at its end: every stage done (the run completed),
 * or every stage done but the last, which ran and waits at its gate. One held
 * before it started (a budget, a possible secret, files two stages changed)
 * has its own pane. Only at the end does the card replace the focus pane.
 */
export function runAtEnd(run: Run | null | undefined, stages: RunStage[]): boolean {
  if (!run || stages.length === 0) return false;
  if (run.status === "aborted" || run.status === "failed" || run.status === "draft") return false;
  const ordered = [...stages].sort((a, b) => a.position - b.position);
  const last = ordered[ordered.length - 1];
  const rest = ordered.slice(0, -1);
  if (!rest.every((s) => s.status === "done")) return false;
  if (run.status === "completed") return last.status === "done";
  return last.status === "awaiting_checkpoint" && last.startedAt != null;
}

/** How many files the build changed, from the latest stage's worktree diff
 *  (cumulative when it finished). `null` when no stage kept one. */
export function diffFileCount(stages: RunStage[]): number | null {
  const ordered = [...stages].sort((a, b) => b.position - a.position);
  const snapshot = ordered.find((s) => typeof s.diffSnapshot === "string" && s.diffSnapshot.length > 0)?.diffSnapshot;
  if (!snapshot) return null;
  const files = new Set<string>();
  for (const line of snapshot.split("\n")) {
    const path = diffHeaderPath(line);
    if (path !== null) files.add(path);
  }
  return files.size;
}

/** `7 files`, `1 file`. */
export function filesWord(n: number): string {
  return n === 1 ? "1 file" : `${n} files`;
}

/** One receipt row: a clause, its value, and how it came out. */
export interface ReceiptRow {
  label: string;
  value: string;
  how: string;
  tone: "kept" | "warning" | "plain";
  title?: string;
}

/** The receipt's "At most" row: what the run spent against its budget, with
 *  the stages and review loops it took. Never a figure the run didn't give:
 *  spend the budget can't see (an unpriced model, usage not reported) says so. */
export function costRow(run: Run, stages: RunStage[]): ReceiptRow {
  const spent = formatUsd(run.costUsd);
  const loops = stages.reduce((n, s) => n + (s.loopTargetPosition != null ? s.loopIterations : 0), 0);
  const ran = stages.filter((s) => s.status === "done" || s.status === "awaiting_checkpoint").length;
  const shape = `${ran} ${ran === 1 ? "stage" : "stages"} · ${loops} review ${loops === 1 ? "loop" : "loops"}`;
  const blind = stages.some((s) => s.unpricedModel || s.usageUnreported);
  const value = run.budgetUsd != null ? `${spent} of ${formatUsd(run.budgetUsd)}` : `${spent} · no budget was set`;
  if (blind) {
    return {
      label: "At most",
      value,
      how: `${shape} · a stage's spend isn't priced, so the total is incomplete`,
      tone: "warning",
    };
  }
  if (run.budgetUsd != null && run.costUsd > run.budgetUsd) {
    return { label: "At most", value, how: `${shape} · over the budget`, tone: "warning" };
  }
  return { label: "At most", value, how: `✓ ${shape}`, tone: run.budgetUsd != null ? "kept" : "plain" };
}

/**
 * The receipt's "Ran in" row: the mission's sandbox (as it is set now: a
 * change applies from the next stage) and the gates the run stopped at.
 * `execIsolation` is the mission's Execution axis (`sandbox` / `none`),
 * `gitIsolation` its git axis for a run a Routine dispatched (`readonly`
 * forces its sandbox), else `null`; both `null` when the workspace has no
 * mission, and then the row says it isn't known.
 */
export function placeRow(
  stages: RunStage[],
  execIsolation: string | null,
  gitIsolation: string | null,
): ReceiptRow {
  const known = execIsolation != null || gitIsolation != null;
  const sandboxed = execIsolation === "sandbox" || gitIsolation === "readonly";
  const value = !known ? "not known for this workspace" : sandboxed ? "a sandbox for writes" : "this Mac, without a sandbox";
  const gates = stages.filter((s) => s.checkpoint);
  const approved = gates.filter((s) => s.status === "done").length;
  const waiting = gates.some((s) => s.status === "awaiting_checkpoint");
  const refused = stages.reduce((n, s) => n + (s.refusedCalls ?? 0), 0);
  let how =
    gates.length === 0
      ? "no gates: it didn't stop for you"
      : waiting
        ? `${approved} of ${gates.length} ${gates.length === 1 ? "gate" : "gates"} approved · the last waits for you`
        : approved === gates.length
          ? "✓ you approved each gate"
          : `${approved} of ${gates.length} ${gates.length === 1 ? "gate" : "gates"} approved`;
  if (refused > 0) how += ` · ${refused} tool ${refused === 1 ? "call" : "calls"} refused`;
  return {
    label: "Ran in",
    value,
    how,
    tone: how.startsWith("✓") ? "kept" : "plain",
    title: known ? "The mission's sandbox as it is set now. A change applies from the next stage." : undefined,
  };
}

/** The crew's own lists from the README its Verify stage wrote: what it
 *  checked, and what it didn't. Verbatim; empty when it wrote none. */
export interface CrewNotes {
  checked: string[];
  notChecked: string[];
}

const MAX_NOTES = 6;
const MAX_NOTE = 200;

/** The list a README heading opens, if it is one of the crew's two. */
function noteList(heading: string): keyof CrewNotes | null {
  const h = heading.toLowerCase();
  if (!/verif|check|tested/.test(h)) return null;
  if (/\bnot\b|n't|cannot|unverified|unchecked|untested|left out/.test(h)) return "notChecked";
  return "checked";
}

/** The crew's two lists in `readme` (Markdown): the bullet items under a
 *  heading that says what was verified or checked, and under one that says
 *  what wasn't. At most six each, each at most 200 characters. Pure. */
export function crewNotes(readme: string): CrewNotes {
  const notes: CrewNotes = { checked: [], notChecked: [] };
  let list: keyof CrewNotes | null = null;
  for (const raw of readme.split("\n")) {
    const line = raw.trim();
    const heading = /^#{1,6}\s+(.+?)\s*#*$/.exec(line);
    if (heading) {
      list = noteList(heading[1]);
      continue;
    }
    if (!list) continue;
    const item = /^(?:[-*+]|\d+[.)])\s+(.+)$/.exec(line);
    if (!item) continue;
    const text = item[1].trim();
    if (!text || notes[list].length >= MAX_NOTES) continue;
    notes[list].push(text.length > MAX_NOTE ? `${text.slice(0, MAX_NOTE - 1)}…` : text);
  }
  return notes;
}

/** A brief's first line, for the card's title. */
export function briefTitle(task: string): string {
  const first = task.split("\n").find((l) => l.trim())?.trim() ?? "";
  return first.length > 120 ? `${first.slice(0, 119)}…` : first;
}
