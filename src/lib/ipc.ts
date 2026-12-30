// Thin typed wrappers around Tauri's `invoke` for the Octopush core.
import type { SecretHold, SecretPreview } from "./secretGuard";
import type { RewindOutcome, RewindPreview, TalkCheckpoints } from "./talkRewind";
import type { TurnChange } from "./turnChanges";
import type { PermissionMode } from "./permissionModes";
import type { RecipeOutcome, RecipeReport, RunRecipe } from "./runRecipe";
import type { ProjectTemplateCard, TemplateChoice } from "./projectTemplate";
import type { ReviewRubric } from "./aiReview";

// ─── Updater — types ───────────────────────────────────────────────────────

export type UpdateChannel = "stable" | "beta";

/** An available update, as `updater_check` reports it. */
export interface UpdateInfo {
  version: string;
  currentVersion: string;
  /** Manifest `pub_date` (RFC 3339), when present. */
  date: string | null;
  /** Manifest `notes` (Markdown), when present. */
  body: string | null;
  channel: UpdateChannel;
}

export type UpdateDownloadEvent =
  | { event: "Started"; data: { contentLength: number | null } }
  | { event: "Progress"; data: { chunkLength: number } }
  | { event: "Finished" };

// ─── Starts after (#960) — types ───────────────────────────────────────────

/** What a Talk conversation may do without asking again (#1229): read in a
 *  folder with its commands, write in a folder with the file tools, or run
 *  one exact command. `value` is the folder, or the command's key; `shown`
 *  is how the Companion names it. */
/** A Talk conversation's background process (#1160): one the agent started
 *  with `run_command { keep_running: true }`, or a command promoted to the
 *  live process panel at its timeout. */
export interface BackgroundProcess {
  /** `proc-<n>`, unique in its conversation. */
  id: string;
  kind: "background" | "promoted";
  command: string;
  cwd: string;
  /** Unix seconds. */
  startedAt: number;
  running: boolean;
  exitCode: number | null;
  stopped: boolean;
  /** Octopush lost track of it (after a restart), so nothing signals it. */
  lost: boolean;
  /** A promoted command with no job of its own, its shell still there after
   *  a restart: whether it still runs can't be told, so nothing signals it. */
  unknown?: boolean;
  /** The conversation that started it, and its workspace. */
  threadId: string;
  workspaceId: string;
  /** Unix seconds, once it ended. */
  endedAt: number | null;
  /** The local port it serves while it runs (a local URL it printed that answers). */
  port: number | null;
}

/** A background process's kept output, raw, and the byte cursor after it. */
export interface BackgroundOutput {
  text: string;
  total: number;
}

export interface TalkGrant {
  kind: "read" | "write" | "command";
  value: string;
  shown: string;
}

export type PrerequisiteCondition = "run_finished" | "pr_merged";

/** A mission waiting on another of its project (the Rust `PrerequisiteRow`). */
export interface Prerequisite {
  workspaceId: string;
  afterWorkspaceId: string;
  afterCondition: PrerequisiteCondition;
  branchFromPrerequisite: boolean;
  /** Start the run on its own once the condition holds; off = stage it. */
  autoStart: boolean;
}

/** The record of a mission started from another's branch (`app_meta`
 *  `started_from:<id>`): the prerequisite's name, its branch, the commit. */
export interface StartedFrom {
  workspace: string;
  branch: string;
  sha: string;
}

/** The mission a stacked mission diffs and opens its PR against (#1767):
 *  the prerequisite it started from, while live and unmerged. */
export interface StackBase {
  workspace: string;
  workspaceId: string;
  branch: string;
}

/** `get_stack`: a mission that started from another's branch. `on` is the
 *  mission it is stacked on now (`null` once that PR merged or the mission is
 *  gone); `landed` whether it ended because that PR merged (not when the
 *  mission was only archived or deleted); `ownBase` the base it falls back to. */
export interface Stack {
  on: StackBase | null;
  landed: boolean;
  startedFrom: string;
  ownBase: string | null;
}

/** `start_from_prerequisite_branch`: the record, or why it didn't move. */
export interface StartFromOutcome {
  startedFrom: StartedFrom | null;
  reason: string | null;
}

// ─── Direct mode (orchestration) — types ──────────────────────────────────

export type AgentSubstrate = "api" | "cli";
/** Per-stage reasoning effort — the cost/quality lever. `null`/absent = off
 *  (no thinking). The model-capability mapping (effort models vs the Haiku /
 *  Sonnet-4.5 thinking-budget path) is handled backend-side. */
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
export type RunStatus =
  | "draft" | "running" | "paused" | "completed" | "aborted" | "failed";
export type RunStageStatus =
  | "pending" | "running" | "awaiting_checkpoint" | "done" | "failed";

export interface PipelineStage {
  id: string;
  pipelineId: string;
  position: number;
  role: string;
  agentModel: string;
  /** Per-stage reasoning effort; null/absent = off (no thinking) on the API,
   *  the CLI's own default (Claude Code or Codex) on a CLI stage. */
  effort?: Effort | null;
  /** Escalation policy — the stronger model to retry with if this stage fails.
   *  null/absent = no model swap on the retry. Either escalate field set = the
   *  stage has an escalation policy. */
  escalateModel?: string | null;
  /** Escalation policy — the effort to bump to on the failed-retry (API, or a
   *  CLI stage as Claude Code's `--effort` or Codex's `model_reasoning_effort`). null/absent =
   *  keep the base effort on the retry. */
  escalateEffort?: Effort | null;
  substrate: AgentSubstrate;
  checkpoint: boolean;
  loopTargetPosition: number | null;
  loopMaxIterations: number;
  loopMode: "gated" | "auto" | null;
  /** Per-stage tool-turn budget (1..=100; default 25). */
  maxIterations: number;
  /** Canvas coordinates (builder layout). Null for legacy linear pipelines. */
  posX: number | null;
  posY: number | null;
  /** Upstream stage positions (flow-edge dependencies). Empty = linear chain. */
  parents: number[];
  /** Tool allowlist; null = the archetype's default tool set. */
  tools: string[] | null;
  /** Free display label; null = the archetype's label. */
  customName: string | null;
  /** Free-form additions appended to the archetype's system prompt. */
  instructions: string | null;
  /** The MCP servers (by name) an API stage may use; empty/absent = none. */
  mcpServers?: string[];
  /** The author says that what this stage writes doesn't clash with its
   *  siblings, so it may run beside another writer (#1944); absent = no.
   *  Refused on an Action role. */
  parallelSafe?: boolean;
}
export interface Pipeline {
  id: string;
  name: string;
  description: string;
  isBuiltin: boolean;
  createdAt: string;
  /** "Resume after a plan limit" for this crew on this Mac (#831); null
   *  follows Settings › General's default. */
  planAutoResume?: boolean | null;
}
export interface PipelineWithStages {
  pipeline: Pipeline;
  stages: PipelineStage[];
}

/** A scheduled routine (Pro): a saved pipeline that fires on a schedule. */
export interface Routine {
  id: string;
  name: string;
  projectId: string;
  pipelineId: string;
  task: string;
  referenceModel: string | null;
  stageOverrides: string | null;
  budgetUsd: number | null;
  scheduleKind: "interval" | "daily" | "recurring";
  /** Interval: whole seconds. Daily: "HH:MM" (24-hour, machine-local). */
  scheduleSpec: string;
  workspaceMode: "fixed" | "fresh";
  fixedWorkspaceId: string | null;
  baseBranch: string | null;
  branchPrefix: string | null;
  enabled: boolean;
  lastFiredAt: string | null;
  /** Next fire, RFC3339 UTC. Null = never (invalid spec). */
  nextDueAt: string | null;
  lastRunId: string | null;
  createdAt: string;
  /** Optional pre-fire shell command (exit 0 ⇒ fire). Null = always fire. */
  fireCondition?: string | null;
  /** When the fire condition/fire was last evaluated (RFC3339 UTC). */
  lastCheckedAt?: string | null;
  /** The last evaluation's outcome ("dispatched" / "condition not met" / …). */
  lastOutcome?: string | null;
  /** How long the condition may run, in seconds. Null = the default, 30. */
  conditionTimeoutSecs?: number | null;
}

/** The mutable fields sent on create/update (camelCase → serde). */
export interface RoutineInput {
  name: string;
  projectId: string;
  pipelineId: string;
  task: string;
  referenceModel?: string | null;
  stageOverrides?: string | null;
  budgetUsd?: number | null;
  scheduleKind: "interval" | "daily" | "recurring";
  scheduleSpec: string;
  workspaceMode: "fixed" | "fresh";
  fixedWorkspaceId?: string | null;
  baseBranch?: string | null;
  branchPrefix?: string | null;
  /** Optional pre-fire shell command; trimmed, empty → omitted (always fire). */
  fireCondition?: string | null;
  /** The condition's time limit in seconds, 1 to 600; omitted ⇒ 30. */
  conditionTimeoutSecs?: number | null;
}

/** The outcome of a routine fire (from `runRoutineNow`): dispatched, or a skip
 *  with a human reason ("condition not met", "condition error: …"). */
export interface FireOutcomeView {
  outcome: "dispatched" | "skipped";
  reason?: string;
  /** The skip's machine token (`SkipReason::token`), present only for a skip. */
  skip?:
    | "busy"
    | "condition_not_met"
    | "condition_error"
    | "workspace_unavailable"
    | "launch_refused"
    | "setup_failed"
    | "plan_limit"
    | "sign_in_expired"
    | "hooks_changed"
    | "hooks_unreadable"
    | "still_firing"
    | "turned_off"
    | "deleted"
    | "interrupted";
}

/** The phase a routine fire is in (`routine://phase`, `routines::PHASE_*`). */
export type RoutinePhase = "condition" | "workspace" | "setup" | "launching";

export interface RoutinePhaseEvent {
  routineId: string;
  phase: RoutinePhase;
}
/** A builder-authored stage (position = array index, after topological sort). */
export interface StageDraft {
  role: string;
  agentModel: string;
  /** Per-stage reasoning effort; null/absent = off (no thinking) on the API,
   *  the CLI's own default (Claude Code or Codex) on a CLI stage. */
  effort?: Effort | null;
  /** Escalation policy — the stronger model to retry with if this stage fails.
   *  null/absent = no model swap on the retry. */
  escalateModel?: string | null;
  /** Escalation policy — the effort to bump to on the failed-retry (API, or a
   *  CLI stage as Claude Code's `--effort` or Codex's `model_reasoning_effort`). */
  escalateEffort?: Effort | null;
  substrate: AgentSubstrate;
  checkpoint: boolean;
  loopTargetPosition: number | null;
  loopMaxIterations: number;
  loopMode: "gated" | "auto" | null;
  /** Per-stage tool-turn budget (1..=100). */
  maxIterations: number;
  /** Canvas coordinates, round-tripped so the graph reopens as it was drawn. */
  posX: number | null;
  posY: number | null;
  /** Upstream stage positions (flow-edge deps), each < this stage's position. */
  parents: number[];
  /** Tool allowlist; null = the archetype's default tool set. */
  tools: string[] | null;
  /** Free display label; null/empty = the archetype's label. */
  customName: string | null;
  /** Free-form additions appended to the archetype's system prompt. */
  instructions: string | null;
  /** The MCP servers (by name) an API stage may use; empty/absent = none,
   *  the default. Never carried in a crew file. */
  mcpServers?: string[];
  /** The author says that what this stage writes doesn't clash with its
   *  siblings, so it may run beside another writer (#1944); absent = no.
   *  Refused on an Action role. */
  parallelSafe?: boolean;
}
/** One stage of a crew import's review sheet (mirrors Rust `crew::CrewStagePreview`). */
export interface CrewStagePreview {
  position: number;
  label: string;
  /** The role key it will use (after any rename). */
  role: string;
  agentModel: string;
  escalateModel: string | null;
  substrate: AgentSubstrate;
  /** The CLI a `cli` stage runs (by the model id); null on API. A CLI stage
   *  gets a full shell: its tool list does not apply. */
  cliDialect: "claude" | "codex" | null;
  checkpoint: boolean;
  /** False = the stage can change the worktree. */
  readOnly: boolean;
  /** The role may commit, push and run release commands. */
  actionRole: boolean;
  /** Its author marked it to run beside other writers (#1944). */
  parallelSafe?: boolean;
  /** The tools an API stage gets; empty for a CLI stage. */
  tools: string[];
  instructions: string | null;
  effort: Effort | null;
  escalateEffort: Effort | null;
  /** The earlier stage (0-based position) a review loops back to. */
  loopTargetPosition: number | null;
  loopMode: string | null;
  loopMaxIterations: number;
  unpricedModel: boolean;
  unpricedEscalate: boolean;
  /** Worth reading, not blocking (a tool list on a CLI stage). */
  warnings: string[];
  problem: string | null;
}
export interface CrewRolePreview {
  key: string;
  originalKey: string;
  label: string;
  promptBody: string;
  /** new · renamed (its key was taken here) · existing (identical role reused) */
  fate: "new" | "renamed" | "existing";
}
export interface CrewPreview {
  name: string;
  description: string;
  stages: CrewStagePreview[];
  roles: CrewRolePreview[];
  /** Problems not tied to one stage. */
  problems: string[];
  ok: boolean;
}
/** A crew file committed in the repo (`.octopush/crews/*.octocrew.json`):
 *  names and counts only; `readRepoCrew` reads its text on Fork. */
export interface RepoCrew {
  file: string;
  name: string;
  description: string;
  stageCount: number;
  problem: string | null;
}
export interface PipelineDraft {
  pipelineId: string | null; // null = create; a builtin id = fork; a custom id = update
  name: string;
  description: string;
  stages: StageDraft[];
}
export interface Run {
  id: string;
  workspaceId: string;
  pipelineId: string;
  task: string;
  status: RunStatus;
  costUsd: number;
  baselineUsd: number;
  referenceModel: string | null;
  linkedIssueKey: string | null;
  createdAt: string;
  finishedAt: string | null;
  /** Optional spend cap — the run pauses before any stage that would start
   *  at/over it. Null = no budget. */
  budgetUsd: number | null;
  /** True when the run executes in a detached segment worker (Pro) — the
   *  crew keeps working even if the app quits. */
  detached: boolean;
  /** Set while a Claude plan limit parks the run (#731). Mirrors the Rust
   *  `PlanWait`; times are epoch seconds. */
  planWait?: PlanWait | null;
}

/** A run parked at a Claude plan limit. */
export interface PlanWait {
  /** The plan window that stopped the stage (`five_hour`, `seven_day`, …). */
  window: string;
  /** When that window resets (epoch seconds). */
  resetsAt: number;
  /** When the automatic resume is due (epoch seconds); null = the director resumes. */
  resumeAt: number | null;
  /** Automatic resumes since the director last acted or a stage finished. */
  resumeCount: number;
  /** Another stage also waits for the director (a real halt, a gate, a
   *  question): the run needs you even with a resume scheduled. */
  otherHold: boolean;
  /** Reports in a row whose reset was already past (#1109): 1 resumes once,
   *  uncounted; more waits for the director. Absent from older builds. */
  staleCount?: number;
}
/** One question a blocked stage asks the director via `ask_director` — paired
 *  with the agent's own best guess so the director can accept it in one click.
 *  Mirrors the Rust `BlockedQuestion`. */
export interface BlockedQuestion {
  question: string;
  whyBlocked: string;
  recommendedDefault: string;
}

/** The structured payload of an `ask_director` call: a one-line summary plus
 *  the specific decisions the stage needs. Surfaced to the answer form while a
 *  stage is parked awaiting the director. Mirrors the Rust `BlockedAsk`. */
export interface BlockedAsk {
  summary: string;
  questions: BlockedQuestion[];
}

/** The surface an `ask_director` answer came from, named in the run journal
 *  ("…accepted the recommended defaults (from Mission Control)"). */
export type AnswerSource = "mission_control";

/** A kind of check, from the command that ran it ("types" is a type check).
 *  Mirrors the Rust `evidence::CheckClass`; the shared cases in
 *  `src-tauri/tests/fixtures/evidence/cases.json` hold the two together. */
export type CheckClass = "test" | "build" | "lint" | "types";

/** The last command of one class a stage's session ran. Mirrors `evidence::Check`. */
export interface StageCheck {
  class: CheckClass;
  /** Its short label, credentials redacted. */
  command: string;
  /** `refused`: stopped before it ran (a denial, the sandbox's boundary).
   *  `unknown`: it ran, and the journal can't tell how it went. */
  result: "passed" | "failed" | "timed_out" | "backgrounded" | "refused" | "unknown";
  /** How long it ran; null when the journal can't tell. */
  ms: number | null;
  /** The stage edited a file after the run started. */
  beforeEdit: boolean;
  /** Why an `unknown` result is unknown, when the journal can say (#1920):
   *  piped without `pipefail`, run in the background, or not readable.
   *  Absent otherwise. Mirrors `evidence::Hidden`. */
  why?: "piped" | "background" | "unread";
}

/** A claim of the artifact the journal doesn't back: the check never ran
 *  (`not_run`), it passed before the last edit (`stale`), its last run
 *  didn't pass (`last_failed`), or the journal can't tell (`unknown`).
 *  Mirrors `evidence::ClaimState`. */
export type ClaimState = "not_run" | "stale" | "last_failed" | "unknown";

/** Mirrors `evidence::Evidence` (#1483). */
export interface StageEvidence {
  checks: StageCheck[];
  unbacked: { class: CheckClass; state: ClaimState }[];
}

/** Another stage that could write in the worktree since a stage's attempt
 *  began (Rust `parallel::CoWriter`, #1944). */
export interface CoWriter {
  stageId: string;
  position: number;
  /** Its custom name, else its role. */
  name: string;
  /** It ran at the same time; false = after the attempt had ended. */
  beside: boolean;
}

