import { capSentence, type CapStanding } from "../../lib/budgetCaps";
import { formatUsd } from "../../lib/cost";

interface Props {
  /** The cap that blocks; `null` when the backend named one Talk can't read. */
  cap: CapStanding | null;
  /** The next turn is already set to send past the cap. */
  armed: boolean;
  /** Open Settings › Budgets. Without it the action is left out. */
  onRaise?: () => void;
  onSendAnyway: () => void;
}

/**
 * The quiet line beside the Composer while a budget cap blocks Talk (#1309):
 * the scope and the amount that block, "Raise the cap" and "Send this turn
 * anyway". Information, not an alarm: sage text, the one brass action, no
 * rouge and no card in the canvas.
 */
export function BudgetCapLine({ cap, armed, onRaise, onSendAnyway }: Props) {
  return (
    <div
      role="status"
      data-tour="talk-budget-cap"
      className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-1 pb-2 text-[12px] text-octo-sage"
    >
      <span
        className="min-w-0"
        title={cap ? `${formatUsd(cap.spentUsd)} spent of ${formatUsd(cap.limitUsd)}` : undefined}
      >
        {cap ? capSentence(cap) : "A budget cap is spent."}
      </span>
      <span className="ml-auto flex items-baseline gap-3">
        {onRaise && (
          <button
            type="button"
            onClick={onRaise}
            className="rounded font-serif text-[13px] text-octo-brass transition-colors hover:text-octo-ivory focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-octo-brass"
          >
            Raise the cap
          </button>
        )}
        {armed ? (
          <span className="font-mono text-[10px] text-octo-mute">your next turn sends anyway</span>
        ) : (
          <button
            type="button"
            onClick={onSendAnyway}
            className="rounded font-serif text-[13px] text-octo-sage transition-colors hover:text-octo-ivory focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-octo-brass"
          >
            Send this turn anyway
          </button>
        )}
      </span>
    </div>
  );
}
