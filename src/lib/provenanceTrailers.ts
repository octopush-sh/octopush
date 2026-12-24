// Provenance trailers (#1262): with the project's setting on, a commit made
// from Review names each distinct model that changed a file in it, one
// `Assisted-by: <model> (<tool>)` line per model (the format is the
// project's). Writers come from what Octopush recorded itself: Talk's file
// edits and each Direct stage's diff snapshot, newer than the commit this one
// builds on (what came before is in it already). A stage that changed no file
// (a review, say) and an Action stage (it commits, it doesn't write) name
// nobody. Octopush never writes a Signed-off-by for an agent: only the human
// certifies the DCO, so the core refuses one too.
import { ipc, type Role, type RunStage } from "./ipc";
import type { FileEdit } from "./types";
import { runsOnClaudeCode } from "./claudeCli";
import { diffHeaderPath } from "./gitPath";
import { diffPaths } from "./prDraft";

export const DEFAULT_TRAILER_FORMAT = "Assisted-by: {model} ({tool})";

/** A model that changed `files`, and the tool it ran in. */
export interface Writer {
  model: string;
  tool: string;
  files: string[];
}

/** The tool a stage ran in: Claude Code or Codex on the CLI, Octopush's own
 *  agent on the API. */
export function stageTool(stage: Pick<RunStage, "substrate">, model: string): string {
  if (stage.substrate === "cli") return runsOnClaudeCode(model) ? "Claude Code" : "Codex";
  return "Octopush";
}

/** The model a stage's last attempt ran on: what Claude Code reported, else
 *  the escalation model once it escalated, else the one it asked for. */
export function stageModel(stage: Pick<RunStage, "agentModel" | "ranModel" | "escalated" | "escalateModel">): string {
  return stage.ranModel || (stage.escalated && stage.escalateModel) || stage.agentModel;
}

/** A unified diff split per file (`diff --git a/x b/x` → `x`), each with its
 *  whole section, so two snapshots can be compared file by file. */
export function diffSections(diff: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const chunk of diff.split(/^(?=diff --git )/m)) {
    const path = diffHeaderPath(chunk.split("\n", 1)[0]);
    if (path) out.set(path, (out.get(path) ?? "") + chunk.trimEnd());
  }
  return out;
}

/** Whether a record made at `at` (an ISO time) is newer than `since` (ms;
 *  null = there is no commit yet, so everything is). A time that can't be
 *  read counts as older: a trailer must never name work already committed. */
export function isAfter(at: string | null | undefined, since: number | null): boolean {
  if (since == null) return true;
  const t = at ? Date.parse(at) : NaN;
  return Number.isFinite(t) && t > since;
}

/** The stages of a run that changed files: each stage's snapshot of the
 *  worktree diff against the last snapshot before it. The orchestrator
 *  snapshots only stages that hand over code (and failed ones), so a plan or
 *  review stage has none and names nobody. With `since`, a stage that
 *  finished before it (its work is in that commit) names nobody either, but
 *  its snapshot is still the one the next stage is compared with. A file that
 *  left the diff (committed, or put back) isn't counted. What changed while
 *  stages worked side by side (#1944) can't be told apart, so it names each. */
export function stageWriters(stages: RunStage[], roles: Pick<Role, "key" | "environment">[], since: number | null = null): Writer[] {
  const out: Writer[] = [];
  const ships = (s: RunStage) => roles.find((r) => r.key === s.role)?.environment === "action";
  let prev = new Map<string, string>();
  for (const stage of [...stages].sort((a, b) => a.position - b.position)) {
    if (stage.diffSnapshot == null) continue;
    const cur = diffSections(stage.diffSnapshot);
    const before = prev;
    const files = [...cur.keys()].filter((p) => before.get(p) !== cur.get(p));
    if (!ships(stage) && files.length > 0 && isAfter(stage.finishedAt ?? stage.startedAt, since)) {
      const beside = (stage.coWriters ?? []).filter((c) => c.beside).map((c) => c.stageId);
      for (const s of [stage, ...stages.filter((o) => beside.includes(o.id) && !ships(o))]) {
        const model = stageModel(s);
        out.push({ model, tool: stageTool(s, model), files });
      }
    }
    prev = cur;
  }
  return out;
}

/** Talk's recorded file edits, by the model of the turn that made them. */
export function talkWriters(edits: FileEdit[], modelOf: Map<number, string | null>): Writer[] {
  const byModel = new Map<string, Writer>();
  for (const e of edits) {
    const model = e.messageId == null ? null : modelOf.get(e.messageId);
    if (!model) continue;
    const w = byModel.get(model) ?? { model, tool: "Octopush", files: [] };
    if (!w.files.includes(e.filePath)) w.files.push(e.filePath);
    byModel.set(model, w);
  }
  return [...byModel.values()];
}

