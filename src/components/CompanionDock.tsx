import type { MouseEvent, ReactNode, Ref, TransitionEvent } from "react";

interface CompanionDockProps {
  ref?: Ref<HTMLDivElement>;
  /** Folded in place (`useCompanionFold`'s `collapsed`): the dock clips and
   *  goes inert. */
  folded: boolean;
  /** The dock's own width: 0 while folded or folded for the panes. */
  width: number;
  /** Brought back over split panes: the panel floats at `floatWidth`. */
  over: boolean;
  floatWidth: number;
  /** Expanded in place: the resize handle shows. */
  resizable: boolean;
  resizing: boolean;
  onResizeStart: (e: MouseEvent) => void;
  onResetWidth: () => void;
  onGlideEnd: (e: TransitionEvent<HTMLElement>) => void;
  children: ReactNode;
}

/**
 * The Companion's place in the shell: full height between the window bar and
 * the status bar, flush to the window's right edge, a sibling of the rail.
 * Resizable from the 4px handle on its left edge (drag to widen or narrow,
 * double-click to reset).
 *
 * Folded, it takes no width (#1352), clips, and is `inert`: whatever it still
 * holds, such as the error card from a crash before the fold, can neither show
 * nor take focus. Brought back while the panes are split, the panel floats
 * over them from the window's right edge instead of taking their width.
 */
export function CompanionDock({
  ref,
  folded,
  width,
  over,
  floatWidth,
  resizable,
  resizing,
  onResizeStart,
  onResetWidth,
  onGlideEnd,
  children,
}: CompanionDockProps) {
  return (
    <div
      ref={ref}
      data-testid="companion-dock"
      inert={folded}
      className={`relative flex shrink-0 flex-col transition-all duration-[220ms] ${folded ? "overflow-hidden" : ""}`}
      style={{ width }}
      onTransitionEnd={onGlideEnd}
    >
      {resizable && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize Companion"
          title="Drag to resize · Double-click to reset"
          onMouseDown={onResizeStart}
          onDoubleClick={onResetWidth}
          className={`absolute left-0 top-0 bottom-0 z-10 w-[4px] cursor-col-resize transition-colors hover:bg-octo-brass ${
            resizing ? "bg-octo-brass" : "bg-transparent"
          }`}
        />
      )}
      <div
        className={
          over
            ? "octo-fade-in absolute inset-y-0 right-0 z-30 flex flex-col shadow-[var(--lift-float)]"
            : "flex min-h-0 flex-1 flex-col"
        }
        style={over ? { width: floatWidth } : undefined}
      >
        {children}
      </div>
    </div>
  );
}
