import { ipc } from "./ipc";
import { isBudgetExceeded } from "./budgetError";
import { formatUsd } from "./cost";
import type { ChatMessage, InstructionTarget } from "./types";

// Talk's "Remember this" (#1164): a user turn's exchange becomes one lasting
// rule in the worktree's CLAUDE.local.md or CLAUDE.md, which Talk reads on
// every turn. The draft is one small call on the conversation's own provider,
// fast tier (`draft_instruction_rule`), billed to the thread as origin
// `memory`. The user edits the rule before anything is written.

/** How long the draft may take before the sheet offers an empty field. */
export const DRAFT_TIMEOUT_MS = 10_000;
/** The ask's share of the prompt. */
const ASK_CHARS = 2_000;
/** The answer's share of the prompt. */
const ANSWER_CHARS = 2_500;
/** The longest rule kept, as the backend caps it. */
export const MAX_RULE_CHARS = 500;
/** How long the toast after a write offers Undo. */
export const UNDO_MS = 12_000;

const DRAFT_SYSTEM =
  "You read one exchange between a developer and a coding assistant and write the one lasting rule " +
  "the assistant should follow in every later conversation in this project. Reply with the rule alone: " +
  "one imperative sentence of at most 25 words, written in the language the developer wrote in, about " +
  "the project or how the developer wants the work done, not about this one task. No quotes, no list " +
  "marker, no label and nothing else.";

/** The two places a rule can go, the default first. */
export const TARGETS: readonly { value: InstructionTarget; label: string; help: string; file: string }[] = [
  {
    value: "local",
    label: "This workspace only (CLAUDE.local.md)",
    help: "Stays in this worktree. Octopush tells git to ignore it, so it never gets committed.",
    file: "CLAUDE.local.md",
  },
  {
    value: "project",
    label: "The project (CLAUDE.md)",
    help: "Added to the project's CLAUDE.md in this worktree. Commit it to share it.",
    file: "CLAUDE.md",
  },
];

export function targetFile(target: InstructionTarget): string {
  return TARGETS.find((t) => t.value === target)?.file ?? "CLAUDE.local.md";
}

/** The draft call's system prompt and prompt, from the user turn `askId`
 *  and the answer that follows it (up to the next user turn); null when
 *  that turn has no answer yet. */
export function ruleRequest(messages: ChatMessage[], askId: number): { system: string; prompt: string } | null {
  const at = messages.findIndex((m) => m.id === askId && m.role === "user");
  if (at < 0) return null;
  const ask = messages[at].content.trim().slice(0, ASK_CHARS);
  const answer: string[] = [];
  for (const m of messages.slice(at + 1)) {
    if (m.role === "user") break;
    if (m.role === "assistant" && m.content.trim()) answer.push(m.content.trim());
  }
  const text = answer.join("\n\n").slice(0, ANSWER_CHARS);
  if (!ask || !text) return null;
  return {
    system: DRAFT_SYSTEM,
    prompt: `The developer asked:\n${ask}\n\nThe assistant answered:\n${text}`,
  };
}

const QUOTES = /^[\s"'`“”‘’«»„]+|[\s"'`“”‘’«»„]+$/g;

/** A model's reply as a rule: its first line, without a `Rule:` label, a
 *  list marker or quotes, capped at the backend's length. Null when nothing
 *  usable is left. */
export function cleanRule(raw: string): string | null {
  let t = raw.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
  t = t.replace(/^(?:[-*•]\s+)/, "").replace(/^rule\s*:\s*/i, "");
  t = t.replace(QUOTES, "").replace(/\s+/g, " ").trim();
  if (!t) return null;
  return t.slice(0, MAX_RULE_CHARS).trim();
}

/** Why no draft came back: the turn has no answer yet, the provider has no
 *  fast tier, a budget limit blocked the call, or the call failed or ran
 *  late. */
export type DraftFailure = "no-answer" | "no-fast-tier" | "budget" | "failed";

export type DraftOutcome = { rule: string; model: string; costUsd: number } | { failure: DraftFailure };

/** The line under an empty field when no draft came: what happened, so the
 *  user can write the rule themselves. */
export function draftFailureNote(failure: DraftFailure): string {
  switch (failure) {
    case "no-answer":
      return "This turn has no answer to draft from yet. Write the rule yourself.";
    case "no-fast-tier":
      return "This conversation's provider has no fast model to draft with. Write the rule yourself, or map a fast tier in Settings › Models.";
    case "budget":
      return "A budget limit is blocking new spend, so nothing was drafted. Write the rule yourself.";
    case "failed":
      return "The draft failed or took longer than 10 seconds. Write the rule yourself.";
  }
}

/** Ask for a draft of the rule in the user turn `askId`. */
export async function requestRuleDraft(
  args: { threadId: string; workspaceId: string; model: string; messages: ChatMessage[]; askId: number },
  timeoutMs: number = DRAFT_TIMEOUT_MS,
): Promise<DraftOutcome> {
  const req = ruleRequest(args.messages, args.askId);
  if (!req) return { failure: "no-answer" };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), timeoutMs);
  });
  try {
    const res = await Promise.race([
      ipc.draftInstructionRule({
        threadId: args.threadId,
        workspaceId: args.workspaceId,
        model: args.model,
        system: req.system,
        prompt: req.prompt,
      }),
      late,
    ]);
    if (res === "late") return { failure: "failed" };
    if (!res) return { failure: "no-fast-tier" };
    const rule = cleanRule(res.text);
    return rule ? { rule, model: res.model, costUsd: res.costUsd } : { failure: "failed" };
  } catch (e) {
    return { failure: isBudgetExceeded(e) ? "budget" : "failed" };
  } finally {
    clearTimeout(timer);
  }
}

/** The line under a drafted rule: the model and what the draft cost, which
 *  is on the conversation's receipt too. Never `$0`: an unknown cost says
 *  so. */
export function draftNote(model: string, costUsd: number): string {
  const cost = costUsd > 0 ? (costUsd < 0.01 ? `$${costUsd.toFixed(4)}` : formatUsd(costUsd)) : "unpriced";
  return `Drafted by ${model} · ${cost}, on this conversation's receipt`;
}

/** An error from the write or its undo, as a sentence. */
export function rememberError(e: unknown): string {
  const s = typeof e === "string" ? e : e instanceof Error ? e.message : String(e);
  return s.replace(/^other:\s*/, "");
}
