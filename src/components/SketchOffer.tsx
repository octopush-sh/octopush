import { useEffect, useState, type RefObject } from "react";
import { isModalOpen } from "./ModalShell";
import { Button } from "./controls/Button";
import { Reveal } from "./primitives/Reveal";
import { ipc } from "../lib/ipc";
import { useSketchOfferStore } from "../stores/sketchOfferStore";

/** How often an offer that waits looks whether the Companion is free. */
const LOOK_MS = 1_000;

/** Whether the offer to make this sketch a project (#1950) is on screen.
 *  `sketchId` is the sketch whose Talk Companion is, null for any other view.
 *  While the pointer or the keyboard is in the `companion`, or a dialog is
 *  open, it waits: what slides in would move what the person is about to press,
 *  or the button the dialog came from. Shown once, it
 *  isn't made again in another launch, whatever the answer. */
export function useSketchOffer(sketchId: string | null, companion: RefObject<HTMLElement | null>) {
  const waiting = useSketchOfferStore((s) => !!sketchId && !!s.waiting[sketchId]);
  const [shown, setShown] = useState<string | null>(null);
  useEffect(() => {
    if (!sketchId || !waiting || shown === sketchId) return;
    const show = () => {
      const el = companion.current;
      if (!el || isModalOpen() || el.matches(":hover") || el.contains(document.activeElement)) return;
      setShown(sketchId);
      void ipc.sketchOffered(sketchId).catch(() => {});
    };
    show();
    const look = setInterval(show, LOOK_MS);
    return () => clearInterval(look);
  }, [sketchId, waiting, shown, companion]);
  return { shown: !!sketchId && shown === sketchId, open: waiting && shown === sketchId };
}

/** The offer itself, at the top of a sketch's Talk Companion: the foot's button,
 *  moved up under a line that says why. Its words stay while it closes. */
export function SketchOffer({ shown, open, onMakeProject, onNotNow }: { shown: boolean; open: boolean; onMakeProject: () => void; onNotNow: () => void }) {
  return (
    <Reveal open={open}>
      {shown && (
        <div data-tour="sketch-offer" className="px-3.5 pb-[22px] pt-1">
          <p role="status" className="m-0 mb-2.5 text-[12.5px] leading-[1.5] text-octo-sage">
            This sketch is becoming a project. Nothing moves.
          </p>
          <Button variant="ceremonial" onClick={onMakeProject} className="w-full">
            Make it a project
          </Button>
          <div className="mt-1.5 flex justify-end">
            <Button size="sm" onClick={onNotNow} title="Keep it a sketch. “Make it a project” stays at the foot of the Companion.">
              Not now
            </Button>
          </div>
        </div>
      )}
    </Reveal>
  );
}
