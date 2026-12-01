import { BaseEdge, EdgeLabelRenderer, getSmoothStepPath, type EdgeProps } from "@xyflow/react";
import { X } from "lucide-react";
import type { EdgeData } from "./graph";
import { useBuilder } from "./BuilderContext";

/** Midpoint ✕ shown while an edge is selected — the visible way to part two
 *  stages (Backspace works too once selected; the tooltip teaches it). */
function DisconnectPill({ edgeId, x, y }: { edgeId: string; x: number; y: number }) {
  const { onDisconnect } = useBuilder();
  return (
    <EdgeLabelRenderer>
      <button
        type="button"
        aria-label="Disconnect"
        title="Disconnect — or press Backspace"
        onClick={(e) => {
          e.stopPropagation();
          onDisconnect(edgeId);
        }}
        className="octo-pop-in nopan nodrag pointer-events-auto absolute flex h-6 w-6 items-center justify-center rounded-control border border-octo-border-strong bg-octo-panel text-octo-sage shadow-[var(--lift-soft)] transition-colors duration-[var(--dur-quick)] hover:border-[var(--rouge-border)] hover:text-octo-rouge focus-visible:outline-[1.5px] focus-visible:outline-offset-2 focus-visible:outline-octo-brass"
        style={{ transform: `translate(-50%, -50%) translate(${x}px, ${y}px)` }}
      >
        <X size={12} strokeWidth={2} aria-hidden />
      </button>
    </EdgeLabelRenderer>
  );
}

/** A flow dependency: a calm brass hairline with an arrowhead. Stroke lives in
 *  styles.css (.octo-flow) so hover/selected states can restyle it — an inline
 *  stroke here would override them. */
export function FlowEdge({ id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, selected, markerEnd }: EdgeProps) {
  const [path, labelX, labelY] = getSmoothStepPath({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition, borderRadius: 10 });
  return (
    <>
      <BaseEdge id={id} path={path} markerEnd={markerEnd} />
      {selected && <DisconnectPill edgeId={id} x={labelX} y={labelY} />}
    </>
  );
}

/** A loop back-edge from a review stage to an ancestor: a dashed brass arc with
 *  a small `⟲ ×N` badge so the loop reads at a glance even when zoomed out
 *  (Atelier, refined, #1352: a 6px `panel` chip, mono, no caps; the ⟲ ×N
 *  stays brass, its one sanctioned site in the builder). */
export function LoopEdge({ id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, data, selected, markerEnd }: EdgeProps) {
  const [path, labelX, labelY] = getSmoothStepPath({
    sourceX,
    sourceY,
    sourcePosition,
    targetX,
    targetY,
    targetPosition,
    borderRadius: 14,
  });
  const d = data as EdgeData | undefined;
  const max = d?.loopMax ?? 2;
  const auto = d?.loopMode === "auto";
  return (
    <>
      <BaseEdge id={id} path={path} markerEnd={markerEnd} />
      <EdgeLabelRenderer>
        <div
          // nopan/nodrag so a click on the badge doesn't pan the canvas.
          className="nopan nodrag pointer-events-none absolute whitespace-nowrap rounded-control border border-[var(--brass-dim)] bg-octo-panel px-1.5 py-0.5 font-mono text-[10.5px] text-octo-brass"
          style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)` }}
          title={auto ? "Loops automatically on a parsed verdict" : "Pauses for your decision before looping"}
        >
          ⟲ ×{max}
          {auto ? <span className="text-octo-mute"> · auto</span> : null}
        </div>
      </EdgeLabelRenderer>
      {/* Sits just above the ⟲ badge so both stay legible. */}
      {selected && <DisconnectPill edgeId={id} x={labelX} y={labelY - 22} />}
    </>
  );
}
