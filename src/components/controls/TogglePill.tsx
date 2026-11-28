// src/components/controls/TogglePill.tsx
interface Props {
  on: boolean;
  onChange: (on: boolean) => void;
  label: string;
  ariaLabel?: string;
  title?: string;
  disabled?: boolean;
}

/** Labeled on/off pill. Off: hairline + mute. On: brass-dim border, brass-ghost
 *  fill, brass text. The premium replacement for a bare checkbox. */
export function TogglePill({ on, onChange, label, ariaLabel, title, disabled }: Props) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={ariaLabel ?? label}
      title={title}
      disabled={disabled}
      onClick={() => onChange(!on)}
      className={`shrink-0 rounded-sm border px-2 py-1 font-mono text-[10px] uppercase tracking-[0.25em] transition-colors duration-[220ms] disabled:opacity-40 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-octo-brass ${
        on
          ? "border-[var(--brass-dim)] bg-[var(--brass-ghost)] text-octo-brass"
          : "border-octo-border-strong text-octo-mute hover:text-octo-sage"
      }`}
    >
      {label}
    </button>
  );
}
