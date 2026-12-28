import { create } from "zustand";
import { listen } from "@tauri-apps/api/event";
import { ipc, type LiveEntry, type Effort as ReasoningEffort } from "../lib/ipc";
import { isAgentToolName, CHAT_AGENT_LOG_EVENT } from "../lib/agentTools";
import type { ApprovalAnswer, ChatMessage, ChatStreamEvent, ChatThread, Attachment } from "../lib/types";
import { useWorkspaceStore, findWorkspaceProjectId } from "./workspaceStore";
import { useBudgetsStore, BUDGET_CAP_MSG } from "./budgetsStore";
import { isBudgetExceeded } from "../lib/budgetError";
import { capFromBackend, type CapStanding, type CapTarget } from "../lib/budgetCaps";
import { useAttentionStore } from "./attentionStore";
import { focus } from "../lib/focus";
import { notifyApprovalWaiting } from "../lib/approvalNotifications";
import { deriveChatTitle } from "../lib/chatTitle";
import { isAutoTitle, requestChatTitle, type TitleFailure } from "../lib/chatTitleGen";
import { helperModelNow } from "../lib/helperModels";
import { loadTalkPick, saveTalkPick } from "../lib/talkModel";
import { secretRefusal, type SecretRefusal } from "../lib/secretGuard";
import { parseSentContext, typedText, type SentContextBlock } from "../lib/sentContext";

export interface ToolExecution {
  toolName: string;
  toolInput: Record<string, unknown>;
  result: string;
  /** Provider tool_use id — correlates the resolved card to its live card. */
  callId?: string;
  /** How the call ended, stamped on rows the engine writes now
   *  (`chat_engine::stamp_outcome`). Older rows carry none of the three, and
   *  `lib/toolVerdict.ts` reads their verdict from `result` instead. */
  ok?: boolean;
  outcome?: "ok" | "failed" | "denied";
  /** A shell command's exit status, when its shell reported one. */
  exitCode?: number;
  /** Why a failed call ended, when the engine knows: it stopped it, or (a
   *  sub-agent) the user stopped that one run from its card (#1362). */
  reason?: "stopped" | "stopped_by_director";
  /** Present on a resolved `Agent`/`Task` row: how the sub-agent ended and
   *  what it cost (the report itself is `result`). */
  agent?: AgentMeta;
}

/** The `agent` block the engine persists on a sub-agent's tool row. */
export interface AgentMeta {
  ok: boolean;
  finished: boolean;
  closedAtCap: boolean;
  blocked: boolean;
  model: string;
  /** The tier `model` is mapped to (`fast` / `balanced` / `strong`), if any. */
  tier?: string | null;
  /** The effort the final attempt ran at. */
  effort?: string | null;
  /** The cheaper model a failed first attempt ran on, when the definition's
   *  `escalate` retried this sub-agent on `model`. */
  escalatedFrom?: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  costUsd: number;
  durationMs: number;
  toolCalls: number;
  /** The run was given more turns (or an answer) after its first ending;
   *  the report and figures cover every run. */
  continued?: boolean;
  /** Stop on the turn ended the run before it reported; it can still be
   *  continued from the crew journal. */
  stopped?: boolean;
  /** The user stopped this one run from its card while the rest of the
   *  crew went on; its report holds what it found so far. */
  stoppedByDirector?: boolean;
}

export { isAgentToolName };

/** Longest live journal kept in memory per sub-agent. Older entries fall off
 *  the front; the persisted log (`getChatAgentLog`) stays complete. */
export const AGENT_LOG_CAP = 400;

/** Pure reducer for one `chat://agent-log` entry: append under its call id,
 *  bounded by `AGENT_LOG_CAP`. Returns the same map when nothing changes. */
export function appendAgentLog(
  logs: Record<string, LiveEntry[]>,
  callId: string,
  entry: LiveEntry,
): Record<string, LiveEntry[]> {
  const prev = logs[callId] ?? [];
  const next = prev.length >= AGENT_LOG_CAP ? [...prev.slice(prev.length - AGENT_LOG_CAP + 1), entry] : [...prev, entry];
  return { ...logs, [callId]: next };
}

/** The director's live status while it waits on the provider (a retry, a
 *  rate-limit pause), from `chat://notice`. Never persisted: the Player shows
 *  `text` until `delaySecs` pass or the turn moves on. */
export const CHAT_NOTICE_EVENT = "chat://notice";

export interface TurnNotice {
  text: string;
  /** Tells a later notice from this one, so an old timer can't clear it. */
  seq: number;
}

/** Pure reducer: drop `threadId`'s notice, if it still has one (and, when
 *  `seq` is given, only that notice). Returns the same map when nothing
 *  changes, so subscribers don't re-render on every stream delta. */
export function clearTurnNotice(
  notices: Record<string, TurnNotice>,
  threadId: string | undefined,
  seq?: number,
): Record<string, TurnNotice> {
  if (!threadId) return notices;
  const current = notices[threadId];
  if (!current || (seq !== undefined && current.seq !== seq)) return notices;
  const { [threadId]: _gone, ...rest } = notices;
  return rest;
}

/** A tool call the model is still writing, from `chat://tool-draft` (#1680):
 *  its name, the file it writes or the start of its command once the input
 *  says it, and the input's size so far. Never its content. */
export const CHAT_TOOL_DRAFT_EVENT = "chat://tool-draft";

export interface ToolDraft {
  /** The call's place in the answer; its updates and its end share it. */
  index: number;
  toolName: string;
  target: string | null;
  bytes: number;
  /** When this view first heard of the call (ms), for the elapsed time. */
  since: number;
}

export interface ToolDraftEvent {
  workspaceId: string;
  threadId: string;
  index: number;
  toolName: string;
  target: string | null;
  bytes: number;
  done: boolean;
}

/** Pure reducer: fold one `chat://tool-draft` into the per-thread drafts. A
 *  thread shows its newest call; a call's end clears it only while it is
 *  still the one shown. Returns the same map when nothing changes. */
export function applyToolDraft(
  drafts: Record<string, ToolDraft>,
  ev: ToolDraftEvent,
  now: number,
): Record<string, ToolDraft> {
  if (!ev.threadId) return drafts;
  const current = drafts[ev.threadId];
  if (ev.done) {
    if (!current || current.index !== ev.index) return drafts;
    const { [ev.threadId]: _gone, ...rest } = drafts;
    return rest;
  }
  const since = current && current.index === ev.index ? current.since : now;
  return {
    ...drafts,
    [ev.threadId]: { index: ev.index, toolName: ev.toolName, target: ev.target ?? null, bytes: ev.bytes, since },
  };
}

/** A tool currently executing (between `chat://tool-start` and the resolved
 *  `chat://message-added` role=tool). Rendered as a live "running" card. */
export interface LiveTool {
  callId: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  /** Backend's RFC3339 start timestamp — the elapsed timer measures from here,
   *  not from card mount, so a slow first paint doesn't under-report. */
  startedAt: string;
  /** True once `chat://tool-end` arrived; the card briefly shows a verdict. */
  done: boolean;
  ok: boolean;
  durationMs: number | null;
}

interface ToolStartEvent {
  workspaceId: string;
  threadId?: string;
  callId: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  startedAt: string;
}

interface ToolEndEvent {
  workspaceId: string;
  threadId?: string;
  callId: string;
  ok: boolean;
  durationMs: number;
}

/** A promoted long-running `$`-direct process, rendered in a pinned terminal. */
export interface LiveProcess {
  callId: string;
  command: string;
  workspaceId: string;
  /** The thread whose shell runs this process — targets interactive stdin/resize. */
  threadId: string;
  /** Who started it (#1160): a `$` command of yours, or the agent's command
   *  moved here at its timeout. */
  origin: "you" | "agent";
  /** The agent's process id (`proc-<n>`), for one it started. */
  procId?: string;
}

/** Buffered live-process output, kept so the pinned terminal can render even if
 *  it mounts after the first chunks arrive (the listener is always-on, so no
 *  output is lost to a mount race). `total` is the monotonic count of all bytes
 *  ever appended — `text` is capped, so the panel writes `total - written` from
 *  the tail. */
export interface LiveOutput {
  text: string;
  total: number;
}

/** Cap on the in-memory live-output buffer (xterm holds its own scrollback). */
const LIVE_OUTPUT_CAP = 262_144;

/** A pending approval request for a destructive agent command (inline card). */
export interface PendingApproval {
  callId: string;
  threadId: string;
  command: string;
  reason: string;
  /** The secret guard asks (#819): no "don't ask again" on this card. */
  secret?: boolean;
  /** The command also stages, so the scan read uncommitted changes. */
  coversUncommitted?: boolean;
  /** The secret guard found nothing but couldn't check everything. */
  nothingFound?: boolean;
  /** What the card asks about when it isn't a destructive command (#1147):
   *  an MCP tool call, a file tool reading or writing outside the workspace
   *  (`command` is then the path, and there is no "don't ask again"), or a
   *  command naming a path outside the workspace (`run`, #1201; no "don't
   *  ask again" either). */
  kind?: ApprovalKind;
  /** The path is a well-known credentials location: the safe answer leads. */
  sensitive?: boolean;
  /** The folder "Allow reading/writing … for this conversation" keeps
   *  (#1201, #1229). */
  rememberDir?: string;
  /** The card offers "Allow this command for this conversation" (#1229). */
  rememberCommand?: boolean;
  /** Plan only withheld the conversation grant it would offer (#1229). */
  planOnly?: boolean;
  /** An Ask first card's file change, as a unified diff (#1231). */
  diff?: string;
  /** The conversation is in Ask first: no "don't ask again" answers the
   *  card, and it offers none (#1231). */
  askFirst?: boolean;
  /** An MCP card in Edit freely (#1243): the server and tool its "Always
   *  allow this tool" and "Trust <server>" answers trust app-wide. */
  trustServer?: string;
  trustTool?: string;
}

/** `edit` and `exec` are Ask first's cards (#1231): a file change (or
 *  another tool that may write) and a command that doesn't only read.
 *  `config`: a change to a workspace file that runs commands; `server`: a
 *  project's own MCP server waiting for approval (#1245). */
export type ApprovalKind = "mcp" | "read" | "write" | "run" | "edit" | "exec" | "config" | "server";

/** The card fields a request carries beyond its command and reason. */
function approvalMarks(c: Omit<PendingApproval, "callId" | "threadId" | "command" | "reason">) {
  return {
    ...(c.trustServer && c.trustTool ? { trustServer: c.trustServer, trustTool: c.trustTool } : {}),
    ...(c.secret ? { secret: true, coversUncommitted: c.coversUncommitted === true, ...(c.nothingFound ? { nothingFound: true } : {}) } : {}),
    ...(c.kind ? { kind: c.kind } : {}),
    ...(c.sensitive ? { sensitive: true } : {}),
    ...(c.rememberDir ? { rememberDir: c.rememberDir } : {}),
    ...(c.rememberCommand ? { rememberCommand: true } : {}),
    ...(c.planOnly ? { planOnly: true } : {}),
    ...(c.diff ? { diff: c.diff } : {}),
    ...(c.askFirst ? { askFirst: true } : {}),
  };
}

/** A `$`-direct command the secret guard refused (#819): the confirm shows
 *  what it found, and "Run regardless" re-runs it with the fingerprint. */
export interface ShellSecretRefusal {
  workspacePath: string;
  command: string;
  refusal: SecretRefusal;
}

/** What became of a `$`-direct command (`runShell`): it ran (or failed while
 *  running), was refused before it ran, or waits on the secret guard's
 *  confirm. */
export type ShellOutcome = "ran" | "refused" | "held";

/** A writing sub-agent that ran out of turns mid-work; the director's turn
 *  is paused on this card until the user grants more turns or accepts the
 *  partial report. */
export interface PendingCap {
  callId: string;
  threadId: string;
  description: string;
  subagentType: string | null;
  turnsUsed: number;
}

/** Generation effort presets: each sets the turn's reasoning effort and its
 *  output-token cap. Swift is cheap and quick; Deep thinks hardest and gives
 *  the answer the most room. */
export type Effort = "swift" | "standard" | "deep";

export const EFFORT_MAX_TOKENS: Record<Effort, number> = {
  swift: 8192,
  standard: 32768,
  deep: 64000,
};

/** The reasoning effort each preset sends with every request of the turn.
 *  - Swift: `low`, which the backend runs as the least reasoning the model
 *    takes and never more than Standard: a lower effort without turning
 *    thinking on, `none` on GPT-6 Sol, Luna and 6.1 Terra, and nothing on a
 *    model without effort control (a chat model, or one that thinks only
 *    with a budget).
 *  - Standard: none (`null`), so no effort or thinking setting is sent and
 *    every model keeps its own default effort and thinking.
 *  - Deep: `max`, which the backend's provider adapters turn into the
 *    highest the model takes (`max`, or `high` where max isn't offered, or a
 *    thinking budget on models that use one).
 *  Sub-agents keep their own tier's effort either way. */
export const EFFORT_REASONING: Record<Effort, ReasoningEffort | null> = {
  swift: "low",
  standard: null,
  deep: "max",
};

/** A display item in the conversation — a regular message, a tool execution,
 *  a crew (the `Agent` calls of one response, grouped), or a persisted error. */
export type ConversationItem =
  | { kind: "message"; message: ChatMessage }
  /** The text the model wrote BEFORE a round's tool calls — its reasoning
   *  in the open. A quiet line between cards, never an answer bubble. */
  | { kind: "narration"; id: number; text: string; model: string | null }
  | { kind: "tool"; tool: ToolExecution; id: number }
  | { kind: "crew"; id: number; agents: Array<{ id: number; tool: ToolExecution }> }
  | { kind: "error"; message: ChatMessage };

/** Strip the trailing `[tool_calls: …]` bookkeeping suffix the engine appends
 *  to persisted `assistant_tool_use` rows, returning only the human-facing
 *  lead text. Empty result ⇒ the row is pure bookkeeping and should be hidden. */
function stripToolCallsSuffix(content: string): string {
  const idx = content.indexOf("[tool_calls:");
  return (idx === -1 ? content : content.slice(0, idx)).trim();
}

