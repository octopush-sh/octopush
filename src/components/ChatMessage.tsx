import type { ReactNode } from "react";
import { AUTO_MODEL } from "../lib/policy";
import { ChatMarkdown } from "./chat/ChatMarkdown";
import { splitBySkillTokens } from "../lib/skillMentions";
import { formatUsd } from "../lib/cost";
import { tourId } from "../lib/tour/ids";
import { isModeNote } from "../lib/permissionModes";
import { parseSentContext, typedText } from "../lib/sentContext";
import { SentContext } from "./chat/SentContext";
import { turnTime, turnTimeFull } from "../lib/turnTime";

interface MessageProps {
  role: "user" | "assistant" | "tool" | "error" | string;
  content: string;
  model?: string | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cacheReadTokens?: number | null;
  cacheCreationTokens?: number | null;
  contextTokens?: number | null;
  costUsd?: number | null;
  /** When the turn was sent (ISO). A user turn shows it in its header. */
  createdAt?: string | null;
  /** A user turn's `@` context blocks (#1150): shown as chips under the ask. */
  contextBlocks?: string | null;
}

// The turn-time helpers live in lib so the chat list shares them; re-exported
// here for the components and tests that import them from this file.
export { turnTime, turnTimeFull };

/** The footer of an answer: `211k in · 94% cached · 2.1k out · $0.42`. The
 *  "in" figure is the LAST prompt's full size when the turn reported it
 *  (uncached + cached + written — the honest context figure), else the
 *  uncached total the old rows carry; the cached share is over every round
 *  of the turn. Pure so the wording is tested. */
export function usageFooter(m: MessageProps): string {
  const parts: string[] = [];
  const inTok = m.contextTokens ?? m.inputTokens;
  if (inTok != null) parts.push(`${formatTokenCount(inTok)} in`);
  const read = m.cacheReadTokens ?? 0;
  const uncached = m.inputTokens ?? 0;
  const written = m.cacheCreationTokens ?? 0;
  const prompt = uncached + read + written;
  if (read > 0 && prompt > 0) parts.push(`${Math.round((read / prompt) * 100)}% cached`);
  if (m.outputTokens != null) parts.push(`${formatTokenCount(m.outputTokens)} out`);
  if (m.costUsd != null && m.costUsd > 0) parts.push(m.costUsd < 0.01 ? `$${m.costUsd.toFixed(3)}` : formatUsd(m.costUsd));
  return parts.join(" · ");
}

interface Props {
  message: MessageProps;
  /** When supplied, file-path-shaped inline code becomes a clickable link
   *  that opens the file in the in-app editor. */
  onOpenInEditor?: (path: string) => void;
  /** The worktree's skill names: a user message's standalone `/name` tokens
   *  that match read as brass skill chips — the skills that rode with it. */
  skillNames?: string[];
  /** The turn's actions. A user turn sets them in its header, before the
   *  time; an answer sets them last in its article (they position
   *  themselves over its model line). */
  actions?: ReactNode;
}

// Maps Anthropic / OpenAI model IDs to short display names. Falls back to
// the raw ID when not in the table.
const MODEL_DISPLAY: Record<string, string> = {
  "claude-sonnet-4-6": "Sonnet 4.6",
  "claude-opus-4-6": "Opus 4.6",
  "claude-opus-4-7": "Opus 4.7",
  "claude-haiku-4-5": "Haiku 4.5",
  "gpt-4o": "GPT-4o",
  "gpt-4o-mini": "GPT-4o mini",
};

