import { forwardRef, type ButtonHTMLAttributes, type MouseEvent, type ReactNode } from "react";
import type { LucideIcon } from "lucide-react";

/**
 * The button family of Atelier, refined (#1352, spec §3.8; design-system
 * "Buttons"). Five castings, one geometry (28px, 6px corner, sans 12.5/500),
 * except the ceremonial one:
 *
 * - `ink`: the one everyday primary of a surface (Send, Continue, Commit).
 *   The theme's text as the ground, its background as the label.
 * - `ghost`: the secondary beside a primary, or a lone action in a card
 *   (Accept, Stop, Push). A `border-strong` edge.
 * - `quiet`: everything else (Reject, Back, Discard). No edge, sage ink.
 * - `raised`: an action that floats on chrome (the window bar's mode action).
 * - `ceremonial`: starts a run, a mission or a project, one per surface.
 *   Upright serif 15.5px, 32px, a brass-dim edge on brass-ghost. It is the
 *   only casting that spends brass.
 *
 * A button that can't be used now takes `disabledReason`: it stays focusable
 * and keeps the reason as its `title` (a natively disabled button fires no
 * mouse events in WebKit, so its tooltip never shows), is `aria-disabled`,
 * and ignores clicks. The caller also says the reason in a line beside it.
 */
export type ButtonVariant = "ink" | "ghost" | "quiet" | "raised" | "ceremonial";

/** The one focus ring (spec §5): 1.5px brass, 2px off the control. */
export const FOCUS_RING =
  "focus-visible:outline-[1.5px] focus-visible:outline-offset-2 focus-visible:outline-octo-brass";

const FRAME =
  "inline-flex shrink-0 items-center justify-center whitespace-nowrap rounded-control border transition-[color,background-color,border-color,opacity] duration-[var(--dur-quick)] ease-[var(--ease-octo)]";

const EVERYDAY = "h-7 gap-1.5 px-2.5 font-sans text-[12.5px] font-medium";
/** The small everyday size (24px, sans 12): actions inside a 34px bar, such
 *  as a diff hunk's header in Review (spec §3.10). */
const EVERYDAY_SM = "h-6 gap-1 px-2 font-sans text-[12px] font-medium";
const CEREMONIAL = "h-8 gap-2 px-3.5 font-serif text-[15.5px]";

export type ButtonSize = "md" | "sm";

/** Each casting at rest (with its hover) and while it can't be used, without
 *  its size. */
const SKIN: Record<ButtonVariant, { on: string; off: string }> = {
  ink: {
    on: "border-transparent bg-octo-ink-fill text-octo-ink-on hover:opacity-[0.88]",
    off: "cursor-not-allowed border-transparent bg-octo-ink-fill text-octo-ink-on opacity-45",
  },
  ghost: {
    on: "border-octo-border-strong text-octo-ivory hover:bg-octo-panel-2",
    off: "cursor-not-allowed border-octo-border-strong text-octo-ivory opacity-45",
  },
  quiet: {
    on: "border-transparent text-octo-sage hover:bg-octo-panel-2 hover:text-octo-ivory",
    off: "cursor-not-allowed border-transparent text-octo-sage opacity-45",
  },
  raised: {
    on: "border-octo-hairline-soft bg-octo-panel text-octo-ivory shadow-[var(--lift-soft)] hover:border-octo-border-strong",
    off: "cursor-not-allowed border-octo-hairline-soft bg-octo-panel text-octo-ivory opacity-45",
  },
  // Disabled, the frame stays and the fill goes: no opacity on the whole
  // button, which read as the screen being off (#585).
  ceremonial: {
    on: "border-[var(--brass-dim)] bg-[var(--brass-ghost)] text-octo-ivory hover:border-octo-brass",
    off: "cursor-not-allowed border-octo-hairline bg-transparent text-octo-mute",
  },
};

/** The class list of a button casting, for an element that can't be a
 *  `<Button>` (an anchor, a label). The ceremonial casting has one size. */
