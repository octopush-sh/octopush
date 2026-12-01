import { FOCUS_RING } from "./Button";

/**
 * The switch (Atelier, refined, #1352; spec §2.3, "TogglePill → Switch"): an
 * on/off control with no text of its own, 30×18. Off: a `border-strong` edge
 * (the control's boundary, 3:1) on `panel-2`, a sage knob. On: a brass-dim
 * edge on brass-ghost, a brass knob: the one brass detail, because an "on"
 * switch is the chosen thing. The knob slides on the shared easing; under
 * reduced motion the global neutralizer makes it an instant move.
 *
 * It is never a pill-shaped labelled chip (the retired `TogglePill` look):
 * its label is text beside it, and `ariaLabel` names it. Pair it with a
 * visible label (`<label>` around both, or `aria-describedby`).
 */
interface Props {
  checked: boolean;
  onChange: (checked: boolean) => void;
  /** Its accessible name, and its tooltip unless `title` says more. */
  ariaLabel: string;
  title?: string;
  /** Why it can't be used now; set, the switch is `aria-disabled` with this
   *  as its `title`, and ignores clicks. */
  disabledReason?: string | null;
  tour?: string;
}

const TRACK = `relative inline-flex h-[18px] w-[30px] shrink-0 items-center rounded-pop border transition-[background-color,border-color] duration-[var(--dur-quick)] ease-[var(--ease-octo)] ${FOCUS_RING}`;
const KNOB =
  "pointer-events-none absolute left-[2px] top-[2px] h-3 w-3 rounded-full transition-[transform,background-color] duration-[var(--dur-quick)] ease-[var(--ease-octo)]";

export function Switch({ checked, onChange, ariaLabel, title, disabledReason, tour }: Props) {
  const off = !!disabledReason;
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      aria-disabled={off || undefined}
      title={disabledReason ?? title ?? ariaLabel}
      data-tour={tour}
      onClick={() => {
        if (!off) onChange(!checked);
      }}
      className={`${TRACK} ${
        checked ? "border-[var(--brass-dim)] bg-[var(--brass-ghost)]" : "border-octo-border-strong bg-octo-panel-2"
      } ${off ? "cursor-not-allowed opacity-45" : ""}`}
    >
      <span
        aria-hidden
        className={`${KNOB} ${checked ? "translate-x-3 bg-octo-brass" : "translate-x-0 bg-octo-sage"}`}
      />
    </button>
  );
}