function formatTokenCount(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

function modelDisplayName(model: string | null | undefined): string {
  // The streaming bubble carries the store's model until the persisted row
  // arrives with the resolved id; under Auto that is the policy's name.
  if (model === AUTO_MODEL) return "Auto";
  if (!model) return "Assistant";
  return MODEL_DISPLAY[model] ?? model;
}

export function ChatMessage({ message, onOpenInEditor, skillNames, actions }: Props) {
  const { role, content, model, inputTokens, outputTokens } = message;

  if (!content || !content.trim()) return null;

  // A cancelled turn — a quiet, centered system note, never a model bubble.
  // A mode change between rounds (#1231) is quiet too, with its own glyph.
  if (role === "stopped") {
    const mode = isModeNote(content);
    return (
      <div
        data-role="stopped"
        data-note={mode ? "mode" : undefined}
        className="flex items-center justify-center gap-2 py-1 text-[12px] text-octo-mute"
      >
        <span aria-hidden>{mode ? "◐" : "◼"}</span>
        {content}
      </div>
    );
  }

  if (role === "user") {
    // Shown exactly as written: `whitespace-pre-wrap` keeps the line breaks,
    // indentation and typed bullets the Composer let the user enter (⇧↵),
    // and `break-words` wraps an unbroken token (a digest, a long URL) instead
    // of overflowing. Deliberately NOT Markdown — a pasted log, stack trace or
    // snippet must not lose its `#`, `*`, `<tags>` or indented lines.
    //
    // The ask (Atelier, refined, spec §4.3) is a `panel-2` block with a
    // 12px corner, set to the right of the column, so the director's words
    // read apart from the model's at a glance however long the conversation
    // gets. Its header holds the turn's actions (on hover and focus) and the
    // time it was sent; no eyebrow, the side says whose turn it is.
    const time = turnTime(message.createdAt);
    // An ask sent with `@` context reads as typed, its blocks as chips under
    // it; a row without a record of them renders exactly as it was sent.
    const sent = parseSentContext(message.contextBlocks, content);
    const typed = sent ? typedText(content, sent) : content;
    return (
      <article
        data-role="user"
        data-tour={tourId("talk-turn-ask")}
        aria-label={time ? `You, ${time}` : "You"}
        className="octo-selectable ml-auto w-fit max-w-[84%] rounded-card border border-octo-card-edge bg-octo-card px-[12px] pb-[9px] pt-[5px]"
      >
        {(actions || time) && (
          <div data-turn-header className="-mr-1.5 mb-0.5 flex h-6 items-center justify-end gap-2">
            {actions && <div className="flex items-center">{actions}</div>}
            {time && (
              <time
                dateTime={message.createdAt ?? undefined}
                title={turnTimeFull(message.createdAt)}
                className="octo-tabular mr-1.5 font-mono text-[10px] text-octo-mute"
              >
                {time}
              </time>
            )}
          </div>
        )}
        <div className="whitespace-pre-wrap break-words text-[14px] leading-[1.55] text-octo-ivory">
          {skillNames && skillNames.length > 0
            ? splitBySkillTokens(typed, skillNames).map((part, i) =>
                part.kind === "skill" ? (
                  <span
                    key={i}
                    data-testid="skill-chip"
                    className="rounded-sm px-1 font-mono text-[12.5px] text-octo-brass"
                    style={{ background: "var(--brass-ghost)", boxShadow: "0 0 0 1px var(--brass-dim)" }}
                    title={`Skill invoked with this message: ${part.name}`}
                  >
                    {part.text}
                  </span>
                ) : (
                  <span key={i}>{part.text}</span>
                ),
              )
            : typed}
        </div>
        {sent && <SentContext content={content} blocks={sent} />}
      </article>
    );
  }

  // The answer (Atelier, refined, spec §4.3): flush on the canvas, sans
  // 14/1.6 in ivory. The model that answered is a quiet mono line above it
  // (data, so mono, and mute: brass is not spent on meta). The serif key
  // phrase that used to lead it is retired: everything below the headline
  // of a surface is sans.
  return (
    <article
      data-role="assistant"
      aria-label={modelDisplayName(model)}
      className="octo-selectable relative flex flex-col gap-1.5"
    >
      <div data-answer-model className="animate-keyfade-eyebrow flex h-6 items-center font-mono text-[10.5px] text-octo-mute">
        {modelDisplayName(model)}
      </div>

      <div data-answer-body className="animate-keyfade-body text-[14px] leading-[1.6] text-octo-ivory">
        <ChatMarkdown text={content} onOpenInEditor={onOpenInEditor} />
      </div>

      {(inputTokens != null || outputTokens != null) && (
        <div
          className="animate-keyfade-body font-mono text-[10.5px] text-octo-mute"
          title="Last prompt size · share of it served from the prompt cache · answer tokens · this turn's cost"
        >
          {usageFooter(message)}
        </div>
      )}
      {actions}
    </article>
  );
}
