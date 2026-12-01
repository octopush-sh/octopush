import { ipc } from "./ipc";
import type { TintName } from "./types";

/**
 * Saves what the Customize project menu shows: its name and its tint, or No
 * tint (`null`, #1352). `update_project_customization` leaves a null field as
 * it is, which every rename-only caller relies on (the genesis "Rename to …",
 * the legacy customization migration), so No tint is cleared by its own
 * command. This is the one caller of `clearProjectTint`.
 */
export async function saveProjectCustomization(
  projectId: string,
  name: string,
  tint: TintName | null,
): Promise<void> {
  await ipc.updateProjectCustomization(projectId, name, tint);
  if (tint === null) await ipc.clearProjectTint(projectId);
}
