import { create } from "zustand";
import { persist } from "zustand/middleware";

/**
 * The terminal's ground (Atelier, refined, #1352, spec §3.11): `theme` paints
 * a session's terminal on the theme's own `terminal_bg` (today's behaviour,
 * and the default); `other` paints it on the theme's other ground — its text
 * as the ground and its background as the ink, light under a dark theme and
 * dark under a light one — with an ink set solved for that ground
 * (`lib/xtermTheme.ts` · `otherGroundPalette`).
 *
 * It changes xterm alone: the Run card's head and a split's pane labels stay on
 * the theme. One choice for every session, kept on this Mac (`localStorage`,
 * like the editor and Review preferences); nothing is stored on the backend.
 */
export type TerminalGround = "theme" | "other";

export const TERMINAL_GROUNDS: readonly TerminalGround[] = ["theme", "other"];

export function isTerminalGround(v: unknown): v is TerminalGround {
  return typeof v === "string" && (TERMINAL_GROUNDS as readonly string[]).includes(v);
}

interface TerminalPrefsState {
  ground: TerminalGround;
  setGround: (ground: TerminalGround) => void;
  /** Switch to the other ground: the card head's toggle. */
  toggleGround: () => void;
}

export const useTerminalPrefs = create<TerminalPrefsState>()(
  persist(
    (set) => ({
      ground: "theme",
      setGround: (ground) => {
        if (isTerminalGround(ground)) set({ ground });
      },
      toggleGround: () => set((s) => ({ ground: s.ground === "theme" ? "other" : "theme" })),
    }),
    {
      name: "octo-terminal-prefs",
      partialize: (s) => ({ ground: s.ground }),
      // A hand-edited or future-build value reads as the default, never as a
      // ground xterm has no palette for.
      merge: (persisted, current) => {
        const { ground } = (persisted ?? {}) as { ground?: unknown };
        return { ...current, ground: isTerminalGround(ground) ? ground : current.ground };
      },
    },
  ),
);
