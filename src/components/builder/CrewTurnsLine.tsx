import { useRef } from "react";
import type { CrewTurn } from "../../hooks/useCrewTurns";
import { Button } from "../controls/Button";
import { Reveal } from "../primitives/Reveal";
import { StatusLine } from "../StatusLine";
import { tourId } from "../../lib/tour/ids";

/** The builder's line for branches that will take turns (#1944): the first
 *  one, which opens to the rest, and beside it, when a switch settles it, the
 *  author's word as a button. It turns Side by side on for the stages the
 *  line names. */
export function CrewTurnsLine({ turns, onSideBySide }: { turns: CrewTurn[]; onSideBySide: (ids: string[]) => void }) {
  // What it said stays while the line folds away.
  const last = useRef(turns);
  if (turns.length > 0) last.current = turns;
  const [first, ...more] = last.current;
  return (
    <Reveal open={turns.length > 0}>
      {first && (
        <div data-tour="builder-turns" className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-octo-hairline-soft px-6 py-2">
          <StatusLine
            role="status"
            text={[more.length > 0 ? `${first.text} (+${more.length} more)` : first.text, ...more.map((t) => t.text)].join("\n")}
            lines={4}
            summary
            box="min-w-[240px] flex-1"
            className="text-[12.5px] leading-snug text-octo-warning"
          />
          {first.mark && (
            <Button variant="quiet" className="ml-auto" tour={tourId("builder-turns-side-by-side")} onClick={() => onSideBySide(first.ids)}>
              Their files don&apos;t clash: run them side by side
            </Button>
          )}
        </div>
      )}
    </Reveal>
  );
}
