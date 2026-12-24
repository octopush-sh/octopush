// Models with a published retirement date (`token_engine::MODEL_RETIREMENTS`,
// read through `ipc.modelRetirements`). A crew names its model ids, so one
// built on a retiring model keeps it until the provider starts refusing it;
// the Direct launcher, Readiness and Routines say so within the last
// RETIREMENT_NOTICE_DAYS and after. Nothing is ever switched for the user.
import { ipc, type ModelPlatform, type ModelRetirement, type PipelineStage, type PipelineWithStages, type ReadinessCheck, type Routine } from "./ipc";

export const RETIREMENT_NOTICE_DAYS = 30;

const DAY_MS = 86_400_000;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export type RetirementPhase = { kind: "soon"; daysLeft: number } | { kind: "retired" };

function parseDay(retires: string): { y: number; m: number; d: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(retires);
  if (!match) return null;
  const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  return m >= 1 && m <= 12 && d >= 1 && d <= 31 ? { y, m, d } : null;
}

/** Whole UTC days from `now`'s day to the retirement day: 0 on the day
 *  itself, negative once it has passed. Null on an unreadable date. */
export function daysUntilRetirement(retires: string, now: Date): number | null {
  const day = parseDay(retires);
  if (!day) return null;
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Math.round((Date.UTC(day.y, day.m - 1, day.d) - today) / DAY_MS);
}

/** "soon" within the last RETIREMENT_NOTICE_DAYS (the day itself included),
 *  "retired" after it, null before the window or on an unreadable date. */
export function retirementPhase(retires: string, now: Date): RetirementPhase | null {
  const days = daysUntilRetirement(retires, now);
  if (days == null || days > RETIREMENT_NOTICE_DAYS) return null;
  return days < 0 ? { kind: "retired" } : { kind: "soon", daysLeft: days };
}

/** "Nov 30", or "Nov 30, 2026" when that isn't this year. */
export function retirementDay(retires: string, now: Date): string {
  const day = parseDay(retires);
  if (!day) return retires;
  const short = `${MONTHS[day.m - 1]} ${day.d}`;
  return day.y === now.getUTCFullYear() ? short : `${short}, ${day.y}`;
}

const PLATFORM_NAMES: Record<ModelPlatform, string | null> = { firstParty: null, bedrock: "Bedrock", vertex: "Vertex" };

/** "Bedrock" or "Vertex" for a partner platform's id; null for the Claude API. */
export function platformName(r: Pick<ModelRetirement, "platform">): string | null {
  return PLATFORM_NAMES[r.platform] ?? null;
}

/** One model on one platform: Opus 4.1 retires on Bedrock and on Vertex on
 *  different days, so the two never fold into one notice. */
export function retirementKey(r: Pick<ModelRetirement, "platform" | "label">): string {
  return `${r.platform}:${r.label}`;
}

/** "Sonnet 4.5 retires Nov 30, so a stage on it will fail from then on." /
 *  "Sonnet 4.5 retired Nov 30, so a stage on it will fail." On a partner
 *  platform the line names it: "Opus 4.1 retired on Vertex on Sep 14, …". */
export function retirementLine(r: ModelRetirement, phase: RetirementPhase, now: Date, subject: string): string {
  const day = retirementDay(r.retires, now);
  const platform = platformName(r);
  const when = platform ? `on ${platform} on ${day}` : day;
  return phase.kind === "retired"
    ? `${r.label} retired ${when}, so ${subject} will fail.`
    : `${r.label} retires ${when}, so ${subject} will fail from then on.`;
}

/** What a partner-platform notice asks instead of a switch: a model on the
 *  same platform, picked by the user. Octopush never changes the provider. */
export function samePlatformAsk(r: ModelRetirement, subject: string): string {
  const platform = platformName(r) ?? "the same provider";
  return `Pick another model on ${platform} for ${subject} in the crew builder; Octopush won't move it to another provider.`;
}

/** A notice that holds the launcher's Begin back: a partner-platform model
 *  past its date. Its id can only be served by that platform, which refuses
 *  it, so the run would fail. A first-party id may also name a gateway's
 *  model, which keeps its own schedule, so its notice only warns. */
