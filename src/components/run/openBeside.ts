import { isModalOpen } from "../ModalShell";
import { useTerminalsStore } from "../../stores/terminalsStore";

/**
 * ⌘D, Open beside: the pairing switcher while a session is off screen, else
 * an empty seat. Never under another dialog. While a session is shown on its
 * own, it is that session that goes beside: in the grid, or (four panes
 * full) through the Show in pane picker. Says whether it did something.
 */
export function openBesideShortcut(workspaceId: string | null, openPairing: () => void): boolean {
  if (!workspaceId || isModalOpen()) return false;
  const store = useTerminalsStore.getState();
  if (store.openSoloBeside(workspaceId)) return true;
  const action = store.besideAction(workspaceId);
  if (action === "pair") openPairing();
  else if (action === "seat") store.openBeside(workspaceId, null);
  return action !== null;
}
