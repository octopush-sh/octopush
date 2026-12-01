import { capSentence, type CapStanding } from "../../lib/budgetCaps";
import { formatUsd } from "../../lib/cost";
import { Button } from "../controls/Button";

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
 * anyway". Information, not an alarm: sage text, two quiet buttons (Atelier,
 * refined, #1352), no rouge and no card in the canvas.
 */
export function BudgetCapLine({ cap, armed, onRaise, onSendAnyway }: Props) {
  return (
    <div
      role="status"
      data-tour="talk-budget-cap"
      className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1 pb-2 text-[12.5px] text-octo-sage"
    >
      <span
        className="min-w-0"
        title={cap ? `${formatUsd(cap.spentUsd)} spent of ${formatUsd(cap.limitUsd)}` : undefined}
      >
        {cap ? capSentence(cap) : "A budget cap is spent."}
      </span>
      <span className="ml-auto flex items-center gap-1">
        {onRaise && (
          <Button variant="quiet" onClick={onRaise}>
            Raise the cap
          </Button>
        )}
        {armed ? (
          <span className="px-2.5 text-[12px] text-octo-mute">Your next turn sends anyway.</span>
        ) : (
          <Button variant="quiet" onClick={onSendAnyway}>
            Send this turn anyway
          </Button>
        )}
      </span>
    </div>
  );
}
