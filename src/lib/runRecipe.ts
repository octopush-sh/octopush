// Run recipes (#1310, slice A): how Octopush would let you see what a
// workspace builds. The backend infers them (`src-tauri/src/run_recipe`);
// this file holds their wire types and the pure copy the "Open it" dialog
// shows, so the dialog renders the line that will run, not a paraphrase.

export type RecipeKind = "static" | "web-dev" | "cli" | "tests" | "unknown";

/** `"workspace"`: the workspace's own port (#1219); else a fixed one. */
export type RecipePort = number | "workspace";

/** One way to see what a workspace builds (`run_recipe::Recipe`). */
export interface RunRecipe {
  kind: RecipeKind;
  label: string;
  /** What it runs (web-dev, cli, tests); may name `$OCTOPUSH_PORT`. */
  command?: string;
  /** The page a static site opens on, relative to `cwd`. */
  target?: string;
  /** Its folder, relative to the workspace root (`.` for the root). */
  cwd: string;
  port?: RecipePort;
  /** An install step that runs first, only with the user's yes. */
  setup?: string;
  /** What it was inferred from, one short line each. */
  evidence: string[];
  /** What its line runs that the line doesn't show: each package script it
   *  reaches, `name: body` (followed through the scripts they call, with
   *  `pre`/`post` and install hooks), and each project file, `runs <file>`. */
  alsoRuns?: string[];
  /** It runs a project file: what it does is up to that code. */
  runsProjectCode?: boolean;
  /** The package manager's settings its line reads, secrets redacted. */
  reads?: string[];
  /** It reaches a package manager: the user's own global settings apply too, unread. */
  usesPackageManager?: boolean;
  /** What its lines may fetch from the network before or while they run, in
   *  words (#1314). A recipe that downloads always goes through the dialog. */
  downloads?: string[];
  /** The fingerprint of what it runs as the report showed it: start and save
   *  send it back and are refused when the project changed since. */
  print?: string;
}

/** What start and save answer when the project changed since the report. */
export const CHANGED_SINCE = "The project changed since you looked; review it again.";

/** The mode, sandbox and ship-nothing posture a recipe would run under. */
export interface RecipePosture {
  mode: string;
  sandboxed: boolean;
  shipsNothing: boolean;
}

/** What `run_recipes` reads for the dialog. */
export interface RecipeReport {
  /** The recipe the user chose in Octopush (the app keeps its fingerprint). */
  saved: RunRecipe | null;
  /** The repo's own `.octopush/run.json`, never chosen here (or changed since). */
  suggested: RunRecipe | null;
  /** For a suggestion chosen here before: what changed since, `- ` / `+ ` lines. */
  changed?: string[];
  /** Chosen here, but what it runs can't be fully resolved: it asks every time. */
  chosenUnresolved?: boolean;
  /** Why `.octopush/run.json` couldn't be read, when it couldn't. */
  savedError: string | null;
  inferred: RunRecipe[];
  ports: { base: number; count: number } | null;
  /** A static preview the workspace serves now. */
  preview: { url: string; port: number } | null;
  posture: RecipePosture | null;
  /** The recipe the project's template promised (#1320), when the tree as
   *  built runs it that way. Never chosen: only the user's yes saves it. */
  expected?: RunRecipe | null;
  /** Why the template's recipe isn't offered, in one line, when it isn't. */
  expectedMismatch?: string | null;
  /** The template the project was made from (#1320), kept or not: what the
   *  result card's "Ends with" names. */
  template?: { id: string; name: string; endsWith: string | null; kind?: RecipeKind } | null;
}

/** How `start_run_recipe` came out. */
export type RecipeOutcome =
  | { outcome: "serving"; url: string; port: number }
  | {
      outcome: "started";
      threadId: string;
      procId: string;
      port: number;
      running: boolean;
      exitCode: number | null;
      output: string;
    }
  | { outcome: "ran"; ok: boolean; stopped: boolean; output: string }
  | { outcome: "refused"; message: string };

export const RUN_FILE = ".octopush/run.json";

/** What a recent project's kept recipe opens as (`commands::KeptRecipe`,
 *  #1321): the workspace that keeps it, its kind, and when it was chosen
 *  (Unix seconds; null for a choice made before that was recorded). */
export interface KeptRecipe {
  workspaceId: string;
  kind: RecipeKind;
  keptAt: number | null;
}

/** Whether a recipe may fetch from the network (Maven, Gradle, NuGet, Python
 *  packages, gems, Composer, Docker images): it is never run on one click,
 *  kept or not, so its confirm step always shows first (#1314). */
export function downloadsFirst(recipe: RunRecipe | null | undefined): boolean {
  return !!recipe?.downloads && recipe.downloads.length > 0;
}

/** Whether two recipes run the same thing (evidence and label aside). */
export function sameRecipe(a: RunRecipe, b: RunRecipe): boolean {
  return (
    a.kind === b.kind &&
    (a.command ?? "") === (b.command ?? "") &&
    (a.target ?? "") === (b.target ?? "") &&
    a.cwd === b.cwd &&
    (a.setup ?? "") === (b.setup ?? "") &&
    (a.port ?? null) === (b.port ?? null)
  );
}

