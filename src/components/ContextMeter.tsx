import { formatContextTokens } from "../lib/cost";

export type ContextTone = "ok" | "warning" | "rouge";

/** How far short of its auto-compact window Claude Code compacts (#1448).
 *  Model configuration, "Compaction near 400K on a 1M model" (checked
 *  2026-12-03): "On `auto` at 400K, compaction runs at about 367K tokens",
 *  and with `/autocompact 1M` "compaction runs at about 967K tokens". The
 *  same 33K at both, so it is taken as a fixed buffer below any window
 *  Claude Code compacts in. An approximation: never printed as a figure. */
export const CLAUDE_CODE_COMPACT_BUFFER = 33_000;

/** Where a Claude Code session's compaction actually triggers: `point` (the
 *  window, or the compaction point) less `CLAUDE_CODE_COMPACT_BUFFER`; the
 *  point itself when it is too small to take the buffer. */
export function compactTrigger(point: number): number {
  return point > CLAUDE_CODE_COMPACT_BUFFER ? point - CLAUDE_CODE_COMPACT_BUFFER : point;
}

/** How full a context window is: the share used (0–100) and the tone it is
 *  drawn in — brass, amber past 80%, rouge past 95%. A window of 0 (unknown)
 *  is 0% and calm. With `compactAt` — where Claude Code will compact, short
 *  of the window's end (#1422) — the two thresholds are measured against
 *  that point instead, while the share stays the window's. With `claudeCode`
 *  (the meter measures a Claude Code session, #1448) they are measured
 *  against where its compaction triggers (`compactTrigger`), so rouge comes
 *  before the compaction it warns about. */
export function contextTone(
  used: number,
  limit: number,
  compactAt?: number | null,
  claudeCode = false,
): { pct: number; tone: ContextTone } {
  const pct = limit > 0 ? Math.min(100, (used / limit) * 100) : 0;
  const point = compactsEarly(compactAt, limit) ? compactAt! : limit;
  const trigger = claudeCode ? compactTrigger(point) : point;
  // Multiplied out rather than divided, so an edge lands exactly on its count.
  const past = (percent: number) => trigger > 0 && used * 100 >= trigger * percent;
  return { pct, tone: past(95) ? "rouge" : past(80) ? "warning" : "ok" };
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
  /** The meter measures a Claude Code session: its tones are measured
   *  against where compaction triggers, short of the window or point
   *  (`contextTone`, #1448). Talk's own engine never compacts. */
  claudeCode?: boolean;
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
export function ContextMeter({ used, limit, compactAt, compactCertain, claudeCode, label, title, testId }: Props) {
  const early = compactsEarly(compactAt, limit);
  const { pct, tone } = contextTone(used, limit ?? 0, early ? compactAt : null, claudeCode);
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