/** Whether the thread already holds the resolved tool row for `callId`. */
function hasResolvedTool(msgs: ChatMessage[], callId: string): boolean {
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m.role !== "tool") continue;
    try {
      if ((JSON.parse(m.content) as ToolExecution).callId === callId) return true;
    } catch {
      /* not a tool row */
    }
  }
  return false;
}

/** Project persisted messages into renderable timeline items. Shared by the
 *  store's `getTimeline` selector and the canvas useMemo so both agree on how
 *  tool rows, errors, and `assistant_tool_use` bookkeeping are handled. */
export function buildTimeline(msgs: ChatMessage[]): ConversationItem[] {
  const items: ConversationItem[] = [];
  for (const msg of msgs) {
    const role = msg.role as string;
    if (role === "tool") {
      try {
        const tool: ToolExecution = JSON.parse(msg.content);
        if (isAgentToolName(tool.toolName)) {
          // The engine persists a response's sub-agents back to back, so
          // adjacent Agent rows are one fan-out → one crew card. A tool row
          // of any other kind (or a message) in between starts a new crew.
          const last = items[items.length - 1];
          if (last && last.kind === "crew") {
            last.agents.push({ id: msg.id, tool });
          } else {
            items.push({ kind: "crew", id: msg.id, agents: [{ id: msg.id, tool }] });
          }
        } else {
          items.push({ kind: "tool", tool, id: msg.id });
        }
      } catch {
        items.push({ kind: "message", message: msg });
      }
    } else if (role === "error") {
      items.push({ kind: "error", message: msg });
    } else if (role === "assistant_tool_use") {
      // Live or reloaded: show only the model's lead text, never the raw
      // `[tool_calls: …]` JSON. Skip rows that are pure bookkeeping.
      const text = stripToolCallsSuffix(msg.content);
      if (text) items.push({ kind: "narration", id: msg.id, text, model: msg.model });
    } else {
      items.push({ kind: "message", message: msg });
    }
  }
  return items;
}

export interface MessageAddedEvent {
  workspaceId: string;
  threadId?: string;
  id: number;
  role: string;
  content: string;
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  createdAt: string;
  cacheReadTokens?: number | null;
  cacheCreationTokens?: number | null;
  contextTokens?: number | null;
  /** How an `error` row's turn failed. */
  errorKind?: string | null;
}

/** A persisted row's content changed in place (a sub-agent's report after a
 *  continuation). Replace by id; never append. */
interface MessageUpdatedEvent {
  workspaceId: string;
  threadId?: string;
  id: number;
  content: string;
}

/** The highest message id in a list (0 for none): the mark a running turn's
 *  rows are newer than. */
function maxMessageId(msgs: ChatMessage[]): number {
  let max = 0;
  for (const m of msgs) if (m.id > max) max = m.id;
  return max;
}

// Stable empty values returned by selectors when a workspace has no data.
// Critical: returning a NEW empty array per call would make Zustand selectors
// invalidate every render → infinite re-render loop (caught in Phase 4 bug fix).
const EMPTY_MESSAGES: ChatMessage[] = [];
const EMPTY_TIMELINE: ConversationItem[] = [];
const EMPTY_LIVE_TOOLS: LiveTool[] = [];
const EMPTY_AGENT_LOG: LiveEntry[] = [];
const EMPTY_THREADS: ChatThread[] = [];
const EMPTY_ATTACHMENTS: Attachment[] = [];
const EMPTY_HISTORY: string[] = [];
const EMPTY_SKILL_NAMES: string[] = [];
const EMPTY_APPROVALS: PendingApproval[] = [];
const EMPTY_CAPS: PendingCap[] = [];

/** A turn's `@` block spans, by thread, until its user row lands: the backend
 *  saves them on the row, and `chat://message-added` doesn't carry them. */
const pendingContext = new Map<string, { content: string; contextBlocks: string }>();

/** Threads whose generated title was already asked for on its own (#1137):
 *  it runs once, whatever came back. */
const autoTitled = new Set<string>();
/** Threads with a title call in flight. */
const titling = new Set<string>();

/** Test hook. */
export function _resetAutoTitlesForTests(): void {
  autoTitled.clear();
  titling.clear();
}

/** Whose budget caps cover a Talk turn in this workspace: the workspace and
 *  its own project (plus global, always). */
function capTarget(workspaceId: string): CapTarget {
  return { workspaceId, projectId: findWorkspaceProjectId(useWorkspaceStore.getState(), workspaceId) };
}

/** The per-turn budget decision. `cap` → a cap covering this workspace (global,
 *  its project, itself) is reached and no override was available: refuse the
 *  turn and name that cap. `overrode` → an override was consumed, so the turn
 *  proceeds AND the backend gate must be skipped for it. Consumes the override
 *  when present, so call exactly once per turn and thread `overrode` all the way
 *  to the IPC. Shared by send / regenerate / editAndResend so they can decide
 *  BEFORE truncating (a blocked action must not delete rows it can't re-run). */
function budgetGate(workspaceId: string): { cap: CapStanding | null; overrode: boolean } {
  const { reachedCap, consumeOverride } = useBudgetsStore.getState();
  const reached = reachedCap(capTarget(workspaceId));
  // Always consume any active override: it's the user's conscious "send this
  // turn anyway", and it must bypass the BACKEND gate too (the authority, which
  // reads spend fresh; otherwise an override on a block the client's cached
  // figures don't show would loop). A no-op when no override is set.
  const overrode = consumeOverride();
  // A cap that isn't reached never blocks; one the cached figures miss is
  // caught by the backend gate on the send.
  return { cap: overrode ? null : reached, overrode };
}

/** The state a budget refusal leaves: the marker in `errorByWs` and the cap
 *  that refused, which Talk names beside the Composer. */
function budgetRefusal(
  s: Pick<ChatState, "errorByWs" | "budgetCapByWs">,
  workspaceId: string,
  cap: CapStanding | null,
): Pick<ChatState, "errorByWs" | "budgetCapByWs"> {
  return {
    errorByWs: { ...s.errorByWs, [workspaceId]: BUDGET_CAP_MSG },
    budgetCapByWs: { ...s.budgetCapByWs, [workspaceId]: cap },
  };
}

/** Whether an event for `threadId` should apply to the workspace's currently
 *  shown thread. Lenient: when no active thread is recorded yet (e.g. tests) or
 *  the event omits a threadId, it applies — preserving pre-thread behavior so
 *  the existing test suite keeps passing. */
function isActiveThread(
  activeThreadByWs: Record<string, string>,
  wsId: string,
  threadId?: string,
): boolean {
  const active = activeThreadByWs[wsId];
  return !active || !threadId || threadId === active;
}

const EMPTY_THREAD_IDS: string[] = [];

/** The backend's refusal of a second turn on a running thread
 *  (`chat_engine::TURN_BUSY`). */
export const TURN_BUSY_MSG = "A turn is already running in this conversation.";

/** How long after Stop the composer waits for the turn's `done` before it
 *  unlocks on its own (#1681). The backend's backstop ends a turn within
 *  about 4 s of Stop (`talk_stop::Grace`), so this only fires when that
 *  `done` never arrives. */
export const STOP_FALLBACK_MS = 5_000;

/** The quiet row a turn the composer unlocked on its own ends with. */
export const STOP_UNCONFIRMED_NOTE =
  "Stopped. The turn didn't confirm the stop in time, so the conversation was unlocked here.";

/** A send refused before it ran (nothing of it was saved): a busy thread or
 *  the backend's budget gate. */
function isRefusal(e: unknown): boolean {
  return Boolean(isBudgetExceeded(e)) || String(e).includes(TURN_BUSY_MSG);
}

/** The workspace and shown thread whose rows hold sub-agent `callId`. */
function threadOfCall(s: Pick<ChatState, "messagesByWs" | "activeThreadByWs">, callId: string) {
  for (const [workspaceId, messages] of Object.entries(s.messagesByWs)) {
    const threadId = s.activeThreadByWs[workspaceId];
    const holds = messages.some((m) => {
      if (m.role !== "tool" || !m.content.includes(callId)) return false;
      try {
        return (JSON.parse(m.content) as ToolExecution).callId === callId;
      } catch {
        return false;
      }
    });
    if (threadId && holds) return { workspaceId, threadId };
  }
  return null;
}

function withThread(threads: string[] | undefined, threadId: string): string[] {
  const list = threads ?? EMPTY_THREAD_IDS;
  return list.includes(threadId) ? list : [...list, threadId];
}

function withoutThread(threads: string[] | undefined, threadId: string): string[] {
  return (threads ?? EMPTY_THREAD_IDS).filter((t) => t !== threadId);
}

/** The streaming slice after a workspace's running threads, or the thread it
 *  shows, change: the list, and `streamingByWs` read from it (whether the
 *  shown thread runs; with none shown yet, whether any does, as
 *  `isActiveThread` lets every event through then). */
function streamingPatch(
  s: Pick<ChatState, "streamingThreadsByWs" | "streamingByWs" | "activeThreadByWs">,
  wsId: string,
  threads: string[] = s.streamingThreadsByWs[wsId] ?? EMPTY_THREAD_IDS,
  shown: string | undefined = s.activeThreadByWs[wsId],
): Pick<ChatState, "streamingThreadsByWs" | "streamingByWs"> {
  return {
    streamingThreadsByWs: { ...s.streamingThreadsByWs, [wsId]: threads },
    streamingByWs: { ...s.streamingByWs, [wsId]: shown ? threads.includes(shown) : threads.length > 0 },
  };
}

interface ChatState {
  /** Messages keyed by workspaceId. Each workspace has its own conversation. */
  messagesByWs: Record<string, ChatMessage[]>;
  /** Streaming flag per workspace: whether the thread it shows has a turn
   *  running. Read from `streamingThreadsByWs` on every change of that list
   *  or of the shown thread (`streamingPatch`), never set on its own. */
  streamingByWs: Record<string, boolean>;
  /** The highest message id on screen when the running turn started, per
   *  workspace. The turn's own rows (its user row, narration, tool calls)
   *  are saved after it, so they are the ones above it: Talk's work blocks
   *  use it to tell the turn in flight from the turns before it, even while
   *  the backend hasn't saved the new user row yet. Survives a thread switch
   *  (ids are global), so a running thread shown again still reads as live. */
  streamSinceByWs: Record<string, number>;
  /** Partial assistant text being streamed per workspace. */
  streamBufferByWs: Record<string, string>;
  /** Last error per workspace. */
  errorByWs: Record<string, string | null>;
  /** The budget cap that refused the workspace's last send (the client gate's
   *  or the backend's), until a turn dispatches. Talk shows it beside the
   *  Composer while it still stands (`lib/budgetCaps.ts` `blockingCap`). */
  budgetCapByWs: Record<string, CapStanding | null>;
  /** Tools currently executing per workspace (live "running" cards). */
  liveToolsByWs: Record<string, LiveTool[]>;
  /** True between the user pressing Stop and the next turn starting — lets
   *  the pinned mascot skip the ✓ celebration for a turn the user killed. */
  stopRequestedByThread: Record<string, boolean>;
  /** Per thread: Stop unlocked the composer on its own, the turn's `done`
   *  never having come (#1681). Shown as one quiet row until the backend's
   *  own stopped note lands or the next turn starts. */
  stopUnconfirmedByThread: Record<string, boolean>;

  /** Conversation threads per workspace (most-recent-first). */
  threadsByWs: Record<string, ChatThread[]>;
  /** The thread currently shown per workspace. The `…ByWs` chat state above
   *  always reflects THIS thread; switching threads reloads it. */
  activeThreadByWs: Record<string, string>;
  /** The threads with an in-flight turn per workspace, shown or not: each
   *  conversation runs its own turn, with its own Stop, so switching back to
   *  a still-running thread shows it running. A reload re-reads it from the
   *  backend (`list_running_threads`). */
  streamingThreadsByWs: Record<string, string[]>;
  /** The worktree's skill names per workspace (loaded by the composer), so
   *  `/name` tokens in a draft and in sent messages read as skills. */
  skillNamesByWs: Record<string, string[]>;
  /** Pending image attachments per workspace — sent with the next turn, then
   *  cleared. */
  attachmentsByWs: Record<string, Attachment[]>;
  /** Text another surface hands to a workspace's Talk draft (Review's "Ask
   *  Talk about this" queues `@path#L5-10 `); the composer appends it and
   *  takes it. */
  draftInsertByWs: Record<string, string>;
  /** Working directory of each thread's TALK shell (keyed by threadId), updated
   *  after every `$`-direct command so the composer can show a cwd badge once
   *  the user has `cd`'d away from the workspace root. */
  shellCwdByThread: Record<string, string>;
  /** Absolute cwd per thread — kept alongside the label so the badge tooltip can
   *  show the full path (the label elides out-of-tree prefixes). */
  shellCwdAbsByThread: Record<string, string>;
  /** A live (long-running) `$`-direct process per thread, shown as a pinned
   *  mini-terminal. Present between chat://shell-live-start and shell-exit. */
  liveProcessByThread: Record<string, LiveProcess>;
  /** Buffered output for each live process, keyed by callId. */
  liveOutputByCallId: Record<string, LiveOutput>;
  /** Recent `$`-direct commands per workspace (newest first) — the recall
   *  palette + `$ `↑ history. Persisted backend-side; cached here. */
  shellHistoryByWs: Record<string, string[]>;
  /** Pending dangerous-command approval requests per workspace (inline cards).
   *  Present between chat://approval-request and approval-resolved. */
  pendingApprovalsByWs: Record<string, PendingApproval[]>;
  /** A `$` command the secret guard refused, per workspace (the confirm). */
  shellSecretByWs: Record<string, ShellSecretRefusal | null>;
  /** Turn-limit cards per workspace (see `PendingCap`). Present between
   *  chat://subagent-cap and subagent-cap-resolved. */
  pendingCapsByWs: Record<string, PendingCap[]>;
  /** Live journal of each sub-agent (`Agent` tool call), keyed by call id —
   *  fed by `chat://agent-log` while it runs, or loaded from the persisted
   *  log on demand (`ensureAgentLog`) after a reload. */
  agentLogByCall: Record<string, LiveEntry[]>;
  /** The sub-agent whose journal the Companion shows, per workspace (null =
   *  none). Set by a crew-card row, cleared by the panel's close. */
  crewFocusByWs: Record<string, string | null>;
  /** Sub-agents being continued (more turns / a reply) right now, by call
   *  id — their resolved row reads as running again until the rewritten
   *  row lands (`chat://message-updated`). */
  continuingCalls: Record<string, boolean>;
  /** The last continuation error per call id (shown in the journal). */
  continueErrorByCall: Record<string, string>;
  /** Text the composer takes once as its draft (a fork's turn), per workspace. */
  composerSeedByWs: Record<string, string | null>;
  /** Workspaces whose seed not yet taken holds a brief (Test this ticket, a
   *  hand-off, #1714): the composer opens it to be read from its start. */
  composerBriefByWs: Record<string, boolean>;
  /** The director's live retry / pause notice, per thread (see `TurnNotice`).
   *  Per thread, so a background thread's notice is still there when the
   *  user switches back to it. */
  turnNoticeByThread: Record<string, TurnNotice>;
  /** The tool call the director is still writing, per thread (see
   *  `ToolDraft`). Gone once the call is complete or the turn moves on. */
  toolDraftByThread: Record<string, ToolDraft>;