export interface RunStage {
  id: string;
  runId: string;
  position: number;
  role: string;
  agentModel: string;
  /** Per-stage reasoning effort; null/absent = off (no thinking). */
  effort?: Effort | null;
  /** Escalation policy copied from the template — the stronger model this
   *  stage retried with when it escalated. null/absent = no model swap. */
  escalateModel?: string | null;
  /** Sticky run-state: true once this stage escalated (its one retry at the
   *  strong tier after a failure). Drives the escalated badge. */
  escalated: boolean;
  substrate: AgentSubstrate;
  checkpoint: boolean;
  status: RunStageStatus;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  /** True when the stage's model has no price (set by `get_run`): its spend
   *  reads "unpriced", is invisible to the run budget and never counts as
   *  saved. */
  unpricedModel?: boolean;
  /** True when an attempt of this stage stopped before its CLI reported
   *  usage (a Codex stage stopped before `turn.completed`; set by `get_run`):
   *  its cost reads "usage not reported", never $0.00, and like an unpriced
   *  stage it is invisible to the run budget. */
  usageUnreported?: boolean;
  /** The model the stage's last attempt actually ran on, when Claude Code's
   *  `system/init` named another than `agentModel` (set by `get_run`; #791).
   *  null/absent = it ran on the model it asked for. */
  ranModel?: string | null;
  /** How many tool calls Claude Code refused in the stage's last attempt
   *  (its result event's `permission_denials`; set by `get_run`; #893).
   *  0/absent = none. Each is in the stage's journal as "refused · …". */
  refusedCalls?: number;
  /** The checks the stage's session ran and the claims of its artifact they
   *  don't back, read from its own journal (set by `get_run`; #1483).
   *  null/absent when it ran none and claimed none. */
  evidence?: StageEvidence | null;
  /** The context size of the stage's latest top-level assistant message —
   *  input + cache read + cache write, Talk's `contextTokens` (set by
   *  `get_run` and `run://context`; #895). Claude CLI stages only; null/absent
   *  before the first message and for Codex/API stages. A finished stage
   *  keeps its final value; a restart clears it. */
  contextTokens?: number | null;
  /** The context window of the model that answered that message, from the
   *  provider catalog; null/absent when the catalog doesn't list it (the
   *  meter is then hidden, never drawn against a guess). */
  contextWindow?: number | null;
  /** Where Claude Code will compact the stage when that is short of the
   *  window's end: near 400K on a built-in native-1M model from Claude Code
   *  2.1.334, or the user's own `CLAUDE_CODE_AUTO_COMPACT_WINDOW` (set by
   *  `get_run` and `run://context`; #1422). null/absent otherwise, and once
   *  a reading clearly passed it in the stage's attempt. */
  compactAt?: number | null;
  /** That point is certain (the user's own window) rather than likely
   *  (Claude Code's own setting, which is rolling out and which settings
   *  files the app can't see can change). */
  compactCertain?: boolean | null;
  artifact: string | null;
  feedback: string | null;
  error: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  loopTargetPosition: number | null;
  loopMaxIterations: number;
  loopMode: "gated" | "auto" | null;
  loopIterations: number;
  /** Worktree diff captured when the stage finished; null for legacy runs. */
  diffSnapshot: string | null;
  /** Per-stage tool-turn budget (copied from the template; default 25). */
  maxIterations: number;
  /** Upstream stage positions (flow-edge deps), copied from the template. */
  parents: number[];
  /** Tool allowlist copied from the template; null = archetype default. */
  tools: string[] | null;
  /** Free display label copied from the template; null = archetype label. */
  customName: string | null;
  /** Free-form prompt additions copied from the template. */
  instructions: string | null;
  /** CLI session id from the stage's last run; enables --resume. Null for API stages and legacy rows. */
  sessionId: string | null;
  /** Git commit SHA captured before the stage ran (enables Discard). Null when capture failed or non-repo. */
  baselineCommit: string | null;
  /** Escape valve: the stage's `ask_director` questions while it is parked
   *  awaiting the director; null/absent otherwise. Its presence marks an
   *  awaiting_checkpoint stage as a question-block (answer form) rather than a
   *  normal gate (Approve/Reject). */
  blockedQuestions?: BlockedAsk | null;
  /** Secret guard (#730): set when an Action stage (commit / push / PR /
   *  merge / release) was held because the worktree holds a possible secret.
   *  `acknowledged` once the director approved proceeding past exactly these
   *  findings. Findings carry file, line and kind only — never the value. */
  secretHold?: SecretHold | null;
  /** The other stages that could write in the worktree while this attempt
   *  ran, or since (#1944): what a Discard would take with it. */
  coWriters?: CoWriter[];
  /** An Action stage held before it started, for files that two stages
   *  changed side by side (#1944). */
  heldSameFiles?: boolean;
  /** The notes a Resume left out of the prompt because the session had them:
   *  a Re-run starts without the session, so it offers them too (#1918). */
  resumeFeedback?: string | null;
}
export interface RunDetail {
  run: Run | null;
  stages: RunStage[];
  /** How many commits a provenance export of the run would name (#1425):
   *  the last commit its stages made on each branch. Absent from older builds. */
  provenanceSubjects?: number;
  /** The run is of the First build crew (#1318). Absent from older builds. */
  firstBuild?: boolean;
  /** `first_build` while the First build runs on its own; null once its
   *  posture ended (or for any other run). */
  posture?: string | null;
  /** A Routine dispatched the run, so its mission's `readonly` git axis
   *  confined it (#2155). Absent from older builds. */
  byRoutine?: boolean;
  /** Decisions the First build made on its own, each counted once. */
  autoDecisions?: number;
  /** What the first-build boundary refused, each counted once. */
  boundaryRefusals?: number;
  /** The run's latest boundary proof, as journaled. */
  boundaryProof?: BoundaryProofEntry | null;
  /** How many files the project holds, read only while a First build
   *  stage is halted; null when not read or past the count's cap. */
  projectFiles?: number | null;
  /** How a First build ends when its project came from a template (the
   *  template's own end: `a page you can open`); null otherwise. */
  endsWith?: string | null;
  /** Review loops a First build took in rounds since sent back (a round
   *  of changes resets the review's own count). */
  earlierLoops?: number;
  /** The files that stages which ran side by side both changed (#1944).
   *  Absent from older builds. */
  sameFiles?: SameFilesLine[];
}

/** Stages that ran side by side and changed the same files (matches Rust
 *  `parallel::SameFilesLine`). */
export interface SameFilesLine {
  stageIds: string[];
  text: string;
  /** It is about one file, and no more. */
  one: boolean;
  /** The director let the run go on since, with the line on screen. */
  seen: boolean;
}

/** Stages drawn side by side that won't run at the same time (matches Rust
 *  `parallel::Turns`). */
export interface CrewTurns {
  /** The positions of those that wait for another. */
  waits: number[];
  text: string;
  /** Side by side on those stages settles it. */
  mark: boolean;
}

/** One check of a boundary proof (#1318): what it tried, and how it came out. */
export interface BoundaryProbeEntry {
  probe: string;
  label: string;
  outcome: "refused" | "allowed" | "unproven";
  at: string;
  detail?: string;
}

/** A boundary proof as the journal holds it (`kind: "boundary"`). */
export interface BoundaryProofEntry {
  kind: "boundary";
  proven: boolean;
  at: string;
  profile: string | null;
  probes: BoundaryProbeEntry[];
}

/** A hot-edit to a pending, not-yet-started run stage. Every field is
 *  optional — `undefined` leaves it unchanged. `instructions: null` clears
 *  the field (mirrors Rust `update_run_stage`'s `None` = "leave unchanged"). */
export interface RunStagePatch {
  checkpoint?: boolean;
  instructions?: string | null;
  agentModel?: string;
  maxIterations?: number;
  loopMode?: "gated" | "auto";
}

/** The one wire encoding of a RunStagePatch, shared by `updateRunStage` and
 *  `rerunFromStage` so the two paths can never drift: `undefined` → `null`
 *  (Rust `None`, "leave unchanged"); `instructions: null` → `""` (Rust
 *  `Some("")`, which trims to a cleared field). */
function stagePatchArgs(patch?: RunStagePatch) {
  return {
    checkpoint: patch?.checkpoint ?? null,
    instructions: patch?.instructions === undefined ? null : (patch.instructions ?? ""),
    agentModel: patch?.agentModel ?? null,
    maxIterations: patch?.maxIterations ?? null,
    loopMode: patch?.loopMode ?? null,
  };
}
/** `drop_call`: resume a stage whose deferred tool is gone, dropping that call
 *  (Claude gets an error as its result and carries on). `continue_on_account`
 *  / `start_fresh`: answer a resume refused because the session began on
 *  another Claude account (#1530) — resume it once with
 *  `--allow-account-switch`, or re-run it without the session. */
export type CheckpointActionName =
  | "approve" | "reject" | "edit" | "abort" | "send_back" | "resume" | "drop_call"
  | "continue_on_account" | "start_fresh" | "discard";

/** What a checkpoint decision carries besides its stage and action. */
export interface CheckpointOptions {
  feedback?: string;
  modelOverride?: string;
  maxTurnsOverride?: number;
}

/** An archived stage attempt — a snapshot taken just before a loop-back /
 *  reject reset wiped the live stage row (matches Rust `StageIterationRow`). */
export interface StageIteration {
  id: string;
  runId: string;
  stageId: string;
  iteration: number;
  role: string;
  agentModel: string;
  status: string;
  /** Artifact JSON string (same shape as RunStage.artifact), or null. */
  artifact: string | null;
  error: string | null;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  /** The feedback that sent this attempt back (recorded on the review row). */
  closingFeedback: string | null;
  createdAt: string;
  /** The worktree diff as THIS attempt saw it; null for pre-snapshot archives. */
  diffSnapshot: string | null;
  /** [`RunStage.coWriters`] of the attempt. */
  coWriters?: CoWriter[];
}

/** Hierarchy tags a Claude Code (CLI-substrate) journal carries: an entry
 *  produced inside a native sub-agent names its spawner (`parent` = the
 *  `Agent`/`Task` tool_use id); the spawning tool entry carries `agentId`. */
export interface LiveEntryHierarchy {
  parent?: string;
  agentId?: string;
}

/** One live-activity entry streamed on `run://log` (see RUN_EVENTS.log). */
export type LiveEntry = LiveEntryHierarchy &
  (
    | { kind: "text"; text: string }
    | { kind: "tool"; tool: string; hint: string }
    | { kind: "tool_result"; ok: boolean; detail: string }
    | { kind: "notice"; text: string; firstBuild?: "continued" | "refused" | "ended" }
    // A First build's boundary proof (#1318), the first entry of its segment.
    | BoundaryProofEntry
  );

export type FileReadResult =
  | { kind: "text"; content: string; size: number; mtime: number }
  | { kind: "binary"; size: number; mtime: number }
  | { kind: "unsupportedEncoding"; size: number; mtime: number }
  | { kind: "tooLarge"; size: number };

/** One version of a file (#1890): `path` (in the workspace, or absolute), on
 *  disk or as git holds it, with the content id the diff names. Without an
 *  id, whatever is on disk now. */
export interface FileVersionRef {
  path: string;
  id: string | null;
  onDisk: boolean;
}

/** What a version is, by its bytes (`describe_file_version`). */
export interface FileVersion {
  /** Its content's git id, which its bytes are asked for by; "" when the
   *  file is too large to hash. */
  id: string;
  /** In bytes; an LFS pointer's is the size of the file it stands for. */
  size: number;
  /** "PNG image", "ZIP archive", "PYC file"… */
  kind: string;
  lfs: boolean;
  /** Whether it is an image to show, or why an image isn't shown. */
  preview: "image" | "tooLarge" | "tooManyPixels" | "unreadable" | "none";
  mime: string | null;
  width: number | null;
  height: number | null;
}

/** `read_file_lines` (#1046): the lines kept (`start > end` when the file
 *  ends before `start`), the file's line count once the read reached its end. */
export type LineRangeResult =
  | { kind: "text"; content: string; start: number; end: number; total: number | null; cut: boolean }
  | { kind: "binary" }
  | { kind: "unsupportedEncoding" };

/** Cheap stat for external-change detection. `null` = file no longer exists. */
export interface FileMeta {
  mtimeMs: number;
  size: number;
}

/** A workspace whose worktree contains a given file (Open With routing). */
export interface WorkspaceMatch {
  projectId: string;
  projectPath: string;
  workspaceId: string;
  workspaceName: string;
  root: string;
}

/** Payload of `octo://open-in-workspace` (Quick View → main window). */
export interface OpenInWorkspacePayload {
  projectId: string;
  projectPath: string;
  workspaceId: string;
  /** Relative to the workspace root, `/`-separated. */
  relativePath: string;
}

/** Payload of `octo://reduce-transparency`: macOS "Reduce transparency"
 *  changed (#1355). */
export interface ReduceTransparencyPayload {
  reduce: boolean;
}

/** Payload of `octo://open-run`: a crew chosen in the menu bar Octo's menu
 *  (#718). Rust has already shown the window. */
export interface OpenRunPayload {
  runId: string;
  workspaceId: string;
  projectId: string;
  projectPath: string;
}

/** Where a brief came from when it wasn't octopush-mcp (#1698,
 *  `handoff::HandoffVia`): an Epiku hand-off opened into the workspace, with
 *  the client (else the agent) it named, self-reported and never verified. */
export interface HandoffVia {
  source: "epiku";
  by: string | null;
}

/** A workspace an outside agent handed over with a brief that still waits
 *  (#1686, `handoff::HandoffWorkspace`). The brief itself comes out only
 *  through `getWorkspaceHandoff`. */
export interface HandoffWorkspace {
  workspaceId: string;
  projectId: string;
  projectName: string;
  projectPath: string;
  name: string;
  branch: string;
  /** The brief's first line, cut at 120 characters. */
  preview: string;
  handoffAt: string;
  /** Null (or absent, from an older core) for a brief octopush-mcp left. */
  via?: HandoffVia | null;
}

/** Which hand-off from Epiku (#1698): the connection's base URL, the Epiku
 *  project and its id. */
export interface EpikuHandoffKey {
  baseUrl: string;
  epikuProject: string;
  handoffId: string;
}

/** A project an Epiku hand-off can be opened in. */
export interface HandoffProject {
  projectId: string;
  projectName: string;
  projectPath: string;
}

/** A hand-off read from Epiku that waits to be opened (#1698,
 *  `epiku_handoffs::WaitingHandoff`): no workspace yet. */
export interface EpikuHandoff extends EpikuHandoffKey {
  title: string;
  /** The brief's first line, cut at 120 characters. */
  preview: string;
  intent: "build" | "fix";
  story: string | null;
  /** The client it named, else the agent; self-reported. */
  by: string | null;
  receivedAt: string;
  /** The projects that receive from its Epiku project now; two or more and
   *  the card asks which. */
  projects: HandoffProject[];
}

/** What `openEpikuHandoff` made: the workspace whose Talk holds the brief. */
export interface OpenedHandoff {
  workspaceId: string;
  projectId: string;
  projectPath: string;
  handoffAt: string;
}

/** The quiet status line of a project's hand-offs from Epiku
 *  (`get_epiku_handoff_status`). */
export interface EpikuHandoffStatus {
  /** Its tracker is Epiku and its switch is on. */
  receiving: boolean;
  readAt: string | null;
  error: string | null;
  retryAt: string | null;
  refused: number;
  refusedWhy: string | null;
  /** The latest pick-up told to Epiku was refused because the token can
   *  only read (#1784); absent from an older core. */
  ackReadOnly?: boolean;
}

/** A draft an outside agent staged with `create_run`, never started (#1686). */
export interface HandoffRun {
  runId: string;
  workspaceId: string;
  projectId: string;
  projectName: string;
  projectPath: string;
  workspaceName: string;
  /** The task's first line, cut at 120 characters. */
  task: string;
  pipelineName: string | null;
  handoffAt: string;
}

/** A workspace's waiting brief and its stamp (`get_workspace_handoff`). */
export interface WorkspaceBrief {
  brief: string;
  handoffAt: string;
  via?: HandoffVia | null;
}

/** What waits to begin (`list_handoffs`). */
export interface Handoffs {
  workspaces: HandoffWorkspace[];
  runs: HandoffRun[];
  /** Absent from an older core. */
  epiku?: EpikuHandoff[];
}

/** Payload of `handoff://changed`: the list, and the keys of the hand-offs
 *  that arrived since the app last looked (`workspace:<id>@<handoffAt>`,
 *  `run:<id>`, `epiku:<baseUrl>|<project>|<id>`). */
export interface HandoffChanged {
  handoffs: Handoffs;
  added: string[];
}

/** Payload of `octo://open-talk`: a Talk conversation whose approval card
 *  waits, chosen in the menu bar Octo's menu. Rust has already shown the window. */
export interface OpenTalkPayload {
  threadId: string;
  workspaceId: string;
  projectId: string;
  projectPath: string;
}

export type PullKind = "ok" | "diverged" | "conflict" | "error";
export interface PullOutcome { kind: PullKind; output: string }

export type ContinueKind = "ok" | "moreConflicts" | "error";
export interface ContinueOutcome { kind: ContinueKind; output: string }

export interface LastCommit { shortSha: string; subject: string; body: string }

/** `git_ops::CommittedDiff`: what a workspace committed since its base —
 *  the merge base → HEAD tree diff Review shows as "Since base" (#851). */
export interface CommittedDiff {
  base: string | null;
  /** Short SHA of the merge base, when one resolved. */
  mergeBase: string | null;
  /** Short SHA of HEAD, when there is one: an amend that keeps the count and
   *  merge base still moves it. */
  head: string | null;
  /** Commits on HEAD since the merge base. */
  commits: number;
  /** Unified diff; "" when there are no commits ahead. */
  diff: string;
}

/** `workspace_ports::PortBlock`: the workspace's ports, `base` up to
 *  `base + count - 1`. */
export interface PortBlock {
  base: number;
  count: number;
}

/** `workspace_ports::Listener`: a TCP port the workspace's own processes
 *  listen on (#1594). */
export interface WorkspaceListener {
  port: number;
  pid: number;
  /** The command name `lsof` gives the process. */
  process: string;
  /** Whether the port is in the workspace's block. */
  inBlock: boolean;
  /** The daemon terminal it runs under (a Run session's id); null for a
   *  crew stage's. Absent from a backend older than #1599. */
  terminal?: string | null;
}

/** `git_ops::DiffSize`: files and lines from the merge base with `base` to
 *  the working tree (commits, edits and untracked files). `base` is null when
 *  the workspace has none that resolves: the size is then the uncommitted
 *  changes against HEAD. */
export interface DiffSize {
  files: number;
  added: number;
  removed: number;
  base: string | null;
  /** Untracked entries counted as files but not line-counted (a large
   *  untracked directory, or past the read budget). */
  untrackedSkipped: number;
}

/** One line of per-line blame (G7 slice III). Lines are 1-based and refer
 *  to the committed (HEAD) version of the file. */
export interface BlameLine {
  line: number;
  shaShort: string;
  authorName: string;
  timestampMs: number;
  summary: string;
}

/** One row of the commit history browser (G7 slice III). */
export interface CommitInfo {
  sha: string;
  shaShort: string;
  summary: string;
  authorName: string;
  /** Author time, ms since epoch — format relatively in the UI. */
  timestampMs: number;
  /** The whole message, trailers included (#1477). Absent from older builds. */
  message?: string;
}

/** One stash entry (G7 slice IV). Index 0 is the most recent (`stash@{0}`). */
export interface StashInfo {
  index: number;
  /** Full message as git records it ("On main: …" / "WIP on main: …"). */
  message: string;
  timestampMs: number;
}

import { invoke, Channel } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { emit, listen } from "@tauri-apps/api/event";
import { homeDir as tauriHomeDir } from "@tauri-apps/api/path";
import type {
  AdapterInfo,
  AppSettings,
  NotifyElsewhere,
  NotifyElsewherePreview,
  RunCostTelemetryStatus,
  SyncPrefs,
  SyncKind,
  SyncStatus,
  SyncSummary,
  Budget,
  BudgetPeriod,
  BudgetScope,
  BudgetStatus,
  BranchList,
  BranchPr,
  MergedArchive,
  MergedWorkspace,
  EditorChoice,
  ChatMessage,
  ChatThread,
  SkillMeta,
  SkippedDefinition,
  Attachment,
  McpToolInfo,
  McpServerConfig,
  McpServerStatus,
  ProjectMcpServer,
  ProjectMcpApproval,
  McpTrust,
  ApprovalAnswer,
  InstructionList,
  InstructionTarget,
  AppendedInstruction,
  CreateSessionArgs,
  DirectoryEntry,
  FileEdit,
  GitStatus,
  Issue,
  IssueTrackerConfig,
  ProjectIssueTracker,
  EpikuConfigView,
  Mission,
  UpdatedMission,
  LogbookMissionRow,
  ProductionMetrics,
  MissionFindings,
  FindingsEvent,
  ModelSuggestion,
  ModelWithProvider,
  GhIssue,
  Group,
  GroupScope,
  Pr,
  PrInfo,
  ShipReadiness,
  PrDraftContext,
  PerfStats,
  ProjectInfo,
  ProviderConfig,
  PtySession,
  RefreshPricingResult,
  ThreadCost,
  SessionUsage,
  RequestContext,
  PtySettledEvent,
  Session,
  SessionRecap,
  SearchHit,
  SessionTemplate,
  SpendSnapshot,
  TaskType,
  TerminalRecord,
  TestRunResult,
  ThemeConfig,
  TintName,
  TokenEvent,
  TokenReport,
  UsageBreakdown,
  UsageReport,
  GatewayReconciliation,
  Workspace,
  CreatedWorkspace,
  ShareOptions,
  ShareSpec,
  WorkspaceCacheSizes,
  WorkspaceGitSummary,
  ProjectCollisions,
} from "./types";

// ─── Entitlement (premium scaffolding — P0) ───────────────────────
export type Plan = "free" | "pro" | "team" | "enterprise";
export interface Entitlement {
  plan: Plan;
  features: string[];
  /** Monthly Direct-run cap; null = unlimited (the P0 state). */
  directRunsPerMonth: number | null;
}
export interface DirectRunUsage {
  used: number;
  limit: number | null;
  remaining: number | null;
}

