import { useCallback, useEffect, useRef, useState } from "react";
import { ipc } from "../lib/ipc";
import { PERIODS, periodRange, previousFrom, type PeriodKey } from "../lib/logbook";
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
 * another and once a visit (the hook lives as long as the open room; a longer
 * period asks once more, for the months it adds), and the figures are read
 * again as each one lands.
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
  const days = PERIODS.find((p) => p.key === period)?.days ?? Infinity;
  const unread = Object.keys(visit).filter((id) => visit[id] === "failed");
  const failing = unread.join("|");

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
    const ask = { projectId, crewId: crew || null, from, to, previousFrom: previousFrom(period, now) };
    ipc.productionMetrics({ ...ask, unread: failing ? failing.split("|") : [] }).then(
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
  }, [enabled, projectId, period, crew, key, landed, failing, onUpgrade]);

  // An answer counts only for the scope and period it was asked for; a change
  // of crew keeps the last one until the next lands.
  const shown = answer?.key === key ? answer : null;
  const toRead = shown?.metrics?.toRead;

  const started = useRef(new Map<string, number>());
  const queue = useRef<{ id: string; since: string }[]>([]);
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
      const { id, since } = next;
      const read = await ipc.readMerges(id, since).catch(() => false);
      setVisit((v) => ({ ...v, [id]: read ? "read" : "failed" }));
      setLanded((n) => n + 1);
    }
    busy.current = false;
  }, []);
  useEffect(() => {
    const fresh = (toRead ?? []).map((p) => p.id).filter((id) => (started.current.get(id) ?? 0) < days);
    if (fresh.length === 0) return;
    const now = new Date();
    const since = previousFrom(period, now) ?? periodRange(period, now).from;
    fresh.forEach((id) => started.current.set(id, days));
    queue.current.push(...fresh.map((id) => ({ id, since })));
    setVisit((v) => ({ ...v, ...Object.fromEntries(fresh.map((id) => [id, "queued"])) }));
    void drain();
  }, [toRead, drain, period, days]);

  // Due a read in this visit, or for a longer period than it was read for.
  const waiting = (toRead ?? []).filter((p) => visit[p.id] === "queued" || (started.current.get(p.id) ?? 0) < days);
  const read: MergeRead & { total: number; done: number } = {
    reading: waiting.length > 0 || (!!shown && shown.landed !== landed),
    failed: (toRead ?? []).filter((p) => visit[p.id] === "failed").map((p) => p.name),
    total: toRead?.length ?? 0,
    done: (toRead?.length ?? 0) - waiting.length,
  };
  return { shown, crew, setCrew, read };
}
