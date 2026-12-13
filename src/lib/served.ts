import { ipc } from "./ipc";
import { pushToast } from "../components/Toasts";

/** The local address a process's port is opened at. */
export function portUrl(port: number): string {
  return `http://localhost:${port}`;
}

/** Open what a workspace serves on `port` in the default browser (#1599); a
 *  toast says so when it can't. */
export async function openServed(port: number): Promise<void> {
  try {
    await ipc.openFileInSystem(portUrl(port));
  } catch {
    pushToast({ level: "error", title: `Couldn't open ${portUrl(port)}` });
  }
}