// ─── Accounts (P1) ────────────────────────────────────────────────
export interface AuthStatus {
  signedIn: boolean;
  email: string | null;
  name: string | null;
}

// ─── Cross-machine run history (Pro-real Part B / B1) ──────────────
// NOTE: this mirrors the Rust `SyncRun` blob, which is intentionally
// `snake_case` (it's a portable wire+storage format shared with the sync
// server, which keys on `run_id`/`machine_id`) — unlike the camelCase IPC
// types elsewhere. It is rendered as INERT TEXT only (never as HTML).
export interface SyncedRunStage {
  role: string;
  model: string | null;
  status: string;
  cost_usd: number;
  /** On the summary stage that stands in for stages cut to fit the sync size
   *  limit: one of them was unpriced on the Mac that ran it (#978). On any
   *  other stage: its cost had no figure (#1601). Absent (false) otherwise
   *  and on older payloads. */
  includes_unpriced?: boolean;
}
export interface SyncedRunStageDetail {
  position: number;
  role: string;
  model: string | null;
  status: string;
  cost_usd: number;
  error: string | null;
  artifact: string | null;
  /** LiveEntry-shaped values + {kind:"reset"} markers, passed through verbatim.
   *  Rendered as INERT TEXT only; unknown kinds are skipped. */
  journal: unknown[];
  diff: string | null;
}
export interface SyncedRunDetail {
  run_id: string;
  stages: SyncedRunStageDetail[];
}
export interface SyncedRun {
  run_id: string;
  machine_id: string;
  machine_name: string | null;
  workspace_name: string | null;
  task: string;
  status: string;
  cost_usd: number;
  input_tokens: number;
  output_tokens: number;
  created_at: string;
  finished_at: string | null;
  stages: SyncedRunStage[];
}

/** An OS file drag over the window (`ipc.onFileDrop`): it enters, moves,
 *  leaves, or drops these paths. */
export type FileDropEvent =
  | { type: "enter" | "over" | "leave" }
  | { type: "drop"; paths: string[] };

/** The home folder, once read (`ipc.homeDir`). */
let homeDirRead: Promise<string> | null = null;

