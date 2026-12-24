import { createContext, useContext } from "react";
import type { GraphValidation } from "./graph";

/** Shared state the custom node/edge components read without prop-drilling
 *  through @xyflow. Validation is recomputed in the builder on every change. */
export interface BuilderCtx {
  /** Per-node first error / first warning / turn, keyed by node id. */
  validation: GraphValidation["byNode"];
  /** The currently-selected node id (drives the brass ring). */
  selectedId: string | null;
  /** Remove a stage node (and its edges). Disabled for the last node. */
  onRemove: (id: string) => void;
  canRemove: boolean;
  /** Disconnect an edge (via its midpoint pill or Backspace once selected). */
  onDisconnect: (edgeId: string) => void;
}

const Ctx = createContext<BuilderCtx | null>(null);

export const BuilderProvider = Ctx.Provider;

export function useBuilder(): BuilderCtx {
  const v = useContext(Ctx);
  if (!v) throw new Error("useBuilder must be used inside a BuilderProvider");
  return v;
}
