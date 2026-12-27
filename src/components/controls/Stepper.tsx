// src/components/controls/Stepper.tsx
import { Minus, Plus, type LucideIcon } from "lucide-react";
import { FOCUS_RING } from "./Button";
import { SEGMENT_TRAY } from "./SegmentedControl";

interface Props {
  value: number;
  min?: number;
  max?: number;
  step?: number;
  onChange: (value: number) => void;
  ariaLabel: string;
}

/** A step button: the icon button's casting (mute, `panel` and ivory on
 *  hover) at a segment's 22px, so the tray stays 28px like the small
 *  `SegmentedControl` beside it. */
const STEP_BUTTON = `inline-flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-control text-octo-mute transition-colors duration-[var(--dur-quick)] ease-[var(--ease-octo)] hover:bg-octo-panel hover:text-octo-ivory aria-disabled:cursor-default aria-disabled:opacity-45 aria-disabled:hover:bg-transparent aria-disabled:hover:text-octo-mute ${FOCUS_RING}`;

/**
 * `− n +` numeric stepper with tabular numeral — no native spinner.
 *
 * It sits in the segmented control's tray (`SEGMENT_TRAY`): a control's
 * `border-strong` edge, never the hairline, and the same 28px. Its steps are
 * lucide icons with a title, not text glyphs.
 *
 * A labelled group, so its buttons are heard as this setting's. The value is
 * a polite live region: a step is announced as it lands. At a limit its
 * button is `aria-disabled`, never `disabled`: a disabled button drops the
 * keyboard focus to the page, and the user pressing it is right there.
 */
export function Stepper({ value, min = 1, max = 9, step = 1, onChange, ariaLabel }: Props) {
  const atMin = value <= min;
  const atMax = value >= max;
  return (
    <div role="group" aria-label={ariaLabel} className={`inline-flex shrink-0 ${SEGMENT_TRAY}`}>
      <StepButton
        icon={Minus}
        label="Decrease"
        atLimit={atMin}
        onStep={() => onChange(Math.max(min, value - step))}
      />
      <output
        aria-live="polite"
        aria-atomic="true"
        className="octo-tabular min-w-[2.5rem] px-1 text-center font-mono text-[12px] text-octo-ivory"
      >
        {value}
      </output>
      <StepButton
        icon={Plus}
        label="Increase"
        atLimit={atMax}
        onStep={() => onChange(Math.min(max, value + step))}
      />
    </div>
  );
}

function StepButton({
  icon: Icon,
  label,
  atLimit,
  onStep,
}: {
  icon: LucideIcon;
  label: string;
  atLimit: boolean;
  onStep: () => void;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-disabled={atLimit || undefined}
      onClick={() => {
        if (!atLimit) onStep();
      }}
      className={STEP_BUTTON}
    >
      <Icon size={13} aria-hidden className="shrink-0" />
    </button>
  );
}