export const ipc = {
  // ─── Sessions ─────────────────────────────────────────────────
  createSession: (args: CreateSessionArgs) =>
    invoke<Session>("create_session", { args }),

  listSessions: () => invoke<Session[]>("list_sessions"),

  writeToSession: (sessionId: string, data: Uint8Array) =>
    invoke<void>("write_to_session", {
      sessionId,
      data: Array.from(data),
    }),

  writeTextToSession: (sessionId: string, text: string) =>
    invoke<void>("write_text_to_session", { sessionId, text }),

  resizeSession: (sessionId: string, rows: number, cols: number) =>
    invoke<void>("resize_session", { sessionId, rows, cols }),

  killSession: (sessionId: string) =>
    invoke<void>("kill_session", { sessionId }),

  deleteSession: (sessionId: string) =>
    invoke<void>("delete_session", { sessionId }),

  // ─── Tokens ───────────────────────────────────────────────────
  getTokenReport: (sessionId?: string) =>
    invoke<TokenReport>("get_token_report", { sessionId: sessionId ?? null }),

  recordTokenEvent: (event: TokenEvent) =>
    invoke<void>("record_token_event", { event }),

  getBudgetStatus: (sessionId: string) =>
    invoke<BudgetStatus>("get_budget_status", { sessionId }),

  setTokenBudget: (sessionId: string, budget: number | null) =>
    invoke<void>("set_token_budget", { sessionId, budget }),

  // ─── Templates ────────────────────────────────────────────────
  listTemplates: () => invoke<SessionTemplate[]>("list_templates"),

  saveTemplate: (template: SessionTemplate) =>
    invoke<void>("save_template", { template }),

  deleteTemplate: (name: string) =>
    invoke<void>("delete_template", { name }),

  // ─── Providers / Agents ───────────────────────────────────────
  listProviders: () => invoke<ProviderConfig[]>("list_providers"),

  saveProviders: (providers: ProviderConfig[]) =>
    invoke<void>("save_providers", { providers }),

  getDefaultProviders: () =>
    invoke<ProviderConfig[]>("get_default_providers"),

  listModels: () => invoke<ModelWithProvider[]>("list_models"),

  suggestModel: (taskType: TaskType) =>
    invoke<ModelSuggestion>("suggest_model", { taskType }),

  listAdapters: () => invoke<AdapterInfo[]>("list_adapters"),

  switchAgent: (sessionId: string, newModel: string) =>
    invoke<{ session: Session; appliedToPty: boolean; message: string }>(
      "switch_agent",
      { sessionId, newModel },
    ),

  // ─── Recap / Export ────────────────────────────────────────────
  getSessionRecap: (sessionId: string) =>
    invoke<SessionRecap>("get_session_recap", { sessionId }),

  exportSessionJson: (sessionId: string) =>
    invoke<string>("export_session_json", { sessionId }),

  exportSessionCsv: (sessionId: string) =>
    invoke<string>("export_session_csv", { sessionId }),

  // ─── Theme ────────────────────────────────────────────────────
  /** `null` when the user has never chosen a theme — themeStore then seeds
   *  from `prefers-color-scheme` and keeps following the OS. */
  getTheme: () => invoke<ThemeConfig | null>("get_theme"),
  setTheme: (theme: ThemeConfig) => invoke<void>("set_theme", { theme }),
  listThemes: () => invoke<ThemeConfig[]>("list_themes"),

  // ─── Projects ───────────────────────────────────────────────────
  openProject: (path: string) => invoke<ProjectInfo>("open_project", { path }),
  /** Whether a path is a folder on this Mac (a dropped folder, before it is
   *  offered to open). */
  pathIsDir: (path: string) => invoke<boolean>("path_is_dir", { path }),
  /** OS file drags over this webview. Tauri's drag-drop handler takes every
   *  drag before WKWebView sees it, so DOM `drop` events never fire for
   *  files: this is the only way to see one. Resolves to the unlisten. */
  onFileDrop: (handler: (event: FileDropEvent) => void): Promise<() => void> => {
    try {
      return getCurrentWebview().onDragDropEvent((e) => {
        const p = e.payload;
        handler(p.type === "drop" ? { type: "drop", paths: p.paths } : { type: p.type });
      });
    } catch (e) {
      // No webview metadata (outside Tauri: tests, the clips harness): a
      // rejection the caller can ignore, never a throw inside its effect.
      return Promise.reject(e);
    }
  },
  listRecentProjects: () => invoke<ProjectInfo[]>("list_recent_projects"),
  /** Create a project. With a template (#1320) only its id and the user's
   *  words go: the backend writes the brief, which becomes the main
   *  workspace's task, and keeps the template's recipe outside the repo.
   *  `sketch` (#1950): the folder of one "Think it through". */
  createProject: (path: string, name: string, task?: string | null, template?: TemplateChoice | null, sketch = false) =>
    invoke<ProjectInfo>("create_project", { path, name, task: task ?? null, template: template ?? null, sketch }),
  /** The bundled project templates (#1320), each with whether its toolchain
   *  is on this Mac (one version probe per program, 3 s, in parallel). */
  listProjectTemplates: () => invoke<ProjectTemplateCard[]>("list_project_templates"),
  /** What a project holds, for the dialogs that name it (#1950). */
  projectContents: (projectId: string) => invoke<ProjectContents>("project_contents", { projectId }),
  /** A Talk turn ended in this workspace: the sketch to offer to make a
   *  project of, once in its life, or null (#1950). */
  sketchToOffer: (workspaceId: string) => invoke<string | null>("sketch_to_offer", { workspaceId }),
  /** That offer is on screen, so it isn't made again. */
  sketchOffered: (projectId: string) => invoke<void>("sketch_offered", { projectId }),
  /** "Make it a project" (#1950): the sketch becomes one where it is, by this
   *  name. Refused when it is a project already. */
  keepSketch: (projectId: string, name: string) => invoke<ProjectInfo>("keep_sketch", { projectId, name }),
  /** Post-build rename (G6): ATOMICALLY claim the one-shot rename for a
   *  workspace's project. Returns the prompt once (then marks it offered), else
   *  null (not a genesis project / already offered / unknown workspace). */
  claimGenesisRename: (workspaceId: string) =>
    invoke<{ projectId: string; prompt: string } | null>("claim_genesis_rename", { workspaceId }),
  cloneProject: (args: {
    path: string;
    url: string;
    nameOverride?: string;
    credentials?: { username: string; token: string; remember: boolean };
  }) =>
    invoke<ProjectInfo>("clone_project", {
      path: args.path,
      url: args.url,
      nameOverride: args.nameOverride ?? null,
      credentials: args.credentials ?? null,
    }),
  /** `null` leaves that field as it is: a rename never touches the tint. */
  updateProjectCustomization: (projectId: string, name: string | null, tint: string | null) =>
    invoke<void>("update_project_customization", { projectId, name, tint }),
  /** The Customize menu's No tint (#1352): the stored tint goes back to NULL.
   *  Called only through `saveProjectCustomization`. */
  clearProjectTint: (projectId: string) => invoke<void>("clear_project_tint", { projectId }),
  closeProject: (projectId: string) =>
    invoke<void>("close_project", { projectId }),
  deleteProject: (projectId: string) =>
    invoke<void>("delete_project", { projectId }),
  reopenProject: (projectId: string) =>
    invoke<void>("reopen_project", { projectId }),
  listClosedProjects: () => invoke<ProjectInfo[]>("list_closed_projects"),
  setProjectPinned: (projectId: string, pinned: boolean) =>
    invoke<void>("set_project_pinned", { projectId, pinned }),
  setProjectOrder: (ids: string[]) => invoke<void>("set_project_order", { ids }),

  // ─── Rail groups ────────────────────────────────────────────────
  /** Every group, both scopes: project groups, then each project's workspace
   *  groups, each run in `sortOrder`. */
  listGroups: () => invoke<Group[]>("list_groups"),
  /** Create a group and move `memberIds` into it in one step. It takes the
   *  place of its first member in rail order, or goes last when it has none.
   *  `projectId` is required for a `workspace` group and refused for a
   *  `project` group. */
  createGroup: (args: {
    scope: GroupScope;
    projectId?: string | null;
    name: string;
    tint?: TintName | null;
    memberIds?: string[];
  }) =>
    invoke<Group>("create_group", {
      scope: args.scope,
      projectId: args.projectId ?? null,
      name: args.name,
      tint: args.tint ?? null,
      memberIds: args.memberIds ?? [],
    }),
  /** The backend trims the name and refuses an empty one. */
  renameGroup: (groupId: string, name: string) =>
    invoke<void>("rename_group", { groupId, name }),
  setGroupTint: (groupId: string, tint: TintName | null) =>
    invoke<void>("set_group_tint", { groupId, tint }),
  /** Persist the order of sibling groups (same scope, same project): each id
   *  gets its index as `sortOrder`, like `setProjectOrder`. */
  setGroupOrder: (ids: string[]) => invoke<void>("set_group_order", { ids }),
  /** Delete a group. Its members stay, ungrouped. */
  deleteGroup: (groupId: string) => invoke<void>("delete_group", { groupId }),
  /** Move a project or workspace into a group, or out of any group (`null`).
   *  Refused for a group of the other scope, and for a workspace group of
   *  another project. */
  setItemGroup: (kind: GroupScope, itemId: string, groupId: string | null) =>
    invoke<void>("set_item_group", { kind, itemId, groupId }),
  /** Move several items of one kind the same way, in one transaction: one
   *  refusal leaves them all where they were. */
  setItemsGroup: (kind: GroupScope, itemIds: string[], groupId: string | null) =>
    invoke<void>("set_items_group", { kind, itemIds, groupId }),

  // ─── Starts after (#960): a mission waiting on another of its project ───
  listWorkspacePrerequisites: (projectId: string) =>
    invoke<Prerequisite[]>("list_workspace_prerequisites", { projectId }),
  /** Replaces any earlier link; refused (in English) for a cycle or an archived prerequisite. */
  setWorkspacePrerequisite: (workspaceId: string, afterWorkspaceId: string, condition: PrerequisiteCondition,
                             branchFromPrerequisite: boolean, autoStart: boolean) =>
    invoke<Prerequisite>("set_workspace_prerequisite", { workspaceId, afterWorkspaceId, condition, branchFromPrerequisite, autoStart }),
  clearWorkspacePrerequisite: (workspaceId: string) => invoke<void>("clear_workspace_prerequisite", { workspaceId }),
  /** Fast-forward the waiting mission to its prerequisite's branch (#1595),
   *  read from its link: the record, or why it stays where it is. Call it
   *  before the link is cleared. */
  startFromPrerequisiteBranch: (workspaceId: string) =>
    invoke<StartFromOutcome>("start_from_prerequisite_branch", { workspaceId }),
  /** What a mission started from, when it started from another's branch. */
  getStartedFrom: (workspaceId: string) => invoke<StartedFrom | null>("get_started_from", { workspaceId }),
  getStack: (workspaceId: string) => invoke<Stack | null>("get_stack", { workspaceId }),
  markStackLanded: (workspaceId: string) => invoke<void>("mark_stack_landed", { workspaceId }),

  // ─── Workspaces ─────────────────────────────────────────────────
  createWorkspace: (projectId: string, projectPath: string, name: string, task: string,
                    branch: string, fromBranch: string, setupScript: string,
                    intent: string | null, gitIsolation: string | null,
                    execIsolation: string | null) =>
    invoke<CreatedWorkspace>("create_workspace", { projectId, projectPath, name, task, branch, fromBranch, setupScript, intent, gitIsolation, execIsolation }),
  /** Remember the project's setup-script template (read by Routines). */
  setProjectSetupScript: (projectId: string, script: string) =>
    invoke<void>("set_project_setup_script", { projectId, script }),
  /** The setup script the repo declares in `.conductor/settings.toml` (with
   *  `settings.local.toml` on top), or null — also null once the project has a
   *  saved setup template. The backend reads the project's own path from the
   *  DB. Reading it never runs it. */
  conductorSetupScript: (projectId: string) =>
    invoke<string | null>("conductor_setup_script", { projectId }),
  /** The project's "Share with new missions" list, and what its main checkout
   *  could share. The backend reads the project's own path from the DB. */
  shareWithMissions: (projectId: string) =>
    invoke<ShareOptions>("share_with_missions", { projectId }),
  /** Remember what the project shares with new missions (sanitized server-side). */
  setShareWithMissions: (projectId: string, spec: ShareSpec) =>
    invoke<void>("set_share_with_missions", { projectId, spec }),
  listWorkspaces: (projectId: string) => invoke<Workspace[]>("list_workspaces", { projectId }),

  // ─── Missions ───────────────────────────────────────────────────
  listMissions: (projectId: string) => invoke<Mission[]>("list_missions", { projectId }),
  getMission: (missionId: string) => invoke<Mission | null>("get_mission", { missionId }),
  createMission: (
    projectId: string, intent: string, title: string,
    gitIsolation: string, execIsolation: string,
    workspaceId: string | null, linkedIssueKey: string | null,
  ) =>
    invoke<Mission>("create_mission", {
      projectId, intent, title, gitIsolation, execIsolation, workspaceId, linkedIssueKey,
    }),
  updateMission: (
    missionId: string, title: string | null, status: string | null, linkedIssueKey: string | null,
    execIsolation: string | null = null,
  ) => invoke<UpdatedMission>("update_mission", { missionId, title, status, linkedIssueKey, execIsolation }),
  archiveMission: (missionId: string) => invoke<void>("archive_mission", { missionId }),

  // ─── Logbook ────────────────────────────────────────────────────
  /** Per-mission scope is free; project/global (the Logbook Room) is Pro. */
  logbookSummary: (scopeType: string, scopeId: string | null, from: string, to: string) =>
    invoke<LogbookMissionRow[]>("logbook_summary", { scopeType, scopeId, from, to }),
  /** The production metrics at the Logbook's top (#1869), Pro. `projectId`
   *  null reads every project; `previousFrom` null compares with nothing. */
  productionMetrics: (ask: {
    projectId: string | null;
    crewId: string | null;
    from: string;
    to: string;
    previousFrom: string | null;
  }) => invoke<ProductionMetrics>("production_metrics", ask),
  /** Read a project's merged pull requests from GitHub for the periods from
   *  `since` on. The next `productionMetrics` says what came of it. */
  readMerges: (projectId: string, since: string) => invoke<void>("read_merges", { projectId, since }),

  // ─── A mission's findings (#1238) ───────────────────────────────
  /** A mission's newest findings report and how many came before it; `null`
   *  until its director files one. Reports outlive the workspace. */
  getMissionFindings: (missionId: string) =>
    invoke<MissionFindings | null>("get_mission_findings", { missionId }),
  /** A findings report was stored (`submit_findings`). */
  onFindings: (handler: (event: FindingsEvent) => void) =>
    listen<FindingsEvent>("chat://findings", (e) => handler(e.payload)),

  workspacesGitSummary: (projectId: string) =>
    invoke<WorkspaceGitSummary[]>("workspaces_git_summary", { projectId }),
  /** Collision radar (#732): live workspaces of a project changing the same
   *  files. Read-only; the backend reuses a report for a few seconds unless
   *  `force` (or a workspace's HEAD moved). */
  projectCollisions: (projectId: string, force = false) =>
    invoke<ProjectCollisions>("project_collisions", { projectId, force }),
  deleteWorkspace: (workspaceId: string, projectPath: string, branch: string, worktreePath: string | null) =>
    invoke<void>("delete_workspace", { workspaceId, projectPath, branch, worktreePath }),
  archiveWorkspace: (workspaceId: string, projectPath: string, branch: string, worktreePath: string | null) =>
    invoke<void>("archive_workspace", { workspaceId, projectPath, branch, worktreePath }),
  renameWorkspace: (workspaceId: string, name: string) =>
    invoke<void>("rename_workspace", { workspaceId, name }),
  listArchivedWorkspaces: (projectId: string) =>
    invoke<Workspace[]>("list_archived_workspaces", { projectId }),
  restoreWorkspace: (workspaceId: string, projectPath: string, branch: string, worktreePath: string | null) =>
    invoke<void>("restore_workspace", { workspaceId, projectPath, branch, worktreePath }),
  updateWorkspaceCustomization: (
    workspaceId: string,
    glyph: string | null,
    tint: TintName | null,
  ) =>
    invoke<void>("update_workspace_customization", { workspaceId, glyph, tint }),

  // ─── Chat ───────────────────────────────────────────────────────
  sendChatMessage: (request: {
    workspaceId: string;
    threadId: string;
    workspacePath: string;
    model: string;
    userMessage: string;
    system?: string;
    maxTokens: number;
    /** The turn's reasoning effort: Swift low (run as the least the model
     *  takes, never more than Standard), Deep max (each model's highest),
     *  absent for Standard so the model keeps its own default; a model
     *  without effort control gets none. */
    effort?: Effort;
    attachments?: { mediaType: string; data: string }[];
    /** Re-run without inserting a new user row (history already ends with it). */
    regenerate?: boolean;
    /** Skip the backend budget gate for this turn (conscious per-turn override). */
    overrideBudget?: boolean;
    /** Where the `@` context blocks sit in `userMessage` (`SentContextBlock[]` as JSON). */
    contextBlocks?: string;
    /** This turn's id, sent back on its `done` (#1681). */
    turnId?: string;
  }) => invoke<void>("send_chat_message", { request }),
  listChatMessages: (threadId: string) => invoke<ChatMessage[]>("list_chat_messages", { threadId }),
  /** What `@chat:` attaches of another conversation (#1162): its summary
   *  row, or its asks (typed text only) and last answer. Refused for a
   *  conversation outside `workspaceId`. */
  chatThreadDigest: (workspaceId: string, threadId: string) =>
    invoke<{ summary: string | null; asks: string[]; lastAnswer: string | null }>("chat_thread_digest", {
      workspaceId,
      threadId,
    }),
  /** What the thread has cost so far, from the ledger (Companion). */
  getThreadCost: (threadId: string) => invoke<ThreadCost>("get_thread_cost", { threadId }),
  /** What the Claude Code session in a Run terminal has used (context size,
   *  spend, cache share, model). Null for a terminal with no known Claude
   *  Code session or no ledger row yet. Read-only. */
  getSessionUsage: (terminalId: string) =>
    invoke<SessionUsage | null>("get_session_usage", { terminalId }),
  /** What every request of a project carries: the measured fixed context,
   *  its price at the project's usual model and cache rate, and the files
   *  that make it up as ranked estimates. Read-only. */
  getRequestContext: (projectId: string) =>
    invoke<RequestContext>("get_request_context", { projectId }),
  /** Give a finished sub-agent more turns, optionally with a message from the
   *  user. Resolves when the continuation ends; the report row is rewritten
   *  via `chat://message-updated`. */
  /** `extraTurns` null = no turn limit on the continuation. */
  continueSubagent: (callId: string, instruction: string | null, extraTurns: number | null) =>
    invoke<void>("continue_subagent", { callId, instruction, extraTurns }),
  /** Delete a message and everything after it (Regenerate / Edit-and-resend). */
  truncateChatAfter: (threadId: string, messageId: number) =>
    invoke<void>("truncate_chat_after", { threadId, messageId }),
  /** Stop the in-flight agentic turn for this thread. */
  cancelChat: (threadId: string) => invoke<void>("cancel_chat", { threadId }),
  /** Stop one running sub-agent of a fan-out (its `Agent` call id) while
   *  the others go on; the turn keeps running. */
  stopSubagent: (callId: string) => invoke<void>("stop_subagent", { callId }),
  /** The workspace's conversations with a director turn running now. */
  listRunningThreads: (workspaceId: string) => invoke<string[]>("list_running_threads", { workspaceId }),
  /** Answer a turn-limit card: extra turns for the paused writing sub-agent,
   *  or null to accept its partial report. */
  respondSubagentCap: (callId: string, extraTurns: number | null) =>
    invoke<void>("respond_subagent_cap", { callId, extraTurns }),
  /** Turn-limit cards still waiting on a thread (rehydrate after a reload). */
  pendingSubagentCaps: (threadId: string) =>
    invoke<Array<{ workspaceId: string; threadId: string; callId: string; description: string; subagentType: string | null; turnsUsed: number }>>(
      "pending_subagent_caps",
      { threadId },
    ),
  /** The approval cards still waiting on a thread, oldest first (a reloaded
   *  webview shows them again: a card waits until it is answered). */
  pendingApprovals: (threadId: string) =>
    invoke<Array<{ workspaceId: string; threadId: string; callId: string; command: string; reason: string; secret?: boolean; coversUncommitted?: boolean; nothingFound?: boolean; kind?: "mcp" | "read" | "write" | "run" | "edit" | "exec" | "config" | "server"; sensitive?: boolean; rememberDir?: string; rememberCommand?: boolean; planOnly?: boolean; diff?: string; askFirst?: boolean; trustServer?: string; trustTool?: string }>>(
      "pending_approvals",
      { threadId },
    ),
  /** Resolve an inline approval for a dangerous agent command. `grant` also
   *  keeps the grant the card offers for the conversation (#1229); "tool"
   *  and "server" an MCP card's app-wide trust (#1243). */
  respondApproval: (callId: string, decision: ApprovalAnswer) =>
    invoke<void>("respond_approval", { callId, decision }),
  /** A Talk conversation's grants (#1229), oldest first: the folders its
   *  commands read and its file tools write, and the exact commands it runs,
   *  without asking. None applies in Plan only. */
  listThreadGrants: (threadId: string) => invoke<TalkGrant[]>("list_thread_grants", { threadId }),
  /** Revoke one grant; resolves to the conversation's remaining grants. */
  revokeThreadGrant: (threadId: string, grant: TalkGrant) =>
    invoke<TalkGrant[]>("revoke_thread_grant", { threadId, grant }),
  /** A conversation gained a grant (answered on a card). */
  onGrantsChanged: (handler: (threadId: string) => void) =>
    listen<{ threadId: string }>("chat://grants-changed", (e) => handler(e.payload.threadId)),
  /** Run a `$`-direct command in the thread's TALK shell (no LLM). Persists the
   *  command + output into the conversation; returns cwd/exit for the badge.
   *  Secret guard (#819): a command that commits, pushes or opens a PR
   *  rejects with `SecretsFound` (see `lib/secretGuard`) before it runs;
   *  `allowFindings` echoes the confirm's fingerprint for this one run. */
  runShellCommand: (request: {
    workspaceId: string;
    threadId: string;
    workspacePath: string;
    command: string;
    allowFindings?: string;
  }) =>
    invoke<{
      output: string;
      exitCode: number;
      ok: boolean;
      cwd: string;
      cwdLabel: string;
      live: boolean;
    }>("run_shell_command", { request }),
  /** SIGINT (Ctrl-C) a thread's live `$`-direct process. */
  stopShellCommand: (threadId: string) =>
    invoke<void>("stop_shell_command", { threadId }),
  /** Forward keystrokes to a thread's live process (interactive stdin). */
  sendShellInput: (threadId: string, data: string) =>
    invoke<void>("send_shell_input", { threadId, data }),
  /** Resize a thread's PTY so a full-screen TUI fits the live panel. */
  resizeShell: (threadId: string, rows: number, cols: number) =>
    invoke<void>("resize_shell", { threadId, rows, cols }),
  /** A conversation's background processes (#1160), oldest first. */
  listBackgroundProcesses: (threadId: string) =>
    invoke<BackgroundProcess[]>("list_background_processes", { threadId }),
  /** A workspace's background processes, every conversation's. */
  listWorkspaceBackgroundProcesses: (workspaceId: string) =>
    invoke<BackgroundProcess[]>("list_workspace_background_processes", { workspaceId }),
  /** What one printed, raw and as kept; new chunks arrive as `chat://background-output`. */
  readBackgroundOutput: (threadId: string, id: string) =>
    invoke<BackgroundOutput>("read_background_output", { threadId, id }),
  /** Stop one of them, with its process group. */
  stopBackgroundProcess: (threadId: string, id: string) =>
    invoke<BackgroundProcess>("stop_background_process", { threadId, id }),
  /** Most-recently-used `$`-direct commands for a workspace (recall palette). */
  listShellHistory: (workspaceId: string, limit?: number) =>
    invoke<string[]>("list_shell_history", { workspaceId, limit }),

  // ─── Chat threads (conversations) ────────────────────────────────
  listChatThreads: (workspaceId: string) =>
    invoke<ChatThread[]>("list_chat_threads", { workspaceId }),
  createChatThread: (workspaceId: string, title?: string) =>
    invoke<ChatThread>("create_chat_thread", { workspaceId, title }),
  renameChatThread: (threadId: string, title: string) =>
    invoke<void>("rename_chat_thread", { threadId, title }),
  setThreadPinned: (threadId: string, pinned: boolean) =>
    invoke<void>("set_thread_pinned", { threadId, pinned }),
  deleteChatThread: (threadId: string) =>
    invoke<void>("delete_chat_thread", { threadId }),

  // ─── Talk checkpoints: rewind files, fork from a turn (#958) ──────
  // The backend resolves the thread's worktree itself; no path is passed.
  /** The turns of a thread that can be rewound, the ones without a checkpoint, and whether an undo is on offer. */
  listTalkCheckpoints: (threadId: string) =>
    invoke<TalkCheckpoints>("list_talk_checkpoints", { threadId }),
  /** The files a turn changed, between its two checkpoints (#1152); none without both. */
  talkTurnChanges: (threadId: string, messageId: number) =>
    invoke<TurnChange[]>("talk_turn_changes", { threadId, messageId }),
  /** A turn's unified diff, between its two checkpoints: Review's This turn scope. */
  talkTurnDiff: (threadId: string, messageId: number, ignoreWhitespace?: boolean) =>
    invoke<string>("talk_turn_diff", { threadId, messageId, ignoreWhitespace }),
  /** What rewinding to a turn would change (nothing is written). */
  previewTalkRewind: (threadId: string, messageId: number) =>
    invoke<RewindPreview>("preview_talk_rewind", { threadId, messageId }),
  /** Rewind to a turn; `expected` is the confirmed preview's `current`. */
  rewindTalkFiles: (threadId: string, messageId: number, expected: string) =>
    invoke<RewindOutcome>("rewind_talk_files", { threadId, messageId, expected }),
  undoTalkRewind: (threadId: string) =>
    invoke<RewindOutcome>("undo_talk_rewind", { threadId }),
  /** A new thread with the history before a user turn; the turn becomes its draft. */
  forkChatThread: (threadId: string, messageId: number) =>
    invoke<{ thread: ChatThread; draft: string }>("fork_chat_thread", { threadId, messageId }),

  // ─── Skills ──────────────────────────────────────────────────────
  listSkills: (workspacePath: string) =>
    invoke<SkillMeta[]>("list_skills", { workspacePath }),
  /** The workspace's skill files left unread: a project skill that resolves
   *  outside the project, or one over 4 MiB. The slash menu lists them. */
  listSkippedSkills: (workspacePath: string) =>
    invoke<SkippedDefinition[]>("list_skipped_skills", { workspacePath }),
  /** The `subagent_type`s Talk's `Agent` tool can run under: the workspace's
   *  `.claude/agents/*.md` definitions and the built-in types (project ∪ user
   *  ∪ built-in, project shadows). */
  listSubagentTypes: (workspacePath: string) =>
    invoke<SubagentTypeMeta[]>("list_subagent_types", { workspacePath }),

  // ─── Attachments ─────────────────────────────────────────────────
  readAttachment: (path: string) => invoke<Attachment>("read_attachment", { path }),

  // ─── MCP ─────────────────────────────────────────────────────────
  listMcpTools: (workspacePath: string) =>
    invoke<McpToolInfo[]>("list_mcp_tools", { workspacePath }),
  /** Every server configured for the worktree (user ∪ project config) with
   *  Talk's live status for it. Spawns nothing. */
  listMcpServerStatus: (workspacePath: string) =>
    invoke<McpServerStatus[]>("list_mcp_server_status", { workspacePath }),
  /** The Settings › Integrations servers only, with their live status: what
   *  a Direct stage can choose. Spawns nothing. */
  listUserMcpServerStatus: () => invoke<McpServerStatus[]>("list_user_mcp_server_status"),
  /** The worktree's own `.claude/mcp.json` servers and where each stands
   *  (#1245). Spawns nothing. */
  listProjectMcpServers: (workspacePath: string) =>
    invoke<ProjectMcpServer[]>("list_project_mcp_servers", { workspacePath }),
  listProjectMcpApprovals: () => invoke<ProjectMcpApproval[]>("list_project_mcp_approvals"),
  /** Revoke a project server's approval and stop it; by project id, or by a
   *  worktree of the project. */
  revokeProjectMcpServer: (server: string, where: { projectId: string } | { workspacePath: string }) =>
    invoke<boolean>("revoke_project_mcp_server", { server, ...where }),
  /** What the user trusts to run without an MCP card in Edit freely, per
   *  server (#1243), that still holds for its user-level entry. With a
   *  worktree, without the servers its own `.claude/mcp.json` defines. */
  listMcpTrust: (workspacePath?: string) =>
    invoke<McpTrust[]>("list_mcp_trust", { workspacePath: workspacePath ?? null }),
  /** Revoke the trust in a server's tool, or in the whole server (`tool`
   *  null); resolves to what is left. The next call asks again. */
  revokeMcpTrust: (server: string, tool: string | null) =>
    invoke<McpTrust[]>("revoke_mcp_trust", { server, tool }),
  /** The instruction files Talk follows in a worktree (its CLAUDE.md chain,
   *  or AGENTS.md), each with its token estimate, and how many skipped files
   *  weren't listed. Reads only. */
  listProjectInstructions: (workspacePath: string) =>
    invoke<InstructionList>("list_project_instructions", { workspacePath }),
  /** The MCP servers switched off in one Talk conversation (none by default). */
  getThreadMcpDisabled: (threadId: string) => invoke<string[]>("get_thread_mcp_disabled", { threadId }),
  /** Turn one server off (or back on) in a conversation; resolves to its new
   *  off list. The backend reads and writes the list under one lock. */
  setThreadMcpServer: (threadId: string, server: string, off: boolean) =>
    invoke<string[]>("set_thread_mcp_server", { threadId, server, off }),
  /** A Talk conversation's permission mode, as stored and as its turns run
   *  it: `plan` (Plan only), `ask` (Ask first) or `edit` (Edit freely, the
   *  default). No mission changes it (#2155), so `effective` is what is
   *  stored and `forced` is false. Talk reads it at each round boundary. */
  getThreadPermissionMode: (threadId: string) =>
    invoke<{ stored: PermissionMode; effective: PermissionMode; forced: boolean }>("get_thread_permission_mode", { threadId }),
  /** Set a conversation's permission mode; resolves to the mode stored. A
   *  turn that is running takes it from its next round and notes the switch. */
  setThreadPermissionMode: (threadId: string, mode: PermissionMode) =>
    invoke<PermissionMode>("set_thread_permission_mode", { threadId, mode }),
  /** Settings saved the MCP config, Reconnect restarted a server, Talk's
   *  discovery started (or failed to start) servers, or the MCP trust changed
   *  (a card's lasting answer, a revoke). If any subscription fails, the
   *  others are dropped and the promise rejects. */
  onMcpChanged: async (handler: () => void) => {
    const subs = await Promise.allSettled([
      listen("mcp://config-changed", () => handler()),
      listen("mcp://status-changed", () => handler()),
      listen("mcp://trust-changed", () => handler()),
    ]);
    const offs = subs.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
    const failed = subs.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (failed) {
      offs.forEach((off) => off());
      throw failed.reason;
    }
    return () => offs.forEach((off) => off());
  },
  getMcpConfig: () => invoke<Record<string, McpServerConfig>>("get_mcp_config"),
  /** Save the user-level servers; returns them as saved (remote bridges
   *  rebuilt, no secret value). `secrets` (server → env name → typed value)
   *  go to the login Keychain, never to mcp.json; `renamed` (new name → old)
   *  moves a renamed server's Keychain items and carries the rename over to
   *  the conversations that had the old name switched off. */
  saveMcpConfig: (
    servers: Record<string, McpServerConfig>,
    secrets: Record<string, Record<string, string>> = {},
    renamed: Record<string, string> = {},
  ) => invoke<Record<string, McpServerConfig>>("save_mcp_config", { servers, secrets, renamed }),
  testMcpServer: (name: string, config: McpServerConfig) =>
    invoke<McpToolInfo[]>("test_mcp_server", { name, config }),
  /** Stop Talk's cached connection to the server, then run the same smoke test as Test. */
  reconnectMcpServer: (name: string, config: McpServerConfig) =>
    invoke<McpToolInfo[]>("reconnect_mcp_server", { name, config }),
  /** Delete mcp-remote's saved browser sign-in for a remote server and stop
   *  Talk's connection to it; returns how many files went. */
  clearMcpSignIn: (name: string, config: McpServerConfig) =>
    invoke<number>("clear_mcp_sign_in", { name, config }),

  // ─── Git ────────────────────────────────────────────────────────
  getGitStatus: (path: string) => invoke<GitStatus>("get_git_status", { path }),
  /** Local + remote-tracking branches. Locals come repo-default first, then
   *  alphabetical; remotes are fully qualified (`origin/dev`). */
  listBranches: (path: string) => invoke<BranchList>("list_branches", { path }),
  getGitDiff: (path: string, ignoreWhitespace?: boolean) =>
    invoke<string>("get_git_diff", { path, ignoreWhitespace }),
  /** The workspace's diff size against its base (Mission Control cards);
   *  null when the workspace or its worktree is gone. */
  workspaceDiffSize: (workspaceId: string) =>
    invoke<DiffSize | null>("workspace_diff_size", { workspaceId }),
  /** The workspace's block of local ports (#1219), allocated on first ask;
   *  its Run terminals and Talk shell get it as `OCTOPUSH_PORT` and
   *  `OCTOPUSH_PORT_COUNT`. null when the workspace is gone or none is free. */
  workspacePorts: (workspaceId: string) =>
    invoke<PortBlock | null>("workspace_ports", { workspaceId }),
  /** What the workspace serves (#1594): the TCP ports its terminals, its
   *  runs' stages and their descendants listen on, sorted by port. */
  workspaceListeners: (workspaceId: string) =>
    invoke<WorkspaceListener[]>("workspace_listeners", { workspaceId }),
  /** Run recipes (#1310): the workspace's saved `.octopush/run.json`, the
   *  recipes inferred from its tree, its ports, a preview it serves now and,
   *  with a conversation of the workspace, the posture a recipe runs under.
   *  Reads files only. */
  runRecipes: (workspaceId: string, threadId?: string | null) =>
    invoke<RecipeReport>("run_recipes", { workspaceId, threadId: threadId ?? null }),
  /** Save a recipe as the workspace's `.octopush/run.json`. */
  saveRunRecipe: (workspaceId: string, recipe: RunRecipe) =>
    invoke<void>("save_run_recipe", { workspaceId, recipe }),
  /** Run a recipe the user confirmed: a static site on the read-only
   *  preview server, a dev server in the background in `threadId` (#1160),
   *  a CLI or tests on the normal command path, each behind the
   *  conversation's mode and the mission's sandbox. */
  startRunRecipe: (workspaceId: string, threadId: string | null, recipe: RunRecipe) =>
    invoke<RecipeOutcome>("start_run_recipe", { workspaceId, threadId, recipe }),
  /** Stop the workspace's CLI or test recipe run. */
  stopRunRecipe: (workspaceId: string) => invoke<boolean>("stop_run_recipe", { workspaceId }),
  /** Stop the workspace's static preview. */
  stopStaticPreview: (workspaceId: string) => invoke<boolean>("stop_static_preview", { workspaceId }),
  /** Whether something answers on a local port (a dev server coming up). */
  recipePortAnswers: (port: number) => invoke<boolean>("recipe_port_answers", { port }),
  /** Why the result card's window won't show the preview page at `path`
   *  (a URL path), or null when it will (#1330). */
  previewWindowRefusal: (workspaceId: string, path: string) =>
    invoke<string | null>("preview_window_refusal", { workspaceId, path }),
  /** What the workspace committed since its base (Review's "Since base");
   *  null when the worktree is gone or git timed out. */
  getCommittedDiff: (workspaceId: string, ignoreWhitespace?: boolean) =>
    invoke<CommittedDiff | null>("get_committed_diff", { workspaceId, ignoreWhitespace }),

  // ─── File operations ───────────────────────────────────────────
  openFileInSystem: (path: string) => invoke<void>("open_file_in_system", { path }),
  revealInFinder: (path: string) => invoke<void>("reveal_in_finder", { path }),
  /** The user's home folder (`/Users/<name>`), from Tauri's path API: read
   *  once, and again only after a read that failed. */
  homeDir: (): Promise<string> =>
    (homeDirRead ??= tauriHomeDir().catch((e: unknown) => {
      homeDirRead = null;
      throw e;
    })),
  openInTerminal: (path: string) => invoke<void>("open_in_terminal", { path }),
  openInEditor: (path: string) => invoke<void>("open_in_editor", { path }),
  detectEditors: () => invoke<EditorChoice[]>("detect_editors"),
  readFile: (path: string) => invoke<string>("read_file", { path }),
  readFileChecked: (path: string, maxBytes?: number) =>
    invoke<FileReadResult>("read_file_checked", { path, maxBytes }),
  /** Lines `start..end` of a file, streamed: stops after `end`, so a range of
   *  a large file never reads all of it. `total` only when the read reached
   *  the file's end; `cut` when the range ran past `maxBytes`. */
  readFileLines: (path: string, start: number, end: number, maxBytes: number) =>
    invoke<LineRangeResult>("read_file_lines", { path, start, end, maxBytes }),
  /** What a version of a file is; null when the file is no longer the one
   *  the diff read. */
  describeFileVersion: (workspacePath: string, version: FileVersionRef) =>
    invoke<FileVersion | null>("describe_file_version", { workspacePath, version }),
  /** The bytes of a version whose `preview` is "image". */
  fileVersionImage: (workspacePath: string, version: FileVersionRef) =>
    invoke<ArrayBuffer>("file_version_image", { workspacePath, version }),
  writeFile: (path: string, content: string) =>
    invoke<{ mtime: number }>("write_file", { path, content }),
  fileMeta: (path: string) => invoke<FileMeta | null>("file_meta", { path }),

  // ─── Open With / Quick View ────────────────────────────────────
  /** The file this Quick View window was opened for (null outside one). */
  quickviewPath: () => invoke<string | null>("quickview_path"),
  /** Open a file in its own Quick View window. */
  openQuickView: (path: string) => invoke<void>("open_quickview_window", { path }),
  /** The workspace whose worktree contains `path`, if any. */
  workspaceForPath: (path: string) =>
    invoke<WorkspaceMatch | null>("workspace_for_path", { path }),
  /** Bring the main window forward and open `path` in its workspace's
   *  editor. Resolves false when no workspace contains the file. */
  openPathInWorkspace: (path: string) =>
    invoke<boolean>("open_path_in_workspace", { path }),
  showMainWindow: () => invoke<void>("show_main_window"),
  /** Label of the window this webview runs in ("main" outside Tauri). */
  currentWindowLabel: (): string => {
    try {
      return getCurrentWindow().label;
    } catch {
      return "main";
    }
  },
  /** Intercept this window's close. The handler returns true to let it close;
   *  false keeps it open (the caller then closes it via `destroyCurrentWindow`). */
  onCloseRequested: (handler: () => boolean) =>
    getCurrentWindow().onCloseRequested((event) => {
      if (!handler()) event.preventDefault();
    }),
  destroyCurrentWindow: () => getCurrentWindow().destroy(),
  /** Tell Rust whether this Quick View holds unsaved edits, so quitting the
   *  app (⌘Q) can stop and ask instead of dropping them. */
  quickviewSetDirty: (dirty: boolean) => invoke<void>("quickview_set_dirty", { dirty }),
  /** Rust asks this window to confirm closing (an app quit hit unsaved edits). */
  onConfirmCloseRequest: (handler: () => void) =>
    listen("octo://confirm-close", () => handler()),
  /** Claude Code's `Stop` hook fired in a Run terminal: its turn is over.
   *  The handler gets the terminal's id. */
  onPtySettled: (handler: (terminalId: string) => void) =>
    listen<PtySettledEvent>("pty://settled", (ev) => handler(ev.payload.sessionId)),
  /** Claude Code's `SessionStart` or `SessionEnd` hook fired in a Run
   *  terminal: the Claude Code session it runs started, changed (`/clear`,
   *  a resume) or ended. The handler gets the terminal's id. */
  onClaudeSessionChanged: (handler: (terminalId: string) => void) =>
    listen<PtySettledEvent>("pty://claude-session", (ev) => handler(ev.payload.sessionId)),
  /** A transcript ingest pass changed the spend ledger (rows added or
   *  Direct-session duplicates removed). */
  onSpendIngested: (handler: () => void) =>
    listen("octo://spend-ingested", () => handler()),
  /** A crew was chosen in the menu bar Octo's menu: open its Direct surface. */
  onOpenRunFromMenuBar: (handler: (target: OpenRunPayload) => void) =>
    listen<OpenRunPayload>("octo://open-run", (ev) => handler(ev.payload)),
  /** A Talk conversation waiting on an approval was chosen in the menu bar
   *  Octo's menu: open it in Talk. */
  onOpenTalkFromMenuBar: (handler: (target: OpenTalkPayload) => void) =>
    listen<OpenTalkPayload>("octo://open-talk", (ev) => handler(ev.payload)),
  /** macOS "Reduce transparency" as the core last read it (#1355); `false`
   *  off macOS. WKWebView doesn't support `prefers-reduced-transparency`. */
  getReduceTransparency: () => invoke<boolean>("get_reduce_transparency"),
  /** macOS "Reduce transparency" was turned on or off. */
  onReduceTransparencyChanged: (handler: (reduce: boolean) => void) =>
    listen<ReduceTransparencyPayload>("octo://reduce-transparency", (ev) => handler(ev.payload.reduce)),
  /** Theme changes cross windows (the DOM `octo:theme` event does not). */
  broadcastTheme: (theme: ThemeConfig) => emit("octo://theme", theme),
  onThemeBroadcast: (handler: (theme: ThemeConfig) => void) =>
    listen<ThemeConfig>("octo://theme", (ev) => handler(ev.payload)),

  // ─── Directory listing ─────────────────────────────────────────
  readDirectory: (path: string, showIgnored?: boolean) =>
    invoke<DirectoryEntry[]>("read_directory", { path, showIgnored }),

  // ─── Budgets ──────────────────────────────────────────────────
  listBudgets: () => invoke<Budget[]>("list_budgets"),

  setBudget: (scopeType: BudgetScope, scopeId: string, period: BudgetPeriod, limitUsd: number) =>
    invoke<void>("set_budget", { scopeType, scopeId, period, limitUsd }),

  clearBudget: (scopeType: BudgetScope, scopeId: string, period: BudgetPeriod) =>
    invoke<void>("clear_budget", { scopeType, scopeId, period }),

  currentSpend: (scopeType: BudgetScope, scopeId: string, period: BudgetPeriod) =>
    invoke<SpendSnapshot>("current_spend", { scopeType, scopeId, period }),

  exportTokenEventsCsv: (startIso: string, endIso: string) =>
    invoke<string>("export_token_events_csv", { startIso, endIso }),

  getUsageBreakdown: (startIso: string, endIso: string) =>
    invoke<UsageBreakdown>("get_usage_breakdown", { startIso, endIso }),

  /** The Claude plan windows CLI stages last reported (empty until a
   *  subscription-authenticated stage streamed one). */
  getClaudePlan: () => invoke<PlanSnapshot[]>("get_claude_plan"),

  /** When the claude.ai sign-in ends, as CLI stages last reported it (null
   *  until a stage on Claude Code 2.1.318+ said). */
  getClaudeLogin: () => invoke<ClaudeLoginExpiry | null>("get_claude_login"),

  /** The Usage page's report over a range, optionally one surface. Day
   *  buckets follow `utcOffsetMinutes` (the viewer's local offset). */
  getUsageReport: (startIso: string, endIso: string, surface: string | null, utcOffsetMinutes: number) =>
    invoke<UsageReport>("get_usage_report", { startIso, endIso, surface, utcOffsetMinutes }),

  /** The Usage page's gateway reconciliation for a period; `null` when no
   *  provider fronts a gateway (or it could not be reached). */
  getGatewayReconciliation: (startIso: string, endIso: string, utcOffsetMinutes: number) =>
    invoke<GatewayReconciliation | null>("get_gateway_reconciliation", { startIso, endIso, utcOffsetMinutes }),

  refreshPricing: () =>
    invoke<RefreshPricingResult>("refresh_pricing"),
  /** Price the ledger's $0 rows with the catalog as it stands now; returns
   *  how many got a price. */
  repriceSpend: () => invoke<number>("reprice_spend"),

  // ─── Settings ─────────────────────────────────────────────────
  getSettings: () =>
    invoke<AppSettings>("get_settings"),
  saveSettings: (settings: AppSettings) =>
    invoke<void>("save_settings", { settings }),
  /** The path of `settings.json` when it exists but can't be parsed (the app
   *  then shows defaults and refuses every save), else null. */
  unreadableSettingsPath: () =>
    invoke<string | null>("unreadable_settings_path"),
  // ─── Notify me elsewhere (#964) ────────────────────────────────
  /** The saved switch and webhook URL (off, no URL, by default). */
  getNotifyElsewhere: () => invoke<NotifyElsewhere>("get_notify_elsewhere"),
  /** Save both (the only writer). Rejects an invalid URL (https, or http to
   *  this Mac only) and turning on without one; returns what was stored. */
  setNotifyElsewhere: (enabled: boolean, url: string) =>
    invoke<NotifyElsewhere>("set_notify_elsewhere", { enabled, url }),
  /** "Send a test": the test message to `url` (saved or not), once. Rejects
   *  with the cause, never the URL. */
  notifyElsewhereTest: (url: string) => invoke<void>("notify_elsewhere_test", { url }),
  /** The body's fields for a checkpoint gate, and every `event` value. */
  notifyElsewherePreview: () => invoke<NotifyElsewherePreview>("notify_elsewhere_preview"),
  // ─── Run cost from Claude Code's telemetry (#1304) ─────────────
  /** The saved switch, the user's own telemetry setup if any, and whether
   *  the receiver listens. */
  getRunCostTelemetry: () => invoke<RunCostTelemetryStatus>("get_run_cost_telemetry"),
  /** Save the switch (its only writer); off stops the receiver at once. */
  setRunCostTelemetry: (enabled: boolean) =>
    invoke<RunCostTelemetryStatus>("set_run_cost_telemetry", { enabled }),
  // ─── Updater (channels + launch alert) ─────────────────────────
  /** The persisted update channel (`stable` by default). */
  getUpdateChannel: () => invoke<UpdateChannel>("get_update_channel"),
  /** Persist the update channel; returns the stored value. */
  setUpdateChannel: (channel: UpdateChannel) =>
    invoke<UpdateChannel>("set_update_channel", { channel }),
  /** The version the user skipped in the launch alert, if any. */
  getSkippedUpdateVersion: () => invoke<string | null>("get_skipped_update_version"),
  /** Persist (or clear, with null) the skipped version. */
  setSkippedUpdateVersion: (version: string | null) =>
    invoke<void>("set_skipped_update_version", { version }),
  /** Check the current channel's manifest; null when up to date. */
  updaterCheck: () => invoke<UpdateInfo | null>("updater_check"),
  /** Download + install the update found by the last check, with progress. */
  updaterInstall: (onEvent: (event: UpdateDownloadEvent) => void) => {
    const channel = new Channel<UpdateDownloadEvent>();
    channel.onmessage = onEvent;
    return invoke<void>("updater_install", { onEvent: channel });
  },

  saveGitCredentials: (host: string, username: string, token: string) =>
    invoke<void>("save_git_credentials", { host, username, token }),

  // ─── Terminals ────────────────────────────────────────────────
  listTerminals: (workspaceId: string) =>
    invoke<TerminalRecord[]>("list_terminals", { workspaceId }),
  createTerminal: (workspaceId: string, label: string) =>
    invoke<TerminalRecord>("create_terminal", { workspaceId, label }),
  renameTerminal: (id: string, label: string) =>
    invoke<void>("rename_terminal", { id, label }),
  /** Persist the session tabs' order: `ids[i]` takes position `i`. */
  reorderTerminals: (workspaceId: string, ids: string[]) =>
    invoke<void>("reorder_terminals", { workspaceId, ids }),
  deleteTerminal: (id: string) =>
    invoke<void>("delete_terminal", { id }),

  // ─── File edits (Review canvas) ───────────────────────────────
  listFileEdits: (workspaceId: string) =>
    invoke<FileEdit[]>("list_file_edits", { workspaceId }),

  getMessage: (messageId: number) =>
    invoke<ChatMessage>("get_message", { messageId }),

  // ─── Hunk operations ──────────────────────────────────────────
  revertHunk: (workspacePath: string, hunkText: string) =>
    invoke<void>("revert_hunk", { workspacePath, hunkText }),

  applyHunk: (workspacePath: string, hunkText: string) =>
    invoke<void>("apply_hunk", { workspacePath, hunkText }),

  stageHunk: (workspacePath: string, hunkText: string) =>
    invoke<void>("stage_hunk", { workspacePath, hunkText }),

  stageAllChanges: (workspacePath: string) =>
    invoke<void>("stage_all_changes", { workspacePath }),

  // ─── Stage / commit / push flow ───────────────────────────────
  stageFile: (workspacePath: string, filePath: string) =>
    invoke<void>("stage_file", { workspacePath, filePath }),

  unstageFile: (workspacePath: string, filePath: string) =>
    invoke<void>("unstage_file", { workspacePath, filePath }),

  unstageAllChanges: (workspacePath: string) =>
    invoke<void>("unstage_all_changes", { workspacePath }),

  /** Returns the new short SHA on success. */
  /** Secret guard (#730): rejects with `SecretsFound` (see `lib/secretGuard`)
   *  on a possible credential in the staged diff (or a partial scan), unless
   *  `allowFindings` is the refusal's `fingerprint` — the user's confirm of
   *  exactly what the dialog showed. The core rescans every time.
   *  `trailers` (#1262): `Key: value` lines appended with `git
   *  interpret-trailers`; the core refuses `Signed-off-by`. */
  commitChanges: (workspacePath: string, message: string, allowFindings?: string, trailers?: string[]) =>
    invoke<string>("commit_changes", { workspacePath, message, allowFindings: allowFindings ?? null, trailers: trailers ?? null }),

  /** Secret guard (#835): what Commit's scan of the staged diff would find,
   *  for the Review Companion's verdict. `null` when the guard is off. Never
   *  blocks anything and carries no fingerprint: Commit rescans and asks. */
  secretScanStaged: (workspacePath: string) =>
    invoke<SecretPreview | null>("secret_scan_staged", { workspacePath }),

  /** "Scan this branch's commits" (#820): the guard's rules over every commit
   *  since the merge base with `base`, on demand, guard switch on or off.
   *  Read-only; rejects when no merge base resolves. */
  secretScanBranch: (workspacePath: string, base: string) =>
    invoke<SecretPreview>("secret_scan_branch", { workspacePath, base }),

  /** Secret guard (#1046): the guard's rules over the context blocks a Talk
   *  message is about to attach. `null` when the guard is off. A finding's
   *  `file` is the block's `label`; its line counts from `firstLine`. */
  secretScanText: (blocks: { label: string; text: string; firstLine?: number; wholeFile?: boolean }[]) =>
    invoke<SecretPreview | null>("secret_scan_text", { blocks }),
  /** The text with every secret `secretScanText` finds in it written
   *  `[redacted]` (#1950). */
  secretRedactText: (text: string) => invoke<string>("secret_redact_text", { text }),

  getStagedDiff: (path: string) => invoke<string>("get_staged_diff", { path }),
  amendCommit: (workspacePath: string, message: string, allowFindings?: string, trailers?: string[]) =>
    invoke<string>("amend_commit", { workspacePath, message, allowFindings: allowFindings ?? null, trailers: trailers ?? null }),
  getLastCommit: (workspacePath: string) =>
    invoke<LastCommit | null>("get_last_commit", { workspacePath }),
  /** Newest-first commit page from HEAD; `skip` offsets for pagination. */
  gitLog: (path: string, limit: number, skip: number) =>
    invoke<CommitInfo[]>("git_log", { path, limit, skip }),
  /** Unified diff of one commit vs its first parent (root: vs empty tree). */
  commitDiff: (path: string, sha: string) =>
    invoke<string>("commit_diff", { path, sha }),
  /** Per-line blame of a workdir-relative file against HEAD. */
  blameFile: (path: string, file: string) =>
    invoke<BlameLine[]>("blame_file", { path, file }),
  discardFile: (workspacePath: string, filePath: string) =>
    invoke<void>("discard_file", { workspacePath, filePath }),

  // ─── File operations (G6 slice II) ────────────────────────────
  /** Rename/move an entry. Both paths are containment-checked; `to` must not exist. */
  fsRename: (workspacePath: string, from: string, to: string) =>
    invoke<void>("fs_rename", { workspacePath, from, to }),
  /** Create an empty file `name` inside `parent` (relative to the workspace). */
  fsCreateFile: (workspacePath: string, parent: string, name: string) =>
    invoke<void>("fs_create_file", { workspacePath, parent, name }),
  /** Create a directory `name` inside `parent` (relative to the workspace). */
  fsCreateDir: (workspacePath: string, parent: string, name: string) =>
    invoke<void>("fs_create_dir", { workspacePath, parent, name }),
  /** Permanently delete a file or directory (recursive). Confirm in the UI first. */
  fsDelete: (workspacePath: string, target: string) =>
    invoke<void>("fs_delete", { workspacePath, target }),

  // ─── Conflict resolution ──────────────────────────────────────
  /** Take one side of a conflicted file wholesale (checkout --ours/--theirs + add). */
  resolveConflictTake: (workspacePath: string, file: string, side: "ours" | "theirs") =>
    invoke<void>("resolve_conflict_take", { workspacePath, file, side }),

  /** Mark a hand-merged conflicted file as resolved (git add). */
  markConflictResolved: (workspacePath: string, file: string) =>
    invoke<void>("mark_conflict_resolved", { workspacePath, file }),

  /** Continue the in-progress merge/rebase. moreConflicts = a later step conflicted. */
  continueOperation: (workspacePath: string) =>
    invoke<ContinueOutcome>("continue_operation", { workspacePath }),

  /** Abort the in-progress merge/rebase; returns the trimmed git output. */
  abortOperation: (workspacePath: string) =>
    invoke<string>("abort_operation", { workspacePath }),

  fetchChanges: (workspacePath: string) => invoke<string>("fetch_changes", { workspacePath }),

  pull: (workspacePath: string, strategy: "ffOnly" | "rebase" | "merge") =>
    invoke<PullOutcome>("pull", { workspacePath, strategy }),

  // ─── Branch & stash (G7 slice IV) ─────────────────────────────
  /** Switch to an existing local branch. Worktree-aware errors are friendly. */
  switchBranch: (workspacePath: string, name: string) =>
    invoke<string>("switch_branch", { workspacePath, name }),

  /** Create `name` off `base` and switch to it. */
  createAndSwitchBranch: (workspacePath: string, name: string, base: string) =>
    invoke<string>("create_and_switch_branch", { workspacePath, name, base }),

  /** Stash the working tree, untracked included. Empty message → git default. */
  stashPush: (workspacePath: string, message: string) =>
    invoke<void>("stash_push", { workspacePath, message }),

  /** The stash stack, most recent first. */
  stashList: (workspacePath: string) =>
    invoke<StashInfo[]>("stash_list", { workspacePath }),

  /** Apply + drop one stash entry (by stack index). */
  stashPop: (workspacePath: string, index: number) =>
    invoke<void>("stash_pop", { workspacePath, index }),

  /** Discard one stash entry without applying it. */
  stashDrop: (workspacePath: string, index: number) =>
    invoke<void>("stash_drop", { workspacePath, index }),

  // ─── Advanced git ops (G7 slice V) ────────────────────────────
  /** `git reset --<mode> <target>`; target defaults to HEAD. Confirm in the UI. */
  resetHead: (workspacePath: string, mode: "soft" | "mixed" | "hard", target?: string) =>
    invoke<string>("reset_head", { workspacePath, mode, target }),

  /** `git clean -fd` — returns the removed paths. Confirm in the UI first. */
  cleanUntracked: (workspacePath: string) =>
    invoke<string[]>("clean_untracked", { workspacePath }),

  /** Cherry-pick one commit onto HEAD. `conflict` is a tagged outcome —
   *  the conflict section takes over (continue/abort work for cherry-pick). */
  cherryPick: (workspacePath: string, sha: string) =>
    invoke<PullOutcome>("cherry_pick", { workspacePath, sha }),

  /** Create a lightweight tag at `sha` (HEAD when omitted). */
  createTag: (workspacePath: string, name: string, sha?: string) =>
    invoke<void>("create_tag", { workspacePath, name, sha }),

  /** All tag names, alphabetical. */
  listTags: (workspacePath: string) => invoke<string[]>("list_tags", { workspacePath }),

  /** Returns the trimmed git-push output (combined stdout+stderr). Secret
   *  guard (#730): rejects with `SecretsFound` on a possible credential in the
   *  commits being pushed, unless `allowFindings` is the fingerprint the
   *  dialog showed and the fresh scan still matches it. */
  pushBranch: (workspacePath: string, allowFindings?: string) =>
    invoke<string>("push_branch", { workspacePath, allowFindings: allowFindings ?? null }),

  /** Workspace-wide file listing (respects .gitignore). Returns paths
   *  relative to the workspace root. Capped at 20k entries. */
  listWorkspaceFiles: (workspacePath: string) =>
    invoke<string[]>("list_workspace_files", { workspacePath }),

  /** Workspace-wide text search. Literal (not regex); case-insensitive when
   *  `caseSensitive` is false. Capped at 500 hits.
   *
   *  `wholeWord` matches only on identifier boundaries (`[A-Za-z0-9_$]`, the
   *  same rule the editor's own word scan uses). Go-to-definition needs it:
   *  as a plain substring scan, looking up `run` spent the whole 500-hit cap
   *  on `running`/`runtime`/`rerun` and reported that nothing declared it. The
   *  ⌘⇧F palette deliberately stays substring — a human typing a fragment
   *  expects fragments back. */
  searchWorkspaceText: (
    workspacePath: string,
    query: string,
    caseSensitive = false,
    wholeWord = false,
  ) =>
    invoke<SearchHit[]>("search_workspace_text", {
      workspacePath,
      query,
      caseSensitive,
      wholeWord,
    }),

  /** Look up a pull request on GitHub for the current branch (any state).
   *  Resolves to `null` when there's no PR, no GitHub remote, or any
   *  network error — UI is expected to hide the chip silently. */
  findPrForBranch: (workspacePath: string) =>
    invoke<Pr | null>("find_pr_for_branch", { workspacePath }),

  /** The tail of these Actions runs' failed-step logs (`gh run view
   *  --log-failed`), capped at 8k chars. Empty without `gh`. */
  prFailedCheckLogs: (workspacePath: string, runIds: number[]) =>
    invoke<string>("pr_failed_check_logs", { workspacePath, runIds }),

  openPrsForProject: (projectPath: string) =>
    invoke<BranchPr[]>("open_prs_for_project", { projectPath }),

  /** The project's missions whose PR was merged at their worktree's HEAD,
   *  with nothing changed in the worktree (never the project root). Rejects
   *  when the merged PRs can't be read (no `gh`, not on GitHub). */
  mergedWorkspaces: (projectId: string, projectPath: string) =>
    invoke<MergedWorkspace[]>("merged_workspaces", { projectId, projectPath }),

  /** Archive those of `workspaceIds` that still pass when it acts (merged at
   *  HEAD, clean, no Talk turn or Direct run active, and no local files but
   *  the ones `localFilesOk` names for it, the paths its confirm showed);
   *  says which were skipped and why. */
  archiveMergedWorkspaces: (
    projectId: string,
    projectPath: string,
    workspaceIds: string[],
    localFilesOk: Record<string, string[]>,
  ) =>
    invoke<MergedArchive>("archive_merged_workspaces", { projectId, projectPath, workspaceIds, localFilesOk }),

  /** Open pull requests for the project, for "start a workspace from a PR".
   *  Rejects with a friendly message when the GitHub CLI is missing or not
   *  authenticated — the UI maps any failure to a quiet empty state. */
  listPrs: (path: string) => invoke<PrInfo[]>("list_prs", { path }),
  /** Open GitHub issues for the project (the "Ship it" picker's source). */
  listGithubIssues: (path: string) => invoke<GhIssue[]>("list_github_issues", { path }),
  /** Preflight for "Ship it": github.com origin + authenticated gh. */
  githubShipReadiness: (path: string) =>
    invoke<ShipReadiness>("github_ship_readiness", { path }),
  /** The branch's diff + commits against `base` and the repo's PR template. */
  prDraftContext: (workspacePath: string, base: string) =>
    invoke<PrDraftContext>("pr_draft_context", { workspacePath, base }),
  /** `gh pr create` from the current branch (body passed via a file). The
   *  branch must already be published. Resolves to the new PR. Secret guard
   *  (#730): the PR's own scan, separate from the push's; `allowFindings`
   *  confirms only the fingerprint the PR dialog showed. */
  createPullRequest: (workspacePath: string, base: string, title: string, body: string, draft: boolean, allowFindings?: string) =>
    invoke<Pr>("create_pull_request", { workspacePath, base, title, body, draft, allowFindings: allowFindings ?? null }),
  /** `gh pr edit <number> --base <base>`: only the PR's base moves (#1767). */
  retargetPullRequest: (workspacePath: string, number: number, base: string) =>
    invoke<void>("retarget_pull_request", { workspacePath, number, base }),

  /** Fetch a PR's head ref as a local branch (no-op if it already exists),
   *  so it can serve as the base of a new workspace. */
  ensurePrBranch: (path: string, number: number, headRefName: string) =>
    invoke<void>("ensure_pr_branch", { path, number, headRefName }),

  // ─── Test runner ──────────────────────────────────────────────
  runTestCommand: (workspacePath: string, command: string) =>
    invoke<TestRunResult>("run_test_command", { workspacePath, command }),

  setWorkspaceTestCommand: (workspaceId: string, command: string) =>
    invoke<void>("set_workspace_test_command", { workspaceId, command }),

  detectDefaultTestCommand: (workspacePath: string) =>
    invoke<string | null>("detect_default_test_command", { workspacePath }),

  // ─── PTY daemon ───────────────────────────────────────────────
  /** List all PTY sessions currently alive in the daemon. */
  listPtySessions: () =>
    invoke<PtySession[]>("list_pty_sessions"),

  /**
   * Spawn a PTY for `id`, or reattach if the daemon already has a running
   * session for that id (e.g. after an Octopush restart).
   */
  /** `foregroundJob`: the daemon reports this session's foreground job on
   *  `pty://foreground` (false for one left running from a build that
   *  predates it). */
  spawnOrAttachTerminal: (id: string, cwd: string, label: string) =>
    invoke<
      | { mode: "Spawned"; pid: number; foregroundJob?: boolean }
      | { mode: "Reattached"; foregroundJob?: boolean }
    >(
      "spawn_or_attach_terminal",
      { id, cwd, label },
    ),

  // ─── Performance ──────────────────────────────────────────────
  getPerfStats: () => invoke<PerfStats>("get_perf_stats"),

  getWorkspaceCacheSizes: (workspacePath: string) =>
    invoke<WorkspaceCacheSizes>("get_workspace_cache_sizes", { workspacePath }),

  // ─── Issue Tracker ────────────────────────────────────────────
  // `projectId` picks that project's tracker (Jira, Epiku); none = Jira.
  listMyIssues: (projectId?: string | null) =>
    invoke<Issue[]>("list_my_issues", { projectId: projectId ?? null }),
  getIssue: (key: string, projectId?: string | null) =>
    invoke<Issue>("get_issue", { key, projectId: projectId ?? null }),
  listIssuesInEpic: (epicKey: string, projectId?: string | null) =>
    invoke<Issue[]>("list_issues_in_epic", { epicKey, projectId: projectId ?? null }),
  getProjectIssueTracker: (projectId: string) =>
    invoke<ProjectIssueTracker>("get_project_issue_tracker", { projectId }),
  setProjectIssueTracker: (projectId: string, choice: string | null, epikuProject: string | null) =>
    invoke<void>("set_project_issue_tracker", { projectId, choice, epikuProject }),
  /** "Receive hand-offs from Epiku" for one project (#1698). */
  setProjectEpikuHandoffs: (projectId: string, on: boolean) =>
    invoke<void>("set_project_epiku_handoffs", { projectId, on }),
  getEpikuHandoffStatus: (projectId: string) =>
    invoke<EpikuHandoffStatus>("get_epiku_handoff_status", { projectId }),
  getEpikuConfig: () => invoke<EpikuConfigView | null>("get_epiku_config"),
  /** `token` null keeps the saved one (same base URL only). */
  saveEpikuConfig: (baseUrl: string, project: string, token: string | null) =>
    invoke<EpikuConfigView>("save_epiku_config", { baseUrl, project, token }),
  removeEpikuConfig: () => invoke<void>("remove_epiku_config"),
  /** The "Connected" gate: the project's story count, or the reason it failed. */
  checkEpikuConnection: () => invoke<number>("check_epiku_connection"),
  getIssueTrackerConfig: () =>
    invoke<IssueTrackerConfig | null>("get_issue_tracker_config"),
  saveIssueTrackerConfig: (config: IssueTrackerConfig) =>
    invoke<void>("save_issue_tracker_config", { config }),
  updateWorkspaceLink: (workspaceId: string, linkedIssueKey: string | null) =>
    invoke<void>("update_workspace_link", { workspaceId, linkedIssueKey }),
  updateProjectJiraKey: (projectId: string, jiraProjectKey: string | null) =>
    invoke<void>("update_project_jira_key", { projectId, jiraProjectKey }),

  // ─── Direct mode (orchestration) ──────────────────────────────────
  listPipelines: () =>
    invoke<PipelineWithStages[]>("list_pipelines"),

  /** Which stages of a crew being drawn will take turns though nothing
   *  orders them, by the scheduler's own rule (#1944). Saves nothing. */
  crewTurns: (stages: StageDraft[]) => invoke<CrewTurns[]>("crew_turns", { stages }),

  savePipeline: (draft: PipelineDraft) =>
    invoke<string>("save_pipeline", {
      pipelineId: draft.pipelineId,
      name: draft.name,
      description: draft.description,
      stages: draft.stages,
    }),

  deletePipeline: (pipelineId: string) =>
    invoke<void>("delete_pipeline", { pipelineId }),

  // ─── Portable crews (.octocrew.json) ──────────────────────────────
  /** A saved pipeline (plus the custom roles it uses) as crew-file text. */
  exportCrew: (pipelineId: string) => invoke<string>("export_crew", { pipelineId }),
  /** Native save dialog, then the file. Resolves to the path, or null if cancelled. */
  saveCrewFile: (pipelineId: string) => invoke<string | null>("save_crew_file", { pipelineId }),
  /** A settled run's provenance as an in-toto Statement (#1425): the native
   *  save dialog, then the file. Resolves to the path, or null if cancelled. */
  saveRunAttestation: (runId: string) => invoke<string | null>("save_run_attestation", { runId }),
  readCrewFile: (path: string) => invoke<string>("read_crew_file", { path }),
  /** What an import would save. Writes nothing. `modelSwaps`: [from, to] pairs. */
  previewCrew: (text: string, modelSwaps?: [string, string][]) =>
    invoke<CrewPreview>("preview_crew", { text, modelSwaps: modelSwaps ?? null }),
  /** Save a reviewed crew as a new custom pipeline; never starts a run. Returns its id. */
  importCrew: (text: string, modelSwaps?: [string, string][]) =>
    invoke<string>("import_crew", { text, modelSwaps: modelSwaps ?? null }),
  /** Crews committed under `<worktree>/.octopush/crews/`, re-read on every call. */
  listRepoCrews: (workspacePath: string) => invoke<RepoCrew[]>("list_repo_crews", { workspacePath }),
  /** One repo crew's text (never through a symlink), for Fork. */
  readRepoCrew: (workspacePath: string, file: string) => invoke<string>("read_repo_crew", { workspacePath, file }),

  // ─── Routines (scheduled crews — Pro) ─────────────────────────────
  listRoutines: () => invoke<Routine[]>("list_routines"),
  createRoutine: (input: RoutineInput) => invoke<string>("create_routine", { input }),
  updateRoutine: (routineId: string, input: RoutineInput) =>
    invoke<void>("update_routine", { routineId, input }),
  deleteRoutine: (routineId: string) => invoke<void>("delete_routine", { routineId }),
  setRoutineEnabled: (routineId: string, enabled: boolean) =>
    invoke<void>("set_routine_enabled", { routineId, enabled }),
  runRoutineNow: (routineId: string) =>
    invoke<FireOutcomeView>("run_routine_now", { routineId }),
  /** A routine fire moved to a new phase (condition, fresh workspace, setup, launch). */
  onRoutinePhase: (handler: (ev: RoutinePhaseEvent) => void) =>
    listen<RoutinePhaseEvent>("routine://phase", (ev) => handler(ev.payload)),
  /** Next `count` fire times (RFC3339 UTC) for a schedule — the editor preview.
   *  Read-only; an invalid spec returns []. */
  previewRoutineSchedule: (kind: string, spec: string, count: number) =>
    invoke<string[]>("preview_routine_schedule", { kind, spec, count }),

  createRun: (
    workspaceId: string,
    pipelineId: string,
    task: string,
    referenceModel?: string,
    linkedIssueKey?: string,
    stageOverrides?: [number, string][],
    /** Per-position `api` | `cli`, from a connection's lineup (#1319). */
    stageSubstrates?: [number, StageSubstrate][],
    /** `first_build`: the run starts as a First build (#1318), refused with
     *  the reason when its posture can't hold. */
    posture?: "first_build",
  ) =>
    invoke<string>("create_run", {
      workspaceId,
      pipelineId,
      task,
      referenceModel: referenceModel ?? null,
      linkedIssueKey: linkedIssueKey ?? null,
      stageOverrides: stageOverrides ?? null,
      stageSubstrates: stageSubstrates ?? null,
      posture: posture ?? null,
    }),

  /** End a First build's posture for good ("Take it step by step"): every
   *  stage left waits for the director. False when it had none. */
  endFirstBuild: (runId: string) => invoke<boolean>("end_first_build", { runId }),

  /** Raise a run's budget (#1318, B4): only upward, never on a run that
   *  ended; refused with the reason. */
  raiseRunBudget: (runId: string, budgetUsd: number) => invoke<void>("raise_run_budget", { runId, budgetUsd }),

  /** `hooksOff`: what the launcher said won't run in this crew, since the
   *  user's own Claude Code settings turn it off (#1822). Every Claude Code
   *  stage of the run keeps it off. */
  startRun: (runId: string, budgetUsd?: number | null, hooksOff?: HooksOff) =>
    invoke<void>("start_run", { runId, budgetUsd: budgetUsd ?? null, hooksOff: hooksOff ?? null }),

  getRun: (runId: string) =>
    invoke<RunDetail>("get_run", { runId }),

  listRuns: (workspaceId: string) =>
    invoke<Run[]>("list_runs", { workspaceId }),

  listActiveRuns: () => invoke<Run[]>("list_active_runs"),

  /** Runs that settled after `since` — by default after the app was last quit
   *  (falling back to 24 h ago). Seeds Mission Control's "While you were away". */
  listRunsSettledSince: (since?: string) =>
    invoke<Run[]>("list_runs_settled_since", { since: since ?? null }),

  /** What outside agents handed over through octopush-mcp that nobody has
   *  begun (#1686): Mission Control's "Waiting to begin". */
  listHandoffs: () => invoke<Handoffs>("list_handoffs"),

  /** The brief waiting on a workspace and its stamp, read without clearing
   *  it (`null` when there is none). Never sent from here. */
  getWorkspaceHandoff: (workspaceId: string) =>
    invoke<WorkspaceBrief | null>("get_workspace_handoff", { workspaceId }),

  /** Clear the brief stamped `handoffAt`: Talk accepted the draft holding
   *  it, or the draft was emptied. A newer brief stays. */
  clearWorkspaceHandoff: (workspaceId: string, handoffAt: string) =>
    invoke<boolean>("clear_workspace_handoff", { workspaceId, handoffAt }),

  /** Open a hand-off from Epiku in `projectId` (#1698): the workspace is
   *  created as `create_workspace` with a brief does, and the brief waits in
   *  its Talk composer, unsent. Nothing is written to Epiku. */
  openEpikuHandoff: (key: EpikuHandoffKey, projectId: string) =>
    invoke<OpenedHandoff>("open_epiku_handoff", { key, projectId }),

  /** Dismiss a hand-off from Epiku: its text is removed from this Mac, its key stays
   *  so it never lands again. Epiku is not told. */
  dismissEpikuHandoff: (key: EpikuHandoffKey) => invoke<boolean>("dismiss_epiku_handoff", { key }),

  /** The window got focus: read hand-offs from Epiku now. */
  pokeEpikuHandoffs: () => invoke<void>("poke_epiku_handoffs"),

  /** The app noticed hand-offs change under it (octopush-mcp wrote). */
  onHandoffsChanged: (handler: (changed: HandoffChanged) => void) =>
    listen<HandoffChanged>("handoff://changed", (ev) => handler(ev.payload)),

  resolveCheckpoint: (
    runId: string,
    /** The stage the director decided on. Required: a run can hold several
     *  (a plan limit beside a gate), and the director decides on the one
     *  they looked at, never "the first". A named stage that is no longer
     *  waiting (decided elsewhere) is refused with "This stage was already
     *  decided — refresh to see what's waiting.", never redirected to
     *  another stage (Abort always goes through). */
    stageId: string,
    action: CheckpointActionName,
    opts: CheckpointOptions = {},
  ) =>
    invoke<void>("resolve_checkpoint", {
      runId,
      action,
      feedback: opts.feedback ?? null,
      modelOverride: opts.modelOverride ?? null,
      maxTurnsOverride: opts.maxTurnsOverride ?? null,
      stageId,
    }),

  /** Answer a stage that parked itself via the `ask_director` escape valve.
   *  `answers` is positional — one per question the stage asked; a missing or
   *  empty entry falls back to that question's recommended default. The
   *  decisions become the stage's re-run feedback and the stage re-runs.
   *  `source` names the surface that answered, for the run journal; omitted =
   *  the Direct answer form. */
  answerBlocker: (runId: string, stageId: string, answers: string[], source?: AnswerSource) =>
    invoke<void>("answer_blocker", { runId, stageId, answers, source: source ?? null }),

  abortRun: (runId: string) =>
    invoke<void>("abort_run", { runId }),

  /** Turn off a plan-parked run's automatic resume: it waits for a manual
   *  Resume. ("Resume now" is `resolveCheckpoint(runId, stageId, "resume")`
   *  on the plan-limited stage.) */
  cancelPlanResume: (runId: string) =>
    invoke<void>("cancel_plan_resume", { runId }),
  /** Settings › General's "Resume after a plan limit": the default of every
   *  crew that hasn't chosen (#831). On unless turned off. */
  planAutoResumeDefault: () =>
    invoke<boolean>("plan_auto_resume_default"),
  setPlanAutoResumeDefault: (on: boolean) =>
    invoke<void>("set_plan_auto_resume_default", { on }),
  /** The launcher's "Resume after a plan limit" for one crew; null follows
   *  the default again. */
  setPipelinePlanAutoResume: (pipelineId: string, on: boolean | null) =>
    invoke<void>("set_pipeline_plan_auto_resume", { pipelineId, on }),

  /** Stop the run's in-flight stage (real cancellation). The stage lands in
   *  the normal failed/decision-strip recovery flow; the run itself survives. */
  stopStage: (runId: string) =>
    invoke<void>("stop_stage", { runId }),

  /** Ask a running run to pause at its next stage boundary; the next stage is
   *  parked awaiting the director, and approving it resumes the run. */
  requestRunPause: (runId: string) =>
    invoke<void>("request_run_pause", { runId }),

  /** Hot-edit a pending, not-yet-started run stage. Any field left
   *  `undefined` in `patch` is unchanged. `instructions: null` clears the
   *  field (distinct from leaving it `undefined`, which leaves it as-is). */
  updateRunStage: (runId: string, stageId: string, patch: RunStagePatch) =>
    invoke<void>("update_run_stage", { runId, stageId, ...stagePatchArgs(patch) }),

  /** Re-run a finished (done/failed) stage and everything downstream of it,
   *  in place — no restart, no reload. Rejects if the stage hasn't finished
   *  or the run is currently driving. An optional `patch` rides along — the
   *  director's "re-run after changes": validated before anything resets,
   *  applied before the drive resumes. */
  rerunFromStage: (runId: string, stageId: string, patch?: RunStagePatch) =>
    invoke<void>("rerun_from_stage", { runId, stageId, ...stagePatchArgs(patch) }),

  /** The persisted live journal for a stage, oldest first. Entries are
   *  LiveEntry-shaped JSON plus `{kind:"reset"}` marker objects that split
   *  the log into per-attempt segments. */
  getStageLog: (stageId: string) =>
    invoke<unknown[]>("get_stage_log", { stageId }),
  /** Persisted live journal of one Talk sub-agent (`Agent` tool call), oldest
   *  first — the crew card rehydrates from this after a reload. Live entries
   *  arrive on `CHAT_AGENT_LOG_EVENT` while the sub-agent runs. */
  getChatAgentLog: (callId: string) =>
    invoke<LiveEntry[]>("get_chat_agent_log", { callId }),

  /** Archived attempts for a stage, oldest first (iteration ascending). */
  listStageIterations: (stageId: string) =>
    invoke<StageIteration[]>("list_stage_iterations", { stageId }),

  estimateRunCost: (
    pipelineId: string,
    stageOverrides?: [number, string][],
    stageSubstrates?: [number, StageSubstrate][],
  ) =>
    invoke<RunEstimate>("estimate_run_cost", {
      pipelineId,
      stageOverrides: stageOverrides ?? null,
      stageSubstrates: stageSubstrates ?? null,
    }),
  /** Per-stage outcomes of this Mac's latest runs of a pipeline, and the
   *  right-sizing suggestions they support (#983). Read-only. */
  getCrewReport: (pipelineId: string) => invoke<CrewReport>("get_crew_report", { pipelineId }),

  // ─── Entitlement (premium scaffolding) ────────────────────────
  getEntitlement: () => invoke<Entitlement>("get_entitlement"),
  /** Rust refreshed the signed entitlement token and the plan changed
   *  (`entitlement_token::ENTITLEMENT_CHANGED_EVENT`). */
  onEntitlementChanged: (handler: () => void) =>
    listen("entitlement-changed", () => handler()),
  directRunUsage: () => invoke<DirectRunUsage>("direct_run_usage"),
  /** Durable "has ever started a Direct run" — the first-run invite signal. */
  hasEverStartedRun: () => invoke<boolean>("has_ever_started_run"),

  // ─── Cross-machine run history (Pro-real Part B / B1) ──────────
  /** The user's cloud-sync opt-ins (both off by default). Local read. */
  getSyncPrefs: () => invoke<SyncPrefs>("get_sync_prefs"),
  /** The last push attempt per sync kind, for the line under each toggle.
   *  Local read. */
  getSyncStatus: () => invoke<SyncStatus>("get_sync_status"),
  /** What Octopush's sync service holds for the signed-in account (#1633).
   *  One read, no upload, only with run-history or library sync on; null
   *  with both off or signed out (no request either way), on an older service
   *  or on any error. */
  getSyncSummary: () => invoke<SyncSummary | null>("get_sync_summary"),
  /** Turn one cloud sync on/off; returns the new pair. Turning on is Pro-gated
   *  (throws `UpgradeRequired` for Free). Off never deletes server data. */
  setSyncPref: (kind: SyncKind, enabled: boolean) =>
    invoke<SyncPrefs>("set_sync_pref", { kind, enabled }),
  /** The local read-only history mirror (instant, no network). */
  historyList: () => invoke<SyncedRun[]>("history_list"),
  /** Pull the user's run history from the cloud, replace the mirror, return it.
   *  Pro-gated (throws `UpgradeRequired` for Free). With `healDetails` (the
   *  launch backfill only), a successful pull then re-sends the details the
   *  account lacks among this Mac's 10 newest finished runs (#1624). */
  historySyncPull: (opts: { healDetails?: boolean } = {}) =>
    invoke<SyncedRun[]>("history_sync_pull", { healDetails: opts.healDetails ?? false }),
  /** One synced run's full story (journals · artifacts · diffs), fetched on
   *  demand (B2). Null when the server has no detail for that run. Pro-gated. */
  historyRunDetail: (runId: string) =>
    invoke<SyncedRunDetail | null>("history_run_detail", { runId }),
  /** The models among `models` this Mac has no price for (deduplicated). The
   *  History sheet marks their synced stages "unpriced" instead of "$0.00". */
  unpricedModels: (models: string[]) => invoke<string[]>("unpriced_models", { models }),

  // ─── Library sync (Pro): custom pipelines + roles follow the user ──
  /** Push the whole custom library (launch heal; idempotent LWW upserts). */
  librarySyncPushAll: () => invoke<number>("library_sync_push_all"),
  /** Pull + merge the library per-item LWW (roles first). Pro-gated. */
  librarySyncPull: () => invoke<number>("library_sync_pull"),
  /** One-shot backfill of this machine's terminal runs to the cloud (Pro-only,
   *  no-op otherwise). Returns the count the service stored. Run details are
   *  healed by the pull that follows (`historySyncPull({ healDetails: true })`). */
  historySyncPushAll: () => invoke<number>("history_sync_push_all"),

  // ─── Accounts (P1) ────────────────────────────────────────────
  authStatus: () => invoke<AuthStatus>("auth_status"),
  authBeginSignIn: () => invoke<AuthStatus>("auth_begin_sign_in"),
  authCancelSignIn: () => invoke<void>("auth_cancel_sign_in"),
  authRefresh: () => invoke<AuthStatus>("auth_refresh"),
  authSyncPlan: () => invoke<string | null>("auth_sync_plan"),
  authSignOut: () => invoke<void>("auth_sign_out"),
  authAccountPortalUrl: () => invoke<string>("auth_account_portal_url"),
  billingCheckoutUrl: () => invoke<string>("billing_checkout_url"),

  // ─── Roles ────────────────────────────────────────────────────
  listRoles: () => invoke<Role[]>("list_roles"),

  saveRole: (role: Role) => invoke<Role>("save_role", { role }),

  deleteRole: (key: string) => invoke<void>("delete_role", { key }),

  // ─── AI primitive (G5) ────────────────────────────────────────
  aiComplete: (
    model: string,
    system: string,
    prompt: string,
    opts?: {
      maxTokens?: number;
      /** Attributes the spend to this workspace in Usage dashboards. */
      workspaceId?: string;
      /** Forces a schema'd tool call (structured outputs on models that
       *  reject forcing) — the returned `text` is then guaranteed-shape JSON
       *  matching this schema. */
      jsonSchema?: unknown;
    },
  ) =>
    invoke<{ text: string; inputTokens: number; outputTokens: number; costUsd: number }>(
      "ai_complete",
      {
        model,
        system,
        prompt,
        maxTokens: opts?.maxTokens ?? null,
        workspaceId: opts?.workspaceId ?? null,
        jsonSchema: opts?.jsonSchema ?? null,
      },
    ),

  /** Talk: a thread's title from the fast tier of `model`'s own provider,
   *  billed to the thread as origin `title` (#1137). Null when that provider
   *  has no fast tier. */
  generateChatTitle: (args: {
    threadId: string;
    workspaceId: string;
    model: string;
    system: string;
    prompt: string;
  }) =>
    invoke<{ text: string; model: string; costUsd: number } | null>("generate_chat_title", args),
  /** Talk's "Remember this" (#1164): a one-line rule drafted from an
   *  exchange on the fast tier of `model`'s own provider, billed to the
   *  thread as origin `memory`. Null when that provider has no fast tier. */
  draftInstructionRule: (args: {
    threadId: string;
    workspaceId: string;
    model: string;
    system: string;
    prompt: string;
  }) => invoke<{ text: string; model: string; costUsd: number } | null>("draft_instruction_rule", args),
  /** Append a rule under "## Remembered in Talk" in the worktree's
   *  CLAUDE.local.md or CLAUDE.md; answers the previous content for Undo. */
  appendInstruction: (worktree: string, target: InstructionTarget, text: string) =>
    invoke<AppendedInstruction>("append_instruction", { worktree, target, text }),
  /** Undo an append, while the file still holds what it wrote. */
  undoAppendInstruction: (worktree: string, target: InstructionTarget, previous: string | null, written: string) =>
    invoke<void>("undo_append_instruction", { worktree, target, previous, written }),

  // ─── MCP server (Connect to Claude Code) ──────────────────────────
  mcpConnectionStatus: () =>
    invoke<McpStatus>("mcp_connection_status"),
  connectClaudeCode: () =>
    invoke<McpConnectResult>("connect_claude_code"),
  /** Installed Claude Code CLI version vs the tested floor (cached per app session). */
  claudeCliVersion: () =>
    invoke<ClaudeCliVersion>("claude_cli_version"),
  /** Settings › Usage: the `modelPricing` table an organization set in Claude
   *  Code's managed settings on this Mac, read-only; null when none is set. */
  managedModelPricing: () =>
    invoke<ManagedModelPricing | null>("managed_model_pricing"),
  /** Pipeline builder and Direct launcher: the effort an organization locked
   *  or capped in Claude Code's managed settings on this Mac (read-only). */
  managedClaudeEffort: () =>
    invoke<ManagedClaudeEffort>("managed_claude_effort"),
  /** Direct launcher: the one model among `models` the installed Claude Code
   *  is too old to launch (`agent_adapter::CLAUDE_MODEL_FLOORS`), read from the
   *  cached version without probing; null when none or the version is unknown. */
  claudeModelFloorNote: (models: string[]) =>
    invoke<ClaudeModelFloorNote | null>("claude_model_floor_note", { models }),
  /** Direct launcher: the line naming a Claude Code release to skip
   *  (`agent_adapter::CLAUDE_KNOWN_BAD_RELEASES`) when one of `models` is a
   *  gateway model, read from the cached version without probing; null otherwise. */
  claudeKnownBadNote: (models: string[]) =>
    invoke<string | null>("claude_known_bad_note", { models }),
  /** Direct launcher, on a crew with a Claude Code CLI stage: the line saying
   *  Claude Code 2.1.347+ skips ~/.claude's instructions because the user's
   *  CLAUDE_CONFIG_DIR points elsewhere (#1693), read from the cached version
   *  without probing; null otherwise. */
  claudeHomeInstructionsNote: () =>
    invoke<string | null>("claude_home_instructions_note"),
  /** Direct launcher, on a crew with an unsandboxed Claude Code CLI stage:
   *  the repo's auto memory `MEMORY.md` when it is past what Claude Code loads
   *  (#2009), measured only; null otherwise. */
  autoMemoryNote: (workspacePath: string) =>
    invoke<AutoMemoryOverLimit | null>("auto_memory_note", { workspacePath }),
  /** Readiness: every open project whose repo's auto memory is past what
   *  Claude Code loads, only while a saved crew or Routine has a Claude Code
   *  CLI stage (#2009). */
  autoMemoryOverLimit: () =>
    invoke<ProjectAutoMemory[]>("auto_memory_over_limit"),
  /** Run pane, on a Claude Code session: the line saying the user's own
   *  Claude Code settings turn hooks off (`disableAllHooks`), so the pane
   *  falls back to the terminal bell (#1778); null otherwise. Read-only. */
  claudeUserHooksOffNote: () =>
    invoke<string | null>("claude_user_hooks_off_note"),
  /** Direct launcher, on a crew with a Claude Code CLI stage: the line saying
   *  the user's own Claude Code settings.json isn't valid JSON (by line only,
   *  never quoted), so crew stages skip it, or can't be read (#1937); null
   *  when Octopush knows of nothing wrong. Read-only. */
  claudeUserSettingsNote: () =>
    invoke<string | null>("claude_user_settings_note"),
  /** The launcher's untrusted-Codex-project line for `workspacePath`, or null. Reads Codex's config only. */
  codexTrustNote: (workspacePath: string) =>
    invoke<CodexTrustNote | null>("codex_trust_note", { workspacePath }),
  /** The MCP servers a read-only Claude Code stage in this workspace goes without (the repo's `.mcp.json` and the user's own), sorted. Read-only. */
  claudeWithheldMcpServers: (workspacePath: string) =>
    invoke<string[]>("claude_withheld_mcp_servers", { workspacePath }),
  /** The hooks, MCP servers and skill shell commands the repo's own Claude Code config runs in this workspace, or null. Read-only. */
  repoHooksNotice: (workspacePath: string, workspaceId: string) =>
    invoke<RepoHooksNotice | null>("repo_hooks_notice", { workspacePath, workspaceId }),
  /** Beside a stage that halted on repo hooks its run began with off (#2083):
   *  the same, marked off with what the run still keeps off, as the stage
   *  checks it; null when the config can't be read in full. Read-only. */
  repoHooksHaltNotice: (runId: string, workspacePath: string) =>
    invoke<RepoHooksNotice | null>("repo_hooks_halt_notice", { runId, workspacePath }),
  /** "Run with these" (#1596): approve what this version of the project's repo hooks runs (`repoHooksApproves`). */
  acknowledgeRepoHooks: (projectId: string, hash: string) =>
    invoke<void>("acknowledge_repo_hooks", { projectId, hash }),
  /** The repo hooks that run something not approved, one per project and
   *  version: read from the checkouts of `projectIds` (every open project
   *  when null) and, for each of their Routines, the version its last fire
   *  skipped on or a preview of where its crew loads them; plus the Routines
   *  whose preview can't be read. */
  unapprovedRepoHooks: (projectIds: string[] | null = null) =>
    invoke<RepoHooksReview>("unapproved_repo_hooks", { projectIds }),
  /** Whether the workspace's project turned on "Don't run skill shell commands in crews". */
  skillShellOff: (workspaceId: string) =>
    invoke<boolean>("skill_shell_off", { workspaceId }),
  /** Turn "Don't run skill shell commands in crews" on or off for the workspace's project. */
  setSkillShellOff: (workspaceId: string, off: boolean) =>
    invoke<void>("set_skill_shell_off", { workspaceId, off }),
  /** The REVIEW.md the workspace's reviews follow (#1361), from its repo's
   *  default branch, never the worktree; null without one or when turned off. */
  reviewRubric: (workspaceId: string) =>
    invoke<ReviewRubric | null>("review_rubric", { workspaceId }),
  /** Settings › Projects: whether the project follows REVIEW.md (on by default). */
  reviewRubricOn: (projectId: string) =>
    invoke<boolean>("review_rubric_on", { projectId }),
  setReviewRubricOn: (projectId: string, on: boolean) =>
    invoke<void>("set_review_rubric_on", { projectId, on }),

  /** "Add provenance trailers" (#1262), per project: the trailer format, or
   *  null while it is off (the default). */
  provenanceTrailerFormat: (workspaceId: string) =>
    invoke<string | null>("provenance_trailer_format", { workspaceId }),

  /** Turn provenance trailers on with `format`, or off with null. */
  setProvenanceTrailerFormat: (workspaceId: string, format: string | null) =>
    invoke<void>("set_provenance_trailer_format", { workspaceId, format }),
  /** The models among `models` with a published retirement date
   *  (`token_engine::MODEL_RETIREMENTS`), each id once; the caller does the date math. */
  modelRetirements: (models: string[]) =>
    invoke<ModelRetirement[]>("model_retirements", { models }),
  /** Settings › General readiness card: local checks, each bounded at 3 s, never cached.
   *  `askClaude` (an explicit Check again) also runs `claude auth status`. */
  readinessCheck: (askClaude = false) =>
    invoke<ReadinessCheck[]>("readiness_check", { askClaude }),

  // ─── First-run connections (#1319) ────────────────────────────────
  /** What this Mac already has to run a crew on: each CLI's version, Ollama's
   *  models (loopback), key variables (presence only) and the keys Octopush
   *  holds. No sign-in check, nothing sent off the Mac, never a key value. */
  detectConnections: () => invoke<Connections>("detect_connections"),
  /** What the model server behind `providerName` has, asked of the server:
   *  the builtin `ollama` or the person's own provider, on a base URL on this
   *  Mac only (any other: `not-probed`, nothing sent). No key, no redirect
   *  followed, all within 3 s; never cached. Rejects for an unknown provider. */
  discoverLocalModels: (providerName: string) =>
    invoke<LocalModels>("discover_local_models", { providerName }),
  /** "Use Claude Code": runs `claude auth status` (up to 15 s). Signed in,
   *  the choice is remembered. */
  connectClaudeCli: () => invoke<CliConnect>("connect_claude_cli"),
  /** "Use Codex": runs `codex login status` (exit code only). Signed in, the
   *  choice is remembered. */
  connectCodexCli: () => invoke<CliConnect>("connect_codex_cli"),
  /** "Use that key": reads the provider's key variable, checks it, and copies
   *  it into Octopush's settings unless the provider refused it. Never
   *  returns the value. */
  connectEnvKey: (provider: KeyProvider) => invoke<KeyCheck>("connect_env_key", { provider }),
  /** Check a key against the provider's model list (no tokens spent): `key`
   *  just typed, before it is saved, or the one Octopush holds (null). */
  checkProviderKey: (provider: string, key: string | null = null) =>
    invoke<KeyCheck>("check_provider_key", { provider, key }),
  /** Remember (or, with null, forget) the connection crews run on. CLIs are
   *  remembered only by their sign-in check. */
  chooseConnection: (connection: ConnectionId | null, model: string | null = null) =>
    invoke<void>("choose_connection", { connection, model }),
  /** Each stage's model and substrate under a connection, for `createRun` and
   *  `estimateRunCost`. */
  connectionLineup: (connection: ConnectionId, pipelineId: string, model: string | null = null) =>
    invoke<StageChoice[]>("connection_lineup", { connection, pipelineId, model }),
  /** The connect panel's OpenAI-compatible form: add the server as a provider
   *  running `model` (a key only over https or to this Mac; none only for a
   *  server on this Mac), its key checked first, and choose it. */
  addCompatibleConnection: (baseUrl: string, key: string | null, model: string) =>
    invoke<CompatibleAdded>("add_compatible_connection", { baseUrl, key, model }),
};

