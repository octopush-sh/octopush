import { useCallback, useEffect, useRef, useState } from "react";
import { ipc } from "../lib/ipc";
import { PERIODS, periodRange, previousFrom, type PeriodKey } from "../lib/logbook";
import { errorText } from "../lib/statusReport";
import type { Named, ProductionMetrics } from "../lib/types";
import { isUpgradeRequired } from "../lib/upgradeError";
import type { UpgradeInfo } from "../stores/upgradeStore";

interface Answer {
  key: string;
  metrics: ProductionMetrics | null;
  error: string | null;
  /** The last crews read for this scope, so a failed read keeps the way back. */
  crews: Named[];
  /** The reads of GitHub that had landed when it was asked for. */
  done: Record<string, number>;
}

/**
 * The production metrics (#1869) of a scope, a period and a crew, and this
 * visit's read of GitHub behind them. What is stored shows at once. Every
 * project the figures could change for is then read, one after another and
 * once a visit (the hook lives as long as the open room; a longer period asks
 * once more), and the figures are read again as each one lands.
 */
export function useProductionMetrics(
  enabled: boolean,
  projectId: string | null,
  period: PeriodKey,
  onUpgrade: (info: UpgradeInfo) => void,
) {
  const [crew, setCrew] = useState("");
  const [answer, setAnswer] = useState<Answer | null>(null);
  /** The days each project was read for in this visit. */
  const [done, setDone] = useState<Record<string, number>>({});
  const key = `${projectId}|${period}`;
  const days = PERIODS.find((p) => p.key === period)?.days ?? Infinity;

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const now = new Date();
    const { from, to } = periodRange(period, now);
    const put = (metrics: ProductionMetrics | null, error: string | null) =>
      setAnswer((last) => ({
        key,
        metrics,
        error,
        crews: metrics?.crews ?? (last?.key.startsWith(`${projectId}|`) ? last.crews : []),
        done,
      }));
    ipc.productionMetrics({ projectId, crewId: crew || null, from, to, previousFrom: previousFrom(period, now) }).then(
      (metrics) => !cancelled && put(metrics, null),
      (e) => {
        if (cancelled) return;
        // The plan lapsed with the app open: the upgrade sheet says so.
        const upgrade = isUpgradeRequired(e);
        if (upgrade) onUpgrade(upgrade);
        put(null, upgrade ? null : errorText(e));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [enabled, projectId, period, crew, key, done, onUpgrade]);

  // An answer counts only for the scope and period it was asked for; a change
  // of crew keeps the last one until the next lands.
  const shown = answer?.key === key ? answer : null;
  const toRead = shown?.metrics?.toRead;

  const started = useRef(new Map<string, number>());
  const queue = useRef<{ id: string; since: string; days: number }[]>([]);
  const busy = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const drain = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    for (let next = queue.current.shift(); next && alive.current; next = queue.current.shift()) {
      const { id, since, days } = next;
      await ipc.readMerges(id, since).catch(() => {});
      setDone((d) => ({ ...d, [id]: days }));
    }
    busy.current = false;
  }, []);
  useEffect(() => {
    const fresh = (toRead ?? []).map((p) => p.id).filter((id) => (started.current.get(id) ?? 0) < days);
    if (fresh.length === 0) return;
    const now = new Date();
    const since = previousFrom(period, now) ?? periodRange(period, now).from;
    fresh.forEach((id) => started.current.set(id, days));
    queue.current.push(...fresh.map((id) => ({ id, since, days })));
    void drain();
  }, [toRead, drain, period, days]);

  const waiting = (toRead ?? []).filter((p) => (done[p.id] ?? 0) < days).length;
  const total = toRead?.length ?? 0;
  const read = { reading: waiting > 0 || (!!shown && shown.done !== done), total, done: total - waiting };
  return { shown, crew, setCrew, read };
}
