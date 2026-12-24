import { useCallback, useEffect, useRef, useState } from "react";
import { ipc } from "../lib/ipc";
import { periodRange, previousFrom, type PeriodKey } from "../lib/logbook";
import type { MergeRead } from "../lib/production";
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
  /** How many reads of GitHub had landed when it was asked for. */
  landed: number;
}

/**
 * The production metrics (#1869) of a scope, a period and a crew, and this
 * visit's read of GitHub behind them. What is stored shows at once. Any
 * project with a mission that has no recorded merge is then read, one after
 * another and once a visit (the hook lives as long as the open room), and the
 * figures are read again as each one lands.
 */
export function useProductionMetrics(
  enabled: boolean,
  projectId: string | null,
  period: PeriodKey,
  onUpgrade: (info: UpgradeInfo) => void,
) {
  const [crew, setCrew] = useState("");
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [landed, setLanded] = useState(0);
  const [visit, setVisit] = useState<Record<string, "queued" | "read" | "failed">>({});
  const key = `${projectId}|${period}`;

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
        landed,
      }));
    ipc.productionMetrics(projectId, crew || null, from, to, previousFrom(period, now)).then(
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
  }, [enabled, projectId, period, crew, key, landed, onUpgrade]);

  // An answer counts only for the scope and period it was asked for; a change
  // of crew keeps the last one until the next lands.
  const shown = answer?.key === key ? answer : null;
  const toRead = shown?.metrics?.toRead;

  const started = useRef(new Set<string>());
  const queue = useRef<string[]>([]);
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
    for (let id = queue.current.shift(); id && alive.current; id = queue.current.shift()) {
      const read = await ipc.readMerges(id).catch(() => false);
      setVisit((v) => ({ ...v, [id as string]: read ? "read" : "failed" }));
      setLanded((n) => n + 1);
    }
    busy.current = false;
  }, []);
  useEffect(() => {
    const fresh = (toRead ?? []).map((p) => p.id).filter((id) => !started.current.has(id));
    if (fresh.length === 0) return;
    fresh.forEach((id) => started.current.add(id));
    queue.current.push(...fresh);
    setVisit((v) => ({ ...v, ...Object.fromEntries(fresh.map((id) => [id, "queued"])) }));
    void drain();
  }, [toRead, drain]);

  const waiting = (toRead ?? []).filter((p) => !visit[p.id] || visit[p.id] === "queued");
  const read: MergeRead & { total: number; done: number } = {
    reading: waiting.length > 0 || (!!shown && shown.landed !== landed),
    failed: (toRead ?? []).filter((p) => visit[p.id] === "failed").map((p) => p.name),
    total: toRead?.length ?? 0,
    done: (toRead?.length ?? 0) - waiting.length,
  };
  return { shown, crew, setCrew, read };
}
