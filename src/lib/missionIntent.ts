import { Hammer, Wrench, Eye, FlaskConical, PenTool, Gauge, Cog, ClipboardCheck } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useMissionsStore } from "../stores/missionsStore";

/** Mission-intent glyphs. `build`/`fix` ship in M1; the rest arrive with later
 *  movements but map now so a stray/legacy value never renders without an icon.
 *  Shared by the ContextHeader intent chip and the Rail row glyph. */
export const INTENT_ICON: Record<string, LucideIcon> = {
  build: Hammer,
  fix: Wrench,
  review: Eye,
  probe: FlaskConical,
  design: PenTool,
  perf: Gauge,
  ops: Cog,
  test: ClipboardCheck,
};

/** The word an intent shows as. The stored value stays: `probe` reads as a
 *  spike (investigate, and prototype if it helps). */
export function intentLabel(intent: string): string {
  return intent === "probe" ? "spike" : intent;
}

/** Whether a mission ships nothing: Octopush refuses the pushes, pull requests
 *  and publishes its agents ask for. Mirrors `mission::ships_nothing`. */
export function shipsNothing(intent: string | null, gitIsolation: string | null): boolean {
  return !!intent && !!gitIsolation && !["build", "fix", "design", "ops"].includes(intent) && gitIsolation !== "readonly";
}

/** What `push_branch` and `create_pull_request` refuse with in a workspace
 *  whose mission ships nothing (#1592). The backend's words exactly
 *  (`ship_barrier::PUBLISH_REFUSAL`; missionIntent.test.ts checks the two match). */
export const PUBLISH_REFUSAL = "This mission ships nothing, so Octopush doesn't push or open pull requests from it.";

/** The title Review's push and the PR composer's create carry while they are
 *  off in such a workspace (#1592). */
export const PUBLISH_OFF = "This mission ships nothing. Push and pull requests are off here.";

/** Whether workspace `workspaceId`'s active mission ships nothing. */
export function useShipsNothing(workspaceId: string | null | undefined): boolean {
  const mission = useMissionsStore((s) => (workspaceId ? s.missionByWorkspaceId[workspaceId] : undefined));
  return shipsNothing(mission?.intent ?? null, mission?.gitIsolation ?? null);
}
