// src/components/primitives/Reveal.tsx
import type { ReactNode, Ref } from "react";

interface Props {
  open: boolean;
  className?: string;
  /** For a disclosure button's `aria-controls`. */
  id?: string;
  children: ReactNode;
  /** The glide's element, for a caller that has to read its transitions. */
  ref?: Ref<HTMLDivElement>;
  /** Called when a height glide ends (its own `grid-template-rows`
   *  transition, not a descendant's, nor the opacity beside it). */
  onGlideEnd?: () => void;
}

/** Stability rule S4 — height changes are animated. Expand/collapse on the
 *  sanctioned grid-rows 0fr↔1fr idiom (design-system §6). Content stays
 *  mounted; the closed state is inert so nothing inside is interactive. */
export function Reveal({ open, className = "", id, children, ref, onGlideEnd }: Props) {
  return (
    <div
      ref={ref}
      id={id}
      aria-hidden={!open}
      className={`grid ${className}`}
      style={{
        gridTemplateRows: open ? "1fr" : "0fr",
        opacity: open ? 1 : 0,
        transition:
          "grid-template-rows var(--dur-standard) var(--ease-octo), opacity var(--dur-standard) var(--ease-octo)",
      }}
      onTransitionEnd={
        onGlideEnd
          ? (e) => {
              if (e.target === e.currentTarget && e.propertyName === "grid-template-rows") onGlideEnd();
            }
          : undefined
      }
    >
      <div className="min-h-0 overflow-hidden" inert={!open}>
        {children}
      </div>
    </div>
  );
}
