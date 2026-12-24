import { useEffect, useMemo, useState } from "react";
import { ipc } from "../lib/ipc";
import { graphToStageDrafts, stageOrder, type GraphValidation, type StageEdge, type StageNode } from "../components/builder/graph";

/** The builder's `validation` with a caution, before any other, for the
 *  stages drawn side by side that won't run at the same time (#1944). The
 *  scheduler's own rule answers (`parallel::turns`), so the line can't say
 *  otherwise than the run. Without an answer it says nothing. */
export function useCrewTurns(nodes: StageNode[], edges: StageEdge[], validation: GraphValidation): GraphValidation {
  // Where a stage sits and what it is told don't change its turn.
  const key = useMemo(
    () => (validation.ok ? JSON.stringify(graphToStageDrafts(nodes, edges).map((d) => ({ ...d, posX: null, posY: null, instructions: null }))) : null),
    [nodes, edges, validation.ok],
  );
  const [turns, setTurns] = useState<{ ids: string[]; text: string }[]>([]);
  useEffect(() => {
    if (key === null) return;
    let alive = true;
    const order = stageOrder(nodes, edges);
    Promise.resolve()
      .then(() => ipc.crewTurns(JSON.parse(key)))
      .then((found) => found.map((t) => ({ ids: t.waits.map((p) => order[p]), text: t.text })))
      .catch(() => [])
      .then((found) => { if (alive) setTurns(found); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the key holds what changes the answer
  }, [key]);
  return useMemo(() => {
    if (key === null || turns.length === 0) return validation;
    const byNode = { ...validation.byNode };
    for (const { ids, text } of turns) {
      for (const id of ids) byNode[id] = { ...byNode[id], warning: text };
    }
    return { ...validation, byNode, warnings: [...turns.map((t) => ({ nodeId: t.ids[0], message: t.text })), ...validation.warnings] };
  }, [key, turns, validation]);
}