export function blockingRetirement(notices: RetirementNotice[]): RetirementNotice | null {
  return notices.find((n) => n.phase.kind === "retired" && n.retirement.platform !== "firstParty") ?? null;
}

/** The halts a retired model can't explain: Octopush or Claude Code named
 *  their cause, and the retirement line would hide it. */
const NAMED_HALT = /\(halt: |\(terminal_reason: |\(plan_limit\)|error_max_turns|error_max_budget_usd/;

/** The cause of a failed stage whose attempt ran on a model past its date:
 *  "Opus 4.1 retired on Vertex on Sep 14", with what to do. Null when the
 *  model hasn't retired, or the error names another cause. */
export function retiredStageCause(
  stage: { agentModel: string; escalateModel?: string | null; escalated?: boolean; error?: string | null },
  table: ModelRetirement[],
  now: Date,
): { title: string; remedy: string } | null {
  if (stage.error && NAMED_HALT.test(stage.error)) return null;
  const model = stage.escalated && stage.escalateModel ? stage.escalateModel : stage.agentModel;
  const r = table.find((t) => t.model === model);
  if (!r || retirementPhase(r.retires, now)?.kind !== "retired") return null;
  const platform = platformName(r);
  const day = retirementDay(r.retires, now);
  const again = `${platform ?? "The provider"} refuses requests to it, so a retry fails the same way.`;
  return {
    title: `ran on ${r.label}, which retired ${platform ? `on ${platform} on ${day}` : day}`,
    remedy: r.replacementLabel
      ? `${again} Abort this run, switch the crew to ${r.replacementLabel} from the Direct launcher, and begin it again.`
      : `${again} Abort this run, pick another model on ${platform} for this stage in the crew builder, and begin it again. Octopush won't move it to another provider.`,
  };
}

/** A retiring model a crew uses, folded over its dated and undated ids. */
export interface RetirementNotice {
  retirement: ModelRetirement;
  phase: RetirementPhase;
  /** Every id of this model the crew names. */
  ids: string[];
  /** Stages on it, as their model or their escalation model. */
  stages: number;
}

type StageModels = Pick<PipelineStage, "position" | "agentModel" | "escalateModel">;

const stageModels = (s: StageModels, overrides: Record<number, string>) =>
  [overrides[s.position] || s.agentModel, s.escalateModel ?? ""].filter(Boolean);

/** Every model a crew runs on — a stage's model (or its override) and its
 *  escalation model — each once. */
export function crewModels(stages: StageModels[], overrides: Record<number, string> = {}): string[] {
  return [...new Set(stages.flatMap((s) => stageModels(s, overrides)))];
}

/** The retiring models a crew uses that are in their notice window or past
 *  it: retired first, then the soonest. */
export function crewRetirements(
  stages: StageModels[],
  table: ModelRetirement[],
  now: Date,
  overrides: Record<number, string> = {},
): RetirementNotice[] {
  const byKey = new Map<string, RetirementNotice>();
  for (const r of table) {
    const phase = retirementPhase(r.retires, now);
    if (!phase) continue;
    const key = retirementKey(r);
    const ids = new Set([...(byKey.get(key)?.ids ?? []), r.model]);
    const stagesOn = stages.filter((s) => stageModels(s, overrides).some((m) => ids.has(m))).length;
    if (stagesOn === 0) continue;
    byKey.set(key, { retirement: r, phase, ids: [...ids], stages: stagesOn });
  }
  const order = (n: RetirementNotice) => (n.phase.kind === "retired" ? -1 : n.phase.daysLeft);
  return [...byKey.values()].sort((a, b) => order(a) - order(b));
}

/** A Routine's saved per-position model overrides (`[[position, model], …]`
 *  JSON, as `routines::parse_stage_overrides` reads it); bad JSON is none. */
export function routineOverrides(json: string | null | undefined): Record<number, string> {
  if (!json) return {};
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return {};
    const out: Record<number, string> = {};
    for (const e of parsed) {
      if (Array.isArray(e) && typeof e[0] === "number" && typeof e[1] === "string") out[e[0]] = e[1];
    }
    return out;
  } catch {
    return {};
  }
}

/** A Routine's notice, with how it reaches the model: what fixes it differs.
 *  The launcher switch edits only the crew's stages, and forks a builtin
 *  crew the Routine keeps pointing at; the Routine's own overrides stay. */
export interface RoutineRetirementNotice extends RetirementNotice {
  crewName: string;
  /** The crew's own stage or escalation models name it. */
  viaCrew: boolean;
  builtinCrew: boolean;
  /** The Routine's stage overrides name it. */
  viaOverride: boolean;
}

function routineNotice(n: RetirementNotice, crew: PipelineWithStages, overrides: Record<number, string>): RoutineRetirementNotice {
  const ids = new Set(n.ids);
  return {
    ...n,
    crewName: crew.pipeline.name,
    viaCrew: crew.stages.some((s) => (!overrides[s.position] && ids.has(s.agentModel)) || ids.has(s.escalateModel ?? "")),
    builtinCrew: crew.pipeline.isBuiltin,
    viaOverride: crew.stages.some((s) => ids.has(overrides[s.position] ?? "")),
  };
}

/** The notices a Routine's crew gets, with the Routine's model overrides. */
function routineRetirements(
  routine: Routine,
  pipelines: PipelineWithStages[],
  table: ModelRetirement[],
  now: Date,
): RoutineRetirementNotice[] {
  const crew = pipelines.find((p) => p.pipeline.id === routine.pipelineId);
  if (!crew) return [];
  const overrides = routineOverrides(routine.stageOverrides);
  return crewRetirements(crew.stages, table, now, overrides).map((n) => routineNotice(n, crew, overrides));
}

/** The most urgent notice a Routine's crew gets, with its overrides. */
export function routineRetirement(
  routine: Routine,
  pipelines: PipelineWithStages[],
  table: ModelRetirement[],
  now: Date,
): RoutineRetirementNotice | null {
  return routineRetirements(routine, pipelines, table, now)[0] ?? null;
}

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** What fixes a Routine the launcher switch alone doesn't: a builtin crew
 *  (the switch saves a copy the Routine must be pointed at) and its own
 *  overrides (the routine editor doesn't show them; a new one has none). */
function routineOnlyFixes(n: RoutineRetirementNotice, who: string): string[] {
  const out: string[] = [];
  if (n.viaCrew && n.builtinCrew) {
    const replacement = n.retirement.replacementLabel;
    out.push(
      replacement
        ? `${n.crewName} is a built-in crew: switching it to ${replacement} from the Direct launcher saves a copy, ${n.crewName} (custom), and ${who} keeps the built-in one until you edit it to use the copy.`
        : `${n.crewName} is a built-in crew: save a copy on another model on ${platformName(n.retirement) ?? "the same provider"}, and edit ${who} to use the copy.`,
    );
  }
  if (n.viaOverride) {
    out.push(
      `${capitalize(who)}'s own stage overrides pick ${n.retirement.label}, and the routine editor can't change them: compose it again (a new routine has none) and delete the old one.`,
    );
  }
  return out;
}

/** The Routines row tooltip: each action the app offers that fixes it. */
export function routineRetirementFix(n: RoutineRetirementNotice, who = "this routine"): string {
  const replacement = n.retirement.replacementLabel;
  const crewSwitch = n.viaCrew && !n.builtinCrew
    ? [
        replacement
          ? `Switch ${who}'s crew, ${n.crewName}, to ${replacement} from the Direct launcher.`
          : samePlatformAsk(n.retirement, `${who}'s crew, ${n.crewName},`),
      ]
    : [];
  return capitalize([...crewSwitch, ...routineOnlyFixes(n, who)].join(" "));
}

/** Every model the saved crews and the Routines' overrides name — what the
 *  Readiness row asks the backend about. */
export function libraryModels(pipelines: PipelineWithStages[], routines: Routine[]): string[] {
  const ids = pipelines.flatMap((p) => crewModels(p.stages));
  for (const r of routines) {
    const crew = pipelines.find((p) => p.pipeline.id === r.pipelineId);
    if (crew) ids.push(...crewModels(crew.stages, routineOverrides(r.stageOverrides)));
  }
  return [...new Set(ids)];
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** The Readiness row for saved crews and Routines on a retiring model: the
 *  most urgent model, the crews and Routines that will fail. Null when none. */
export function readinessRetirementCheck(
  pipelines: PipelineWithStages[],
  routines: Routine[],
  table: ModelRetirement[],
  now: Date,
): ReadinessCheck | null {
  type OnRoutine = { name: string; notice: RoutineRetirementNotice };
  type Hit = { notice: RetirementNotice; crews: string[]; routines: OnRoutine[] };
  const hits = new Map<string, Hit>();
  const hit = (n: RetirementNotice) => {
    const key = retirementKey(n.retirement);
    const h = hits.get(key) ?? { notice: n, crews: [], routines: [] };
    hits.set(key, h);
    return h;
  };
  for (const p of pipelines) {
    for (const n of crewRetirements(p.stages, table, now)) hit(n).crews.push(p.pipeline.name);
  }
  for (const r of routines) {
    for (const n of routineRetirements(r, pipelines, table, now)) hit(n).routines.push({ name: r.name, notice: n });
  }
  const order = (h: Hit) => (h.notice.phase.kind === "retired" ? -1 : h.notice.phase.daysLeft);
  const first = [...hits.values()].sort((a, b) => order(a) - order(b))[0];
  if (!first) return null;
  const { notice, crews, routines: onRoutines } = first;
  const subjects = [crews.length ? plural(crews.length, "crew") : "", onRoutines.length ? plural(onRoutines.length, "Routine") : ""]
    .filter(Boolean)
    .join(" and ");
  const names = [...crews, ...onRoutines.map((r) => `Routine ${r.name}`)].join(", ");
  // The launcher switch fixes the crews, and the Routines that only inherit
  // a custom crew's model; builtin-crew and override Routines need more.
  const fixes: string[] = [];
  if (crews.length) {
    const replacement = notice.retirement.replacementLabel;
    fixes.push(
      replacement
        ? `Switch each crew to ${replacement} from the Direct launcher.`
        : samePlatformAsk(notice.retirement, crews.length === 1 ? "its stages" : "each crew's stages"),
    );
  }
  const following = onRoutines.filter((r) => !r.notice.viaOverride && !r.notice.builtinCrew).map((r) => `Routine ${r.name}`);
  if (following.length) fixes.push(`${following.join(", ")} ${following.length === 1 ? "follows its crew" : "follow their crews"}.`);
  for (const r of onRoutines) fixes.push(...routineOnlyFixes(r.notice, `Routine ${r.name}`));
  const more = hits.size > 1 ? ` ${plural(hits.size - 1, "more model")} also ${hits.size === 2 ? "retires" : "retire"}.` : "";
  return {
    id: "models",
    label: "Crew models",
    status: notice.phase.kind === "retired" ? "fail" : "warn",
    value: `${notice.retirement.label}${platformName(notice.retirement) ? ` on ${platformName(notice.retirement)}` : ""} · ${notice.phase.kind === "retired" ? "retired" : "retires"} ${retirementDay(notice.retirement.retires, now)}`,
    fix: `${retirementLine(notice.retirement, notice.phase, now, `${subjects} on it`)} ${names}. ${fixes.join(" ")}${more}`,
    command: null,
    timedOut: false,
  };
}

// The table is fixed per build: each id is asked about once per session.
const cache = new Map<string, ModelRetirement | null>();

/** The retiring models among `models`, from the session cache or the
 *  backend. A failed read says nothing (and is asked again next time). */
export async function loadModelRetirements(models: string[]): Promise<ModelRetirement[]> {
  const missing = models.filter((m) => !cache.has(m));
  if (missing.length > 0) {
    const found = await Promise.resolve()
      .then(() => ipc.modelRetirements(missing))
      .catch(() => null);
    if (found) {
      for (const m of missing) cache.set(m, null);
      for (const r of found) cache.set(r.model, r);
    }
  }
  return models.map((m) => cache.get(m)).filter((r): r is ModelRetirement => !!r);
}

/** Test seam: forget the session cache. */
export function resetModelRetirementCache(): void {
  cache.clear();
}
