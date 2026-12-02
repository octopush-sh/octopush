// OverlayRoom — the full-screen transient "room" shell shared by app-scoped
// overlay surfaces (Settings, Mission Control). A room is NOT a dialog: it
// frames a destination, not an interruption, so it deliberately does not use
// ModalShell. It provides the canonical container (onyx + brass-faint radial
// wash, z-40 beneath ModalShell's z-50 so dialogs stack on top) and the
// capture-phase Escape handling with its two subtleties: defer to any
// ModalShell stacked on top, and never hijack Escape from a focused field.
// Its header is `RoomHeader` (below): the window controls' room and the
// window's drag region, as the window bar has them (#1402).
import { useEffect } from "react";
import { Button } from "../controls/Button";
import { isModalOpen } from "../ModalShell";
import { WINDOW_CONTROLS_ROOM } from "../../lib/windowControls";

interface Props {
  onClose: () => void;
  ariaLabel: string;
  children: React.ReactNode;
  /** Default true. False leaves Escape to the room's content, for a room
   *  whose content holds popovers that must take Escape first (New project's
   *  genesis desk: its facts listen on `document`, after this window-level
   *  capture listener would already have closed the room). */
  closeOnEscape?: boolean;
}

/** Mounted-room stack so Escape only dismisses the topmost (most recently
 *  opened) room when rooms are stacked (e.g. Mission Control over Settings),
 *  instead of both at once — `stopPropagation` cannot stop other listeners on
 *  the same target (window), so ordering has to be explicit. Mirrors
 *  ModalShell's escStack. */
const roomStack: symbol[] = [];

export function OverlayRoom({ onClose, ariaLabel, children, closeOnEscape = true }: Props) {
  // Esc closes the room. Registered in the capture phase and consuming the
  // event so it never reaches the webview/OS — otherwise, in a maximized
  // (macOS full-screen) window, Escape would exit full-screen instead.
  useEffect(() => {
    if (!closeOnEscape) return;
    const id = Symbol("overlay-room");
    roomStack.push(id);
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (isModalOpen()) return; // a dialog on top handles its own Escape
      if (roomStack[roomStack.length - 1] !== id) return; // not the top room
      e.preventDefault();
      // If focus is in a field, let that field's own Escape run (e.g. cancel
      // an inline edit) and leave the room open — don't hijack it.
      const target = e.target;
      if (
        target instanceof Element &&
        target.closest("input, textarea, select, [contenteditable]:not([contenteditable='false'])")
      ) {
        return;
      }
      // Also stop any OTHER window listeners (a room below) from acting on
      // this same press — one Escape peels exactly one room.
      e.stopImmediatePropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      const idx = roomStack.indexOf(id);
      if (idx !== -1) roomStack.splice(idx, 1);
    };
  }, [onClose, closeOnEscape]);

  return (
    <div
      className="absolute inset-0 z-40 flex flex-col bg-octo-bg octo-fade-in"
      data-tauri-drag-region
      role="region"
      aria-label={ariaLabel}
      style={{
        // --brass-faint is the accent at 4% alpha, re-derived per theme by
        // themeStore — so the wash follows the active palette.
        background:
          "radial-gradient(ellipse at 20% 10%, var(--brass-faint), transparent 50%), var(--color-octo-onyx)",
      }}
    >
      {children}
    </div>
  );
}

/** A room's header line (#1402). A room covers the window bar, so its header
 *  takes the bar's place at the top of the window and does the bar's two
 *  jobs there: it leaves the traffic lights their room on the left
 *  (`WINDOW_CONTROLS_ROOM`, the class the bar's left track takes) on a
 *  `--bar-h` line, which holds the lights (see lib/windowControls.ts for
 *  what their position guarantees), and it drags the window from
 *  any point but its controls (`data-tauri-drag-region="deep"`: Tauri leaves
 *  buttons, links, inputs, tabs and focusable elements to their clicks).
 *  Nothing inside may carry a bare or `"true"` value, which would stop the
 *  deep region for its subtree; selectable text (a command to copy) goes
 *  below the header, not in it.
 *
 *  A flex row; callers add their gap and right padding. A header that wraps
 *  (`flex-wrap`) keeps each line at `--bar-h` by giving its items that
 *  height, so its first line is the bar's line, the one the lights are on. */
export function RoomHeader({ className = "", children }: { className?: string; children: React.ReactNode }) {
  return (
    <header
      data-tauri-drag-region="deep"
      data-room-header=""
      className={`flex min-h-[var(--bar-h)] shrink-0 items-center ${WINDOW_CONTROLS_ROOM} ${className}`}
    >
      {children}
    </header>
  );
}

/** The canonical room-dismiss affordance (Atelier, refined, #1352): a quiet
 *  button reading `Esc` (mono, mute) and "Close", at the header's right, as
 *  Settings has it. Callers own its placement (pass `ml-auto` when it's the
 *  only right-aligned item; omit it inside an already right-aligned cluster). */
export function RoomClose({
  onClose,
  label,
  className = "",
}: {
  onClose: () => void;
  label: string;
  className?: string;
}) {
  return (
    <Button variant="quiet" onClick={onClose} aria-label={label} title={`${label} (Esc)`} className={className}>
      <kbd className="font-mono text-[10.5px] font-normal text-octo-mute">Esc</kbd>
      Close
    </Button>
  );
}