/** The recipes the dialog offers, never twice: the one chosen in Octopush
 *  first, then the one the project's template promised (#1320), then the
 *  inferred ones, then the repo's own suggestion last, so it is chosen
 *  first only when nothing else is offered (and then it says whose it is).
 *  `unknown` is offered only when there is nothing else. */
export function recipeChoices(report: RecipeReport): RunRecipe[] {
  const known = report.inferred.filter((r) => r.kind !== "unknown");
  const saved = report.saved;
  const expected = report.expected && !(saved && sameRecipe(saved, report.expected)) ? report.expected : null;
  const first = [...(saved ? [saved] : []), ...(expected ? [expected] : [])];
  const inferred = known.filter((r) => !first.some((f) => sameRecipe(r, f)));
  const suggested =
    report.suggested && ![...first, ...inferred].some((r) => sameRecipe(r, report.suggested!)) ? [report.suggested] : [];
  const all = [...first, ...inferred, ...suggested];
  if (all.length > 0) return all;
  return report.inferred.filter((r) => r.kind === "unknown").slice(0, 1);
}

/** Whose a recipe is: chosen in Octopush, promised by the project's
 *  template, suggested by the repo's `run.json`, or inferred (`null`). */
export function recipeOrigin(recipe: RunRecipe, report: RecipeReport | null): "saved" | "template" | "suggested" | null {
  if (report?.saved && sameRecipe(recipe, report.saved)) return "saved";
  if (report?.expected && recipe === report.expected) return "template";
  if (report?.suggested && recipe === report.suggested) return "suggested";
  return null;
}

/** `$OCTOPUSH_PORT` and `${OCTOPUSH_PORT}` replaced by `port`, as the
 *  backend does before it checks and runs the line (`run_recipe::with_port`). */
export function withPort(text: string, port: number | null): string {
  if (port == null) return text;
  return text.replace(/\$\{OCTOPUSH_PORT\}|\$OCTOPUSH_PORT(?![A-Za-z0-9_])/g, String(port));
}

/** The port a recipe gets: its fixed one, else the workspace's first. */
export function recipePort(recipe: RunRecipe, ports: RecipeReport["ports"]): number | null {
  if (typeof recipe.port === "number") return recipe.port;
  return ports?.base ?? null;
}

/** The exact line a recipe runs, as `run_recipe::command_line` builds it:
 *  its setup first, then its command, with the port in place; a CLI or a
 *  test run starts with `cd <folder>` (a dev server starts in its folder).
 *  `null` for a static site, which runs nothing. */
export function shownCommand(recipe: RunRecipe, port: number | null): string | null {
  const command = recipe.command?.trim();
  if (!command || recipe.kind === "static" || recipe.kind === "unknown") return null;
  const setup = recipe.setup?.trim();
  let line = setup ? `${setup} && ${command}` : command;
  if (recipe.kind !== "web-dev" && recipe.cwd !== ".") line = `cd ${recipe.cwd} && ${line}`;
  return withPort(line, port);
}

/** Where a recipe runs or what it serves, in a few words. */
export function recipePlace(recipe: RunRecipe): string {
  const folder = recipe.cwd === "." ? "the workspace root" : recipe.cwd;
  if (recipe.kind === "static") return `${recipe.target ?? "index.html"} in ${folder}`;
  return `in ${folder}`;
}

/** The confirm button's upright-serif phrase, per kind. */
export function ctaFor(kind: RecipeKind): string {
  switch (kind) {
    case "static":
      return "Serve it and open it";
    case "web-dev":
      return "Start it and open it";
    case "cli":
      return "Run it";
    case "tests":
      return "Run the tests";
    default:
      return "Nothing to run";
  }
}

/** The kind as the dialog's mono meta names it. */
export function kindWord(kind: RecipeKind): string {
  switch (kind) {
    case "static":
      return "static page";
    case "web-dev":
      return "dev server";
    case "cli":
      return "command line";
    case "tests":
      return "tests";
    default:
      return "unknown";
  }
}

/** What running it means, in one sentence, before the yes. */
export function recipePromise(recipe: RunRecipe, port: number | null): string {
  const on = port != null ? ` on 127.0.0.1:${port}` : "";
  switch (recipe.kind) {
    case "static":
      return `Octopush serves the folder read-only${on} and opens the page in your browser. Nothing runs.`;
    case "web-dev":
      return `It starts in the background in this workspace's conversation, gets port ${port ?? "?"} as OCTOPUSH_PORT and PORT, and opens in your browser once it answers. Stop it here or from Talk's process panel.`;
    case "cli":
      return "It runs once and its output shows here.";
    case "tests":
      return "The tests run once and their output shows here.";
    default:
      return "Octopush can't tell how to run this workspace yet.";
  }
}

/** The posture line under the command: `Ask first · sandboxed · ships nothing`. */
export function postureLine(posture: RecipePosture | null): string | null {
  if (!posture) return null;
  const parts = [posture.mode];
  if (posture.sandboxed) parts.push("sandboxed");
  if (posture.shipsNothing) parts.push("ships nothing");
  return parts.join(" · ");
}

/** The URL a dev server is opened at. */
export function localUrl(port: number): string {
  return `http://localhost:${port}/`;
}
