import { useEffect, useRef, useState, type CSSProperties } from "react";
import { X, ZoomIn } from "lucide-react";
import { ModalShell } from "../ModalShell";
import { Button, IconAction } from "../controls/Button";
import { MidTruncate } from "../primitives/MidTruncate";
import { ImageVersions, ImageViewControl, isDrawn, type Side, type Told } from "./ImageVersions";
import type { BinaryChange } from "../../lib/binaryChange";
import { SHEET_FRAME, SHEET_HEAD } from "../../lib/sheetStyles";
import type { ImageView } from "../../stores/reviewPrefsStore";

/** The sheet clears the window bar, where macOS draws its traffic lights; its
 *  head and its edge are the rest that isn't the stage's. */
const SHEET_HEIGHT = "calc(100vh - 96px)";
const STAGE = { "--stage": "calc(100vh - 96px - 54px)" } as CSSProperties;

interface Props {
  path: string;
  /** Its dimensions and size, old → new. */
  facts: string;
  change: BinaryChange;
  old: Side | null;
  now: Side | null;
  view: ImageView;
  told: Told;
  onView: (next: ImageView) => void;
  onClose: () => void;
  /** Opens the working copy in the editor, when that is a version shown. */
  onOpen?: () => void;
}

/** A changed image at the window's size (#1890), to read what a card is too
 *  narrow for: the same versions, already loaded, the same two views, and
 *  their actual size. */
export function ImageSheet({ path, facts, change, old, now, view, told, onView, onClose, onOpen }: Props) {
  const [actual, setActual] = useState(false);
  const sheet = useRef<HTMLDivElement>(null);
  // The divider goes while a changed file is read again. If it had the focus,
  // the dialog takes it, so Tab and the keys stay inside.
  useEffect(() => {
    if (document.activeElement === document.body) sheet.current?.closest<HTMLElement>("[role=dialog]")?.focus({ preventScroll: true });
  });
  // On the swipe a drag moves the divider.
  const swipe = view === "swipe" && isDrawn(old) && isDrawn(now);
  return (
    <ModalShell onClose={onClose} ariaLabel={`${path}, ${facts}`}>
      <div ref={sheet} className={`${SHEET_FRAME} flex w-[calc(100vw-48px)] flex-col`} style={{ height: SHEET_HEIGHT }}>
        <div className={SHEET_HEAD}>
          <span title={path} className="flex min-w-0 flex-1 font-mono text-[12.5px] text-octo-ivory">
            <MidTruncate text={path} tail={path.length - path.lastIndexOf("/")} />
          </span>
          <span className="octo-tabular flex-none font-mono text-[11.5px] text-octo-sage">{facts}</span>
          {isDrawn(old) && isDrawn(now) && <ImageViewControl view={view} onChange={onView} />}
          <IconAction
            icon={ZoomIn}
            label={`Actual size: scroll ${swipe ? "" : "or drag "}to move around`}
            pressed={actual}
            onClick={(e) => {
              setActual((a) => !a);
              // A click leaves ← → with the swipe's divider; the keyboard keeps its place.
              if (e.detail) e.currentTarget.closest("[role=dialog]")?.querySelector<HTMLElement>(".octo-swipe")?.focus({ preventScroll: true });
            }}
          />
          {onOpen && <Button variant="ghost" size="sm" onClick={() => { onClose(); onOpen(); }}>Open in the editor</Button>}
          <IconAction icon={X} label="Close  Esc" onClick={onClose} />
        </div>
        <div className="min-h-0 flex-1 bg-octo-well p-3" style={STAGE}>
          <ImageVersions change={change} old={old} now={now} view={view} told={told} actual={actual} autoFocus />
        </div>
      </div>
    </ModalShell>
  );
}
