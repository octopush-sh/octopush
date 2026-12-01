import { ipc } from "./ipc";
import type { TintName } from "./types";
import { useProjectStore } from "../stores/projectStore";

/**
 * Saves what the Customize project menu shows: its name and its tint, or No
 * tint (`null`, #1352). `update_project_customization` leaves a null field as
 * it is, which every rename-only caller relies on (the genesis "Rename to …",
 * the legacy customization migration), so No tint is cleared by its own
 * command. This is the one caller of `clearProjectTint`.
 *
 * The open project's row (`projectStore.current`) is read only when the
 * project opens, and the rail prefers it over the Recent list, so it is
 * patched here too: otherwise the rail kept the old name and hexagon for the
 * project you are in until it was reopened.
 */
export async function saveProjectCustomization(
  projectId: string,
  name: string,
  tint: TintName | null,
): Promise<void> {
  await ipc.updateProjectCustomization(projectId, name, tint);
  if (tint === null) await ipc.clearProjectTint(projectId);
  const cur = useProjectStore.getState().current;
  if (cur?.id === projectId) {
    useProjectStore.setState({ current: { ...cur, name, tint } });
  }
}
