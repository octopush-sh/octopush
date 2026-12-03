import { formatContextTokens } from "../lib/cost";

export type ContextTone = "ok" | "warning" | "rouge";

/** How full a context window is: the share used (0–100) and the tone it is
 *  drawn in — brass, amber past 80%, rouge past 95%. A window of 0 (unknown)
 *  is 0% and calm. With `compactAt` — where Claude Code will compact, short
 *  of the window's end (#1422) — the two thresholds are measured against
 *  that point instead, while the share stays the window's. */
export function contextTone(
  used: number,
  limit: number,
  compactAt?: number | null,
): { pct: number; tone: ContextTone } {
  const pct = limit > 0 ? Math.min(100, (used / limit) * 100) : 0;
  const point = compactsEarly(compactAt, limit) ? compactAt! : limit;
  const share = point > 0 ? (used / point) * 100 : 0;
  return { pct, tone: share >= 95 ? "rouge" : share >= 80 ? "warning" : "ok" };
}

/** Whether a compaction point is one to draw: known, and short of a known
 *  window's end (at or past it, the window is where it compacts). */
export function compactsEarly(compactAt: number | null | undefined, limit: number | null | undefined): boolean {
  return compactAt != null && compactAt > 0 && limit != null && limit > 0 && compactAt < limit;
}

/** The caption under a meter with a compaction point: "compacts near 250k"
 *  when Claude Code certainly compacts there (the user's own window), "may
 *  compact near 400k" when it likely does (Claude Code's own setting). */
export function compactCaption(compactAt: number, certain: boolean): string {
  return `${certain ? "compacts" : "may compact"} near ${formatContextTokens(compactAt)}`;
}

const TONE_COLOR: Record<ContextTone, string> = {
  ok: "var(--color-octo-brass)",
  warning: "var(--color-octo-warning)",
  rouge: "var(--color-octo-rouge)",
};

interface Props {
  /** The last prompt's size, in tokens. */
  used: number;
  /** The model's context window. `null` when it isn't known: the figure then
   *  stands alone, with no window and no bar, rather than against a guess. */
  limit: number | null;
  /** Where Claude Code will compact, short of the window's end (#1422): a
   *  hairline tick on the bar there, the tones measured against it, and a
   *  caption saying so. Ignored without a known window or at its end. */
  compactAt?: number | null;
  /** The compaction point is certain ("compacts near …"), not just
   *  likely ("may compact near …"). */
  compactCertain?: boolean | null;
  /** A leading label: Talk's `context` row, whose figure takes the tone.
   *  Without one the figure leads in ivory (the section's eyebrow already
   *  says what it measures) and only the bar carries the tone. */
  label?: string;
  title?: string;
  testId?: string;
}

/**
 * The context meter: `148k / 1M` over a thin bar. One component for Talk's
 * Conversation section and Run's Context section, so the figure, the bar
 * and the two thresholds read the same in both. The bar's width is the
 * percentage; it is never also printed (design-system §9).
 */
export function ContextMeter({ used, limit, compactAt, compactCertain, label, title, testId }: Props) {
  const early = compactsEarly(compactAt, limit);
  const { pct, tone } = contextTone(used, limit ?? 0, early ? compactAt : null);
  const color = TONE_COLOR[tone];
  const figure =
    limit != null ? `${formatContextTokens(used)} / ${formatContextTokens(limit)}` : formatContextTokens(used);
  const caption = early ? compactCaption(compactAt!, !!compactCertain) : null;
  return (
    <div data-testid={testId} data-tone={tone}>
      <div className="flex min-h-[26px] items-center justify-between gap-3" title={title}>
        {label != null && <span className="shrink-0">{label}</span>}
        <span
          className={`octo-tabular truncate font-mono text-[11.5px] ${label != null ? "" : "text-octo-ivory"}`}
          style={label != null ? { color } : undefined}
        >
          {figure}
        </span>
      </div>
      {limit != null && (
        // A 4px track on `panel-2` (Atelier, refined, #1352, spec §3.5).
        <div className="relative mt-0.5 h-1 rounded-sm bg-octo-panel-2">
          <div
            className="h-full rounded-sm transition-[width] duration-[220ms]"
            style={{ width: `${pct}%`, background: color }}
          />
          {early && (
            <span
              aria-hidden
              data-compact-tick
              className="octo-fade-in absolute -top-0.5 h-2 w-px bg-octo-mute"
              style={{ left: `${(compactAt! / limit) * 100}%` }}
            />
          )}
        </div>
      )}
      {caption && (
        <div className="octo-fade-in mt-1 text-[10.5px] text-octo-mute" data-compact-caption>
          {caption}
        </div>
      )}
    </div>
  );
}
