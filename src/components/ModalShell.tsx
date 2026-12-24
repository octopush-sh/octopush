import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

interface Props {
  /** Close handler (Escape, and backdrop click when closeOnBackdrop). */
  onClose: () => void;
  children: React.ReactNode;
  /** Vertical placement. "top" anchors near the top (command palettes). */
  align?: "center" | "top";
  /** Dismiss on backdrop click. Default true; set false for confirm dialogs. */
  closeOnBackdrop?: boolean;
  /** Extra classes for the panel wrapper (sizing/layout lives on the child;
   *  this is only the animated wrapper). */
  panelClassName?: string;
  /** Tailwind top padding for align="top" (e.g. "pt-[18vh]"). */
  topOffset?: string;
  /** Accessible label for the dialog. */
  ariaLabel?: string;
  /** The element that takes keyboard focus on open (a dialog's query input).
   *  Without it, the dialog itself does, unless a child already claimed it. */
  initialFocus?: React.RefObject<HTMLElement | null>;
  /** Let an inner layer keep an Escape it already handled (it called
   *  `preventDefault`: a menu or a picker opened from the sheet), so Escape
   *  closes the innermost thing first and the sheet stays open (spec §5). */
  yieldEscape?: boolean;
}

/**
 * Standard modal chrome: a tokenized backdrop + centered/top panel with the
 * app's entrance motion, Escape-to-close, and optional click-outside. The
 * canonical way to present a dialog (see CLAUDE.md motion rule / design-system).
 * The backdrop is `.octo-scrim` (Atelier, refined, #1352): the theme's
 * `--scrim` under a 6px blur, which drops under reduced motion. Under macOS
 * "Reduce transparency" the blur drops too and the scrim turns denser
 * (`--scrim-dense`): WKWebView doesn't support `prefers-reduced-transparency`,
 * so the core reads the setting into `data-reduce-transparency` on <html>
 * (#1355, lib/reduceTransparency.ts).
 */
const FOCUSABLE_SELECTOR =
  'a, button, input, textarea, select, [tabindex]:not([tabindex="-1"])';

/** Mounted-shell stack so Escape only dismisses the topmost (most recently
 *  opened) modal when dialogs are stacked, instead of all of them at once. */
const escStack: symbol[] = [];

/** True while at least one ModalShell is mounted. Full-screen overlays that run
 *  their own Escape handler (e.g. Settings) check this so Escape closes the
 *  dialog on top first, instead of the overlay underneath it. */
export function isModalOpen(): boolean {
  return escStack.length > 0;
}

export function ModalShell({
  onClose,
  children,
  align = "center",
  closeOnBackdrop = true,
  panelClassName = "",
  topOffset = "pt-[18vh]",
  ariaLabel,
  initialFocus,
  yieldEscape = false,
}: Props) {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const yieldRef = useRef(yieldEscape);
  yieldRef.current = yieldEscape;
  const dialogRef = useRef<HTMLDivElement | null>(null);
  // A drag that began on the panel (an image moved, text selected) and let go
  // over the backdrop ends in a click there: it isn't one on the backdrop.
  const pressedInside = useRef(false);
  // The element to hand focus back to on close. Captured at first render —
  // before React applies any child's `autoFocus` — so it records the real
  // opener (the trigger), not the dialog's own input.
  const [opener] = useState<Element | null>(() => document.activeElement);

  useEffect(() => {
    const id = Symbol("modal-shell");
    escStack.push(id);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && escStack[escStack.length - 1] === id) {
        if (yieldRef.current && e.defaultPrevented) return;
        e.preventDefault();
        onCloseRef.current();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      const idx = escStack.indexOf(id);
      if (idx !== -1) escStack.splice(idx, 1);
    };
  }, []);

  // Focus management: move focus into the dialog on mount — unless a child
  // already claimed it (e.g. an `autoFocus` input, which React focuses before
  // this effect runs) — and hand it back to the opener on unmount (if that
  // element is still in the DOM).
  //
  // `preventScroll` on the restore is load-bearing, not a nicety. Handing focus
  // back to a tall element scrolls it into view, and the editor's `.cm-content`
  // is exactly that: one contenteditable spanning the whole document, whose
  // "into view" is its TOP. So closing any dialog opened from the editor threw
  // the reader back to line 1 of the file they were reading — reported against
  // the go-to-definition picker, but every modal in the app did it.
  //
  // With `initialFocus`, that element takes focus here and again a frame
  // later if it was left on the dialog itself or on nothing. An `autoFocus`
  // alone can lose focus before this effect runs (opened from an icon, ⌘⌥K or
  // ⌘D from a terminal), which left the dialog div focused, not its input.
  useEffect(() => {
    const root = dialogRef.current;
    const target = initialFocus?.current;
    let frame: number | undefined;
    if (target) {
      if (document.activeElement !== target) target.focus({ preventScroll: true });
      frame = requestAnimationFrame(() => {
        const active = document.activeElement;
        if (target.isConnected && (active === root || active === document.body || active === null)) {
          target.focus({ preventScroll: true });
        }
      });
    } else if (root && !root.contains(document.activeElement)) root.focus({ preventScroll: true });
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      if (opener instanceof HTMLElement && opener.isConnected) {
        opener.focus({ preventScroll: true });
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Tab trap: keep Tab / Shift+Tab cycling inside the dialog.
  const trapTab = (e: React.KeyboardEvent) => {
    if (e.key !== "Tab") return;
    const root = dialogRef.current;
    if (!root) return;
    const focusable = Array.from(
      root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
    ).filter((el) => !el.hasAttribute("disabled") && !el.getAttribute("aria-hidden"));
    if (focusable.length === 0) {
      e.preventDefault();
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = document.activeElement;
    if (e.shiftKey) {
      if (active === first || active === root) {
        e.preventDefault();
        last.focus();
      }
    } else if (active === last || active === root) {
      e.preventDefault();
      first.focus();
    }
  };

  const justify = align === "top" ? `items-start ${topOffset}` : "items-center";

  // Portal to <body> so the fixed backdrop is always measured against the
  // viewport — not a transformed/animated ancestor (e.g. the Review canvas),
  // which would otherwise confine the scrim and let content bleed through.
  return createPortal(
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={ariaLabel}
      tabIndex={-1}
      onKeyDown={trapTab}
      className={`fixed inset-0 z-50 flex justify-center ${justify} octo-scrim p-6 outline-none octo-overlay-enter`}
      onPointerDownCapture={(e) => { pressedInside.current = e.target !== e.currentTarget; }}
      onClick={closeOnBackdrop ? () => { if (!pressedInside.current) onClose(); } : undefined}
    >
      <div
        className={`octo-modal-enter ${panelClassName}`}
        onClick={(e) => e.stopPropagation()}
      >
        {children}
      </div>
    </div>,
    document.body,
  );
}