export function buttonClass(variant: ButtonVariant, off = false, size: ButtonSize = "md"): string {
  const box = variant === "ceremonial" ? CEREMONIAL : size === "sm" ? EVERYDAY_SM : EVERYDAY;
  return `${FRAME} ${FOCUS_RING} ${box} ${off ? SKIN[variant].off : SKIN[variant].on}`;
}

export interface ButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "type"> {
  variant?: ButtonVariant;
  /** `md` (28px, the default) or `sm` (24px, sans 12) for a dense bar. */
  size?: ButtonSize;
  /** A lucide icon before the label, 14px (15px on a ceremonial CTA). */
  icon?: LucideIcon;
  /** A key hint after the label (`↵`, `⌘↵`), in mono. */
  kbd?: string;
  /** Why it can't be used now. Set, the button is `aria-disabled` with this
   *  as its `title`, and ignores clicks. */
  disabledReason?: string | null;
  /** Its `data-tour` id. */
  tour?: string;
  type?: "button" | "submit";
  children?: ReactNode;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = "quiet", size = "md", icon: Icon, kbd, disabledReason, tour, type = "button", className = "", title, disabled, onClick, children, ...rest },
  ref,
) {
  const off = !!disabled || !!disabledReason;
  const block = (e: MouseEvent<HTMLButtonElement>) => {
    if (off) {
      e.preventDefault();
      return;
    }
    onClick?.(e);
  };
  return (
    <button
      ref={ref}
      type={type}
      data-tour={tour}
      data-variant={variant}
      title={disabledReason ?? title}
      aria-disabled={off || undefined}
      onClick={block}
      className={`${buttonClass(variant, off, size)} ${className}`}
      {...rest}
    >
      {Icon && <Icon size={variant === "ceremonial" ? 15 : size === "sm" ? 13 : 14} aria-hidden className="shrink-0" />}
      {children}
      {kbd && <kbd className="font-mono text-[10px] font-normal opacity-70">{kbd}</kbd>}
    </button>
  );
});

const ICON_FRAME = `inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-control transition-colors duration-[var(--dur-quick)] ease-[var(--ease-octo)] ${FOCUS_RING}`;

/** The icon button (spec §3.8): 28px, mute, `panel-2` and ivory on hover or
 *  while pressed or open. Always a `title` and an `aria-label`. */
export const ICON_BUTTON_CLASS = `${ICON_FRAME} text-octo-mute hover:bg-octo-panel-2 hover:text-octo-ivory aria-pressed:bg-octo-panel-2 aria-pressed:text-octo-ivory aria-expanded:bg-octo-panel-2 aria-expanded:text-octo-ivory`;

/** The icon button while it can't be used: no hover, at 45%. */
const ICON_BUTTON_OFF_CLASS = `${ICON_FRAME} cursor-not-allowed text-octo-mute opacity-45`;

export interface IconActionProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "type" | "title" | "aria-label"> {
  icon: LucideIcon;
  /** Its title and its accessible name. */
  label: string;
  /** A toggle's state (`aria-pressed`); undefined leaves the attribute off. */
  pressed?: boolean;
  /** Why it can't be used now (as on `Button`). */
  disabledReason?: string | null;
  tour?: string;
  children?: ReactNode;
}

/** An icon-only action: the spec's icon button, with its name built in. */
export const IconAction = forwardRef<HTMLButtonElement, IconActionProps>(function IconAction(
  { icon: Icon, label, pressed, disabledReason, tour, className = "", disabled, onClick, children, ...rest },
  ref,
) {
  const off = !!disabled || !!disabledReason;
  return (
    <button
      ref={ref}
      type="button"
      data-tour={tour}
      title={disabledReason ?? label}
      aria-label={label}
      aria-pressed={pressed}
      aria-disabled={off || undefined}
      onClick={(e) => {
        if (off) {
          e.preventDefault();
          return;
        }
        onClick?.(e);
      }}
      className={`${off ? ICON_BUTTON_OFF_CLASS : ICON_BUTTON_CLASS} ${className}`}
      {...rest}
    >
      <Icon size={15} aria-hidden className="shrink-0" />
      {children}
    </button>
  );
});
