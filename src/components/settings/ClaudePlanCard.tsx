// Settings → Usage: the Claude plan card. Every window a Claude-plan CLI
// stage last reported (5-hour, weekly, per-model weekly, and any kind Claude
// Code adds later), with how much is used, when it resets and how old the
// reading is. Hidden until such a stage has reported — API-key users never
// see it — and once the snapshot is a week stale (`currentWindows`).
import { useEffect } from "react";
import { useClaudePlanStore } from "../../stores/claudePlanStore";
import { useNow } from "../ClaudePlanLine";
import {
  ageLabel, currentWindows, hasReset, orderWindows, pctLabel, planTone, planWarning, rejectedLabel, resetLabel, toneClass,
  toneColor, windowName, windowTone,
} from "../../lib/claudePlan";
import { SETTINGS_CARD, SectionTitle } from "./shared";

/** Only the clock: ages and "reset since" stay true. New windows arrive
 *  through the store's `plan://updated` listener. */
const CLOCK_MS = 30_000;

export function ClaudePlanCard() {
  const stored = useClaudePlanStore((s) => s.windows);
  const load = useClaudePlanStore((s) => s.load);
  const now = useNow(CLOCK_MS);
  useEffect(() => {
    void load();
  }, [load]);

  const windows = currentWindows(stored, now);
  if (windows.length === 0) return null;
  const warning = planWarning(windows, now);
  return (
    <div className="octo-fade-in mt-[22px]" data-tour="usage-claude-plan">
      <SectionTitle>Claude plan</SectionTitle>
      <ul className={`divide-y divide-octo-hairline-soft ${SETTINGS_CARD}`} data-testid="usage-claude-plan">
        {orderWindows(windows).map((w) => {
          const reset = hasReset(w, now);
          const tone = windowTone(w, now);
          const name = windowName(w.kind);
          const used = reset
            ? "reset since"
            : w.status === "rejected" && w.utilization == null
              ? rejectedLabel(w.kind)
              : pctLabel(w.utilization);
          const width = reset || w.utilization == null ? 0 : Math.min(100, Math.max(0, w.utilization * 100));
          const meta = [
            w.resetsAt != null ? `${reset ? "reset" : "resets"} ${resetLabel(w.resetsAt, now)}` : null,
            ageLabel(w.seenAt, now),
            w.usingOverage ? "using extra usage" : null,
          ].filter(Boolean).join(" · ");
          return (
            <li key={w.kind} className="octo-rise-in px-3.5 py-2.5">
              <div className="flex items-baseline gap-3">
                <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-octo-ivory" title={w.kind}>
                  {name.charAt(0).toUpperCase()}{name.slice(1)}
                </span>
                <span className={`octo-tabular shrink-0 font-mono text-[12px] ${toneClass(tone)}`}>{used}</span>
              </div>
              <div className="mt-1.5 h-[2px] rounded-sm bg-octo-panel-2">
                <div
                  className="h-full rounded-sm transition-[width] duration-[var(--dur-slow)] ease-[var(--ease-octo)]"
                  style={{ width: `${width}%`, background: toneColor(tone) }}
                />
              </div>
              <div className="octo-tabular mt-1 font-mono text-[11px] text-octo-mute">{meta}</div>
            </li>
          );
        })}
      </ul>
      {warning && (
        <p className={`octo-fade-in mt-2 text-[12px] ${toneClass(planTone(windows, now))}`} data-testid="claude-plan-warning">
          {warning}
        </p>
      )}
      <p className="mt-2 text-[12px] leading-[1.5] text-octo-mute">
        As your Claude Code stages last reported it while running on your Claude plan. It updates when the next one runs.
      </p>
    </div>
  );
}
