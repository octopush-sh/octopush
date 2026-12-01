import { SquareTerminal } from "lucide-react";
import { tourId } from "../../lib/tour/ids";
import { OctoMark } from "../icons/OctoMark";
import { Button } from "../controls/Button";

/**
 * Run with no session (Atelier, refined, #1352, spec §4.2): the Octo, one
 * serif headline, one sans line and the surface's one everyday primary, an
 * ink **Open terminal**. Opening a terminal starts something small and
 * ordinary, so it is not a ceremonial CTA.
 */
export function RunEmptyState({ onStart }: { onStart: () => Promise<void> | void }) {
  return (
    <div
      data-testid="run-empty"
      className="octo-fade-in flex h-full flex-col items-center justify-center gap-2.5 px-8 text-center"
    >
      <OctoMark size={44} state="idle" />
      <h1 className="m-0 mt-1 font-serif text-[26px] font-medium leading-[1.2] tracking-[-0.01em] text-octo-ivory">
        Start a new terminal.
      </h1>
      <p className="m-0 max-w-[440px] text-[13px] leading-[1.5] text-octo-sage">
        It opens in this mission's worktree. Keep several sessions, switch between them, or set them side by side.
      </p>
      <Button variant="ink" icon={SquareTerminal} tour={tourId("run-empty-open")} className="mt-2" onClick={() => onStart()}>
        Open terminal
      </Button>
    </div>
  );
}
