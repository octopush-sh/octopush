// An organization's lock or cap on Claude Code's effort (#1502), read from
// Claude Code's managed settings on this Mac. A Claude Code CLI stage runs at
// the locked level, or at its own level capped at the max; API and Codex
// stages don't read it. The backend applies the same rule when the stage
// runs (`orchestrator::managed_stage_effort`) and records the result.
import { useEffect, useState } from "react";
import { ipc } from "./ipc";
import type { Effort, ManagedClaudeEffort } from "./ipc";
import { runsOnClaudeCode } from "./claudeCli";

const ORDER: Effort[] = ["low", "medium", "high", "xhigh", "max"];

/** True when an organization's effort binds a stage on `substrate` running `model`. */
export function managedEffortBinds(substrate: string, model: string): boolean {
  return substrate === "cli" && runsOnClaudeCode(model);
}

/** The level a Claude Code stage asking for `effort` runs at: the locked
 *  level, else `effort` capped at the max (a stage on Auto stays on Auto). */
export function effectiveClaudeEffort(managed: ManagedClaudeEffort | null, effort: Effort | null): Effort | null {
  if (!managed) return effort;
  if (managed.locked) return managed.locked;
  if (effort && managed.max && ORDER.indexOf(effort) > ORDER.indexOf(managed.max)) return managed.max;
  return effort;
}

/** The mute note beside a Claude Code stage's effort, or null when the
 *  organization doesn't change it. */
export function managedEffortNote(managed: ManagedClaudeEffort | null, effort: Effort | null): string | null {
  if (!managed) return null;
  if (managed.locked) return `Effort set by your organization: ${managed.locked}`;
  const ran = effectiveClaudeEffort(managed, effort);
  return ran !== effort ? `Effort capped by your organization: ${ran}` : null;
}

let cached: Promise<ManagedClaudeEffort | null> | null = null;

/** Read once per app session: it changes with a managed settings push. A
 *  failed read resolves to null and is retried next time. */
export function loadManagedClaudeEffort(): Promise<ManagedClaudeEffort | null> {
  if (!cached) {
    cached = Promise.resolve()
      .then(() => ipc.managedClaudeEffort())
      .then((m) => (m && (m.locked || m.max || m.exported) ? m : null))
      .catch(() => {
        cached = null;
        return null;
      });
  }
  return cached;
}

/** Tests: forget the cached read. */
export function resetManagedClaudeEffortCache(): void {
  cached = null;
}

/** What sets a Claude Code stage's effort from outside its crew, once read;
 *  null while it loads or when nothing does. */
export function useManagedClaudeEffort(enabled = true): ManagedClaudeEffort | null {
  const [managed, setManaged] = useState<ManagedClaudeEffort | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    void loadManagedClaudeEffort().then((m) => {
      if (alive) setManaged(m);
    });
    return () => {
      alive = false;
    };
  }, [enabled]);
  return managed;
}
