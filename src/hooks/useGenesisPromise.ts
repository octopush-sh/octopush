import { useEffect, useState } from "react";
import { ipc, type ActiveConnection, type PipelineWithStages, type RunEstimate } from "../lib/ipc";
import { lineupPrefill } from "../lib/connections";
import { FIRST_BUILD_PIPELINE } from "../lib/firstBuild";
import { promiseKind, type PromiseKind } from "../lib/promise";
import { usePipelineStore } from "../stores/pipelineStore";

/** What the genesis block's promise is made of (#1318, B3). */
export interface GenesisPromise {
  /** Which promise; null with nothing connected (the strip isn't shown). */
  kind: PromiseKind | null;
  /** The First build crew, when the catalog has it. */
  firstBuild: PipelineWithStages | null;
  /** The estimate of the crew the CTA would start, on the connection's
   *  lineup; null while it comes, or when it failed. */
  estimate: RunEstimate | null;
  estimateFailed: boolean;
  /** The Greenfield crew's gates: the approvals a step-by-step build asks. */
  gates: number | null;
}

function builtin(list: PipelineWithStages[], name: string): PipelineWithStages | null {
  return list.find((p) => p.pipeline.isBuiltin && p.pipeline.name === name) ?? null;
}

/**
 * The promise the genesis block makes for the active connection and the
 * model picked on its line: the First build crew on an API key or a local
 * model, Greenfield step by step otherwise; the estimate of that crew on the
 * connection's lineup (as `connection_lineup` gives it, the picked model on
 * its API stages). Every read fails soft: an estimate it can't make is
 * `estimateFailed`, and the promise still stands.
 */
export function useGenesisPromise(active: ActiveConnection | null, model: string | null): GenesisPromise {
  const pipelines = usePipelineStore((s) => s.pipelines);
  const loaded = usePipelineStore((s) => s.loaded);
  const [estimate, setEstimate] = useState<RunEstimate | null>(null);
  const [estimateFailed, setEstimateFailed] = useState(false);

  useEffect(() => {
    if (!loaded) void usePipelineStore.getState().load();
  }, [loaded]);

  const firstBuild = builtin(pipelines, FIRST_BUILD_PIPELINE);
  const greenfield = builtin(pipelines, "Greenfield");
  const unattended = !!active?.unattendedCapable;
  const target = unattended && firstBuild ? firstBuild : greenfield;
  const targetId = target?.pipeline.id ?? null;

  useEffect(() => {
    setEstimate(null);
    setEstimateFailed(false);
    if (!active || !targetId) return;
    let alive = true;
    void (async () => {
      let lineup: ReturnType<typeof lineupPrefill> | null = null;
      try {
        lineup = lineupPrefill(await ipc.connectionLineup(active.id, targetId, active.model), model);
      } catch {
        lineup = null; // the crew's own models
      }
      try {
        const overrides = lineup && lineup.overrides.length > 0 ? lineup.overrides : undefined;
        const est = lineup && lineup.substrates.length > 0
          ? await ipc.estimateRunCost(targetId, overrides, lineup.substrates)
          : await ipc.estimateRunCost(targetId, overrides);
        if (alive) setEstimate(est ?? null);
        if (alive && !est) setEstimateFailed(true);
      } catch {
        if (alive) setEstimateFailed(true);
      }
    })();
    return () => {
      alive = false;
    };
  }, [active?.id, active?.model, model, targetId]); // eslint-disable-line react-hooks/exhaustive-deps -- keyed on the connection's identity

  const kind = active ? promiseKind(active, !!firstBuild || !loaded, unattended && firstBuild ? estimate : null) : null;
  const gates = greenfield ? greenfield.stages.filter((s) => s.checkpoint).length : null;
  return { kind, firstBuild, estimate, estimateFailed, gates };
}
