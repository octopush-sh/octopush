// Changed by (#1477): which crew stage last changed each file Review shows.
// The record is Octopush's own: each Direct stage's diff snapshot, and the
// snapshots its earlier attempts left in the iteration history, compared in
// the order they were taken. A file whose section differs from the snapshot
// before is that stage's work, and the last stage to change it wins. With no
// snapshot for a committed file (a run synced from another Mac, an old run),
// the provenance trailers of the newest commit that touched it name the
// model instead. Read-only: nothing leaves the Mac.
import { ipc, type Role, type RunDetail, type StageEvidence, type StageIteration } from "./ipc";
import { DEFAULT_TRAILER_FORMAT, RUNS_READ, diffSections, stageModel } from "./provenanceTrailers";
import { diffPaths } from "./prDraft";
import { providerOf } from "./firstBuild";
import { besideNames } from "./coWriters";

/** One stage attempt that changed a file. `stage` is null when only a
 *  commit's trailer named the model. */
export interface StageTouch {
  stage: string | null;
  model: string;
  /** The attempt: 1 for the first, 2 after one loop-back. */
  loop: number;
  /** The run's brief, for the tooltip; null from a trailer. */
  task: string | null;
  /** The commit the trailer came from (short sha); null from a snapshot. */
  commit: string | null;
  /** The stages writing in the same worktree meanwhile (#1944): the change
   *  may be theirs. */
  beside?: string | null;
}

/** Who changed a file: the last stage, and every distinct stage before it. */
export interface FileAttribution {
  last: StageTouch;
  /** The other stages (or models) that changed it, oldest first. */
  earlier: string[];
}

/** One diff snapshot of a stage attempt, as the timeline reads it. */
export interface Snapshot {
  stage: string;
  model: string;
  loop: number;
  task: string;
  position: number;
  /** When it was taken (ms). */
  at: number;
  diff: string;
  /** An Action stage commits; it doesn't write, so it names nobody. */
  action: boolean;
  /** The checks the attempt ran (#1483): a stage's latest attempt only. */
  evidence?: StageEvidence | null;
  beside?: string | null;
}

/** The snapshots of one run: each archived attempt's, then the live row's
 *  (once it ran). A snapshot with no readable time is left out. */
export function runSnapshots(
  detail: RunDetail,
  iterations: Record<string, StageIteration[]>,
  roles: Pick<Role, "key" | "label" | "environment">[],
): Snapshot[] {
  const out: Snapshot[] = [];
  const task = detail.run?.task ?? "";
  for (const stage of detail.stages) {
    const role = roles.find((r) => r.key === stage.role);
    const name = stage.customName?.trim() || role?.label || stage.role;
    const action = role?.environment === "action";
    const past = iterations[stage.id] ?? [];
    for (const it of past) {
      const at = Date.parse(it.createdAt);
      if (it.diffSnapshot == null || !Number.isFinite(at)) continue;
      out.push({ stage: name, model: it.agentModel, loop: it.iteration, task, position: stage.position, at, diff: it.diffSnapshot, action, beside: besideNames(it) });
    }
    const at = Date.parse(stage.finishedAt ?? stage.startedAt ?? "");
    if (stage.diffSnapshot == null || stage.status === "pending" || !Number.isFinite(at)) continue;
    out.push({ stage: name, model: stageModel(stage), loop: past.length + 1, task, position: stage.position, at, diff: stage.diffSnapshot, action, evidence: stage.evidence, beside: besideNames(stage) });
  }
  return out;
}

/** The stage attempt that last changed the diff, with what it ran (#1483):
 *  the newest snapshot that differs from the one before. null when that
 *  attempt has no evidence (an archived attempt, or it ran and claimed none). */
export function lastTouchEvidence(snapshots: Snapshot[]): { stage: string; evidence: StageEvidence; beside?: string | null } | null {
  let prev = "";
  let last: Snapshot | null = null;
  for (const s of [...snapshots].sort((a, b) => a.at - b.at || a.position - b.position)) {
    if (!s.action && s.diff.trim() !== "" && s.diff !== prev) last = s;
    prev = s.diff;
  }
  return last?.evidence ? { stage: last.stage, evidence: last.evidence, ...(last.beside ? { beside: last.beside } : {}) } : null;
}