  /** Global model preference. Applies to whichever workspace the user types in. */
  model: string;
  /** Nothing Talk can run on is connected (#2042): the composer says what to
   *  connect, and a turn isn't tried. */
  noTalkModel: boolean;
  /** Global generation-effort preference (the turn's reasoning effort and
   *  output-token budget). */
  effort: Effort;

  // Selectors (read-only, scoped by workspaceId)
  getMessages: (workspaceId: string) => ChatMessage[];
  getStreaming: (workspaceId: string) => boolean;
  getStreamBuffer: (workspaceId: string) => string;
  getError: (workspaceId: string) => string | null;
  getLiveTools: (workspaceId: string) => LiveTool[];
  getTimeline: (workspaceId: string) => ConversationItem[];
  getThreads: (workspaceId: string) => ChatThread[];
  getActiveThread: (workspaceId: string) => string | null;
  getSkillNames: (workspaceId: string) => string[];
  getAttachments: (workspaceId: string) => Attachment[];
  /** The active thread's TALK shell cwd label (badge text), or null. */
  getShellCwd: (workspaceId: string) => string | null;
  /** The active thread's absolute TALK shell cwd (for the badge tooltip). */
  getShellCwdAbs: (workspaceId: string) => string | null;
  /** The active thread's live `$`-direct process, or null if none is running. */
  getLiveProcess: (workspaceId: string) => LiveProcess | null;
  /** Buffered output for a live process (by callId) — for the pinned terminal. */
  getLiveOutput: (callId: string) => LiveOutput | null;
  /** Recent `$`-direct commands for a workspace (newest first). */
  getShellHistory: (workspaceId: string) => string[];
  /** Pending dangerous-command approvals for the active thread. */
  getPendingApprovals: (workspaceId: string) => PendingApproval[];
  getPendingCaps: (workspaceId: string) => PendingCap[];
  /** A sub-agent's journal entries (empty until streamed or loaded). */
  getAgentLog: (callId: string) => LiveEntry[];
  /** The focused sub-agent call id for the Companion journal, or null. */
  getCrewFocus: (workspaceId: string) => string | null;

  // Actions
  loadHistory: (workspaceId: string) => Promise<void>;
  /** Resolves when the whole turn has ENDED (the IPC runs the agentic loop
   *  inline, which can take minutes): `true` when it ran through, `false`
   *  when it didn't (the budget cap, no thread, or an IPC error, before or
   *  during the turn — each shown via `errorByWs`). `onDispatched` is called
   *  much earlier, once: the pre-flight checks passed (budget, a thread) and
   *  the turn has started; a refusal before that never calls it.
   *  `onRefused` is called when the send was refused before anything of it
   *  was saved (the budget cap, no thread, a turn already running there), so
   *  the caller can give the draft back.
   *  `attachments: false` sends without the staged attachments and leaves
   *  them staged (Review's "Send to the agent", #956). */
  send: (
    workspaceId: string,
    workspacePath: string,
    content: string,
    systemPrompt?: string,
    opts?: { attachments?: boolean; onDispatched?: () => void; onRefused?: () => void; context?: SentContextBlock[] },
  ) => Promise<boolean>;
  /** Internal: dispatch one agentic turn (shared by send / regenerate).
   *  Resolves `false` when the IPC failed. */
  runTurn: (
    workspaceId: string,
    workspacePath: string,
    threadId: string,
    opts: {
      userMessage: string;
      systemPrompt?: string;
      attachments?: Attachment[];
      regenerate?: boolean;
      /** The turn's budget override was consumed → tell the backend to skip its gate. */
      overrideBudget?: boolean;
      /** Where the `@` blocks sit in `userMessage` (#1150). */
      context?: SentContextBlock[];
      /** Called when the backend refused the turn before saving any of it. */
      onRefused?: () => void;
    },
  ) => Promise<boolean>;
  /** Internal: budget-gate, truncate from a cutoff message id, then dispatch.
   *  Shared by regenerate / editAndResend. */
  truncateAndRun: (
    workspaceId: string,
    workspacePath: string,
    threadId: string,
    cutoffId: number,
    opts: {
      userMessage: string;
      systemPrompt?: string;
      attachments?: Attachment[];
      regenerate?: boolean;
      overrideBudget?: boolean;
      context?: SentContextBlock[];
    },
  ) => Promise<void>;
  /** Regenerate an assistant turn: drop it (and any trailing tool rows) back to
   *  the prompting user message, then re-run the loop on the unchanged history. */
  regenerate: (
    workspaceId: string,
    workspacePath: string,
    assistantMessageId: number,
    systemPrompt?: string,
  ) => Promise<void>;
  /** The error card's "Try again": continue the active thread's failed turn
   *  from its rows as they are. Nothing is truncated and no user row is
   *  added (the backend's `regenerate` path); the failed turn's rounds ride
   *  on its ask. */
  continueTurn: (workspaceId: string, workspacePath: string) => Promise<void>;
  /** Edit a user message and resend: truncate from it, then dispatch the new
   *  text as a fresh turn (with its `@` blocks' spans, when it has any). */
  editAndResend: (
    workspaceId: string,
    workspacePath: string,
    userMessageId: number,
    newContent: string,
    systemPrompt?: string,
    context?: SentContextBlock[],
  ) => Promise<void>;
  /** Run a `$`-direct command in the thread's TALK shell, bypassing the LLM.
   *  The command + output are persisted into the conversation as context.
   *  Resolves `"refused"` when it was refused before it ran (no thread, or a
   *  turn already running there), so the caller can give the draft back, and
   *  `"held"` when the secret guard holds it for its confirm: it hasn't run,
   *  and the confirm, not the draft, carries it on. */
  runShell: (
    workspaceId: string,
    workspacePath: string,
    command: string,
    allowFindings?: string,
  ) => Promise<ShellOutcome>;
  /** Answer the secret guard's confirm for a refused `$` command: leave it
   *  out (close), or run it regardless for exactly what was shown. */
  resolveShellSecret: (workspaceId: string, runRegardless: boolean) => Promise<void>;
  /** SIGINT (Ctrl-C) the active thread's live `$`-direct process. */
  stopShellProcess: (workspaceId: string) => void;
  /** Load the workspace's recent `$`-command history into the cache. */
  loadShellHistory: (workspaceId: string) => Promise<void>;
  /** Show the workspace's oldest waiting approval card: switch to its
   *  conversation when another one is shown (Mission Control's and the menu
   *  bar's way into a waiting card). No card, nothing to do. */
  showPendingApproval: (workspaceId: string) => void;
  /** Resolve a dangerous-command approval card (removes it + tells the backend). */
  respondApproval: (workspaceId: string, callId: string, decision: ApprovalAnswer) => void;
  /** The person's pick: Talk runs on it, and starts on it next time. */
  setModel: (model: string) => void;
  /** Talk's starting model, as `lib/talkStart.ts` settled it; null: nothing
   *  Talk can run on is connected (the model stays as it was). */
  startModel: (model: string | null) => void;
  setEffort: (effort: Effort) => void;
  setSkillNames: (workspaceId: string, names: string[]) => void;
  addAttachment: (workspaceId: string, attachment: Attachment) => void;
  removeAttachment: (workspaceId: string, index: number) => void;
  clearAttachments: (workspaceId: string) => void;
  /** Queue text for the workspace's Talk draft (several queue in order). */
  queueDraftInsert: (workspaceId: string, text: string) => void;
  /** Take (and clear) the text queued for the workspace's Talk draft. */
  takeDraftInsert: (workspaceId: string) => string | null;
  /** Stop the in-flight turn for this workspace: the backend halts before
   *  its next iteration/tool and emits the done event, or ends the turn
   *  from outside when it is blocked (#1681); with no done after
   *  `STOP_FALLBACK_MS`, the composer unlocks on its own. */
  stop: (workspaceId: string) => void;
  clear: (workspaceId: string) => void;
  clearError: (workspaceId: string) => void;
  /** Open (or close, with null) a sub-agent's journal in the Companion. */
  focusCrewAgent: (workspaceId: string, callId: string | null) => void;
  /** Answer a turn-limit card: `extraTurns` more turns, or null to accept
   *  the partial report. */
  respondSubagentCap: (workspaceId: string, callId: string, extraTurns: number | null) => void;
  /** Stop one running sub-agent from its crew row while the rest of the
   *  crew and the turn go on. Its row resolves as stopped by you. */
  stopSubagent: (workspaceId: string, callId: string) => void;
  /** Give a finished sub-agent `extraTurns` more tool turns, optionally
   *  with a message (an answer to the question it stopped on, a steer).
   *  Resolves when the continuation ends. */
  continueSubagent: (callId: string, instruction: string | null, extraTurns: number | null) => Promise<void>;
  /** Load a finished sub-agent's persisted journal when nothing streamed into
   *  memory (a reload, a thread switch). No-op when entries already exist. */
  ensureAgentLog: (callId: string) => Promise<void>;
  // Thread actions
  /** Return the workspace's active thread id, creating+loading a default one
   *  if none is active yet (so a send can never orphan a message). */
  ensureThread: (workspaceId: string) => Promise<string>;
  selectThread: (workspaceId: string, threadId: string) => Promise<void>;
  newThread: (workspaceId: string) => Promise<void>;
  renameThread: (workspaceId: string, threadId: string, title: string) => Promise<void>;
  /** After a thread's first turn: give it a generated title, once, when its
   *  title is still the derived one (#1137). Never over a title the user set. */
  autoTitleThread: (workspaceId: string, threadId: string) => Promise<void>;
  /** "Regenerate title": the same call, on request, over any title. Null
   *  once the new title landed, else why none came back (the current one
   *  stays). */
  regenerateTitle: (workspaceId: string, threadId: string) => Promise<TitleFailure | null>;
  /** Pin/unpin a conversation (pinned sort to the top). */
  pinThread: (workspaceId: string, threadId: string, pinned: boolean) => Promise<void>;
  deleteThread: (workspaceId: string, threadId: string) => Promise<void>;
  /** Re-read the shown thread's rows in place (after a rewind left its note). */
  refreshThread: (workspaceId: string) => Promise<void>;
  /** Fork from a user turn (#958): open a new thread holding the history
   *  before it, with the turn's text as the composer's draft. */
  forkThread: (workspaceId: string, threadId: string, messageId: number) => Promise<void>;
  /** Hand the composer its seeded draft once (null when there is none).
   *  Read `composerBriefByWs` first: taking the seed clears it. */
  takeComposerSeed: (workspaceId: string) => string | null;
  /** Give a workspace's composer a draft to take (after any seed it hasn't
   *  taken yet): a Talk message the secret guard held when its workspace
   *  was left. `brief` marks a brief to read before sending (Test this
   *  ticket, a hand-off): the composer opens it at its start (#1714). */
  seedComposer: (workspaceId: string, draft: string, opts?: { brief?: boolean }) => void;
}

const talkDeletedKey = (workspaceId: string) => `talkDeleted:${workspaceId}`;

/** Whether the person ever deleted a conversation of this workspace, so an
 *  empty Talk there is one they emptied (`lib/sketch.ts`, #1950). */
export function talkDeletedIn(workspaceId: string): boolean {
  try {
    return localStorage.getItem(talkDeletedKey(workspaceId)) !== null;
  } catch {
    return false;
  }
}

/** A turn parked on a turn-limit card outlives a webview reload; when a
 *  thread opens, ask the backend what still waits and show it again. */
async function rehydrateCaps(workspaceId: string, threadId: string): Promise<void> {
  if (typeof ipc.pendingSubagentCaps !== "function") return;
  try {
    const caps = await ipc.pendingSubagentCaps(threadId);
    if (!Array.isArray(caps)) return;
    useChatStore.setState((s) => {
      const others = (s.pendingCapsByWs[workspaceId] ?? EMPTY_CAPS).filter((c) => c.threadId !== threadId);
      const mine = caps.map((c) => ({
        callId: c.callId,
        threadId: c.threadId,
        description: c.description,
        subagentType: c.subagentType ?? null,
        turnsUsed: c.turnsUsed,
      }));
      if (others.length === 0 && mine.length === 0 && !s.pendingCapsByWs[workspaceId]) return {};
      return { pendingCapsByWs: { ...s.pendingCapsByWs, [workspaceId]: [...others, ...mine] } };
    });
  } catch {
    // The live event stream still delivers new cards; a missed rehydrate
    // only matters for a card raised before this reload.
  }
}

/** Cards answered this session, by call id: a rehydrate whose list was read
 *  before the answer landed must not bring one back (nor its flag). A live
 *  request for the id takes it off again. Bounded: the oldest ids go first. */
const answeredApprovals = new Set<string>();
const ANSWERED_CAP = 500;
function markAnswered(callId: string): void {
  answeredApprovals.add(callId);
  if (answeredApprovals.size > ANSWERED_CAP) {
    const oldest = answeredApprovals.values().next().value;
    if (oldest !== undefined) answeredApprovals.delete(oldest);
  }
}

