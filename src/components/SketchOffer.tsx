import { useEffect, useState, type RefObject } from "react";
import { isModalOpen } from "./ModalShell";
import { Button } from "./controls/Button";
import { Reveal } from "./primitives/Reveal";
import { ipc } from "../lib/ipc";
import { useSketchOfferStore } from "../stores/sketchOfferStore";

/** How often an offer that waits looks whether the Companion is free. */
const LOOK_MS = 1_000;

/** The offer to make this sketch a project (#1950): `open` while it is on
 *  screen, and `shownFor`, the last sketch it came up in. `sketchId` is the
 *  sketch whose Talk Companion is on screen, null for any other view. It waits
 *  while the pointer or the keyboard is in the `companion`, or a dialog is open:
 *  what slides in would move what the person is about to press, or the button
 *  the dialog came from. It waits while the `body` is scrolled too, since it
 *  would come up above what is seen. Shown once, it isn't made again in another
 *  launch, whatever the answer. */
export function useSketchOffer(sketchId: string | null, companion: RefObject<HTMLElement | null>, body: RefObject<HTMLElement | null>) {
  const waiting = useSketchOfferStore((s) => !!sketchId && !!s.waiting[sketchId]);
  const [shownFor, setShownFor] = useState<string | null>(null);
  useEffect(() => {
    if (!sketchId || !waiting || shownFor === sketchId) return;
    const show = () => {
      const el = companion.current;
      if (!el || isModalOpen() || el.matches(":hover") || el.contains(document.activeElement)) return;
      if ((body.current?.scrollTop ?? 0) > 0) return;
      setShownFor(sketchId);
      void ipc.sketchOffered(sketchId).catch(() => {});
    };
    show();
    const look = setInterval(show, LOOK_MS);
    return () => clearInterval(look);
  }, [sketchId, waiting, shownFor, companion, body]);
  return { shownFor, open: waiting && shownFor === sketchId };
}

const LINE = "This sketch is becoming a project. Nothing moves.";

interface Props {
  /** It came up in the project on screen: its words stay while it closes. */
  shown: boolean;
  open: boolean;
  onMakeProject?: () => void;
  /** `focused`: "Not now" had the keyboard when it was pressed. */
  onNotNow: (focused: boolean) => void;
}

/** The offer itself, at the top of Talk's Companion: the foot's button, moved up
 *  under a line that says why. It is always there, closed, so it glides shut
 *  when the sketch becomes a project, and so a screen reader hears its line:
 *  a live region has to be there before its words are. */
export function SketchOffer({ shown, open, onMakeProject, onNotNow }: Props) {
  return (
    <>
      <p role="status" className="sr-only">
        {open ? LINE : ""}
      </p>
      <Reveal open={open}>
        {shown && (
          <div data-tour="sketch-offer" className="px-3.5 pb-[22px] pt-1">
            <p aria-hidden className="m-0 mb-2.5 text-[12.5px] leading-[1.5] text-octo-sage">
              {LINE}
            </p>
            <Button variant="ceremonial" onClick={onMakeProject} className="w-full">
              Make it a project
            </Button>
            <div className="mt-1.5 flex justify-end">
              {/* Pressed with the mouse it takes no focus: the person may be
                  typing in the composer, and goes on there. */}
              <Button
                size="sm"
                onMouseDown={(e) => e.preventDefault()}
                onClick={(e) => onNotNow(e.currentTarget === document.activeElement)}
                title="Keep it a sketch. “Make it a project” stays at the foot of the Companion."
              >
                Not now
              </Button>
            </div>
          </div>
        )}
      </Reveal>
    </>
  );
}
