import { useEffect } from "react";
import { isModalOpen } from "../ModalShell";

/** A stop of the keyboard focus: a hunk, or (`hunkIdx` -1) the card of a file
 *  with no hunk, a binary's, so `v`, Space and `o` still have a file to act on. */
export interface FlatHunk { fileIdx: number; hunkIdx: number; }

/** The focus stops of a diff, in reading order. */
export function focusStops(files: { hunks: unknown[] }[]): FlatHunk[] {
  return files.flatMap((f, fi) =>
    f.hunks.length === 0 ? [{ fileIdx: fi, hunkIdx: -1 }] : f.hunks.map((_, hi) => ({ fileIdx: fi, hunkIdx: hi })),
  );
}
export type NavKey = "j" | "k" | "]" | "[";

export function nextFocus(flat: FlatHunk[], current: number, key: NavKey): number {
  if (flat.length === 0) return -1;
  const cur = Math.max(0, Math.min(current, flat.length - 1));
  if (key === "j") return Math.min(cur + 1, flat.length - 1);
  if (key === "k") return Math.max(cur - 1, 0);
  const curFile = flat[cur]?.fileIdx ?? 0;
  if (key === "]") { const i = flat.findIndex(f => f.fileIdx > curFile); return i === -1 ? cur : i; }
  // "["
  const firstOfCur = flat.findIndex(f => f.fileIdx === curFile);
  if (firstOfCur > 0) { const prevFile = flat[firstOfCur - 1].fileIdx; return flat.findIndex(f => f.fileIdx === prevFile); }
  return cur;
}

export interface DiffKeyboardActions {
  accept: () => void; reject: () => void; acceptFile: () => void;
  toggleViewed: () => void; open: () => void; why: () => void;
  /** `m`: "Ask for a change" on the focused hunk (#956). */
  comment?: () => void;
  toggleCollapse: () => void; focusFilter: () => void; focusCommit: () => void; toggleHelp: () => void;
}

export function useDiffKeyboard(opts: {
  enabled: boolean; flat: FlatHunk[]; focused: number;
  setFocused: (n: number) => void; actions: DiffKeyboardActions; containerRef: React.RefObject<HTMLElement | null>;
}) {
  const { enabled, flat, focused, setFocused, actions, containerRef } = opts;
  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      // Under a dialog the focus can be on the page, and `x` rejects a hunk.
      if (isModalOpen()) return;
      const el = containerRef.current;
      // Only act when focus is within the diff container (or on body, i.e. nothing else grabbed it).
      if (!el || (!el.contains(document.activeElement) && document.activeElement !== document.body)) return;
      const target = e.target as HTMLElement | null;
      // A field takes its keys; a slider (an image's swipe) only needs ← and →.
      const typing = target?.tagName === "TEXTAREA" || (target?.tagName === "INPUT" && (target as HTMLInputElement).type !== "range");
      if (typing) return;
      const k = e.key;
      const navMap: Record<string, NavKey> = { j: "j", ArrowDown: "j", k: "k", ArrowUp: "k", "]": "]", "[": "[" };
      if (k in navMap) { e.preventDefault(); setFocused(nextFocus(flat, focused, navMap[k])); return; }
      const map: Record<string, () => void> = {
        a: actions.accept, x: actions.reject, A: actions.acceptFile, v: actions.toggleViewed,
        o: actions.open, w: actions.why, " ": actions.toggleCollapse, "/": actions.focusFilter,
        c: actions.focusCommit, "?": actions.toggleHelp,
        ...(actions.comment && { m: actions.comment }),
      };
      if (k in map) { e.preventDefault(); map[k](); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [enabled, flat, focused, setFocused, actions, containerRef]);
}