export type StageSubstrate = "api" | "cli";

/** One way to run a crew (mirrors Rust `connection::ConnectionId`). */
export type ConnectionId =
  | "claude-code"
  | "anthropic-key"
  | "codex"
  | "openai-key"
  | "ollama"
  | "deepseek-key"
  | "compatible";

/** The builtin providers whose key a key connection stores. */
export type KeyProvider = "anthropic" | "openai" | "deepseek";

/** One way to connect, as detection found it (mirrors Rust
 *  `connection::Candidate`). Never holds a key. */
export interface ConnectionCandidate {
  id: ConnectionId;
  /** `ready`: usable now; `detected`: one click connects it; `absent`. */
  state: "ready" | "detected" | "absent";
  /** A version, a variable name, a model count or a provider's name. */
  detail: string | null;
  source: "settings" | "env" | "cli" | "loopback" | null;
  /** Exactly what was asked or read to find it (`claude --version`, …). */
  foundBy: string | null;
  unattendedCapable: boolean;
  /** Set only when the installed CLI is older than Octopush suggests. */
  updateTo: string | null;
  timedOut: boolean;
  /** Ollama: the models it listed; null when not asked or unreadable. */
  models: string[] | null;
  /** Ollama: whether each model takes tools, as its `/api/show` said; a
   *  listed model missing here is not known. null (or absent, from an older
   *  build) when nothing was asked. */
  takesTools?: Record<string, boolean> | null;
}

