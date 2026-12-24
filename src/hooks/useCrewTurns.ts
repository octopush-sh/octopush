import { useEffect, useMemo, useState } from "react";
import { ipc } from "../lib/ipc";
import { graphToStageDrafts, stageOrder, type GraphValidation, type StageEdge, type StageNode } from "../components/builder/graph";

/** Stages of the crew being drawn that will take turns, by node id. */
export interface CrewTurn {
  ids: string[];
  text: string;
  /** Side by side on those stages settles it. */
  mark: boolean;
}

const NONE: CrewTurn[] = [];

/** The stages drawn side by side that won't run at the same time (#1944),
 *  those a switch settles first. The scheduler's own rule answers
 *  (`parallel::turns`), so the line can't say otherwise than the run. Without
 *  an answer, or while the crew can't be saved (`ok`), it says nothing. */
export function useCrewTurns(nodes: StageNode[], edges: StageEdge[], ok: boolean): CrewTurn[] {
  // Where a stage sits and what it is told don't change its turn.
  const key = useMemo(
    () => (ok ? JSON.stringify(graphToStageDrafts(nodes, edges).map((d) => ({ ...d, posX: null, posY: null, instructions: null }))) : null),
    [nodes, edges, ok],
  );
  const [turns, setTurns] = useState(NONE);
  useEffect(() => {
    if (key === null) return;
    let alive = true;
    const order = stageOrder(nodes, edges);
    Promise.resolve()
      .then(() => ipc.crewTurns(JSON.parse(key)))
      .then((found) => found.map((t) => ({ ids: t.waits.map((p) => order[p]), text: t.text, mark: t.mark })))
      .then((found) => found.sort((a, b) => Number(b.mark) - Number(a.mark)))
      .catch(() => NONE)
      .then((found) => { if (alive) setTurns(found); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the key holds what changes the answer
  }, [key]);
  return key === null ? NONE : turns;
}

/** Each stage's issues, with the turn it waits for beside its own. */
export function withTurns(byNode: GraphValidation["byNode"], turns: CrewTurn[]): GraphValidation["byNode"] {
  const out = { ...byNode };
  for (const { ids, text } of turns) {
    for (const id of ids) out[id] = { ...out[id], turn: [out[id]?.turn, text].filter(Boolean).join("\n") };
  }
  return out;
}
