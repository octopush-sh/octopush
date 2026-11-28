// Provenance trailers (#1262): with the project's setting on, a commit made
// from Review names each distinct model that changed a file in it, one
// `Assisted-by: <model> (<tool>)` line per model (the format is the
// project's). Writers come from what Octopush recorded itself: Talk's file
// edits and each Direct stage's diff snapshot. A stage that changed no file
// (a review, say) and an Action stage (it commits, it doesn't write) name
// nobody. Octopush never writes a Signed-off-by for an agent: only the human
// certifies the DCO, so the core refuses one too.
import { ipc, type Role, type RunStage } from "./ipc";
import type { FileEdit } from "./types";
import { runsOnClaudeCode } from "./claudeCli";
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
    const m = /^diff --git a\/.+? b\/(.+)$/m.exec(chunk);
    if (m) out.set(m[1], (out.get(m[1]) ?? "") + chunk.trimEnd());
  }
  return out;
}

/** The stages of a run that changed files: each stage's snapshot of the
 *  worktree diff against the last snapshot before it. The orchestrator
 *  snapshots only stages that hand over code (and failed ones), so a plan or
 *  review stage has none and names nobody. */
export function stageWriters(stages: RunStage[], roles: Pick<Role, "key" | "environment">[]): Writer[] {
  const out: Writer[] = [];
  let prev = new Map<string, string>();
  for (const stage of [...stages].sort((a, b) => a.position - b.position)) {
    if (stage.diffSnapshot == null) continue;
    const cur = diffSections(stage.diffSnapshot);
    const action = roles.find((r) => r.key === stage.role)?.environment === "action";
    const before = prev;
    const files = [...new Set([...before.keys(), ...cur.keys()])].filter((p) => before.get(p) !== cur.get(p));
    if (!action && files.length > 0) {
      const model = stageModel(stage);
      out.push({ model, tool: stageTool(stage, model), files });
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
 *  one of them, in the order the writers came, none already in `message`. */
export function provenanceTrailers(writers: Writer[], paths: string[], format: string, message = ""): string[] {
  const touches = (f: string) => paths.some((p) => f === p || f.endsWith("/" + p) || p.endsWith("/" + f));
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

/** Every writer Octopush recorded for the workspace: its Talk turns, then
 *  the stages of its latest runs. Best-effort: what can't be read is left out. */
export async function loadWriters(workspaceId: string): Promise<Writer[]> {
  const [edits, runs, roles] = await Promise.all([
    ipc.listFileEdits(workspaceId).catch(() => [] as FileEdit[]),
    ipc.listRuns(workspaceId).catch(() => []),
    ipc.listRoles().catch(() => [] as Role[]),
  ]);
  const ids = [...new Set(edits.map((e) => e.messageId).filter((id): id is number => id != null))].slice(0, TURNS_READ);
  const models = await Promise.all(ids.map((id) => ipc.getMessage(id).then((m) => m?.model ?? null, () => null)));
  const modelOf = new Map(ids.map((id, i) => [id, models[i]]));
  const latest = [...runs].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, RUNS_READ);
  const details = await Promise.all(latest.map((r) => ipc.getRun(r.id).catch(() => null)));
  return [...talkWriters(edits, modelOf), ...details.flatMap((d) => (d ? stageWriters(d.stages, roles) : []))];
}

/** The paths a commit records: the staged files, and on an amend the last
 *  commit's too. */
export async function commitPaths(workspacePath: string, staged: string[], amendSha: string | null): Promise<string[]> {
  if (!amendSha) return staged;
  const last = await ipc.commitDiff(workspacePath, amendSha).then(diffPaths, () => [] as string[]);
  return [...new Set([...staged, ...last])];
}