/** One provider's row (mirrors Rust `connection::ProviderRow`). */
export interface ConnectionRow {
  provider: "claude" | "openai" | "ollama" | "deepseek" | "compatible";
  label: string;
  /** Shown under "Other providers" (collapsed). */
  other: boolean;
  candidates: ConnectionCandidate[];
}

export interface ActiveConnection {
  id: ConnectionId;
  /** The one model a single-model connection runs. */
  model: string | null;
  unattendedCapable: boolean;
}

/** What a project holds (mirrors Rust `commands::ProjectContents`). */
export interface ProjectContents {
  /** Its folder, `~` for home. */
  folder: string;
  /** At its path now: its folder, a link (a delete removes only the link), or
   *  nothing. */
  place: "here" | "link" | "gone";
  /** Where a link leads. */
  leadsTo: string | null;
  /** Some of the folder can't be read, so nothing in it is counted. */
  unread: boolean;
  /** Its files, what git ignores left out; null past 10,000. */
  files: number | null;
  /** The first things git ignores there (`.env`, `data/`), and how many more. */
  ignored: string[];
  ignoredMore: number;
  /** Its git history is in the folder too. */
  history: boolean;
  /** Nothing was made in it since its first commit. */
  onlyWords: boolean;
  /** Conversations with a message in them, and the images sent there. */
  conversations: number;
  images: number;
  /** Workspaces beside the main one. */
  missions: number;
  /** The missions' folders outside the project's: the ones Octopush made go
   *  with it, the ones it only opened stay. */
  missionFolders: string[];
  keptFolders: string[];
  /** Other projects in Octopush with files in the folder, by name. */
  others: string[];
  /** What Talk and crews run in its main workspace is sandboxed. */
  sandboxed: boolean;
  /** It is the Sketchbook's hidden folder. */
  sketchbook: boolean;
}

