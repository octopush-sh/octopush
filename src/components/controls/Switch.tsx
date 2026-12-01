import { FOCUS_RING } from "./Button";

/** The switch (Atelier, refined, #1352; design-system "Switch"): an on/off
 *  control for Settings' rows, the builder's gate, the mission wizard's
 *  sharing list and the PR composer's Draft. It has no text of its own, so
 *  `ariaLabel` (the setting's title) is required: it names the switch and is
 *  its tooltip unless `title` says something more specific.
 *
 *  30 × 18 (spec §2.3: the switch replaces the toggle pill). Off: a
 *  `border-strong` track (3:1) and a sage knob. On: brass-ghost under a
 *  brass-dim edge and a brass knob, the one place a setting spends brass:
 *  this is live. */
export function Switch({
  checked,
  onChange,
  testId,
  ariaLabel,
  title,
  disabled = false,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  testId?: string;
  ariaLabel: string;
  title?: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      title={title ?? ariaLabel}
      data-testid={testId}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative h-[18px] w-[30px] shrink-0 rounded-[9px] border transition-colors duration-[var(--dur-quick)] ease-[var(--ease-octo)] disabled:cursor-default ${FOCUS_RING} ${
        checked ? "border-[var(--brass-dim)] bg-[var(--brass-ghost)]" : "border-octo-border-strong bg-transparent"
      }`}
    >
      <span
        aria-hidden
        className={`absolute left-[2px] top-[2px] h-3 w-3 rounded-full transition-[transform,background-color] duration-[var(--dur-quick)] ease-[var(--ease-octo)] ${
          checked ? "translate-x-3 bg-octo-brass" : "translate-x-0 bg-octo-sage"
        }`}
      />
    </button>
  );
}
