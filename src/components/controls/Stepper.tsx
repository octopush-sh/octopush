// src/components/controls/Stepper.tsx
interface Props {
  value: number;
  min?: number;
  max?: number;
  step?: number;
  onChange: (value: number) => void;
  ariaLabel: string;
}

const STEP_BUTTON =
  "px-2 py-1 font-mono text-xs text-octo-sage transition-colors duration-[180ms] hover:text-octo-ivory aria-disabled:cursor-default aria-disabled:opacity-30 aria-disabled:hover:text-octo-sage";

/**
 * `− n +` numeric stepper with tabular numeral — no native spinner.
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
    <div
      role="group"
      aria-label={ariaLabel}
      className="inline-flex shrink-0 items-center rounded-md border border-octo-hairline bg-octo-onyx"
    >
      <button
        type="button"
        aria-label="Decrease"
        aria-disabled={atMin || undefined}
        onClick={() => {
          if (!atMin) onChange(Math.max(min, value - step));
        }}
        className={STEP_BUTTON}
      >
        −
      </button>
      <output
        aria-live="polite"
        aria-atomic="true"
        className="octo-tabular min-w-[2.5rem] px-1 text-center font-mono text-[11px] text-octo-ivory"
      >
        {value}
      </output>
      <button
        type="button"
        aria-label="Increase"
        aria-disabled={atMax || undefined}
        onClick={() => {
          if (!atMax) onChange(Math.min(max, value + step));
        }}
        className={STEP_BUTTON}
      >
        +
      </button>
    </div>
  );
}