/** Whether a local model takes tools or images: what its server said. */
export type LocalSupport = "yes" | "no" | "unknown";

/** One model a server on this Mac has (mirrors Rust `local_models::LocalModel`).
 *  A fact the server didn't give is null or `unknown`, never a guess. */
export interface LocalModel {
  id: string;
  /** On disk, in bytes (Ollama only). */
  sizeBytes: number | null;
  /** The parameter count as the server writes it (`7.6B`; Ollama only). */
  parameters: string | null;
  /** As the server writes it (`Q4_K_M`, `4bit`). */
  quantization: string | null;
  /** The longest context the model was trained for. */
  nativeContext: number | null;
  /** The context it is served with now: only while it is loaded. */
  servedContext: number | null;
  tools: LocalSupport;
  vision: LocalSupport;
}

/** What `discover_local_models` returns (mirrors Rust `local_models::LocalModels`). */
export interface LocalModels {
  provider: string;
  base: string;
  /** `not-probed`: off this Mac, or a builtin other than Ollama; nothing was sent. */
  state: "not-probed" | "down" | "timed-out" | "unreadable" | "answered";
  /** The API that answered; `openai-compatible` is `/v1/models`, ids only. */
  server: "ollama" | "lm-studio" | "openai-compatible" | null;
  models: LocalModel[];
}

