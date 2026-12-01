// Shared primitives for the Settings panes — the pane header, section titles,
// cards of rows, the toggle and segmented rows, stat/row helpers, token
// formatting, and the theme-reactive chart-color hook. Kept in one small
// module so panes stay focused on their own concern.
import { useEffect, useState } from "react";
import { useThemeStore } from "../../stores/themeStore";
import { formatUsd } from "../../lib/cost";
import { FOCUS_RING } from "../controls/Button";
import { SegmentedControl } from "../controls/SegmentedControl";

// ─── The pane grammar (Atelier, refined, #1352, spec §4.8) ───────────
//
// Each pane is one serif headline (the pane's name), one sans line, then
// sans section titles over cards of rows. A row is a title, its help, and its
// control at the right. Cards are `panel` on the room's ground with a 12px
// corner and the soft hairline; rows inside a card are split by that same
// hairline. Serif is for the headline only.

/** The pane's headline and its one line. */
export function PaneHeader({ title, lead }: {
  title: string;
  lead?: React.ReactNode;
}) {
  return (
    <header className="mb-5">
      <h2 className="font-serif text-[24px] font-medium leading-[1.2] tracking-[-0.01em] text-octo-ivory">
        {title}
      </h2>
      {lead && <p className="mt-0.5 max-w-[64ch] text-[13px] leading-[1.55] text-octo-sage">{lead}</p>}
    </header>
  );
}

/** A section's title: sans 12.5/600 in ivory, with an optional line of help
 *  under it. A title is not data, so not mono; not brass, nothing here is live. */
export function SectionTitle({ children, help, id }: {
  children: React.ReactNode;
  help?: React.ReactNode;
  id?: string;
}) {
  return (
    <div className="mb-2">
      <h3 id={id} className="text-[12.5px] font-semibold leading-[1.4] text-octo-ivory">
        {children}
      </h3>
      {help && <p className="mt-0.5 text-[12px] leading-[1.5] text-octo-sage">{help}</p>}
    </div>
  );
}

/** The space between a pane's sections: 22px, the only thing between two. */
export const PANE_SECTIONS = "space-y-[22px]";

/** A card's frame, for an element that isn't a `SettingsCard`. */
export const SETTINGS_CARD =
  "rounded-card border border-octo-hairline-soft bg-octo-panel shadow-[var(--lift-soft)]";

/** A card of rows. Its rows are split by the soft hairline. */
export function SettingsCard({ children, className = "", testId, tour, ariaLabel }: {
  children: React.ReactNode;
  className?: string;
  testId?: string;
  tour?: string;
  ariaLabel?: string;
}) {
  return (
    <div
      data-testid={testId}
      data-tour={tour}
      aria-label={ariaLabel}
      role={ariaLabel ? "group" : undefined}
      className={`${SETTINGS_CARD} divide-y divide-octo-hairline-soft ${className}`}
    >
      {children}
    </div>
  );
}

/** A row's padding: rows and a card's own blocks line up on it. */
export const ROW_PAD = "px-3.5 py-[11px]";
/** A row's title: sans 13/500 in ivory. */
export const ROW_TITLE = "text-[13px] font-medium leading-[1.35] text-octo-ivory";
/** A row's help: one sans line in sage (more where the setting needs it). */
export const ROW_HELP = "mt-0.5 text-[12px] leading-[1.5] text-octo-sage";
/** A field inside a row: the control's boundary in `border-strong` (3:1),
 *  on the room's ground, brass while focused. It sets no height, vertical
 *  padding or type size: the caller gives those (`h-7 font-mono text-[12px]`),
 *  so nothing has to be overridden. */
export const ROW_INPUT =
  "rounded-control border border-octo-border-strong bg-octo-onyx px-2.5 text-octo-ivory outline-none transition-colors duration-[var(--dur-quick)] ease-[var(--ease-octo)] placeholder:text-octo-mute focus:border-octo-brass";

/** A Settings dialog (add a provider, a model, a budget): the sheet's frame
 *  (`panel`, `border`, 14px, `--lift-float`) at a small width. */
export const DIALOG_FRAME =
  "w-[400px] rounded-sheet border border-octo-border bg-octo-panel p-5 shadow-[var(--lift-float)]";
/** A field's name over it: sans 12.5/500 (a label is not data). */
export const DIALOG_LABEL = "mb-1.5 text-[12.5px] font-medium text-octo-ivory";
/** A dialog's field: full width, `border-strong`, brass while focused. */
export const DIALOG_FIELD = `h-8 w-full ${ROW_INPUT} font-mono text-[12px]`;

