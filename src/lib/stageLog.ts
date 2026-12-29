// A stage's persisted journal (`get_stage_log`), as the focus pane reads it.
import type { LiveEntry } from "./ipc";

/** Split the persisted stage log on `{kind:"reset"}` markers. Segment i is
 *  attempt i+1's journal; the segment after the last marker is the current one.
 *  A notice stored twice in a row (runs from before #1956 wrote some twice) is
 *  shown once. */
export function splitLogSegments(raw: unknown[]): LiveEntry[][] {
  const segments: LiveEntry[][] = [[]];
  for (const item of raw) {
    const e = item as { kind?: unknown } | null;
    if (!e || typeof e.kind !== "string") continue;
    if (e.kind === "reset") {
      segments.push([]);
      continue;
    }
    const current = segments[segments.length - 1];
    const last = current[current.length - 1];
    if (e.kind === "notice" && last?.kind === "notice" && JSON.stringify(last) === JSON.stringify(item)) continue;
    current.push(item as LiveEntry);
  }
  return segments;
}
