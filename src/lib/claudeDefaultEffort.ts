// A Claude Code CLI stage with no effort of its own runs at Claude Code's
// per-model default. Claude Code 2.1.354 starts Opus 5.6 and Sonnet 5.6 at
// medium (and a level saved for 5.5 doesn't carry over), so such a stage can
// quietly think less than it did on 5.5 (#1895). The launcher and the builder
// say so and offer to pin the level on the stage.
import { useEffect, useState } from "react";
import type { Effort, ManagedClaudeEffort, PipelineDraft, PipelineStage, PipelineWithStages } from "./ipc";
import { loadClaudeCliVersion, runsOnClaudeCode } from "./claudeCli";
import { loadManagedClaudeEffort } from "./managedEffort";
import { toDraft } from "./supersededModels";

/** The first Claude Code that starts Opus 5.6 and Sonnet 5.6 at medium. */
export const CLAUDE_MEDIUM_DEFAULT_FROM = "2.1.354";

/** The level Claude Code starts those models at, from that release on. */
const DEFAULT_LEVEL: Effort = "medium";

const ORDER: Effort[] = ["low", "medium", "high", "xhigh", "max"];

/** Whether `model` runs on Opus 5.6 or Sonnet 5.6: by id (a `[1m]` suffix,
 *  a dated snapshot or a `provider/` prefix allowed), or by the `opus`,
 *  `sonnet` or `opusplan` alias, which that Claude Code resolves to them. */
export function runsOnClaude56(model: string): boolean {
  let id = model.trim().toLowerCase();
  const bracket = id.indexOf("[");
  if (bracket >= 0) id = id.slice(0, bracket);
  id = id.slice(id.lastIndexOf("/") + 1);
  if (id === "opus" || id === "sonnet" || id === "opusplan") return true;
  return /^claude-(opus|sonnet)-5-6(-\d{8})?$/.test(id);
}

/** True when `version` (`x.y.z`) is `floor` or newer. */
function atLeast(version: string, floor: string): boolean {
  const parse = (v: string) => v.split(".").map((p) => parseInt(p, 10) || 0);
  const [a, b] = [parse(version), parse(floor)];
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d > 0;
  }
  return true;
}

/** The level a stage runs at by Claude Code's default, when that is worth
 *  saying: a Claude Code CLI stage with no effort of its own, on Opus 5.6 or
 *  Sonnet 5.6, with Claude Code 2.1.354 or newer installed. Null otherwise:
 *  an unknown version, a stage with its own level, a person who sets
 *  `CLAUDE_CODE_EFFORT_LEVEL` (the stage runs at that), an organization's lock
 *  (its own note says so) or a cap below the default. */
export function claudeDefaultEffort(
  substrate: string,
  model: string,
  effort: Effort | null | undefined,
  managed: ManagedClaudeEffort | null,
  cliVersion: string | null | undefined,
): Effort | null {
  if (substrate !== "cli" || effort || !model || !runsOnClaudeCode(model) || !runsOnClaude56(model)) return null;
  if (!cliVersion || !atLeast(cliVersion, CLAUDE_MEDIUM_DEFAULT_FROM)) return null;
  if (managed?.locked || managed?.exported) return null;
  if (managed?.max && ORDER.indexOf(managed.max) < ORDER.indexOf(DEFAULT_LEVEL)) return null;
  return DEFAULT_LEVEL;
}

/** The level a stage's one retry runs at by Claude Code's default, for a stage
 *  that escalates onto Opus 5.6 or Sonnet 5.6 with neither level set. Null
 *  when the stage itself (on `model`) already runs at it: pinning that covers
 *  the retry too. */
export function escalatedClaudeDefaultEffort(
  stage: Pick<PipelineStage, "substrate" | "effort" | "escalateModel" | "escalateEffort">,
  model: string,
  managed: ManagedClaudeEffort | null,
  cliVersion: string | null | undefined,
): Effort | null {
  if (!stage.escalateModel || claudeDefaultEffort(stage.substrate, model, stage.effort, managed, cliVersion)) return null;
  return claudeDefaultEffort(stage.substrate, stage.escalateModel, stage.escalateEffort ?? stage.effort, managed, cliVersion);
}

/** The installed Claude Code's version for `claudeDefaultEffort`, held back
 *  until what else sets an effort has been read too, so the note never shows
 *  and then goes away. Null until then, or when the version is unknown. */
export function useClaudeVersionForDefaults(enabled: boolean): string | null {
  const [version, setVersion] = useState<string | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    void Promise.all([loadClaudeCliVersion(), loadManagedClaudeEffort()]).then(([v]) => {
      if (alive) setVersion(v?.version ?? null);
    });
    return () => { alive = false; };
  }, [enabled]);
  return version;
}

/** "Effort: Claude Code's default (medium)" */
export function claudeDefaultEffortNote(level: Effort): string {
  return `Effort: Claude Code's default (${level})`;
}

/** "Effort if it escalates: Claude Code's default (medium)" */
export function escalatedDefaultEffortNote(level: Effort): string {
  return `Effort if it escalates: Claude Code's default (${level})`;
}

/** The pin button's tooltip. */
export function pinEffortTitle(level: Effort): string {
  return `Save ${level} on this stage, so a change to Claude Code's default can't move it`;
}

/** The save that pins `effort` on the stage at `position` and leaves the
 *  rest as saved (never the launcher's one-off choices). A builtin is forked
 *  under the name the builder gives its copy. */
export function pinEffortDraft(pipeline: PipelineWithStages, position: number, effort: Effort): PipelineDraft {
  const { id, name, description, isBuiltin } = pipeline.pipeline;
  return {
    pipelineId: id,
    name: isBuiltin ? `${name} (custom)` : name,
    description,
    stages: [...pipeline.stages]
      .sort((a, b) => a.position - b.position)
      .map((st) => (st.position === position ? { ...toDraft(st, [], ""), effort } : toDraft(st, [], ""))),
  };
}
