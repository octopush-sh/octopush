import { useCallback, useRef, useState } from "react";
import type { LucideIcon } from "lucide-react";
import { Fact } from "../genesis/Fact";
import { OptionList, type OptionItem } from "./OptionList";

interface Props<T extends string> {
  /** The icon at rest; an option's own icon replaces it when it has one.
   *  Left out in a row that already names the setting. */
  icon?: LucideIcon;
  /** The key: the start of the accessible name and the popover's heading. */
  label: string;
  value: T;
  options: readonly OptionItem<T>[];
  onChoose: (value: T) => void;
  /** The trigger's tooltip. */
  title: string;
  tour?: string;
  /** The trigger's accessible name, when `label: value` doesn't say enough. */
  ariaLabel?: string;
  keyShortcuts?: string;
}

/**
 * A selector (Atelier, refined, #1352, spec §3.2): the keyless fact with a
 * chevron, its value readable at rest, and the options one click away in a
 * popover above it. ↑ / ↓ on the closed selector opens it too. The popover
 * holds an `OptionList`; choosing closes it and returns the focus here.
 */
export function Selector<T extends string>({ icon, label, value, options, onChoose, title, tour, ariaLabel, keyShortcuts }: Props<T>) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  const current = options.find((o) => o.value === value);
  return (
    <div ref={wrap} className="contents">
    <Fact
      icon={current?.icon ?? icon}
      label={label}
      keyless
      caret
      value={current?.label ?? value}
      title={title}
      popLabel={label}
      tour={tour}
      ariaLabel={ariaLabel}
      keyShortcuts={keyShortcuts}
      open={open}
      onToggle={() => setOpen((v) => !v)}
      onClose={close}
      onTriggerKeyDown={(e) => {
        if (!open && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
          e.preventDefault();
          setOpen(true);
        }
      }}
    >
      <OptionList
        options={options}
        value={value}
        ariaLabel={label}
        onChoose={(v) => {
          setOpen(false);
          onChoose(v);
          // The trigger takes the focus back once the popover is gone.
          wrap.current?.querySelector<HTMLElement>('[aria-haspopup="dialog"]')?.focus();
        }}
      />
    </Fact>
    </div>
  );
}
