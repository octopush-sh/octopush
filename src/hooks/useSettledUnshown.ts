// Review's cards for changed files with no lines (#1470): a file with no
// known cause reads as still on its way for `READING_GRACE_MS` from when it
// was first seen so, then settles to a plain "no lines" card. The counts go
// to `useReviewUnshown`, so the Companion's "files to review" leaves those
// files out while this canvas is on screen.

import { useEffect, useMemo, useRef, useState } from "react";
import { NO_LINES_WHY, READING_GRACE_MS, settleUnshown, type UnshownChange } from "../lib/unshownChanges";
import { useReviewUnshown } from "../stores/reviewUnshownStore";

export function useSettledUnshown(workspaceId: string, unshown: UnshownChange[]): UnshownChange[] {
  const since = useRef(new Map<string, number>());
  const [tick, setTick] = useState(0);

  const settled = useMemo(() => {
    const now = Date.now();
    const reading = new Set(unshown.filter((u) => u.reading).map((u) => u.path));
    // A file that got its lines (or left the list) starts afresh next time.
    for (const p of [...since.current.keys()]) if (!reading.has(p)) since.current.delete(p);
    for (const p of reading) if (!since.current.has(p)) since.current.set(p, now);
    return settleUnshown(unshown, since.current, now);
    // `tick` re-runs this once the oldest reading file's grace runs out.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unshown, tick]);

  useEffect(() => {
    const starts = settled.filter((u) => u.reading).map((u) => since.current.get(u.path) ?? Date.now());
    if (starts.length === 0) return;
    const wait = Math.max(0, Math.min(...starts) + READING_GRACE_MS - Date.now());
    const t = setTimeout(() => setTick((n) => n + 1), wait);
    return () => clearTimeout(t);
  }, [settled]);

  const reading = settled.filter((u) => u.reading).length;
  const empty = settled.filter((u) => !u.reading && u.why === NO_LINES_WHY).length;
  useEffect(() => {
    useReviewUnshown.getState().set(workspaceId, { reading, empty });
  }, [workspaceId, reading, empty]);
  useEffect(() => () => useReviewUnshown.getState().clear(workspaceId), [workspaceId]);

  return settled;
}
