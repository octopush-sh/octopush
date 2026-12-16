/**
 * The Talk composer's room (#1714): how tall the draft is. Pure; the tokens
 * are `composerRoom` in `lib/tokens.ts` (mirrors `--composer-*`).
 *
 * - **Fits the draft** (no height chosen): the draft grows with its text from
 *   one line up to `autoShare` of the canvas's height, then scrolls inside,
 *   and goes back to one line once it is sent.
 * - **A chosen height**: dragged on the card's top edge (or ↑ / ↓ on it),
 *   from one line to `maxShare` of the canvas; the text scrolls inside.
 *   Double-click goes back to fitting the draft.
 * - **A seeded brief** (Test this ticket, a hand-off) opens readable: at
 *   least as tall as fitting it would make it, until it is sent, emptied or
 *   the person resizes.
 */
import { composerRoom } from "./tokens";

/** One line: the draft's floor, in px. */
export const COMPOSER_MIN_PX = parseInt(composerRoom.minH, 10);
const AUTO_SHARE = Number(composerRoom.autoShare);
const MAX_SHARE = Number(composerRoom.maxShare);
const SHEET_SHARE = Number(composerRoom.sheetShare);

/** ↑ / ↓ on the focused handle move it by this share of the canvas, and by
 *  `FINE_STEP` with ⇧ (as the Talk seat's divider moves). */
const STEP = 0.05;
const FINE_STEP = 0.01;

/** Where fitting the draft stops growing: the auto share of the canvas,
 *  never under one line. */
export function autoCap(canvasH: number): number {
  return Math.max(COMPOSER_MIN_PX, Math.round(canvasH * AUTO_SHARE));
}

/** The tallest a chosen height may be: the max share of the canvas. */
export function manualMax(canvasH: number): number {
  return Math.max(COMPOSER_MIN_PX, Math.round(canvasH * MAX_SHARE));
}

/** A chosen height, held between one line and the max share. */
export function clampManual(px: number, canvasH: number): number {
  return Math.round(Math.min(manualMax(canvasH), Math.max(COMPOSER_MIN_PX, px)));
}

/** The draft's height: `content` is its text's height (its `scrollHeight`
 *  at `height: auto`), `manual` the height chosen (null: fit the draft),
 *  `brief` whether a seeded brief is open to be read. */
export function roomHeight({
  content,
  manual,
  canvasH,
  brief = false,
}: {
  content: number;
  manual: number | null;
  canvasH: number;
  brief?: boolean;
}): number {
  const fitted = Math.min(autoCap(canvasH), Math.max(COMPOSER_MIN_PX, Math.round(content)));
  if (manual === null) return fitted;
  const chosen = clampManual(manual, canvasH);
  return brief ? Math.max(chosen, fitted) : chosen;
}

/** The step ↑ / ↓ take on the handle, in px. */
export function resizeStep(canvasH: number, fine: boolean): number {
  return Math.max(1, Math.round(canvasH * (fine ? FINE_STEP : STEP)));
}

/** The expanded draft's size: the canvas's width and most of its height,
 *  inside the window (the sheet's scrim keeps 24px around it). */
export function sheetSize(canvas: { w: number; h: number }, win: { w: number; h: number }): { w: number; h: number } {
  return {
    w: Math.round(Math.max(320, Math.min(canvas.w, win.w - 48))),
    h: Math.round(Math.max(240, Math.min(canvas.h * SHEET_SHARE, win.h - 48))),
  };
}

/** A height worth keeping (a stored one is read through this): a finite
 *  number of pixels, at least one line. */
export function isRoomHeight(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= COMPOSER_MIN_PX;
}

/** The share of the canvas a height is, in whole percent (the handle's
 *  `aria-valuenow`). */
export function sharePercent(px: number, canvasH: number): number {
  return canvasH > 0 ? Math.round((px / canvasH) * 100) : 0;
}

/** ⌘⌥E: expand the draft (or, expanded, return to the composer). The
 *  physical key: Option turns `e` into a dead key on macOS. A held key's
 *  repeats don't count. ⌘⇧E is Review's "reveal in tree". */
export function isExpandChord(
  e: Pick<KeyboardEvent, "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "repeat" | "key" | "code">,
): boolean {
  if (!e.metaKey || e.ctrlKey || !e.altKey || e.shiftKey || e.repeat) return false;
  return e.code === "KeyE" || e.key === "e" || e.key === "E";
}
