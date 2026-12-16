/**
 * Bring a textarea's caret into view, explicitly (#1717). `setSelectionRange`
 * after a `focus({ preventScroll: true })` doesn't scroll the field to the
 * caret in WebKit, so a draft opened, returned to or seeded mid-text could
 * show its caret off screen. The caret's line is measured on a hidden mirror
 * of the field (same width, padding, font and wrapping), then the field
 * scrolls the least it can to show that line whole.
 */

/** The caret's line, in px from the top of the field's content (its
 *  padding included), and the field's view of it. */
export interface CaretBox {
  top: number;
  bottom: number;
}
export interface FieldView {
  scrollTop: number;
  clientHeight: number;
  padTop: number;
  padBottom: number;
}

/** The scroll offset that shows the caret's line whole, moving as little as
 *  it can: unchanged when the line is already in view. Pure. */
export function scrollTopForCaret(caret: CaretBox, view: FieldView): number {
  const above = caret.top - view.padTop;
  if (above < view.scrollTop) return Math.max(0, above);
  // A field with no height yet (not laid out) has no view to fit into.
  if (view.clientHeight <= 0) return view.scrollTop;
  const below = caret.bottom + view.padBottom - view.clientHeight;
  if (below > view.scrollTop) return Math.max(0, below);
  return view.scrollTop;
}

const COPIED = [
  "fontFamily",
  "fontSize",
  "fontWeight",
  "fontStyle",
  "letterSpacing",
  "lineHeight",
  "textTransform",
  "wordSpacing",
  "textIndent",
  "tabSize",
  "paddingTop",
  "paddingRight",
  "paddingBottom",
  "paddingLeft",
] as const;

const px = (v: string) => parseFloat(v) || 0;

/** Where the line holding `pos` sits in the field's content. */
export function measureCaret(ta: HTMLTextAreaElement, pos: number): CaretBox {
  const cs = window.getComputedStyle(ta);
  const mirror = document.createElement("div");
  for (const key of COPIED) mirror.style[key] = cs[key];
  Object.assign(mirror.style, {
    position: "absolute",
    visibility: "hidden",
    top: "0",
    left: "-99999px",
    boxSizing: "border-box",
    // The field's inner width: its padding in, its scrollbar out.
    width: `${ta.clientWidth}px`,
    border: "0",
    whiteSpace: "pre-wrap",
    overflowWrap: "break-word",
    wordBreak: "normal",
  });
  mirror.textContent = ta.value.slice(0, pos);
  const mark = document.createElement("span");
  mark.textContent = "​";
  mirror.appendChild(mark);
  document.body.appendChild(mirror);
  const top = mark.offsetTop;
  const lineHeight = px(cs.lineHeight) || px(cs.fontSize) * 1.5 || mark.offsetHeight;
  mirror.remove();
  return { top, bottom: top + lineHeight };
}

/** Scroll `ta` so the caret (its selection's end, or `pos`) is in view. */
export function scrollCaretIntoView(ta: HTMLTextAreaElement, pos: number = ta.selectionEnd ?? 0): void {
  const cs = window.getComputedStyle(ta);
  ta.scrollTop = scrollTopForCaret(measureCaret(ta, pos), {
    scrollTop: ta.scrollTop,
    clientHeight: ta.clientHeight,
    padTop: px(cs.paddingTop),
    padBottom: px(cs.paddingBottom),
  });
}