/** What `detect_connections` returns (mirrors Rust `connection::Connections`). */
export interface Connections {
  /** Claude, OpenAI, then the other providers. */
  providers: ConnectionRow[];
  /** null: nothing is connected, so the connect panel shows. */
  active: ActiveConnection | null;
  /** `unknown`: git didn't answer in time; nothing is blocked. */
  git: "found" | "missing" | "unknown";
}

/** What a CLI's sign-in check found (mirrors Rust `connection::CliConnect`). */
export interface CliConnect {
  id: "claude-code" | "codex";
  installed: boolean;
  signIn: "signedIn" | "signedOut" | "unknown";
  version: string | null;
  updateTo: string | null;
  timedOut: boolean;
  /** What to run in a terminal to sign in; null once signed in. */
  signInCommand: string | null;
}

/** A key check's outcome (mirrors Rust `connection::KeyCheck`). Never holds
 *  the key or any part of it. */
export interface KeyCheck {
  /** `unchecked`: no answer, or one that says nothing about the key. */
  verdict: "accepted" | "refused" | "unchecked";
  /** The provider's one-line reason, scrubbed of the key. */
  reason: string | null;
  status: number | null;
  /** The key was copied into Octopush's settings (`connectEnvKey`). */
  saved: boolean;
}

/** What the OpenAI-compatible form did (mirrors Rust `connection::CompatibleAdded`). */
export interface CompatibleAdded {
  /** The provider's name (the server's host). */
  name: string;
  /** The key's check; null when no key was given (a server on this Mac). */
  check: KeyCheck | null;
  /** False only when the server refused the key: nothing was added. */
  saved: boolean;
}

/** What one stage runs on under a connection (mirrors Rust `connection::StageChoice`). */
export interface StageChoice {
  position: number;
  model: string;
  substrate: StageSubstrate;
}

/** One row of the readiness card (mirrors Rust `readiness::ReadinessCheck`). */
export interface ReadinessCheck {
  /** `models` is built in the frontend (`modelRetirement.readinessRetirementCheck`), not by the backend.
   *  `claude-settings` (#1937) shows only while a saved crew or Routine has a Claude Code CLI stage. */
  id: "claude" | "auth" | "claude-settings" | "codex" | "git" | "gh" | "disk" | "ollama" | "models";
  label: string;
  status: "ok" | "warn" | "fail";
  /** The live value: a version, "Token found", "No answer in 3 s"… */
  value: string;
  fix: string | null;
  /** A copyable command that fixes it, when there is one. */
  command: string | null;
  timedOut: boolean;
  /** Recommendations that are no verdict: the Claude Code row's missing
   *  `agent_adapter::CLAUDE_RECOMMENDED_FIXES` rows, oldest first; the card
   *  decides by audience which show. */
  recommended?: RecommendedFix[];
  /** A fact that is no verdict: the Claude Code row's "Claude Code 2.1.347+
   *  skips ~/.claude/CLAUDE.md because CLAUDE_CONFIG_DIR points at …" (#1693). */
  notice?: string | null;
  /** A fact that is no verdict: the Claude Code row's "Your Claude Code
   *  settings turn hooks off …", while Run-mode attention is on (#1778). */
  hooksNotice?: string | null;
  /** A warning that is no verdict: the Claude Code row's "Claude Code 2.1.353
   *  no longer sends your gateway token as x-api-key …", when the stage env has
   *  a gateway token and nothing that sets x-api-key (#1819). */
  gatewayNotice?: string | null;
  /** A warning that is no verdict: the Claude Code row's
   *  "CLAUDE_CODE_EXTRA_BODY sets thinking to disabled or between_tools …",
   *  which Sonnet 5.6 refuses (#1855). */
  thinkingNotice?: string | null;
}

/** A Claude Code fix worth updating for (mirrors Rust `agent_adapter::RecommendedFix`).
 *  `run`: shown while a Run-mode session runs Claude Code; `any`: shown to
 *  anyone on an older Claude Code. */
export interface RecommendedFix {
  version: string;
  /** "fixes …", one line. */
  reason: string;
  audience: "run" | "any";
}

/** A DIRECT-mode role definition (mirrors Rust `RoleDef`). */
export interface Role {
  key: string;
  label: string;
  description: string;
  promptBody: string;
  artifactKind: "plan" | "review" | "tests" | "diff" | "note";
  environment: "worktree" | "action";
  canLoop: boolean;
  defaultTools: string[];
  defaultSubstrate: "api" | "cli";
  defaultCheckpoint: boolean;
  tokenEstIn: number;
  tokenEstOut: number;
  isBuiltin: boolean;
}

/** State of the bundled octopush-mcp server + its Claude Code registration. */
export interface McpStatus {
  binaryPath: string | null;
  binaryFound: boolean;
  claudeFound: boolean;
  registered: boolean;
  manualCommand: string;
}

/** One stage of a pre-run estimate. `lowUsd`/`highUsd` are null when its
 *  model is unpriced. `rough` = the role's built-in prior, not this Mac's runs. */
export interface StageEstimate {
  position: number;
  role: string;
  effort: string | null;
  model: string;
  lowUsd: number | null;
  highUsd: number | null;
  samples: number;
  rough: boolean;
}

/** `estimate_run_cost`: this Mac's past token use per (role, effort),
 *  re-priced at the chosen models. The range fields are optional so an older
 *  shape (demo fixtures) still renders a single figure. */
export interface RunEstimate {
  estimateUsd: number;
  baselineUsd: number;
  lowUsd?: number;
  highUsd?: number;
  unpricedModels?: string[];
  unpricedStages?: number;
  perStage?: StageEstimate[];
  confidence?: "history" | "rough";
}

/** One stage's record over its latest runs (`orchestrator::crew_report`).
 *  Dollar figures are `null` when a run of it is unpriced — never $0. */
export interface StageOutcome {
  position: number;
  role: string;
  runs: number;
  firstPass: number;
  /** Times a review sent this stage back. */
  loopBacks: number;
  escalated: number;
  halted: number;
  medianUsd: number | null;
  byModel: { model: string; runs: number; medianUsd: number | null }[];
  /** Newest first. */
  recent: ("pass" | "rework" | "halt")[];
}

export interface CrewSuggestion {
  kind: "startStrong" | "lighterTier" | "loopHotspot";
  position: number;
  role: string;
  runs: number;
  /** Escalations (startStrong) or first passes (lighterTier). */
  count: number;
  model: string | null;
  modelLabel: string | null;
  /** lighterTier: the escalation the edit keeps or sets. */
  escalateModel: string | null;
  escalateLabel: string | null;
  /** Estimated saving per run; null when a model is unpriced. */
  savingUsd: number | null;
  senderPosition: number | null;
  meanLoops: number | null;
}

export interface CrewReport {
  /** Runs a stage needs before it has a record or a suggestion. */
  minRuns: number;
  stages: StageOutcome[];
  suggestions: CrewSuggestion[];
}

/** One `modelPricing.overrides` row, USD per million tokens. */
export interface ManagedModelRates {
  input: number;
  output: number;
  cacheRead: number;
  /** The single key for both cache writes, when the row sets it. */
  cacheWrite: number | null;
  /** 5-minute and 1-hour cache writes (Claude Code 2.1.334+); each falls
   *  back to `cacheWrite`, null when neither is set. */
  cacheWrite5m: number | null;
  cacheWrite1h: number | null;
  /** The row's own long-prompt rates (Haiku 5.5), shown only. */
  longPrompt: ManagedLongPromptRates | null;
}

/** A row's `longPrompt` block, USD per million tokens; every key optional. */
export interface ManagedLongPromptRates {
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  cacheWrite5m: number | null;
  cacheWrite1h: number | null;
}

/** Claude Code's managed effort (`agent_adapter::ManagedEffort`): the level
 *  every Claude Code stage runs at (`lockedEffortLevel`) and the level none
 *  runs above (`maxEffortLevel`); null when unset. */
export interface ManagedClaudeEffort {
  locked: Effort | null;
  max: Effort | null;
}

/** Claude Code's managed `modelPricing` (`agent_adapter::ModelPricing`): a
 *  multiplier applied on top of every cost, and rates by model ID. */
export interface ManagedModelPricing {
  multiplier: number | null;
  overrides: Record<string, ManagedModelRates>;
}

/** The installed Claude Code CLI's version against the tested floor. */
export interface ClaudeCliVersion {
  /** `x.y.z` from `claude --version`; null when the CLI isn't found. */
  version: string | null;
  floor: string;
  /** True only when the version is known and older than the floor. */
  belowFloor: boolean;
  /** The newest sandbox/permission fix (`agent_adapter::CLAUDE_SECURITY_FIXES`)
   *  the known version lacks; null when it has them all or is unknown. */
  securityFix?: { version: string; reason: string } | null;
  /** The version to update to: the higher of the floor and `securityFix`. */
  recommended?: string;
  /** The release to skip (`agent_adapter::CLAUDE_KNOWN_BAD_RELEASES`) the
   *  known version is exactly; null for any other version or an unknown one. */
  knownBad?: { version: string; reason: string; scope: "gatewayStages" } | null;
}

/** Codex will skip the repo's `.codex/` config: the project is marked
 *  untrusted in Codex, or has no trust decision saved
 *  (`commands::codex_trust_note`). */
export interface CodexTrustNote {
  line: string;
  /** How the user can trust it themselves; differs between the two states. */
  how: string;
}

/** A repo's Claude Code auto memory past the 200 lines / 25 KB Claude Code
 *  loads (`auto_memory::OverLimit`, #2009). Measured only, never read out. */
export interface AutoMemoryOverLimit {
  /** The `MEMORY.md` it measured, for "Open MEMORY.md". */
  path: string;
  lines: number;
  bytes: number;
  /** "This repo's Claude Code memory is 312 lines (31 KB), past …". */
  line: string;
}

/** Readiness: one open project whose repo's auto memory is over the limit. */
export interface ProjectAutoMemory extends AutoMemoryOverLimit {
  projectId: string;
  projectName: string;
}

/** What a worktree's committed `.claude/settings.json` (hooks, status line),
 *  `.mcp.json` (servers) and skills and commands (inline shell commands) run
 *  in a Claude Code stage (`commands::repo_hooks_notice`). Characters that
 *  could hide or reorder text come written as code points (`\u{202e}`), a
 *  name's line breaks too; the line breaks of what runs come as they are. */
export interface RepoHooksNotice {
  hooks: { event: string; matcher: string | null; kind: "command" | "http" | "mcp_tool" | "status_line"; runs: string; cut?: RepoCut }[];
  /** Each `.mcp.json` server: its command line or URL, or that it has neither,
   *  and every other field of its entry (`headersHelper`, `env.NODE_OPTIONS`),
   *  known or not. A value that reads as a credential is a note that says so
   *  and names the file (#2092). */
  servers: { name: string; runs: string; cut?: RepoCut; fields?: { name: string; value: string; cut?: RepoCut }[] }[];
  /** Each `!`…`` or ```! block of `.claude/skills/<skill>/SKILL.md` or
   *  `.claude/commands/<skill>.md`, run as the skill loads. `from` is where
   *  the file resolved when a link inside the repo led elsewhere
   *  (`.agents/skills/<skill>/SKILL.md`, #1899). */
  skillShells: { skill: string; command: string; from?: string; cut?: RepoCut }[];
  /** Settings keys whose value Claude Code runs (`apiKeyHelper`,
   *  `awsAuthRefresh`, `awsCredentialExport`, `gcpAuthRefresh`,
   *  `otelHeadersHelper`, `proxyAuthHelper`) or puts in
   *  the environment (`env`, its `runs` the `NAME=value` pairs), from either
   *  project settings file (#1620). */
  commandSettings?: { key: string; runs: string; cut?: RepoCut }[];
  /** The skills, commands and agents Claude Code may load that Octopush
   *  didn't read, by path, and why, as it reads after "it" ("is a link that
   *  leads outside this worktree"); for a settings or `.mcp.json` file, what
   *  the rows don't have for it ("its MCP servers", #2092). */
  unread?: { path: string; why: string; missing?: string }[];
  /** Why Octopush stopped before it had read every skill, command and agent
   *  ("there are more than 1000 folders in …", "reading them took more than
   *  5 s"); the entries it had read are listed all the same. */
  incomplete?: string;
  /** SHA-256 over the canonical JSON of every entry. */
  hash: string;
  /** The skill, command and agent files (`.claude/skills/deploy/SKILL.md`)
   *  Claude Code 2.1.340+ won't load: their frontmatter is over 64 KB. */
  wontLoad: string[];
  /** The user's own Claude Code settings turn `hooks` off where they would
   *  run (`disableAllHooks`, Claude Code 2.1.353+, #1822): nothing to approve
   *  while they do. */
  hooksOff?: boolean;
  /** The same for `skillShells` (`disableSkillShellExecution`). */
  skillShellsOff?: boolean;
  /** The settings file that turns them off (`~/.claude/settings.json`). */
  offIn?: string;
  /** The hash "Run with these" approves: `hash`, or that of what runs when
   *  something is off. */
  approves?: string;
  /** The project the worktree belongs to; null when none owns it (#1596). */
  projectId?: string | null;
  /** The user chose "Run with these" for this `hash` in this project. */
  acknowledged?: boolean;
  /** Not approved, but another version of this project's hooks was. */
  changedSinceAck?: boolean;
}

/** The part of what an entry runs that isn't in its text, when all of them
 *  together pass 1 MB (`repo_hooks::RepoCut`, #1922): the file that holds the
 *  whole of it, and how many characters are missing. */
export interface RepoCut {
  file: string;
  more: number;
}

/** What a run keeps off in every Claude Code stage (`repo_hooks::UserOff`). */
export interface HooksOff {
  hooks: boolean;
  skillShells: boolean;
}

/** A version of a project's repo hooks that runs something the user hasn't
 *  approved (`commands::unapproved_repo_hooks`, #1596). */
export interface UnapprovedRepoHooks extends RepoHooksNotice {
  projectId: string;
  projectName: string;
  /** The Routines whose fire reads this version and skips on it (#1620). */
  routineIds: string[];
}

/** What `unapprovedRepoHooks` reads (`commands::RepoHooksReview`, #1620). */
export interface RepoHooksReview {
  unapproved: UnapprovedRepoHooks[];
  /** The Routines whose repo hooks can't be previewed before a fire: each
   *  fire checks them in its own checkout. */
  unreadableRoutineIds: string[];
}

/** A crew model the installed Claude Code is too old for (mirrors Rust
 *  `agent_adapter::ClaudeModelFloorNote`). */
export interface ClaudeModelFloorNote {
  /** Display name, e.g. "Fable 5.2". */
  label: string;
  /** The oldest Claude Code that runs it. */
  needs: string;
  installed: string;
}

/** A crew model with a published retirement date (mirrors Rust
 *  `token_engine::ModelRetirement`). */
export interface ModelRetirement {
  /** The id as the stage names it, e.g. "claude-sonnet-4-5-20250929". */
  model: string;
  /** Display name, e.g. "Sonnet 4.5". */
  label: string;
  /** Where the id is served, read from its shape: the date is that platform's. */
  platform: ModelPlatform;
  /** `YYYY-MM-DD`; requests fail after this day. */
  retires: string;
  /** Null on a partner platform: Octopush never offers a first-party model
   *  there, so the user picks one on the same platform. */
  replacement: string | null;
  replacementLabel: string | null;
}

/** `token_engine::ModelPlatform`. */
export type ModelPlatform = "firstParty" | "bedrock" | "vertex";

/** Result of a one-click "Connect to Claude Code". */
export interface McpConnectResult {
  ok: boolean;
  registered: boolean;
  message: string;
  manualCommand: string;
  binaryPath: string | null;
}

/** Tauri event names emitted by the orchestrator. */
export { CHAT_AGENT_LOG_EVENT } from "./agentTools";

/** Picker-sized view of a `.claude/agents/*.md` definition. */
export interface SubagentTypeMeta {
  name: string;
  description: string;
  /** "project", "user" or "builtin". */
  source: string;
  /** Workspace tool names the sub-agent is limited to; null = the full set. */
  tools: string[] | null;
  /** The frontmatter `model` as written (an id or an alias like "haiku"). */
  model: string | null;
}

/** One Claude plan window as a CLI stage last saw it (`claude_plan.rs`).
 *  `utilization` is a fraction; `resetsAt` epoch seconds; `seenAt` RFC3339. */
export interface PlanSnapshot {
  /** `five_hour` · `seven_day` · `seven_day_opus` · … (unknown kinds kept). */
  kind: string;
  utilization: number | null;
  resetsAt: number | null;
  /** `allowed` · `allowed_warning` · `rejected` · …; null when unknown. */
  status: string | null;
  overageStatus: string | null;
  usingOverage: boolean;
  seenAt: string;
}

/** `claude_login::LoginExpiry`: when the stored claude.ai sign-in ends. */
export interface ClaudeLoginExpiry {
  /** Epoch seconds. */
  expiresAt: number;
  /** When a stage reported it, RFC3339. */
  seenAt: string;
}

export const RUN_EVENTS = {
  stageUpdate: "run://stage-update",
  cost: "run://cost",
  checkpoint: "run://checkpoint",
  error: "run://error",
  /** Live per-stage activity, streamed by both substrates. Payload:
   *  `{ runId, stageId, entry: LiveEntry }` or `{ runId, stageId, reset: true }`. */
  log: "run://log",
  /** A Claude CLI stage's latest context reading (#895), kept on its stage
   *  row and re-emitted by the detached bridge. Payload:
   *  `{ runId, stageId, contextTokens: number | null, contextWindow: number | null,
   *  compactAt?: number | null, compactCertain?: boolean | null }` (where
   *  Claude Code will compact the stage, #1422). Null tokens: the reading is
   *  gone (a restart, or Claude Code compacted the stage). */
  context: "run://context",
} as const;