/** An approval card outlives a webview reload the same way (a card no longer
 *  times out on its own): when a thread opens, show what still waits. */
async function rehydrateApprovals(workspaceId: string, threadId: string): Promise<void> {
  if (typeof ipc.pendingApprovals !== "function") return;
  try {
    const cards = await ipc.pendingApprovals(threadId);
    if (!Array.isArray(cards)) return;
    useChatStore.setState((s) => {
      const cur = s.pendingApprovalsByWs[workspaceId] ?? EMPTY_APPROVALS;
      const known = new Set(cur.map((a) => a.callId));
      const fresh = cards
        .filter((c) => !known.has(c.callId) && !answeredApprovals.has(c.callId))
        .map((c) => ({
          callId: c.callId,
          threadId: c.threadId,
          command: c.command,
          reason: c.reason,
          ...approvalMarks(c),
        }));
      if (fresh.length === 0) return {};
      return { pendingApprovalsByWs: { ...s.pendingApprovalsByWs, [workspaceId]: [...cur, ...fresh] } };
    });
  } catch {
    // The live event stream still delivers new cards.
  }
}

/** The workspaces whose Talk turn is working: streaming, and not parked on
 *  an approval card (that turn waits on you, so the rail shows the
 *  workspace's needs-you flag instead of the marching edge). Pure. */
export function workingTalkWorkspaces(
  streamingByWs: Record<string, boolean>,
  pendingApprovalsByWs: Record<string, PendingApproval[]>,
): string[] {
  return Object.keys(streamingByWs).filter((id) => streamingByWs[id] && !pendingApprovalsByWs[id]?.length);
}

/** A workspace's approval cards are its needs-you state: raised while one
 *  waits (rail, Mode switcher, Mission Control), settled when the last is
 *  answered, whichever way it went (a click, Stop, a deleted thread, the
 *  backend's resolve, a reload's rehydrate). */
function syncApprovalAttention(workspaceId: string, cards: PendingApproval[]): void {
  const attention = useAttentionStore.getState();
  if (cards.length === 0) attention.settleApproval(workspaceId);
  else attention.raiseApproval(workspaceId, cards[0].command, false);
}

