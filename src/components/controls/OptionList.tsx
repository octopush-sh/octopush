import { useEffect, useRef, useState } from "react";
import { Check, type LucideIcon } from "lucide-react";

export interface OptionItem<T extends string> {
  value: T;
  label: string;
  /** One line of help under the label. */
  help: string;
  /** A lucide icon before the label, mute (brass on the current one). */
  icon?: LucideIcon;
  /** A longer tooltip (what the option really sends). */
  title?: string;
}

interface Props<T extends string> {
  options: readonly OptionItem<T>[];
  value: T;
  onChoose: (value: T) => void;
  ariaLabel: string;
  /** Focus the current option on mount: the list was just opened. */
  autoFocus?: boolean;
}

/**
 * The options inside a selector's popover (Atelier, refined, #1352, spec
 * §3.2): a radiogroup with a check on the current one and one line of help
 * each. One tab stop (the current option, or the last focused); the arrow
 * keys move and wrap, Home / End jump; Space, Enter or a click chooses. The
 * arrows only move, never choose, because choosing acts at once (it writes
 * the setting and closes the popover), as the desk's Runs on list does.
 */
export function OptionList<T extends string>({ options, value, onChoose, ariaLabel, autoFocus = true }: Props<T>) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const current = Math.max(0, options.findIndex((o) => o.value === value));
  const [stop, setStop] = useState(current);
  const at = stop < options.length ? stop : current;

  useEffect(() => {
    if (autoFocus) refs.current[current]?.focus();
    // Once, when the list opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      className="flex flex-col gap-0.5"
      onKeyDown={(e) => {
        const n = options.length;
        if (n < 2) return;
        const from = refs.current.findIndex((el) => el === document.activeElement);
        const base = from < 0 ? at : from;
        let next = -1;
        if (e.key === "ArrowDown" || e.key === "ArrowRight") next = (base + 1) % n;
        else if (e.key === "ArrowUp" || e.key === "ArrowLeft") next = (base - 1 + n) % n;
        else if (e.key === "Home") next = 0;
        else if (e.key === "End") next = n - 1;
        if (next < 0) return;
        e.preventDefault();
        setStop(next);
        refs.current[next]?.focus();
      }}
    >
      {options.map((o, i) => {
        const on = o.value === value;
        const Icon = o.icon;
        return (
          <button
            key={o.value}
            ref={(el) => {
              refs.current[i] = el;
            }}
            type="button"
            role="radio"
            aria-checked={on}
            tabIndex={i === at ? 0 : -1}
            title={o.title}
            data-option={o.value}
            onFocus={() => setStop(i)}
            onClick={() => onChoose(o.value)}
            className="flex w-full items-start gap-2 rounded-control px-2 py-[7px] text-left transition-colors duration-[var(--dur-quick)] hover:bg-octo-panel-2 focus-visible:bg-octo-panel-2 focus-visible:outline-[1.5px] focus-visible:outline-offset-[-1.5px] focus-visible:outline-octo-brass"
          >
            <Check size={14} aria-hidden className={`mt-[3px] shrink-0 text-octo-brass ${on ? "visible" : "invisible"}`} />
            {Icon && <Icon size={14} aria-hidden className={`mt-[3px] shrink-0 ${on ? "text-octo-ivory" : "text-octo-mute"}`} />}
            <span className="flex min-w-0 flex-col">
              <span data-option-label className="text-[13px] leading-[1.35] text-octo-ivory">
                {o.label}
              </span>
              <span className="text-[12px] leading-[1.4] text-octo-sage">{o.help}</span>
            </span>
          </button>
        );
      })}
    </div>
  );
}
