import type { ReactNode } from "react";
import { X } from "lucide-react";
import { IconAction } from "./Button";
import { SHEET_FOOT, SHEET_HEAD, SHEET_HEADLINE, SHEET_KEYS, SHEET_LEAD } from "../../lib/sheetStyles";

/**
 * The parts of a sheet (Atelier, refined, #1352, spec §3.6; the classes are
 * in `lib/sheetStyles.ts`). The frame itself is `SHEET_FRAME` on the element
 * inside a `ModalShell`, so a sheet keeps its own width, height and scroll.
 */

/** A sheet's head: what it is about at the left (a label, a chip, a step
 *  index), Close at the right. Close is left out without `onClose`, and
 *  takes `closeReason` while it can't be used (an install in flight). */
export function SheetHead({
  children,
  onClose,
  closeReason,
  closeLabel = "Close  Esc",
}: {
  children?: ReactNode;
  onClose?: () => void;
  closeReason?: string | null;
  closeLabel?: string;
}) {
  return (
    <div className={SHEET_HEAD}>
      {children}
      <span className="flex-1" />
      {onClose && <IconAction icon={X} label={closeLabel} onClick={onClose} disabledReason={closeReason} />}
    </div>
  );
}

/** A sheet's one headline (serif 24) and its one sans line. */
export function SheetTitle({ title, lead, id }: { title: ReactNode; lead?: ReactNode; id?: string }) {
  return (
    <>
      <h2 id={id} className={SHEET_HEADLINE}>
        {title}
      </h2>
      {lead && <p className={SHEET_LEAD}>{lead}</p>}
    </>
  );
}

/** A sheet's foot: the key hints at the left, the actions at the right. */
export function SheetFoot({ keys, children }: { keys?: ReactNode; children: ReactNode }) {
  return (
    <div className={SHEET_FOOT}>
      {keys && <span className={SHEET_KEYS}>{keys}</span>}
      <span className="flex-1" />
      {children}
    </div>
  );
}
