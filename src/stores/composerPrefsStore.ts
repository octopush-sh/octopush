import { create } from "zustand";
import { persist } from "zustand/middleware";
import { ipc } from "../lib/ipc";
import { isRoomHeight } from "../lib/composerRoom";

/** The Talk composer's chosen height (#1714), persisted in localStorage with
 *  the other UI preferences. One per window (by its Tauri label), so a second
 *  window never takes the main window's. A window with no entry fits the
 *  draft, which is also how a store written before #1714, or an entry that
 *  isn't a height, reads. */
interface ComposerPrefsState {
  /** The draft's chosen height in px, by window label. Absent: fit the draft. */
  heightByWindow: Record<string, number>;
  /** Set a window's height; null goes back to fitting the draft. */
  setHeight: (windowLabel: string, px: number | null) => void;
}

/** Keep only entries that are heights: anything else (a hand-edited or
 *  future value) reads as fitting the draft. */
function sanitize(v: unknown): Record<string, number> {
  if (!v || typeof v !== "object" || Array.isArray(v)) return {};
  return Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([, px]) => isRoomHeight(px))) as Record<
    string,
    number
  >;
}

export const useComposerPrefs = create<ComposerPrefsState>()(
  persist(
    (set) => ({
      heightByWindow: {},
      setHeight: (windowLabel, px) =>
        set((s) => {
          const next = { ...s.heightByWindow };
          if (px === null || !isRoomHeight(px)) delete next[windowLabel];
          else next[windowLabel] = Math.round(px);
          return { heightByWindow: next };
        }),
    }),
    {
      name: "octo-composer-prefs",
      partialize: (s) => ({ heightByWindow: s.heightByWindow }),
      merge: (persisted, current) => ({
        ...current,
        heightByWindow: sanitize((persisted as { heightByWindow?: unknown } | null | undefined)?.heightByWindow),
      }),
    },
  ),
);

/** The label of the window this composer is in ("main" when it can't be
 *  read: outside Tauri, or a test's stand-in IPC). */
export function composerWindowKey(): string {
  try {
    const label = typeof ipc.currentWindowLabel === "function" ? ipc.currentWindowLabel() : null;
    return typeof label === "string" && label.length > 0 ? label : "main";
  } catch {
    return "main";
  }
}
