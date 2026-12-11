// Settings → Usage: the one-line note shown while an organization's managed
// Claude Code settings carry a `modelPricing` table (#1111). Claude Code then
// reports its own figures (and trips `--max-budget-usd`) at those rates. A
// finished Claude Code Direct stage is booked at that figure; Talk, stopped,
// stalled or crashed stages and the savings baseline stay at list prices, so
// totals, budgets and savings can mix the two. Hidden otherwise.
import type { ManagedLongPromptRates, ManagedModelPricing } from "../../lib/ipc";

/** "0.85× every cost · own rates for claude-sonnet-4-6", plus "(long prompts
 *  priced separately)" when a row sets `longPrompt`. */
export function managedPricingSummary(p: ManagedModelPricing): string {
  const ids = Object.keys(p.overrides);
  const parts: string[] = [];
  if (p.multiplier != null) parts.push(`${p.multiplier}× every cost`);
  const longPrompts = Object.values(p.overrides).some((r) => r.longPrompt != null)
    ? " (long prompts priced separately)"
    : "";
  if (ids.length === 1) parts.push(`own rates for ${ids[0]}${longPrompts}`);
  else if (ids.length > 1) parts.push(`own rates for ${ids.length} models${longPrompts}`);
  return parts.join(" · ");
}

/** "$2.4 in · … · $3 cache write", splitting the cache writes when they
 *  differ. `unset` names a rate the row doesn't set; without it, it's left out. */
function rateParts(r: ManagedLongPromptRates, unset: boolean): string[] {
  const parts: string[] = [];
  const add = (v: number | null, label: string) => {
    if (v != null) parts.push(`$${v} ${label}`);
    else if (unset) parts.push(`${label} not set`);
  };
  add(r.input, "in");
  add(r.output, "out");
  add(r.cacheRead, "cache read");
  if (r.cacheWrite5m != null && r.cacheWrite5m === r.cacheWrite1h) add(r.cacheWrite5m, "cache write");
  else {
    add(r.cacheWrite5m, "5-minute cache write");
    add(r.cacheWrite1h, "1-hour cache write");
  }
  return parts;
}

/** The tooltip: each override row's rates, per million tokens, and its
 *  long-prompt rates on the next line when it sets them. */
export function managedPricingRows(p: ManagedModelPricing): string {
  return Object.entries(p.overrides)
    .flatMap(([id, r]) => {
      const lines = [`${id}: ${rateParts(r, true).join(" · ")} per MTok`];
      const long = r.longPrompt ? rateParts(r.longPrompt, false) : [];
      if (long.length) lines.push(`${id}, long prompts: ${long.join(" · ")} per MTok`);
      return lines;
    })
    .join("\n");
}

export function ManagedPricingNote({ pricing }: { pricing: ManagedModelPricing | null }) {
  if (!pricing) return null;
  const rows = managedPricingRows(pricing);
  return (
    <p
      data-tour="usage-managed-pricing"
      data-testid="usage-managed-pricing"
      className="octo-fade-in mt-2 text-[12px] leading-[1.5] text-octo-mute"
      title={rows || undefined}
    >
      Your organization set Claude Code's rates on this Mac ({managedPricingSummary(pricing)}). Finished Claude Code
      stages are booked at Claude Code's own figure, which uses those rates, as does its --max-budget-usd cap; Talk,
      stopped or crashed stages and the savings baseline use list prices, so totals, budgets and savings can mix the
      two. Rates set from the admin console aren't visible to Octopush.
    </p>
  );
}
