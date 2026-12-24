import type { Stack } from "./ipc";
import type { Pr } from "./types";

// Stacked missions (#1767): a mission that started from another's branch
// diffs, and opens its PR, against that branch until the lower layer's PR
// merges. The backend picks the base (`collisions::workspace_base`); these
// read the answer for the PR composer, Review's lock and the PR chip.

/** The PR composer's proposal for a stacked mission: the lower layer's
 *  branch and the sentence saying why. `null` when it isn't stacked. */
export function stackedPrBase(stack: Stack | null | undefined): { base: string; why: string } | null {
  if (!stack?.on) return null;
  return {
    base: stack.on.branch,
    why: `${stack.on.workspace} isn't merged yet, so this PR stacks on its branch.`,
  };
}

/** The branch an open stacked PR should move to once the layer below it
 *  merged: its own base, while the PR still targets the branch it started
 *  from. `null` when there is nothing to retarget, and when the stack ended
 *  only because the lower mission was archived or deleted: its commits never
 *  reached the own base, so moving the PR there would carry them along. */
export function retargetTo(stack: Stack | null | undefined, pr: Pr | null | undefined): string | null {
  if (!stack || stack.on || !stack.landed || !pr || !stack.ownBase) return null;
  if (pr.state !== "open" && pr.state !== "draft") return null;
  if (pr.base !== stack.startedFrom || stack.ownBase === pr.base) return null;
  return stack.ownBase;
}

/** How Review names a committed diff's base: "auth-flow's branch" while the
 *  mission is stacked on it, else the branch itself. */
export function baseLabel(stack: Stack | null | undefined, base: string): string {
  return stack?.on && stack.on.branch === base ? `${stack.on.workspace}'s branch` : base;
}
