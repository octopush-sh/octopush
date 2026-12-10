import { useAttentionStore } from "../../stores/attentionStore";
import { claudeWaitingCopy, isClaudeFailure, STOPPED_BY_YOU } from "../../lib/claudeWaiting";
import { FadeSwap } from "../primitives/FadeSwap";

/**
 * A pane label's quiet "· waiting on permission" for a session on screen
 * that Claude Code's hooks say is blocked on the user (`waitingByTerminal`),
 * "· stopped: rate limit" when its turn ended on an API error, and "· stopped
 * by you" when the user stopped it (`stoppedByTerminal`). Mute mono; one
 * static brass dot when it needs the user — the label's only brass, no pulse
 * — and none for a turn the user stopped. Fades in and out with the mark.
 */
export function PaneWaiting({
  terminalId,
  tour,
  compact = false,
}: {
  terminalId: string | null;
  tour?: string;
  /** The 10px meta size of Run's split pane labels (Talk's seat keeps 11px). */
  compact?: boolean;
}) {
  const reason = useAttentionStore((s) => (terminalId ? s.waitingByTerminal[terminalId] : undefined));
  const stopped = useAttentionStore((s) => (terminalId ? terminalId in s.stoppedByTerminal : false));
  const text = reason ? claudeWaitingCopy(reason) : stopped ? STOPPED_BY_YOU : null;
  const title = !reason
    ? "You stopped Claude Code's turn in this session"
    : isClaudeFailure(reason)
      ? "Claude Code's turn stopped on an error in this session"
      : "Claude Code is waiting on you in this session";
  return (
    <FadeSwap swapKey={text ?? ""} className="flex shrink-0 items-center">
      {text && (
        <span
          data-testid="pane-waiting"
          data-tour={tour}
          title={title}
          className={`flex items-center gap-1.5 whitespace-nowrap font-mono tracking-[0.04em] text-octo-mute ${
            compact ? "text-[10px]" : "pl-2 text-[11px]"
          }`}
        >
          <span aria-hidden>·</span>
          {reason && <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full bg-octo-brass" />}
          {text}
        </span>
      )}
    </FadeSwap>
  );
}