/** One setting: its title and help at the left, its control at the right,
 *  and anything that belongs under it (a revealed stepper, a field). */
export function SettingRow({
  title,
  help,
  control,
  children,
  htmlFor,
  testId,
  tour,
  busy = false,
  className = "",
}: {
  title: React.ReactNode;
  help?: React.ReactNode;
  /** The setting's control, at the row's right. */
  control?: React.ReactNode;
  /** What sits under the row's line, inside the row. */
  children?: React.ReactNode;
  /** The id of the field the title names. */
  htmlFor?: string;
  testId?: string;
  tour?: string;
  /** A write is in flight. */
  busy?: boolean;
  className?: string;
}) {
  return (
    <div data-testid={testId} data-tour={tour} aria-busy={busy || undefined} className={`${ROW_PAD} ${className}`}>
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          {htmlFor ? (
            <label htmlFor={htmlFor} className={`block ${ROW_TITLE}`}>{title}</label>
          ) : (
            <div className={ROW_TITLE}>{title}</div>
          )}
          {help && <div className={ROW_HELP}>{help}</div>}
        </div>
        {control && <div className="flex shrink-0 items-center gap-2">{control}</div>}
      </div>
      {children}
    </div>
  );
}

// ─── Toggle row ───────────────────────────────────────────────────────

/** A setting that is on or off: the whole row is the switch's label. */
export function ToggleRow({
  label,
  description,
  checked,
  onChange,
  testId,
  disabled = false,
  busy = false,
  title,
}: {
  label: string;
  /** Plain copy, or copy with inline code (e.g. an env-var chip). */
  description?: React.ReactNode;
  checked: boolean;
  onChange: (v: boolean) => void;
  testId?: string;
  /** Not actionable right now (e.g. a Pro-only setting on Free) — dimmed,
   *  the switch ignores clicks; pair with `title` to say why. */
  disabled?: boolean;
  /** A write is in flight: the switch ignores clicks, but the row stays at
   *  full ink — it isn't unavailable, so it must not read as disabled. */
  busy?: boolean;
  title?: string;
}) {
  return (
    <label
      title={title}
      aria-disabled={disabled || undefined}
      aria-busy={busy || undefined}
      className={`flex items-center gap-3 ${ROW_PAD} transition-opacity duration-[var(--dur-quick)] ease-[var(--ease-octo)] ${
        disabled ? "cursor-default opacity-55" : busy ? "cursor-progress" : "cursor-pointer"
      }`}
    >
      <div className="min-w-0 flex-1">
        <div className={ROW_TITLE}>{label}</div>
        {description && <div className={ROW_HELP}>{description}</div>}
      </div>
      <Switch
        checked={checked}
        onChange={onChange}
        testId={testId}
        disabled={disabled || busy}
        ariaLabel={label}
        title={title}
      />
    </label>
  );
}

/** The settings switch on its own — for a row that needs more than a label
 *  beside it (a control that reveals under the switch). The switch has no
 *  text of its own, so `ariaLabel` (the setting's title) is required: it names
 *  the switch and is its tooltip unless `title` says something more specific.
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

// ─── Segmented row ────────────────────────────────────────────────────

/** A setting whose value is one of a small, fixed set: the small segmented
 *  control at the row's right (spec §3.3). */
export function SegmentedRow<T extends string>({
  label,
  description,
  value,
  options,
  onChange,
  ariaLabel,
  testId,
}: {
  label: string;
  description?: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: string }>;
  onChange: (v: T) => void;
  ariaLabel?: string;
  testId?: string;
}) {
  return (
    <SettingRow
      title={label}
      help={description}
      control={
        <Segments
          value={value}
          options={options}
          onChange={onChange}
          ariaLabel={ariaLabel ?? label}
          testId={testId}
        />
      }
    />
  );
}

/** The small segmented control (`SegmentedControl`, `sm`) with a test id and
 *  a class for its place, move-only like the theme grid: the arrows move
 *  focus, and Space, Enter or a click chooses. Used for every Settings row's
 *  segments (choosing saves a setting; the update channel also starts a
 *  check) and for Usage's Period and Mode filters. The MCP server form's
 *  type, sign-in and transport controls are plain `SegmentedControl`s, whose
 *  arrows choose: they only change the form on screen until it is saved. */