const TRAILER_KEY = /^[A-Za-z0-9-]+$/;

/** Why a format can't make a trailer, in one line; null when it can. */
export function trailerFormatError(format: string): string | null {
  const f = format.trim();
  if (/[\r\n]/.test(f)) return "A trailer is one line.";
  const colon = f.indexOf(":");
  const key = colon < 0 ? "" : f.slice(0, colon).trim();
  if (!TRAILER_KEY.test(key) || !f.slice(colon + 1).trim()) return "A trailer reads Key: value.";
  if (key.toLowerCase() === "signed-off-by") return "Octopush never signs off for an agent. Your own sign-off stays yours to add.";
  if (!f.includes("{model}")) return "Name the model with {model}.";
  return null;
}

/** One writer's trailer in `format` (`{model}`, `{tool}`); null when the
 *  format can't make one. */
export function formatTrailer(format: string, w: Pick<Writer, "model" | "tool">): string | null {
  if (trailerFormatError(format)) return null;
  const line = format.trim().replaceAll("{model}", w.model).replaceAll("{tool}", w.tool);
  return /[\r\n]/.test(line) ? null : line;
}

/** The trailers for a commit of `paths`: one per distinct model that changed
 *  one of them, in the order the writers came, none already in `message`.
 *  Both sides are repo-relative paths, so they match only exactly. */
export function provenanceTrailers(writers: Writer[], paths: string[], format: string, message = ""): string[] {
  const committed = new Set(paths);
  const touches = (f: string) => committed.has(f);
  const present = new Set(message.split("\n").map((l) => l.trim().toLowerCase()));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const w of writers) {
    if (seen.has(w.model) || !w.files.some(touches)) continue;
    seen.add(w.model);
    const line = formatTrailer(format, w);
    if (line && !present.has(line.toLowerCase())) out.push(line);
  }
  return out;
}

/** How many of the workspace's latest runs are read for their writers. */
export const RUNS_READ = 10;
/** How many Talk turns are looked up for their model. */
const TURNS_READ = 50;

/** The time (ms) the commit builds on was made: HEAD's, or on an amend the
 *  amended commit's parent's. null when there is none (no commit yet, or
 *  amending a root commit): then all recorded work is new. Throws when the
 *  history can't be read. */
export async function baseCommitTime(workspacePath: string, amending: boolean): Promise<number | null> {
  const log = await ipc.gitLog(workspacePath, amending ? 2 : 1, 0);
  return log[amending ? 1 : 0]?.timestampMs ?? null;
}

/** Every writer Octopush recorded for the workspace since the commit this
 *  one builds on: its Talk turns, then the stages of its latest runs. Work
 *  from before that commit is in it already and names nobody. Best-effort:
 *  what can't be read is left out, and when the history can't be read
 *  nobody is named. */
export async function loadWriters(workspaceId: string, workspacePath: string, amending: boolean): Promise<Writer[]> {
  const [since, edits, runs, roles] = await Promise.all([
    baseCommitTime(workspacePath, amending).catch(() => undefined),
    ipc.listFileEdits(workspaceId).catch(() => [] as FileEdit[]),
    ipc.listRuns(workspaceId).catch(() => []),
    ipc.listRoles().catch(() => [] as Role[]),
  ]);
  if (since === undefined) return [];
  const fresh = edits
    .filter((e) => isAfter(e.createdAt, since))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const ids = [...new Set(fresh.map((e) => e.messageId).filter((id): id is number => id != null))].slice(0, TURNS_READ);
  const models = await Promise.all(ids.map((id) => ipc.getMessage(id).then((m) => m?.model ?? null, () => null)));
  const modelOf = new Map(ids.map((id, i) => [id, models[i]]));
  const latest = [...runs].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, RUNS_READ);
  const details = await Promise.all(latest.map((r) => ipc.getRun(r.id).catch(() => null)));
  return [...talkWriters(fresh, modelOf), ...details.flatMap((d) => (d ? stageWriters(d.stages, roles, since) : []))];
}

/** The paths a commit records: the staged files, and on an amend the last
 *  commit's too. */
export async function commitPaths(workspacePath: string, staged: string[], amendSha: string | null): Promise<string[]> {
  if (!amendSha) return staged;
  const last = await ipc.commitDiff(workspacePath, amendSha).then(diffPaths, () => [] as string[]);
  return [...new Set([...staged, ...last])];
}