/** Each file's stages, from snapshots of any number of runs: in the order
 *  they were taken, a file whose section differs from the snapshot before is
 *  the stage's work. A file that left the diff isn't counted. */
export function attributeSnapshots(snapshots: Snapshot[]): Map<string, FileAttribution> {
  const out = new Map<string, FileAttribution>();
  let prev = new Map<string, string>();
  for (const s of [...snapshots].sort((a, b) => a.at - b.at || a.position - b.position)) {
    const cur = diffSections(s.diff);
    if (!s.action) {
      for (const [path, section] of cur) {
        if (prev.get(path) === section) continue;
        const had = out.get(path);
        const earlier = had ? [...had.earlier, had.last.stage ?? had.last.model].filter((n) => n !== s.stage) : [];
        out.set(path, {
          last: { stage: s.stage, model: s.model, loop: s.loop, task: s.task, commit: null, ...(s.beside ? { beside: s.beside } : {}) },
          earlier: [...new Set(earlier)],
        });
      }
    }
    prev = cur;
  }
  return out;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A matcher for trailers in `format` (`{model}`, `{tool}`), whose first
 *  group is the model; null when the format names no model. */
export function trailerMatcher(format: string): RegExp | null {
  const f = format.trim();
  const at = f.indexOf("{model}");
  if (at < 0) return null;
  const part = (s: string) => escape(s).replaceAll(escape("{model}"), "\\S+").replaceAll(escape("{tool}"), ".+?");
  return new RegExp(`^${part(f.slice(0, at))}(\\S+?)${part(f.slice(at + "{model}".length))}$`, "i");
}

/** The models a commit message's trailers name, in order, each once. */
export function trailerModels(message: string, formats: string[]): string[] {
  const matchers = formats.map(trailerMatcher).filter((m): m is RegExp => !!m);
  const out: string[] = [];
  for (const line of message.split("\n")) {
    for (const m of matchers) {
      const model = m.exec(line.trim())?.[1];
      if (model && !out.includes(model)) out.push(model);
    }
  }
  return out;
}

/** One commit as the trailer fallback reads it. */
export interface TrailerCommit {
  shortSha: string;
  /** The models its trailers name (none for a commit made by hand). */
  models: string[];
  paths: string[];
}

/** Each path's newest commit (`commits` newest first) that touched it, when
 *  that commit's trailers name a model: the last model listed leads, the
 *  others are earlier. A newest commit with no trailer names nobody. */
export function attributeTrailers(commits: TrailerCommit[]): Map<string, FileAttribution> {
  const out = new Map<string, FileAttribution>();
  const seen = new Set<string>();
  for (const c of commits) {
    for (const path of c.paths) {
      if (seen.has(path)) continue;
      seen.add(path);
      const last = c.models[c.models.length - 1];
      if (!last) continue;
      out.set(path, {
        last: { stage: null, model: last, loop: 1, task: null, commit: c.shortSha },
        earlier: c.models.slice(0, -1),
      });
    }
  }
  return out;
}

/** What Review knows about a workspace's crew: each file's attribution from
 *  the stage snapshots, and from the commits' trailers. `crew` is false when
 *  no run of the workspace left either (nothing to say on its files). */
export interface CrewAttribution {
  snapshots: Record<string, FileAttribution>;
  trailers: Record<string, FileAttribution>;
  crew: boolean;
  /** What the stage that last changed the diff ran ([`lastTouchEvidence`]). */
  lastTouch?: { stage: string; evidence: StageEvidence; beside?: string | null } | null;
}

/** How many commits since the base are read for their trailers. */
export const COMMITS_READ = 30;

/** Read the workspace's latest runs (their stages and every archived
 *  attempt) and, with commits since the base, those commits' trailers.
 *  Best-effort: what can't be read is left out. */
export async function loadCrewAttribution(workspaceId: string, workspacePath: string, commitsAhead: number): Promise<CrewAttribution> {
  const [runs, roles, format] = await Promise.all([
    ipc.listRuns(workspaceId).catch(() => []),
    ipc.listRoles().catch(() => [] as Role[]),
    ipc.provenanceTrailerFormat(workspaceId).catch(() => null),
  ]);
  const latest = [...runs].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, RUNS_READ);
  const details = (await Promise.all(latest.map((r) => ipc.getRun(r.id).catch(() => null)))).filter((d): d is RunDetail => !!d);
  const snapshots: Snapshot[] = [];
  for (const d of details) {
    const lists = await Promise.all(d.stages.map((s) => ipc.listStageIterations(s.id).catch(() => [] as StageIteration[])));
    snapshots.push(...runSnapshots(d, Object.fromEntries(d.stages.map((s, i) => [s.id, lists[i]])), roles));
  }
  const fromSnapshots = attributeSnapshots(snapshots);

  let fromTrailers = new Map<string, FileAttribution>();
  if (commitsAhead > 0) {
    const formats = [...new Set([format, DEFAULT_TRAILER_FORMAT].filter((f): f is string => !!f))];
    const log = await ipc.gitLog(workspacePath, Math.min(commitsAhead, COMMITS_READ), 0).catch(() => []);
    // Only a branch with a trailer somewhere is worth reading commit by commit.
    const models = log.map((c) => trailerModels(c.message ?? "", formats));
    if (models.some((m) => m.length > 0)) {
      const paths = await Promise.all(log.map((c) => ipc.commitDiff(workspacePath, c.sha).then(diffPaths, () => [] as string[])));
      fromTrailers = attributeTrailers(log.map((c, i) => ({ shortSha: c.shaShort, models: models[i], paths: paths[i] })));
    }
  }
  return {
    snapshots: Object.fromEntries(fromSnapshots),
    trailers: Object.fromEntries(fromTrailers),
    crew: fromSnapshots.size > 0 || fromTrailers.size > 0,
    lastTouch: lastTouchEvidence(snapshots),
  };
}

