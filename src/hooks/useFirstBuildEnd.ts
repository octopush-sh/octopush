import { useEffect, useState } from "react";
import { ipc, type Run, type RunStage } from "../lib/ipc";
import { CHANGES_FROM_POSITION, changesStillAsked, reviewerNotes, roundEstimate } from "../lib/firstBuild";

/** The text of a stage's stored artifact (`{kind, text, …}`), or "". */
function artifactText(artifact: string | null): string {
  if (!artifact) return "";
  try {
    const v = JSON.parse(artifact) as { text?: unknown };
    return typeof v.text === "string" ? v.text : "";
  } catch {
    return "";
  }
}

/**
 * What a First build's last gate offers beside **Keep it** (#1318, B4): the
 * reviewer's open notes (the bullet items of its findings, when its journal
 * ends with changes still asked) and what a round of changes usually costs
 * (the run's estimate from First increment on, on the stages' own models).
 * Read only while `atGate`; every read fails soft to nothing.
 */
export function useFirstBuildEnd(run: Run | null | undefined, stages: RunStage[], atGate: boolean) {
  const [notes, setNotes] = useState<string[]>([]);
  const [round, setRound] = useState<{ low: number; high: number } | null>(null);
  const review = stages.find((s) => s.loopTargetPosition != null) ?? null;
  const reviewId = review?.id ?? null;
  const reviewArtifact = review?.artifact ?? null;
  const runId = run?.id ?? null;
  const pipelineId = run?.pipelineId ?? null;
  const models = stages.map((s) => `${s.position}:${s.agentModel}:${s.substrate}`).join("|");

  useEffect(() => {
    setNotes([]);
    if (!atGate || !reviewId) return;
    let alive = true;
    ipc
      .getStageLog(reviewId)
      .then((log) => {
        if (!alive) return;
        const entries = Array.isArray(log) ? (log as { kind?: string; text?: string }[]) : [];
        setNotes(changesStillAsked(entries) ? reviewerNotes(artifactText(reviewArtifact)) : []);
      })
      .catch(() => alive && setNotes([]));
    return () => {
      alive = false;
    };
  }, [atGate, reviewId, reviewArtifact, runId]);

  useEffect(() => {
    setRound(null);
    if (!atGate || !pipelineId) return;
    let alive = true;
    const overrides = stages.map((s) => [s.position, s.agentModel] as [number, string]);
    const substrates = stages.map((s) => [s.position, s.substrate === "cli" ? "cli" : "api"] as [number, "api" | "cli"]);
    Promise.resolve()
      .then(() => ipc.estimateRunCost(pipelineId, overrides, substrates))
      .then((est) => alive && setRound(est?.perStage ? roundEstimate(est.perStage, CHANGES_FROM_POSITION) : null))
      .catch(() => alive && setRound(null));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the stages' models
  }, [atGate, pipelineId, models]);

  return { reviewerNotes: notes, roundEstimate: round };
}