export function Segments<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
  testId,
  className = "",
}: {
  value: T;
  options: ReadonlyArray<{ value: T; label: string }>;
  onChange: (v: T) => void;
  ariaLabel: string;
  testId?: string;
  className?: string;
}) {
  return (
    <span data-testid={testId} className={`inline-flex ${className}`}>
      <SegmentedControl
        size="sm"
        moveOnly
        ariaLabel={ariaLabel}
        value={value}
        onChange={onChange}
        options={options.map((o) => ({ value: o.value, label: o.label }))}
      />
    </span>
  );
}

// ─── Small data helpers ───────────────────────────────────────────────

export function Stat({
  label,
  value,
  note,
  title,
  testId,
}: {
  label: string;
  value: React.ReactNode;
  /** One quiet line under the figure (what it is measured over). */
  note?: React.ReactNode;
  /** Tooltip explaining how the figure is computed. */
  title?: string;
  testId?: string;
}) {
  return (
    <div className={`${SETTINGS_CARD} px-3.5 py-3`} title={title} data-testid={testId}>
      <div className="octo-label">{label}</div>
      <div className="octo-tabular mt-1.5 font-mono text-[18px] text-octo-ivory">{value}</div>
      {note && <div className="octo-tabular mt-1 font-mono text-[11px] text-octo-mute">{note}</div>}
    </div>
  );
}

export function Row({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between">
      <span className="font-sans text-octo-sage">{label}</span>
      <span className="octo-tabular font-mono text-octo-ivory">{value}</span>
    </div>
  );
}

const WHOLE_USD = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 0,
  maximumFractionDigits: 0,
});

/** A dollar figure at the page's precision: cents under $100, whole
 *  dollars from there, thousands grouped ("$12,843") — one rule for every
 *  Usage figure. */
export function usd(n: number): string {
  return n >= 100 ? WHOLE_USD.format(n) : formatUsd(n);
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

export function formatRelative(ms: number): string {
  const diff = Date.now() - ms;
  if (diff < 60_000) return "just now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  return new Date(ms).toLocaleString();
}

// ─── Theme-reactive chart colors ──────────────────────────────────────

export interface ChartColors {
  accent: string;
  tooltipBg: string;
  hairline: string;
  ivory: string;
  mute: string;
  sage: string;
  /** Categorical series palette, all derived from live tokens. */
  series: string[];
}

function readVar(style: CSSStyleDeclaration, name: string, fallback: string): string {
  const v = style.getPropertyValue(name).trim();
  return v || fallback;
}

/** Reads chart colors from the live CSS custom properties so Recharts (which
 *  needs concrete colors, not `var(--…)`) follows the active theme. Recomputes
 *  whenever the theme changes — both via the store and the `octo:theme` event
 *  that themeStore dispatches after it rewrites the root variables. */
export function useChartColors(): ChartColors {
  const themeName = useThemeStore((s) => s.theme?.name ?? null);
  const [colors, setColors] = useState<ChartColors>(readChartColors);

  useEffect(() => {
    setColors(readChartColors());
    const onTheme = () => setColors(readChartColors());
    window.addEventListener("octo:theme", onTheme);
    return () => window.removeEventListener("octo:theme", onTheme);
  }, [themeName]);

  return colors;
}

function readChartColors(): ChartColors {
  // Guard for non-DOM test environments.
  if (typeof document === "undefined" || typeof getComputedStyle === "undefined") {
    return {
      accent: "#d4a574",
      tooltipBg: "#14110d",
      hairline: "#2a2419",
      ivory: "#f4ecdb",
      mute: "#8c7f6c",
      sage: "#95897a",
      series: ["#d4a574", "#8fc9a8", "#7a9cb8", "#a888b8", "#d18b8b", "#8c7f6c"],
    };
  }
  const s = getComputedStyle(document.documentElement);
  const accent = readVar(s, "--color-octo-brass", "#d4a574");
  const verdigris = readVar(s, "--color-octo-verdigris", "#8fc9a8");
  const stateBlue = readVar(s, "--color-octo-state-blue", "#7a9cb8");
  const statePurple = readVar(s, "--color-octo-state-purple", "#a888b8");
  const rouge = readVar(s, "--color-octo-rouge", "#d18b8b");
  const mute = readVar(s, "--color-octo-mute", "#8c7f6c");
  return {
    accent,
    tooltipBg: readVar(s, "--color-octo-panel", "#14110d"),
    hairline: readVar(s, "--color-octo-hairline", "#2a2419"),
    ivory: readVar(s, "--color-octo-ivory", "#f4ecdb"),
    mute,
    sage: readVar(s, "--color-octo-sage", "#95897a"),
    series: [accent, verdigris, stateBlue, statePurple, rouge, mute],
  };
}