/** The attribution of `path` in a view: the working tree reads the stage
 *  snapshots only (a commit's trailer says nothing of uncommitted work); the
 *  committed view falls back to the trailers. null = changed outside the crew. */
export function attributionOf(data: CrewAttribution, path: string, committed: boolean): FileAttribution | null {
  return data.snapshots[path] ?? (committed ? data.trailers[path] : undefined) ?? null;
}

/** The key the "Changed by" filter groups a file under. */
export const OUTSIDE = "\u0000outside";
export function changedByKey(a: FileAttribution | null): string {
  return a ? (a.last.stage ?? a.last.model) : OUTSIDE;
}

/** The file card's meta line: `implement · claude-haiku-5-5 · loop 2`, then
 *  `· also plan` for the stages before it. */
export function changedByLine(a: FileAttribution | null): string {
  if (!a) return "changed outside the crew";
  const { stage, model, loop, beside } = a.last;
  const parts = stage ? [stage, model] : [model, "from its commit's trailer"];
  if (loop > 1) parts.push(`loop ${loop}`);
  if (beside) parts.push(`side by side with ${beside}`);
  if (a.earlier.length > 0) parts.push(`also ${a.earlier.join(", ")}`);
  return parts.join(" · ");
}

/** The meta line's tooltip: the same in sentences, with the vendor. */
export function changedByTitle(a: FileAttribution | null): string {
  if (!a) return "No crew stage changed this file since its run: a person, or something outside the crew, did.";
  const { stage, model, loop, task, commit, beside } = a.last;
  const vendor = providerOf(model);
  const on = vendor === "the model's provider" ? model : `${model} (${vendor})`;
  const said = stage
    ? `Last changed by the ${stage} stage on ${on}${loop > 1 ? `, loop ${loop}` : ""}${task ? `, in the run “${task}”` : ""}.`
    : `Last changed on ${on}, as the provenance trailer of commit ${commit} says. This Mac has no stage record of it.`;
  const head = beside ? `${said} ${beside} worked in the same worktree at the same time, so the change may come from there.` : said;
  return a.earlier.length > 0 ? `${head} Before it: ${a.earlier.join(", ")}.` : head;
}