export const useChatStore = create<ChatState>((set, get) => {
  // Guards loadHistory against concurrent double-creation of a default thread
  // (rapid workspace switches / mount races). Mirrors the terminal-init guard.
  const loadingHistory = new Map<string, Promise<void>>();

  // One load sequence per workspace, shared by loadHistory and selectThread:
  // only the newest load may fill the view, and only while its thread is
  // still shown. A slow earlier load can't put another thread's rows under
  // this one (whose Edit or Regenerate would then truncate by a foreign id).
  const loadSeq: Record<string, number> = {};
  const beginLoad = (workspaceId: string) => {
    const seq = (loadSeq[workspaceId] ?? 0) + 1;
    loadSeq[workspaceId] = seq;
    const before = new Set((get().messagesByWs[workspaceId] ?? EMPTY_MESSAGES).map((m) => m.id));
    return { seq, before };
  };
  const applyLoad = (
    workspaceId: string,
    threadId: string,
    load: { seq: number; before: Set<number> },
    rows: ChatMessage[],
  ) =>
    set((s) => {
      if (loadSeq[workspaceId] !== load.seq || s.activeThreadByWs[workspaceId] !== threadId) return {};
      // Rows that arrived by event while the read was in flight are kept.
      const loaded = new Set(rows.map((m) => m.id));
      const arrived = (s.messagesByWs[workspaceId] ?? EMPTY_MESSAGES).filter(
        (m) => !load.before.has(m.id) && !loaded.has(m.id),
      );
      const messages = arrived.length ? [...rows, ...arrived].sort((a, b) => a.id - b.id) : rows;
      return { messagesByWs: { ...s.messagesByWs, [workspaceId]: messages } };
    });

  // When each thread's turn last ended (`done`), on a counter, so a
  // running-threads answer read before that end can't mark it running again.
  let endEpoch = 0;
  const endedAt = new Map<string, number>();

  // Stop always ends the turn (#1681). Each turn the composer sends carries
  // an id its `done` sends back. A turn Stop unlocked on its own (no `done`
  // within STOP_FALLBACK_MS) is abandoned: its late `done` is ignored while
  // a newer turn runs in the thread, so it can't end that one, and ends the
  // thread as any `done` does otherwise (a view that re-read the running
  // threads since may show it running again).
  let turnSeq = 0;
  const turnOfThread = new Map<string, string>();
  const abandonedTurns = new Set<string>();
  const stopFallbacks = new Map<
    string,
    { timer: ReturnType<typeof setTimeout>; workspaceId: string; turnId: string | undefined; at: number }
  >();
  const clearStopFallback = (threadId: string) => {
    const pending = stopFallbacks.get(threadId);
    if (pending !== undefined) clearTimeout(pending.timer);
    stopFallbacks.delete(threadId);
  };
  // What a turn's end does to the view: the thread leaves the running list,
  // and for the thread on screen the stream buffer and the live cards clear
  // (but not the card of a `$`-direct process still running in the
  // workspace: the LLM turn finishing must not erase it).
  const endTurnView = (s: ChatState, wsId: string, threadId: string | undefined, active: boolean) => {
    const left = threadId == null ? EMPTY_THREAD_IDS : withoutThread(s.streamingThreadsByWs[wsId], threadId);
    const streaming = streamingPatch(s, wsId, left);
    if (!active) return streaming;
    const liveCallIds = new Set(
      Object.values(s.liveProcessByThread)
        .filter((p) => p.workspaceId === wsId)
        .map((p) => p.callId),
    );
    const kept = (s.liveToolsByWs[wsId] ?? EMPTY_LIVE_TOOLS).filter((t) => liveCallIds.has(t.callId));
    return {
      ...streaming,
      streamBufferByWs: { ...s.streamBufferByWs, [wsId]: "" },
      liveToolsByWs: {
        ...s.liveToolsByWs,
        [wsId]: kept.length ? kept : EMPTY_LIVE_TOOLS,
      },
    };
  };
  // After Stop: with no `done` in `ms`, the composer unlocks on its own, the
  // turn reads as stopped, and its late `done` is ignored while a newer
  // turn runs (see above).
  const armStopFallback = (workspaceId: string, threadId: string, turnId: string | undefined, ms: number) => {
    clearStopFallback(threadId);
    const timer = setTimeout(() => {
      stopFallbacks.delete(threadId);
      // A newer turn runs there, or this one ended.
      if (turnOfThread.get(threadId) !== turnId) return;
      if (!(get().streamingThreadsByWs[workspaceId] ?? EMPTY_THREAD_IDS).includes(threadId)) return;
      if (turnId) {
        abandonedTurns.add(turnId);
        turnOfThread.delete(threadId);
      }
      endedAt.set(threadId, ++endEpoch);
      // Once more, for a Stop that landed before the turn had begun.
      void ipc.cancelChat(threadId).catch(() => {});
      set((s) => ({
        ...endTurnView(s, workspaceId, threadId, isActiveThread(s.activeThreadByWs, workspaceId, threadId)),
        stopUnconfirmedByThread: { ...s.stopUnconfirmedByThread, [threadId]: true },
      }));
    }, ms);
    stopFallbacks.set(threadId, { timer, workspaceId, turnId, at: Date.now() + ms });
  };
  // A reloaded view learns which threads still run a turn from the backend.
  // Added to what this view already knows: every turn ends with a `done`.
  const rehydrateRunning = async (workspaceId: string) => {
    if (typeof ipc.listRunningThreads !== "function") return;
    const asked = endEpoch;
    let running: string[];
    try {
      running = await ipc.listRunningThreads(workspaceId);
    } catch {
      return;
    }
    const live = running.filter((t) => (endedAt.get(t) ?? 0) <= asked);
    set((s) => {
      const known = s.streamingThreadsByWs[workspaceId] ?? EMPTY_THREAD_IDS;
      const added = live.filter((t) => !known.includes(t));
      return added.length ? streamingPatch(s, workspaceId, [...known, ...added]) : {};
    });
  };

  // The turn moved on (a row, a delta, a tool start, the end): a retry or
  // pause notice for that thread is over. `seq` limits it to one notice.
  const dropNotice = (threadId: string | undefined, seq?: number) => {
    const current = get().turnNoticeByThread;
    const next = clearTurnNotice(current, threadId, seq);
    if (next !== current) set({ turnNoticeByThread: next });
  };
  // The same moves end a call still being written: it is complete by then.
  const dropDraft = (threadId: string | undefined) => {
    if (!threadId || !get().toolDraftByThread[threadId]) return;
    set((s) => {
      const { [threadId]: _gone, ...rest } = s.toolDraftByThread;
      return { toolDraftByThread: rest };
    });
  };

  // ── chat://message-added ──────────────────────────────────────
  // Append a message to ITS workspace's bucket, with idempotency on id.
  listen<MessageAddedEvent>("chat://message-added", (ev) => {
    const payload = ev.payload;
    const wsId = payload.workspaceId;
    dropNotice(payload.threadId);
    dropDraft(payload.threadId);
    // The turn's own stopped note replaces the one Stop showed on its own.
    if (payload.role === "stopped" && payload.threadId && get().stopUnconfirmedByThread[payload.threadId]) {
      const { [payload.threadId]: _replaced, ...rest } = get().stopUnconfirmedByThread;
      set({ stopUnconfirmedByThread: rest });
    }

    set((s) => {
      // Only reflect events for the thread currently shown in this workspace;
      // background-thread messages are persisted server-side and load on switch.
      if (!isActiveThread(s.activeThreadByWs, wsId, payload.threadId)) {
        return {};
      }
      const existing = s.messagesByWs[wsId] ?? EMPTY_MESSAGES;
      if (existing.some((m) => m.id === payload.id)) {
        return {};
      }
      const newMessage: ChatMessage = {
        id: payload.id,
        workspaceId: payload.workspaceId,
        role: payload.role as "user" | "assistant" | "tool" | "error" | "stopped",
        content: payload.content,
        model: payload.model,
        inputTokens: payload.inputTokens,
        outputTokens: payload.outputTokens,
        costUsd: payload.costUsd,
        createdAt: payload.createdAt,
        cacheReadTokens: payload.cacheReadTokens ?? null,
        cacheCreationTokens: payload.cacheCreationTokens ?? null,
        contextTokens: payload.contextTokens ?? null,
      };
      if (payload.errorKind) newMessage.errorKind = payload.errorKind;
      const sent = payload.threadId ? pendingContext.get(payload.threadId) : undefined;
      if (payload.role === "user" && sent && sent.content === payload.content) {
        newMessage.contextBlocks = sent.contextBlocks;
        pendingContext.delete(payload.threadId!);
      }

      // When a resolved tool row arrives, retire its live "running" card so the
      // ToolCallCard from the timeline takes over with no flash. Correlate by
      // the callId embedded in the persisted record.
      let liveToolsByWs = s.liveToolsByWs;
      if (payload.role === "tool") {
        const live = s.liveToolsByWs[wsId];
        if (live && live.length > 0) {
          let callId: string | undefined;
          try {
            callId = (JSON.parse(payload.content) as ToolExecution).callId;
          } catch {
            callId = undefined;
          }
          // Retire strictly by callId — the producer (tool-start) always tags
          // it, so there's no positional guessing. An untagged row (legacy/
          // replayed) simply leaves the live list untouched; the stream `done`
          // sweep is the backstop.
          if (callId) {
            liveToolsByWs = {
              ...s.liveToolsByWs,
              [wsId]: live.filter((t) => t.callId !== callId),
            };
          }
        }
      }

      return {
        messagesByWs: {
          ...s.messagesByWs,
          [wsId]: [...existing, newMessage],
        },
        liveToolsByWs,
      };
    });

    // Cross-workspace notification (unchanged behavior).
    const wsStore = useWorkspaceStore.getState();
    if (wsId && wsId !== wsStore.activeId) {
      wsStore.notify(wsId);
    }
  });

  // ── chat://message-updated ────────────────────────────────────
  // A row rewritten in place (a sub-agent's report after a continuation):
  // replace by id in whichever thread bucket holds it; the continuing mark
  // on that call comes off with it.
  listen<MessageUpdatedEvent>("chat://message-updated", (ev) => {
    const p = ev.payload;
    if (!p.workspaceId) return;
    set((s) => {
      const existing = s.messagesByWs[p.workspaceId];
      let callId: string | undefined;
      try {
        callId = (JSON.parse(p.content) as ToolExecution).callId;
      } catch {
        callId = undefined;
      }
      const { [callId ?? ""]: _done, ...continuing } = s.continuingCalls;
      const continuingCalls = callId ? continuing : s.continuingCalls;
      if (!existing || !existing.some((m) => m.id === p.id)) return { continuingCalls };
      return {
        continuingCalls,
        messagesByWs: {
          ...s.messagesByWs,
          [p.workspaceId]: existing.map((m) => (m.id === p.id ? { ...m, content: p.content } : m)),
        },
      };
    });
  });

  // ── chat://stream ─────────────────────────────────────────────
  // Stream deltas or done signal — routed to the originating workspace.
  listen<ChatStreamEvent>("chat://stream", (ev) => {
    const payload = ev.payload;
    const wsId = payload.workspaceId;
    if (!wsId) return;
    dropNotice(payload.threadId);
    dropDraft(payload.threadId);
    const active = isActiveThread(get().activeThreadByWs, wsId, payload.threadId);

    if (payload.done) {
      // Another turn's `done` while a newer composer turn runs in the
      // thread: a turn Stop already unlocked on its own (#1681). It mustn't
      // end the newer one. With no newer turn it ends the thread as usual.
      if (payload.turnId) {
        abandonedTurns.delete(payload.turnId);
        const current = payload.threadId ? turnOfThread.get(payload.threadId) : undefined;
        if (current !== undefined && current !== payload.turnId) return;
      }
      // The done event takes its thread off the workspace's running list and
      // fires the attention ping even for a BACKGROUND thread (so its flag
      // never sticks and its completion is still announced); the workspace's
      // other running threads stay running. View state only clears for the
      // thread currently on screen.
      if (payload.threadId) {
        endedAt.set(payload.threadId, ++endEpoch);
        clearStopFallback(payload.threadId);
        if (!payload.turnId || turnOfThread.get(payload.threadId) === payload.turnId) turnOfThread.delete(payload.threadId);
      }
      // Clear any stragglers (e.g. a tool whose result errored before its
      // resolved row landed) so no spinner outlives the turn.
      set((s) => endTurnView(s, wsId, payload.threadId, active));
      // Only ring the chime / pulse the rail if the user isn't already
      // looking at this chat — otherwise they'll just be told what
      // they're already seeing.
      if (focus.workspaceId !== wsId || focus.mode !== "talk") {
        useAttentionStore.getState().ping(wsId, "chat");
      }
      if (payload.threadId) void get().autoTitleThread(wsId, payload.threadId);
    } else if (active) {
      set((s) => ({
        streamBufferByWs: {
          ...s.streamBufferByWs,
          [wsId]: (s.streamBufferByWs[wsId] ?? "") + payload.delta,
        },
      }));
    }
  });

  // ── chat://notice ─────────────────────────────────────────────
  // The director waits on the provider (a retry after a 429/529/5xx or a
  // dropped connection, or a rate-limit pause): the Player says so for the
  // length of the wait. Kept per thread, whichever one is on screen.
  let noticeSeq = 0;
  listen<{ workspaceId: string; threadId: string; text: string; delaySecs: number; stopping?: boolean }>(CHAT_NOTICE_EVENT, (ev) => {
    const p = ev.payload;
    if (!p.threadId || !p.text) return;
    const seq = ++noticeSeq;
    set((s) => ({ turnNoticeByThread: { ...s.turnNoticeByThread, [p.threadId]: { text: p.text, seq } } }));
    // After Stop, the backend says how long it waits for the turn to wind
    // down on its own (a command exiting, sub-agents stopping, #1681): the
    // composer waits that long too before it unlocks on its own. Only that
    // notice moves the unlock, and never earlier than it was (#1685): a
    // retry or a pause notice says nothing about Stop's wait.
    const fallback = stopFallbacks.get(p.threadId);
    if (fallback && p.stopping) {
      const ms = Math.max(Math.max(0, p.delaySecs) * 1000 + STOP_FALLBACK_MS, fallback.at - Date.now());
      armStopFallback(fallback.workspaceId, p.threadId, fallback.turnId, ms);
    }
    // The wait is over and the request goes out again: back to the turn's
    // own role ("Thinking…") unless a newer notice replaced this one.
    setTimeout(() => dropNotice(p.threadId, seq), Math.max(0, p.delaySecs) * 1000);
  });

  // ── chat://tool-draft ─────────────────────────────────────────
  // The director is still writing a tool call: the Player names it and its
  // size instead of "Thinking…". Kept per thread, like the notice.
  listen<ToolDraftEvent>(CHAT_TOOL_DRAFT_EVENT, (ev) => {
    const current = get().toolDraftByThread;
    const next = applyToolDraft(current, ev.payload, Date.now());
    if (next !== current) set({ toolDraftByThread: next });
  });

  // ── chat://tool-start ─────────────────────────────────────────
  // A tool began executing — show a live "running" card immediately.
  listen<ToolStartEvent>("chat://tool-start", (ev) => {
    const p = ev.payload;
    if (!p.workspaceId) return;
    dropNotice(p.threadId);
    dropDraft(p.threadId);
    if (!isActiveThread(get().activeThreadByWs, p.workspaceId, p.threadId)) return;
    set((s) => {
      const live = s.liveToolsByWs[p.workspaceId] ?? EMPTY_LIVE_TOOLS;
      if (live.some((t) => t.callId === p.callId)) return {};
      // A continuation re-starts a sub-agent whose resolved row is already
      // in the thread: mark it continuing instead of opening a second card.
      if (hasResolvedTool(s.messagesByWs[p.workspaceId] ?? EMPTY_MESSAGES, p.callId)) {
        return { continuingCalls: { ...s.continuingCalls, [p.callId]: true } };
      }
      const entry: LiveTool = {
        callId: p.callId,
        toolName: p.toolName,
        toolInput: p.toolInput ?? {},
        startedAt: p.startedAt,
        done: false,
        ok: true,
        durationMs: null,
      };
      return {
        liveToolsByWs: { ...s.liveToolsByWs, [p.workspaceId]: [...live, entry] },
      };
    });
  });

  // ── chat://tool-end ───────────────────────────────────────────
  // The tool finished — mark the live card done (timing + verdict). The
  // resolved row (message-added) removes it moments later.
  listen<ToolEndEvent>("chat://tool-end", (ev) => {
    const p = ev.payload;
    if (!p.workspaceId) return;
    if (!isActiveThread(get().activeThreadByWs, p.workspaceId, p.threadId)) return;
    set((s) => {
      const live = s.liveToolsByWs[p.workspaceId];
      if (!live || !live.some((t) => t.callId === p.callId)) return {};
      const next = live.map((t) =>
        t.callId === p.callId
          ? { ...t, done: true, ok: p.ok, durationMs: p.durationMs }
          : t,
      );
      return { liveToolsByWs: { ...s.liveToolsByWs, [p.workspaceId]: next } };
    });
  });

  // ── chat://agent-log ──────────────────────────────────────────
  // A sub-agent's journal entry — appended under its call id regardless of
  // which thread is shown (the crew card of a background thread rehydrates
  // from memory when the user switches back; the persisted log is the
  // backstop after a reload).
  listen<{ workspaceId: string; threadId: string; callId: string; entry: LiveEntry }>(
    CHAT_AGENT_LOG_EVENT,
    (ev) => {
      const p = ev.payload;
      if (!p.callId || !p.entry || typeof p.entry.kind !== "string") return;
      set((s) => ({ agentLogByCall: appendAgentLog(s.agentLogByCall, p.callId, p.entry) }));
    },
  );

  // ── chat://shell-live-start ───────────────────────────────────
  // A `$`-direct command was promoted to a live process — open a pinned
  // mini-terminal for the thread. The `initial` output is painted on mount;
  // subsequent chunks arrive as chat://shell-output (consumed by TerminalView).
  listen<{
    workspaceId: string;
    threadId: string;
    callId: string;
    command: string;
    origin?: "you" | "agent";
    procId?: string | null;
  }>("chat://shell-live-start", (ev) => {
    const p = ev.payload;
    if (!p.threadId) return;
    set((s) => ({
      liveProcessByThread: {
        ...s.liveProcessByThread,
        [p.threadId]: {
          callId: p.callId,
          command: p.command,
          workspaceId: p.workspaceId,
          threadId: p.threadId,
          origin: p.origin === "agent" ? "agent" : "you",
          ...(p.procId ? { procId: p.procId } : {}),
        },
      },
    }));
  });

  // ── chat://shell-output ───────────────────────────────────────
  // Live-process output chunks. Buffered here (listener always active) so the
  // pinned terminal never loses output to a mount race; capped, with a monotonic
  // `total` so the panel can write only the tail it hasn't shown yet.
  listen<{ threadId: string; callId: string; chunk: string }>(
    "chat://shell-output",
    (ev) => {
      const { callId, chunk } = ev.payload;
      if (!chunk) return;
      set((s) => {
        const prev = s.liveOutputByCallId[callId] ?? { text: "", total: 0 };
        let text = prev.text + chunk;
        if (text.length > LIVE_OUTPUT_CAP) text = text.slice(text.length - LIVE_OUTPUT_CAP);
        return {
          liveOutputByCallId: {
            ...s.liveOutputByCallId,
            [callId]: { text, total: prev.total + chunk.length },
          },
        };
      });
    },
  );

  // ── chat://approval-request ───────────────────────────────────
  // The agent wants to run a destructive command — show an inline Approve/Deny
  // card; the backend turn is paused until respondApproval resolves it.
  listen<{
    workspaceId: string;
    threadId: string;
    callId: string;
    command: string;
    reason: string;
    secret?: boolean;
    coversUncommitted?: boolean;
    nothingFound?: boolean;
    kind?: ApprovalKind;
    sensitive?: boolean;
    rememberDir?: string;
    rememberCommand?: boolean;
    planOnly?: boolean;
    diff?: string;
    askFirst?: boolean;
    trustServer?: string;
    trustTool?: string;
  }>("chat://approval-request", (ev) => {
    const p = ev.payload;
    if (!p.workspaceId) return;
    const waiting = get().pendingApprovalsByWs[p.workspaceId] ?? EMPTY_APPROVALS;
    if (waiting.some((a) => a.callId === p.callId)) return;
    // A live request is always shown, even for a call id answered before: the
    // secret guard asks again under the same id when its rescan changed.
    answeredApprovals.delete(p.callId);
    // The card reaches the user: the workspace's needs-you flag (chiming
    // unless they are looking at this conversation), and a native
    // notification, which always fires (a locked screen looks focused; see
    // `approvalNotifications.ts`). Raised before the card lands, so the
    // store sync below finds it raised and stays quiet.
    const looking =
      focus.workspaceId === p.workspaceId &&
      focus.mode === "talk" &&
      get().activeThreadByWs[p.workspaceId] === p.threadId &&
      typeof document !== "undefined" &&
      document.hasFocus();
    useAttentionStore.getState().raiseApproval(p.workspaceId, (waiting[0] ?? p).command, !looking);
    notifyApprovalWaiting(p.workspaceId, { secret: p.secret === true, nothingFound: p.nothingFound === true, kind: p.kind });
    set((s) => {
      const cur = s.pendingApprovalsByWs[p.workspaceId] ?? EMPTY_APPROVALS;
      if (cur.some((a) => a.callId === p.callId)) return {};
      return {
        pendingApprovalsByWs: {
          ...s.pendingApprovalsByWs,
          [p.workspaceId]: [
            ...cur,
            {
              callId: p.callId,
              threadId: p.threadId,
              command: p.command,
              reason: p.reason,
              ...approvalMarks(p),
            },
          ],
        },
      };
    });
  });

  // ── chat://subagent-cap ───────────────────────────────────────
  // A writing sub-agent ran out of turns mid-work — the director's turn is
  // paused until respondSubagentCap answers.
  listen<{
    workspaceId: string;
    threadId: string;
    callId: string;
    description: string;
    subagentType: string | null;
    turnsUsed: number;
  }>("chat://subagent-cap", (ev) => {
    const p = ev.payload;
    if (!p.workspaceId) return;
    set((s) => {
      const cur = s.pendingCapsByWs[p.workspaceId] ?? EMPTY_CAPS;
      if (cur.some((c) => c.callId === p.callId)) return {};
      return {
        pendingCapsByWs: {
          ...s.pendingCapsByWs,
          [p.workspaceId]: [
            ...cur,
            { callId: p.callId, threadId: p.threadId, description: p.description, subagentType: p.subagentType ?? null, turnsUsed: p.turnsUsed },
          ],
        },
      };
    });
    const wsStore = useWorkspaceStore.getState();
    if (p.workspaceId !== wsStore.activeId) wsStore.notify(p.workspaceId);
  });

  // ── chat://subagent-cap-resolved ──────────────────────────────
  listen<{ workspaceId: string; callId: string }>("chat://subagent-cap-resolved", (ev) => {
    const p = ev.payload;
    if (!p.workspaceId) return;
    set((s) => {
      const cur = s.pendingCapsByWs[p.workspaceId];
      if (!cur) return {};
      return { pendingCapsByWs: { ...s.pendingCapsByWs, [p.workspaceId]: cur.filter((c) => c.callId !== p.callId) } };
    });
  });

  // ── chat://approval-resolved ──────────────────────────────────
  // The request was answered (a click, Stop, a deleted conversation or
  // workspace) — retire the card.
  listen<{ workspaceId: string; callId: string }>("chat://approval-resolved", (ev) => {
    const p = ev.payload;
    if (!p.workspaceId) return;
    markAnswered(p.callId);
    set((s) => {
      const cur = s.pendingApprovalsByWs[p.workspaceId];
      if (!cur) return {};
      return {
        pendingApprovalsByWs: {
          ...s.pendingApprovalsByWs,
          [p.workspaceId]: cur.filter((a) => a.callId !== p.callId),
        },
      };
    });
  });

  // ── chat://shell-cwd ──────────────────────────────────────────
  // The agent's run_command moved the shared shell's cwd — update the badge so
  // it stays accurate (the `$`-direct path updates from its result instead).
  listen<{ threadId: string; cwd: string; cwdLabel: string }>(
    "chat://shell-cwd",
    (ev) => {
      const p = ev.payload;
      if (!p.threadId) return;
      set((s) => ({
        shellCwdByThread: { ...s.shellCwdByThread, [p.threadId]: p.cwdLabel ?? "" },
        shellCwdAbsByThread: { ...s.shellCwdAbsByThread, [p.threadId]: p.cwd ?? "" },
      }));
    },
  );

  // ── chat://shell-exit ─────────────────────────────────────────
  // The live process exited — close the pinned terminal and update the cwd.
  listen<{
    threadId: string;
    callId: string;
    exitCode: number;
    cwd: string;
    cwdLabel: string;
  }>("chat://shell-exit", (ev) => {
    const p = ev.payload;
    if (!p.threadId) return;
    set((s) => {
      const next = { ...s.liveProcessByThread };
      delete next[p.threadId];
      const nextOut = { ...s.liveOutputByCallId };
      delete nextOut[p.callId];
      return {
        liveProcessByThread: next,
        liveOutputByCallId: nextOut,
        // Backend-computed label is the badge's single source (empty = root).
        shellCwdByThread: { ...s.shellCwdByThread, [p.threadId]: p.cwdLabel ?? "" },
        shellCwdAbsByThread: { ...s.shellCwdAbsByThread, [p.threadId]: p.cwd ?? "" },
      };
    });
  });

  return {
    messagesByWs: {},
    streamingByWs: {},
    streamSinceByWs: {},
    streamBufferByWs: {},
    stopRequestedByThread: {},
    stopUnconfirmedByThread: {},
    errorByWs: {},
    budgetCapByWs: {},
    liveToolsByWs: {},
    threadsByWs: {},
    activeThreadByWs: {},
    streamingThreadsByWs: {},
    skillNamesByWs: {},
    attachmentsByWs: {},
    draftInsertByWs: {},
    shellCwdByThread: {},
    shellCwdAbsByThread: {},
    liveProcessByThread: {},
    liveOutputByCallId: {},
    shellHistoryByWs: {},
    pendingApprovalsByWs: {},
    shellSecretByWs: {},
    agentLogByCall: {},
    crewFocusByWs: {},
    pendingCapsByWs: {},
    continuingCalls: {},
    continueErrorByCall: {},
    composerSeedByWs: {},
    composerBriefByWs: {},
    turnNoticeByThread: {},
    toolDraftByThread: {},
    model: loadTalkPick() ?? helperModelNow("review"),
    noTalkModel: false,
    effort: "standard",

    getMessages: (workspaceId) => get().messagesByWs[workspaceId] ?? EMPTY_MESSAGES,
    getStreaming: (workspaceId) => get().streamingByWs[workspaceId] ?? false,
    getStreamBuffer: (workspaceId) => get().streamBufferByWs[workspaceId] ?? "",
    getError: (workspaceId) => get().errorByWs[workspaceId] ?? null,
    getLiveTools: (workspaceId) => get().liveToolsByWs[workspaceId] ?? EMPTY_LIVE_TOOLS,
    getAgentLog: (callId) => get().agentLogByCall[callId] ?? EMPTY_AGENT_LOG,
    getPendingCaps: (workspaceId) => get().pendingCapsByWs[workspaceId] ?? EMPTY_CAPS,
    getCrewFocus: (workspaceId) => get().crewFocusByWs[workspaceId] ?? null,
    getThreads: (workspaceId) => get().threadsByWs[workspaceId] ?? EMPTY_THREADS,
    getActiveThread: (workspaceId) => get().activeThreadByWs[workspaceId] ?? null,
    getSkillNames: (workspaceId) => get().skillNamesByWs[workspaceId] ?? EMPTY_SKILL_NAMES,
    getAttachments: (workspaceId) => get().attachmentsByWs[workspaceId] ?? EMPTY_ATTACHMENTS,
    getShellCwd: (workspaceId) => {
      const threadId = get().activeThreadByWs[workspaceId];
      return threadId ? get().shellCwdByThread[threadId] ?? null : null;
    },
    getShellCwdAbs: (workspaceId) => {
      const threadId = get().activeThreadByWs[workspaceId];
      return threadId ? get().shellCwdAbsByThread[threadId] ?? null : null;
    },
    getLiveProcess: (workspaceId) => {
      const threadId = get().activeThreadByWs[workspaceId];
      return threadId ? get().liveProcessByThread[threadId] ?? null : null;
    },
    getLiveOutput: (callId) => get().liveOutputByCallId[callId] ?? null,
    getShellHistory: (workspaceId) => get().shellHistoryByWs[workspaceId] ?? EMPTY_HISTORY,
    // Returns the workspace's pending approvals as a STABLE slice ref (no new
    // array per call → no spurious re-renders). The consumer (ChatCanvas) scopes
    // these to the on-screen thread at render time — approving a command you
    // can't see would be unsafe. (Surfacing a "thread N needs approval" signal in
    // the chat list for a backgrounded thread is a separate, future affordance.)
    getPendingApprovals: (workspaceId) =>
      get().pendingApprovalsByWs[workspaceId] ?? EMPTY_APPROVALS,

    getTimeline: (workspaceId) => {
      const msgs = get().messagesByWs[workspaceId];
      if (!msgs || msgs.length === 0) return EMPTY_TIMELINE;
      return buildTimeline(msgs);
    },

    loadHistory: (workspaceId) => {
      // In-flight guard: two concurrent calls would each see zero threads and
      // both create a default. The second waits for the first, so a send that
      // lands while the canvas loads finds the thread it made (#1950).
      const running = loadingHistory.get(workspaceId);
      if (running) return running;
      const load = (async () => {
        // Ensure the workspace has at least one thread, pick the active one
        // (keeping a valid prior selection), then load that thread's messages.
        let threads = await ipc.listChatThreads(workspaceId);
        if (threads.length === 0) {
          const created = await ipc.createChatThread(workspaceId, "New conversation");
          threads = [created];
        }
        const prior = get().activeThreadByWs[workspaceId];
        const activeId =
          prior && threads.some((t) => t.id === prior) ? prior : threads[0].id;
        set((s) => ({
          threadsByWs: { ...s.threadsByWs, [workspaceId]: threads },
          activeThreadByWs: { ...s.activeThreadByWs, [workspaceId]: activeId },
          ...streamingPatch(s, workspaceId, undefined, activeId),
        }));
        void rehydrateRunning(workspaceId);
        const load = beginLoad(workspaceId);
        const messages = await ipc.listChatMessages(activeId);
        applyLoad(workspaceId, activeId, load, messages as ChatMessage[]);
        void rehydrateCaps(workspaceId, activeId);
        void rehydrateApprovals(workspaceId, activeId);
      })().finally(() => loadingHistory.delete(workspaceId));
      loadingHistory.set(workspaceId, load);
      return load;
    },

    send: async (workspaceId, workspacePath, content, systemPrompt, sendOpts) => {
      // Nothing to run on (#2042): the composer says what to connect; the
      // words stay with the caller instead of failing on a missing key.
      if (get().noTalkModel) {
        sendOpts?.onRefused?.();
        return false;
      }
      // ── Budget hard-stop (client fast-path; the backend gate is authoritative) ──
      const gate = budgetGate(workspaceId);
      if (gate.cap) {
        const cap = gate.cap;
        set((s) => budgetRefusal(s, workspaceId, cap));
        sendOpts?.onRefused?.();
        return false;
      }

      // Guarantee a real thread BEFORE persisting, so a fast first-send during
      // the loadHistory race can never orphan the turn under thread_id="".
      // A load that fails, this one's or the canvas's it waited for, leaves
      // none: the caller gets its draft back rather than an error.
      const threadId = await get().ensureThread(workspaceId).catch(() => "");
      if (!threadId) {
        set((s) => ({
          errorByWs: { ...s.errorByWs, [workspaceId]: "Could not start a conversation." },
        }));
        sendOpts?.onRefused?.();
        return false;
      }

      // The first message names the thread: persist a derived title if it's
      // still the untouched default, so the History list stays meaningful even
      // for threads that aren't the active one.
      const existingMsgs = get().messagesByWs[workspaceId] ?? EMPTY_MESSAGES;
      const thread = (get().threadsByWs[workspaceId] ?? EMPTY_THREADS).find((t) => t.id === threadId);
      if (
        existingMsgs.length === 0 &&
        thread &&
        (thread.title === "New conversation" || thread.title === "Conversation")
      ) {
        // Read the way the persisted row will be, `@` blocks and all, so the
        // first turn's end still knows this title as the derived one.
        const contextBlocks = sendOpts?.context?.length ? JSON.stringify(sendOpts.context) : null;
        const title = deriveChatTitle([{ role: "user", content, contextBlocks } as ChatMessage]);
        void get().renameThread(workspaceId, threadId, title).catch(() => {});
      }

      // Snapshot + clear pending attachments — they ride along on this turn only.
      const attachments =
        sendOpts?.attachments === false
          ? EMPTY_ATTACHMENTS
          : get().attachmentsByWs[workspaceId] ?? EMPTY_ATTACHMENTS;
      if (attachments.length > 0) {
        set((s) => ({ attachmentsByWs: { ...s.attachmentsByWs, [workspaceId]: EMPTY_ATTACHMENTS } }));
      }

      // `runTurn` runs up to its IPC call before it yields: by the time it
      // hands back its promise the turn is marked as streaming and on its way.
      const turn = get().runTurn(workspaceId, workspacePath, threadId, {
        userMessage: content,
        systemPrompt,
        attachments,
        overrideBudget: gate.overrode,
        context: sendOpts?.context,
        onRefused: sendOpts?.onRefused,
      });
      sendOpts?.onDispatched?.();
      return turn;
    },

    // Core turn dispatch shared by send / regenerate. Sets the streaming flags,
    // fires the IPC, and on failure restores the flags + any staged attachments.
    runTurn: async (workspaceId, workspacePath, threadId, opts) => {
      // A thread already running (the backend refuses the send) keeps its
      // place when this dispatch fails.
      const wasRunning = (get().streamingThreadsByWs[workspaceId] ?? EMPTY_THREAD_IDS).includes(threadId);
      // Its `done` carries this id back (#1681). A refused send keeps the
      // running turn's.
      const turnId = `turn-${Date.now().toString(36)}-${++turnSeq}`;
      const earlierTurn = turnOfThread.get(threadId);
      if (!wasRunning) {
        turnOfThread.set(threadId, turnId);
        clearStopFallback(threadId);
      }
      set((s) => ({
        ...streamingPatch(s, workspaceId, withThread(s.streamingThreadsByWs[workspaceId], threadId)),
        // Read after regenerate/editAndResend truncated the view, so the rows
        // they cut can't count as the previous turn's.
        streamSinceByWs: {
          ...s.streamSinceByWs,
          [workspaceId]: maxMessageId(s.messagesByWs[workspaceId] ?? EMPTY_MESSAGES),
        },
        streamBufferByWs: { ...s.streamBufferByWs, [workspaceId]: "" },
        stopRequestedByThread: { ...s.stopRequestedByThread, [threadId]: false },
        stopUnconfirmedByThread: { ...s.stopUnconfirmedByThread, [threadId]: false },
        errorByWs: { ...s.errorByWs, [workspaceId]: null },
        budgetCapByWs: { ...s.budgetCapByWs, [workspaceId]: null },
        liveToolsByWs: { ...s.liveToolsByWs, [workspaceId]: EMPTY_LIVE_TOOLS },
      }));
      const attachments = opts.attachments ?? EMPTY_ATTACHMENTS;
      const contextBlocks = opts.context?.length ? JSON.stringify(opts.context) : undefined;
      const pending = contextBlocks ? { content: opts.userMessage, contextBlocks } : null;
      if (pending) pendingContext.set(threadId, pending);
      try {
        await ipc.sendChatMessage({
          workspaceId,
          threadId,
          workspacePath,
          model: get().model,
          userMessage: opts.userMessage,
          system: opts.systemPrompt,
          maxTokens: EFFORT_MAX_TOKENS[get().effort],
          effort: EFFORT_REASONING[get().effort] ?? undefined,
          attachments: attachments.length
            ? attachments.map((a) => ({ mediaType: a.mediaType, data: a.data }))
            : undefined,
          regenerate: opts.regenerate || undefined,
          overrideBudget: opts.overrideBudget || undefined,
          contextBlocks,
          turnId,
        });
      } catch (e) {
        // Refused or failed: no turn of this id runs.
        if (turnOfThread.get(threadId) === turnId) {
          if (earlierTurn === undefined) turnOfThread.delete(threadId);
          else turnOfThread.set(threadId, earlierTurn);
        }
        // A backend budget block (spend the client's cached figures hadn't
        // caught up with, or a direct-IPC bypass) surfaces like the client
        // gate's: the cap it names, beside the Composer. The figures are
        // re-read so the Companion's meter shows the same cap.
        const exceeded = isBudgetExceeded(e);
        const errText = exceeded ? BUDGET_CAP_MSG : String(e);
        if (exceeded) {
          const cap = capFromBackend(exceeded, capTarget(workspaceId));
          set((s) => ({ budgetCapByWs: { ...s.budgetCapByWs, [workspaceId]: cap } }));
          void useBudgetsStore.getState().refreshAllSpend();
        }
        if (isRefusal(e)) opts.onRefused?.();
        set((s) => ({
          ...(wasRunning ? {} : streamingPatch(s, workspaceId, withoutThread(s.streamingThreadsByWs[workspaceId], threadId))),
          streamBufferByWs: { ...s.streamBufferByWs, [workspaceId]: "" },
          // Restore the staged attachments so a failed turn doesn't lose them.
          attachmentsByWs: attachments.length
            ? { ...s.attachmentsByWs, [workspaceId]: attachments }
            : s.attachmentsByWs,
        }));
        // Resync the visible conversation with the DB. Critical after a
        // regenerate/editAndResend whose truncate committed but whose dispatch
        // then failed — without this the UI keeps the optimistically-removed rows
        // out of view while diverging from what's persisted. (For a plain send
        // failure this is a harmless reload of the same rows.)
        try {
          await get().loadHistory(workspaceId);
        } catch {
          // Resync failed — fall through and show the banner.
        }
        // Provider failures are persisted as an "error" row by the backend
        // before the command rejects; showing the transient banner too would
        // render the same card twice. Only banner errors the resync didn't
        // already bring into the conversation.
        const msgs = get().messagesByWs[workspaceId] ?? EMPTY_MESSAGES;
        const last = msgs[msgs.length - 1];
        if (!(last && last.role === "error" && last.content === errText)) {
          set((s) => ({ errorByWs: { ...s.errorByWs, [workspaceId]: errText } }));
        }
        return false;
      } finally {
        // Only this turn's own entry: a later turn in the thread may have set its own.
        if (pending && pendingContext.get(threadId) === pending) pendingContext.delete(threadId);
      }
      return true;
    },

    // Shared core for regenerate / editAndResend: budget-gate, truncate from the
    // cutoff (DB first, then local — no drift on failure), then dispatch. Both
    // entry points must stay in sync, so the order lives in one place.
    truncateAndRun: async (workspaceId, workspacePath, threadId, cutoffId, opts) => {
      // Budget gate BEFORE truncating — a blocked action must never delete the
      // rows it can't re-run.
      const gate = budgetGate(workspaceId);
      if (gate.cap) {
        const cap = gate.cap;
        set((s) => budgetRefusal(s, workspaceId, cap));
        return;
      }
      try {
        await ipc.truncateChatAfter(threadId, cutoffId);
      } catch (e) {
        set((s) => ({ errorByWs: { ...s.errorByWs, [workspaceId]: String(e) } }));
        return;
      }
      set((s) => ({
        messagesByWs: {
          ...s.messagesByWs,
          [workspaceId]: (s.messagesByWs[workspaceId] ?? EMPTY_MESSAGES).filter(
            (m) => m.id < cutoffId,
          ),
        },
      }));
      // Clear staged attachments only now that we're committed to dispatching —
      // if the budget gate above bailed, they stay staged for the next turn.
      if (opts.attachments?.length) {
        set((s) => ({ attachmentsByWs: { ...s.attachmentsByWs, [workspaceId]: EMPTY_ATTACHMENTS } }));
      }
      await get().runTurn(workspaceId, workspacePath, threadId, {
        ...opts,
        overrideBudget: gate.overrode,
      });
    },

    regenerate: async (workspaceId, workspacePath, assistantMessageId, systemPrompt) => {
      const threadId = get().activeThreadByWs[workspaceId];
      if (!threadId) return;
      const msgs = get().messagesByWs[workspaceId] ?? EMPTY_MESSAGES;
      const aIdx = msgs.findIndex((m) => m.id === assistantMessageId);
      if (aIdx < 0) return;
      // Find the user message that prompted this assistant turn. Without one we
      // can't regenerate (re-running with empty history 400s) and truncating would
      // wipe the whole thread — so bail. Otherwise truncate from the START of the
      // turn (the row after that user message) so its TOOL rows go too; cutting at
      // the assistant text id alone would leave orphaned tool rows.
      let pu = aIdx - 1;
      while (pu >= 0 && msgs[pu].role !== "user") pu--;
      if (pu < 0) return;
      const truncateFromId = msgs[pu + 1]?.id ?? assistantMessageId;
      await get().truncateAndRun(workspaceId, workspacePath, threadId, truncateFromId, {
        userMessage: "",
        systemPrompt,
        regenerate: true,
      });
    },

    continueTurn: async (workspaceId, workspacePath) => {
      const threadId = get().activeThreadByWs[workspaceId];
      if (!threadId) return;
      // A thread with no ask has no turn to continue (an empty history 400s).
      const msgs = get().messagesByWs[workspaceId] ?? EMPTY_MESSAGES;
      if (!msgs.some((m) => m.role === "user")) return;
      const gate = budgetGate(workspaceId);
      if (gate.cap) {
        const cap = gate.cap;
        set((s) => budgetRefusal(s, workspaceId, cap));
        return;
      }
      await get().runTurn(workspaceId, workspacePath, threadId, {
        userMessage: "",
        regenerate: true,
        overrideBudget: gate.overrode,
      });
    },

    editAndResend: async (workspaceId, workspacePath, userMessageId, newContent, systemPrompt, context) => {
      const threadId = get().activeThreadByWs[workspaceId];
      if (!threadId || !newContent.trim()) return;
      // Carry any staged attachments onto the resent turn (like send does).
      // truncateAndRun clears them only after its budget gate passes, so a
      // budget-blocked resend doesn't silently discard them.
      const attachments = get().attachmentsByWs[workspaceId] ?? EMPTY_ATTACHMENTS;
      await get().truncateAndRun(workspaceId, workspacePath, threadId, userMessageId, {
        userMessage: newContent,
        systemPrompt,
        attachments,
        context,
      });
    },

    runShell: async (workspaceId, workspacePath, command, allowFindings) => {
      // As in `send`: a conversation that can't load gives the draft back.
      const threadId = await get().ensureThread(workspaceId).catch(() => "");
      if (!threadId) {
        set((s) => ({
          errorByWs: { ...s.errorByWs, [workspaceId]: "Could not start a conversation." },
        }));
        return "refused";
      }

      // Name an untouched thread after its first command, mirroring `send`.
      const existingMsgs = get().messagesByWs[workspaceId] ?? EMPTY_MESSAGES;
      const thread = (get().threadsByWs[workspaceId] ?? EMPTY_THREADS).find((t) => t.id === threadId);
      if (
        existingMsgs.length === 0 &&
        thread &&
        (thread.title === "New conversation" || thread.title === "Conversation")
      ) {
        const title = deriveChatTitle([{ role: "user", content: `$ ${command}` } as ChatMessage]);
        void get().renameThread(workspaceId, threadId, title).catch(() => {});
      }

      // Reuse the streaming flag so input disables and the live tool card shows
      // while the command runs; the tool-start/end + message-added events do the
      // rest. Cleared in `finally` since `$`-direct emits no stream-done event.
      // Note: if the command is promoted to a live process the IPC resolves
      // (live:true) and this clears — re-enabling the composer ON PURPOSE so the
      // user can keep working; the pinned LiveProcessPanel + the still-running
      // `RUN` card are the "process running" indicators while it streams.
      const wasRunning = (get().streamingThreadsByWs[workspaceId] ?? EMPTY_THREAD_IDS).includes(threadId);
      set((s) => ({
        ...streamingPatch(s, workspaceId, withThread(s.streamingThreadsByWs[workspaceId], threadId)),
        streamSinceByWs: {
          ...s.streamSinceByWs,
          [workspaceId]: maxMessageId(s.messagesByWs[workspaceId] ?? EMPTY_MESSAGES),
        },
        stopRequestedByThread: { ...s.stopRequestedByThread, [threadId]: false },
        stopUnconfirmedByThread: { ...s.stopUnconfirmedByThread, [threadId]: false },
        errorByWs: { ...s.errorByWs, [workspaceId]: null },
        liveToolsByWs: { ...s.liveToolsByWs, [workspaceId]: EMPTY_LIVE_TOOLS },
      }));

      try {
        const result = await ipc.runShellCommand({
          workspaceId,
          threadId,
          workspacePath,
          command,
          ...(allowFindings ? { allowFindings } : {}),
        });
        // Update the badge from the backend-computed label (the single source).
        // Only when a command actually RAN in the shell (result.cwd non-empty):
        // skip live promotions (cwd known later, via shell-exit) and Busy/error
        // results (cwd empty) so they don't wipe a valid badge.
        if (result && !result.live && result.cwd) {
          set((s) => ({
            shellCwdByThread: { ...s.shellCwdByThread, [threadId]: result.cwdLabel ?? "" },
            shellCwdAbsByThread: { ...s.shellCwdAbsByThread, [threadId]: result.cwd },
          }));
        }
        // Refresh the recall history so the just-run command surfaces.
        void get().loadShellHistory(workspaceId);
        return "ran";
      } catch (e) {
        // The secret guard refused it before it ran: ask, don't error.
        const refusal = secretRefusal(e);
        if (refusal) {
          set((s) => ({
            shellSecretByWs: { ...s.shellSecretByWs, [workspaceId]: { workspacePath, command, refusal } },
          }));
          return "held";
        }
        set((s) => ({ errorByWs: { ...s.errorByWs, [workspaceId]: String(e) } }));
        return String(e).includes(TURN_BUSY_MSG) ? "refused" : "ran";
      } finally {
        // Only this command's own mark: a turn the thread was already running
        // (the backend refuses the command then) and other threads' turns stay.
        if (!wasRunning) {
          set((s) => streamingPatch(s, workspaceId, withoutThread(s.streamingThreadsByWs[workspaceId], threadId)));
        }
      }
    },

    resolveShellSecret: async (workspaceId, runRegardless) => {
      const pending = get().shellSecretByWs[workspaceId];
      set((s) => ({ shellSecretByWs: { ...s.shellSecretByWs, [workspaceId]: null } }));
      if (!pending || !runRegardless) return;
      // The core rescans: anything new since the confirm asks again.
      await get().runShell(workspaceId, pending.workspacePath, pending.command, pending.refusal.fingerprint);
    },

    stopShellProcess: (workspaceId) => {
      const threadId = get().activeThreadByWs[workspaceId];
      if (threadId) void ipc.stopShellCommand(threadId).catch(() => {});
    },

    showPendingApproval: (workspaceId) => {
      const oldest = (get().pendingApprovalsByWs[workspaceId] ?? EMPTY_APPROVALS)[0];
      if (!oldest || get().activeThreadByWs[workspaceId] === oldest.threadId) return;
      void get().selectThread(workspaceId, oldest.threadId);
    },

    respondApproval: (workspaceId, callId, decision) => {
      // Snapshot the card so we can restore it if the IPC fails — otherwise the
      // card vanishes (looks resolved) while the backend turn stays parked
      // waiting for an answer, with no way to retry the decision.
      const card = (get().pendingApprovalsByWs[workspaceId] ?? EMPTY_APPROVALS).find(
        (a) => a.callId === callId,
      );
      // Optimistically retire the card; the backend also emits approval-resolved.
      // Answered from now on, so a rehydrate already in flight can't bring it back.
      markAnswered(callId);
      set((s) => {
        const cur = s.pendingApprovalsByWs[workspaceId];
        if (!cur) return {};
        return {
          pendingApprovalsByWs: {
            ...s.pendingApprovalsByWs,
            [workspaceId]: cur.filter((a) => a.callId !== callId),
          },
        };
      });
      void ipc.respondApproval(callId, decision).catch((e) => {
        // Restore the card + surface the error so the decision can be retried.
        answeredApprovals.delete(callId);
        set((s) => ({
          errorByWs: { ...s.errorByWs, [workspaceId]: `Could not send approval: ${String(e)}` },
          pendingApprovalsByWs: card
            ? {
                ...s.pendingApprovalsByWs,
                [workspaceId]: [...(s.pendingApprovalsByWs[workspaceId] ?? EMPTY_APPROVALS), card],
              }
            : s.pendingApprovalsByWs,
        }));
      });
    },

    loadShellHistory: async (workspaceId) => {
      try {
        const items = await ipc.listShellHistory(workspaceId, 50);
        set((s) => ({ shellHistoryByWs: { ...s.shellHistoryByWs, [workspaceId]: items } }));
      } catch {
        /* history is a convenience — ignore load failures */
      }
    },

    setModel: (model) => {
      saveTalkPick(model);
      set({ model });
    },
    startModel: (model) => set(model === null ? { noTalkModel: true } : { model, noTalkModel: false }),
    setEffort: (effort) => set({ effort }),
    setSkillNames: (workspaceId, names) =>
      set((s) => ({ skillNamesByWs: { ...s.skillNamesByWs, [workspaceId]: names } })),
    queueDraftInsert: (workspaceId, text) =>
      set((s) => ({
        draftInsertByWs: {
          ...s.draftInsertByWs,
          [workspaceId]: (s.draftInsertByWs[workspaceId] ?? "") + text,
        },
      })),
    takeDraftInsert: (workspaceId) => {
      const text = get().draftInsertByWs[workspaceId];
      if (!text) return null;
      set((s) => {
        const { [workspaceId]: _taken, ...rest } = s.draftInsertByWs;
        return { draftInsertByWs: rest };
      });
      return text;
    },
    addAttachment: (workspaceId, attachment) =>
      set((s) => ({
        attachmentsByWs: {
          ...s.attachmentsByWs,
          [workspaceId]: [...(s.attachmentsByWs[workspaceId] ?? EMPTY_ATTACHMENTS), attachment],
        },
      })),
    removeAttachment: (workspaceId, index) =>
      set((s) => ({
        attachmentsByWs: {
          ...s.attachmentsByWs,
          [workspaceId]: (s.attachmentsByWs[workspaceId] ?? EMPTY_ATTACHMENTS).filter(
            (_, i) => i !== index,
          ),
        },
      })),
    clearAttachments: (workspaceId) =>
      set((s) => ({ attachmentsByWs: { ...s.attachmentsByWs, [workspaceId]: EMPTY_ATTACHMENTS } })),

    stop: (workspaceId) => {
      // Fire-and-forget; the backend emits `chat://stream` done which clears
      // the streaming flag, so we don't optimistically flip it here. Cancel the
      // workspace's active thread (the one being shown).
      // Remember the kill so the mascot doesn't celebrate an aborted turn.
      const threadId = get().activeThreadByWs[workspaceId];
      if (threadId) set((s) => ({ stopRequestedByThread: { ...s.stopRequestedByThread, [threadId]: true } }));
      if (threadId) void ipc.cancelChat(threadId).catch(() => {});
      // Stop always ends the turn (#1681): with no `done` after
      // STOP_FALLBACK_MS, the composer unlocks on its own.
      if (threadId) armStopFallback(workspaceId, threadId, turnOfThread.get(threadId), STOP_FALLBACK_MS);
      // Retire the cancelled thread's pending approval card immediately — the
      // backend also resolves it as Deny on cancel. Only this thread's cards are
      // cleared (cancel() denies only this thread), so another thread's pending
      // approval isn't wiped from the UI while its backend turn stays parked.
      if (threadId && get().pendingApprovalsByWs[workspaceId]?.some((a) => a.threadId === threadId)) {
        set((s) => ({
          pendingApprovalsByWs: {
            ...s.pendingApprovalsByWs,
            [workspaceId]: (s.pendingApprovalsByWs[workspaceId] ?? EMPTY_APPROVALS).filter(
              (a) => a.threadId !== threadId,
            ),
          },
        }));
      }
    },

    clear: (workspaceId) =>
      set((s) => ({
        messagesByWs: { ...s.messagesByWs, [workspaceId]: EMPTY_MESSAGES },
        streamBufferByWs: { ...s.streamBufferByWs, [workspaceId]: "" },
        errorByWs: { ...s.errorByWs, [workspaceId]: null },
        liveToolsByWs: { ...s.liveToolsByWs, [workspaceId]: EMPTY_LIVE_TOOLS },
      })),

    clearError: (workspaceId) =>
      set((s) => ({
        errorByWs: { ...s.errorByWs, [workspaceId]: null },
      })),
    focusCrewAgent: (workspaceId, callId) =>
      set((s) => ({
        crewFocusByWs: { ...s.crewFocusByWs, [workspaceId]: callId },
      })),
    respondSubagentCap: (workspaceId, callId, extraTurns) => {
      const card = (get().pendingCapsByWs[workspaceId] ?? EMPTY_CAPS).find((c) => c.callId === callId);
      // Optimistically retire the card; the backend also emits cap-resolved.
      set((s) => {
        const cur = s.pendingCapsByWs[workspaceId];
        if (!cur) return {};
        return { pendingCapsByWs: { ...s.pendingCapsByWs, [workspaceId]: cur.filter((c) => c.callId !== callId) } };
      });
      void ipc.respondSubagentCap(callId, extraTurns).catch((e) => {
        // Restore the card + surface the error so the answer can be retried.
        set((s) => ({
          errorByWs: { ...s.errorByWs, [workspaceId]: `Could not answer the turn-limit card: ${String(e)}` },
          pendingCapsByWs: card
            ? { ...s.pendingCapsByWs, [workspaceId]: [...(s.pendingCapsByWs[workspaceId] ?? EMPTY_CAPS), card] }
            : s.pendingCapsByWs,
        }));
      });
    },
    stopSubagent: (workspaceId, callId) => {
      // Fire-and-forget: the run's resolved row lands as usual once its loop
      // stops, so nothing is flipped here.
      void ipc.stopSubagent(callId).catch((e) => {
        set((s) => ({
          errorByWs: { ...s.errorByWs, [workspaceId]: `Could not stop the sub-agent: ${String(e)}` },
        }));
      });
    },
    continueSubagent: async (callId, instruction, extraTurns) => {
      if (get().continuingCalls[callId]) return;
      // The continuation is its thread's running turn: Stop shows and the
      // composer waits. Its `done` ends that, as a turn's does.
      const owner = threadOfCall(get(), callId);
      const marks =
        owner !== null &&
        !(get().streamingThreadsByWs[owner.workspaceId] ?? EMPTY_THREAD_IDS).includes(owner.threadId);
      set((s) => {
        const { [callId]: _gone, ...rest } = s.continueErrorByCall;
        return {
          continuingCalls: { ...s.continuingCalls, [callId]: true },
          continueErrorByCall: rest,
          ...(marks && owner
            ? streamingPatch(s, owner.workspaceId, withThread(s.streamingThreadsByWs[owner.workspaceId], owner.threadId))
            : {}),
        };
      });
      try {
        await ipc.continueSubagent(callId, instruction, extraTurns);
      } catch (e) {
        set((s) => ({
          continueErrorByCall: { ...s.continueErrorByCall, [callId]: String(e) },
          // Refused before it ran there's no `done` to clear the mark.
          ...(marks && owner
            ? streamingPatch(s, owner.workspaceId, withoutThread(s.streamingThreadsByWs[owner.workspaceId], owner.threadId))
            : {}),
        }));
      } finally {
        set((s) => {
          const { [callId]: _done, ...rest } = s.continuingCalls;
          return { continuingCalls: rest };
        });
      }
    },
    ensureAgentLog: async (callId) => {
      if ((get().agentLogByCall[callId] ?? EMPTY_AGENT_LOG).length > 0) return;
      try {
        const entries = await ipc.getChatAgentLog(callId);
        if (!Array.isArray(entries) || entries.length === 0) return;
        set((s) => {
          // A live stream may have landed meanwhile — never clobber it.
          if ((s.agentLogByCall[callId] ?? EMPTY_AGENT_LOG).length > 0) return {};
          return { agentLogByCall: { ...s.agentLogByCall, [callId]: entries.slice(-AGENT_LOG_CAP) } };
        });
      } catch {
        // Journal is a nicety; the report on the card stands on its own.
      }
    },

    // ── Thread actions ───────────────────────────────────────────
    ensureThread: async (workspaceId) => {
      const existing = get().activeThreadByWs[workspaceId];
      if (existing) return existing;
      // No active thread yet — load (creates a default if needed). The guard in
      // loadHistory makes a concurrent send + canvas-mount safe.
      await get().loadHistory(workspaceId);
      return get().activeThreadByWs[workspaceId] ?? "";
    },

    selectThread: async (workspaceId, threadId) => {
      // Switch the shown thread and load its messages. Restore the streaming
      // indicator if the target thread is the one currently running in the
      // background (its tracker survives the switch). A focused sub-agent
      // belongs to the thread it ran in, so the Companion returns to its
      // sections.
      set((s) => ({
        activeThreadByWs: { ...s.activeThreadByWs, [workspaceId]: threadId },
        crewFocusByWs: { ...s.crewFocusByWs, [workspaceId]: null },
        ...streamingPatch(s, workspaceId, undefined, threadId),
        streamBufferByWs: { ...s.streamBufferByWs, [workspaceId]: "" },
        errorByWs: { ...s.errorByWs, [workspaceId]: null },
        liveToolsByWs: { ...s.liveToolsByWs, [workspaceId]: EMPTY_LIVE_TOOLS },
        messagesByWs: { ...s.messagesByWs, [workspaceId]: EMPTY_MESSAGES },
      }));
      void rehydrateRunning(workspaceId);
      const load = beginLoad(workspaceId);
      const messages = await ipc.listChatMessages(threadId);
      void rehydrateCaps(workspaceId, threadId);
      void rehydrateApprovals(workspaceId, threadId);
      applyLoad(workspaceId, threadId, load, messages as ChatMessage[]);
    },

    newThread: async (workspaceId) => {
      const created = await ipc.createChatThread(workspaceId, "New conversation");
      set((s) => ({
        crewFocusByWs: { ...s.crewFocusByWs, [workspaceId]: null },
        threadsByWs: {
          ...s.threadsByWs,
          [workspaceId]: [created, ...(s.threadsByWs[workspaceId] ?? EMPTY_THREADS)],
        },
        activeThreadByWs: { ...s.activeThreadByWs, [workspaceId]: created.id },
        // Fresh, empty conversation view; other threads' turns run on.
        messagesByWs: { ...s.messagesByWs, [workspaceId]: EMPTY_MESSAGES },
        ...streamingPatch(s, workspaceId, undefined, created.id),
        streamBufferByWs: { ...s.streamBufferByWs, [workspaceId]: "" },
        errorByWs: { ...s.errorByWs, [workspaceId]: null },
        liveToolsByWs: { ...s.liveToolsByWs, [workspaceId]: EMPTY_LIVE_TOOLS },
      }));
    },

    renameThread: async (workspaceId, threadId, title) => {
      await ipc.renameChatThread(threadId, title);
      set((s) => ({
        threadsByWs: {
          ...s.threadsByWs,
          [workspaceId]: (s.threadsByWs[workspaceId] ?? EMPTY_THREADS).map((t) =>
            t.id === threadId ? { ...t, title } : t,
          ),
        },
      }));
    },

    autoTitleThread: async (workspaceId, threadId) => {
      if (autoTitled.has(threadId) || titling.has(threadId)) return;
      const findThread = () => (get().threadsByWs[workspaceId] ?? EMPTY_THREADS).find((t) => t.id === threadId);
      if (!findThread()) return;
      // The shown thread's rows are already loaded: once it is past its first
      // turn, it never needs the read.
      const s = get();
      if (s.activeThreadByWs[workspaceId] === threadId) {
        const loaded = s.messagesByWs[workspaceId] ?? EMPTY_MESSAGES;
        if (loaded.filter((m) => m.role === "user").length > 1) {
          autoTitled.add(threadId);
          return;
        }
      }
      titling.add(threadId);
      try {
        const messages = (await ipc.listChatMessages(threadId)) as ChatMessage[];
        // Only the first turn, and only once it has an answer.
        if (messages.filter((m) => m.role === "user").length > 1) {
          autoTitled.add(threadId);
          return;
        }
        const answer = messages.find((m) => m.role === "assistant" && m.content.trim());
        if (!answer) return;
        const before = findThread();
        if (!before) return;
        // Decided once, whatever comes back: a title that isn't ours is never
        // replaced on its own, so its later turns skip the read too.
        autoTitled.add(threadId);
        if (!isAutoTitle(before.title, messages)) return;
        const outcome = await requestChatTitle({
          threadId,
          workspaceId,
          model: answer.model ?? get().model,
          messages,
        });
        // Renamed while the call ran: the user's title stays.
        const now = findThread();
        if (!("title" in outcome) || !now || now.title !== before.title) return;
        await get().renameThread(workspaceId, threadId, outcome.title);
      } catch {
        // Best-effort: the derived title stays.
      } finally {
        titling.delete(threadId);
      }
    },

    regenerateTitle: async (workspaceId, threadId) => {
      if (titling.has(threadId)) return "busy";
      titling.add(threadId);
      try {
        const messages = (await ipc.listChatMessages(threadId)) as ChatMessage[];
        const answer = messages.find((m) => m.role === "assistant" && m.content.trim());
        const outcome = await requestChatTitle({
          threadId,
          workspaceId,
          model: answer?.model ?? get().model,
          messages,
        });
        if (!("title" in outcome)) return outcome.failure;
        await get().renameThread(workspaceId, threadId, outcome.title);
        return null;
      } catch {
        return "failed";
      } finally {
        titling.delete(threadId);
      }
    },

    pinThread: async (workspaceId, threadId, pinned) => {
      await ipc.setThreadPinned(threadId, pinned);
      // Update the flag + re-sort pinned-first (then most-recent), matching the
      // backend's list ordering so the row jumps to its new position immediately.
      set((s) => {
        const list = (s.threadsByWs[workspaceId] ?? EMPTY_THREADS).map((t) =>
          t.id === threadId ? { ...t, pinned } : t,
        );
        const sorted = [...list].sort((a, b) => {
          if (!!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1;
          return (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "");
        });
        return { threadsByWs: { ...s.threadsByWs, [workspaceId]: sorted } };
      });
    },

    deleteThread: async (workspaceId, threadId) => {
      const wasActive = get().activeThreadByWs[workspaceId] === threadId;
      await ipc.deleteChatThread(threadId);
      try {
        localStorage.setItem(talkDeletedKey(workspaceId), "1");
      } catch {
        /* storage blocked: a sketch may offer its first words again */
      }
      // Remove inside a functional update so interleaved deletes don't resurrect
      // a row from a stale snapshot. Also drop any pending approval card for the
      // deleted thread (the backend cancels its parked turn).
      set((s) => ({
        threadsByWs: {
          ...s.threadsByWs,
          [workspaceId]: (s.threadsByWs[workspaceId] ?? EMPTY_THREADS).filter(
            (t) => t.id !== threadId,
          ),
        },
        pendingApprovalsByWs: {
          ...s.pendingApprovalsByWs,
          [workspaceId]: (s.pendingApprovalsByWs[workspaceId] ?? EMPTY_APPROVALS).filter(
            (a) => a.threadId !== threadId,
          ),
        },
        pendingCapsByWs: {
          ...s.pendingCapsByWs,
          [workspaceId]: (s.pendingCapsByWs[workspaceId] ?? EMPTY_CAPS).filter((c) => c.threadId !== threadId),
        },
      }));
      // Only reload the view if we deleted the thread being shown; deleting a
      // background thread leaves the active conversation untouched.
      if (wasActive) {
        const remaining = get().threadsByWs[workspaceId] ?? EMPTY_THREADS;
        if (remaining.length > 0) {
          await get().selectThread(workspaceId, remaining[0].id);
        } else {
          await get().newThread(workspaceId);
        }
      }
    },

    refreshThread: async (workspaceId) => {
      const threadId = get().activeThreadByWs[workspaceId];
      if (!threadId) return;
      const messages = await ipc.listChatMessages(threadId);
      if (get().activeThreadByWs[workspaceId] !== threadId) return;
      set((s) => ({
        messagesByWs: { ...s.messagesByWs, [workspaceId]: messages as ChatMessage[] },
      }));
    },

    forkThread: async (workspaceId, threadId, messageId) => {
      const { thread, draft: sent } = await ipc.forkChatThread(threadId, messageId);
      // An ask sent with `@` context goes back as typed: its tokens resolve
      // again on send, instead of riding along twice (#1150).
      const msg = (get().messagesByWs[workspaceId] ?? EMPTY_MESSAGES).find((m) => m.id === messageId);
      const blocks = msg ? parseSentContext(msg.contextBlocks, sent) : null;
      const draft = blocks ? typedText(sent, blocks) : sent;
      set((s) => ({
        threadsByWs: {
          ...s.threadsByWs,
          [workspaceId]: [thread, ...(s.threadsByWs[workspaceId] ?? EMPTY_THREADS)],
        },
        // A seed the composer hasn't taken yet is kept: the new one goes after it.
        composerSeedByWs: {
          ...s.composerSeedByWs,
          [workspaceId]: s.composerSeedByWs[workspaceId] ? `${s.composerSeedByWs[workspaceId]}\n\n${draft}` : draft,
        },
      }));
      await get().selectThread(workspaceId, thread.id);
    },

    takeComposerSeed: (workspaceId) => {
      const seed = get().composerSeedByWs[workspaceId] ?? null;
      if (seed !== null) {
        set((s) => {
          const { [workspaceId]: _brief, ...briefs } = s.composerBriefByWs ?? {};
          return { composerSeedByWs: { ...s.composerSeedByWs, [workspaceId]: null }, composerBriefByWs: briefs };
        });
      }
      return seed;
    },

    seedComposer: (workspaceId, draft, opts) =>
      set((s) => ({
        composerSeedByWs: {
          ...s.composerSeedByWs,
          [workspaceId]: s.composerSeedByWs[workspaceId] ? `${s.composerSeedByWs[workspaceId]}\n\n${draft}` : draft,
        },
        // A brief stays marked until the composer takes the seed holding it.
        ...(opts?.brief ? { composerBriefByWs: { ...(s.composerBriefByWs ?? {}), [workspaceId]: true } } : {}),
      })),
  };
});

// Every change to a workspace's approval cards, from any path, keeps its
// needs-you flag honest (`syncApprovalAttention`).
useChatStore.subscribe((s, prev) => {
  if (s.pendingApprovalsByWs === prev.pendingApprovalsByWs) return;
  const ids = new Set([...Object.keys(s.pendingApprovalsByWs), ...Object.keys(prev.pendingApprovalsByWs)]);
  for (const id of ids) {
    const cards = s.pendingApprovalsByWs[id] ?? EMPTY_APPROVALS;
    if (cards === (prev.pendingApprovalsByWs[id] ?? EMPTY_APPROVALS)) continue;
    syncApprovalAttention(id, cards);
  }
});
