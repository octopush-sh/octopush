import { useMemo, useRef, type MouseEvent } from "react";

/** How far a press may travel and still be a click, in px. */
const CLICK_SLOP = 4;

/** Where the pointer went down, and the selection it found there. */
interface Press {
  x: number;
  y: number;
  ends: (Node | number | null)[];
}

const endsOf = (s: Selection | null) => (s ? [s.anchorNode, s.anchorOffset, s.focusNode, s.focusOffset] : []);

/**
 * For a clickable row that holds selectable text (#1898): letting go of a text
 * selection fires a `click` on the row, which must not act on it.
 *
 * Put `onMouseDown` on the row, and in its `onClick` return early when
 * `selected(e)`: this press selected text in the row, or landed on its
 * selectable text (`.octo-selectable`, under the text cursor), which is read,
 * not pressed, so a double-click there selects a word instead of opening the
 * row on its first click (#2000); the rest of the row is still the target. A
 * selection that was there before the press doesn't count: a press on
 * `user-select: none` ground leaves it on the screen, and that press is a
 * plain click.
 */
export function useSelectionGuard(): {
  onMouseDown: (e: MouseEvent) => void;
  selected: (e: MouseEvent) => boolean;
} {
  const press = useRef<Press | null>(null);
  return useMemo(
    () => ({
      // Runs before the press's own default action moves the selection.
      onMouseDown: (e) => {
        press.current = { x: e.clientX, y: e.clientY, ends: endsOf(window.getSelection()) };
      },
      selected: (e) => {
        const text = e.target instanceof Element ? e.target.closest(".octo-selectable") : null;
        if (text && text !== e.currentTarget && e.currentTarget.contains(text)) return true;
        const now = window.getSelection();
        if (!now || now.isCollapsed || now.rangeCount === 0 || now.toString() === "") return false;
        if (!now.getRangeAt(0).intersectsNode(e.currentTarget)) return false;
        const from = press.current;
        if (!from) return false;
        const moved = Math.hypot(e.clientX - from.x, e.clientY - from.y) >= CLICK_SLOP;
        return moved || endsOf(now).some((end, i) => end !== from.ends[i]);
      },
    }),
    [],
  );
}
