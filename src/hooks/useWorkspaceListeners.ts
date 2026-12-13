import { useEffect, useRef, useState } from "react";
import { ipc, type WorkspaceListener } from "../lib/ipc";
import { useTerminalsStore } from "../stores/terminalsStore";
import { useBackgroundProcessStore, workspaceProcesses } from "../stores/backgroundProcessStore";
import { useRunsStore } from "../stores/runsStore";
import { selectListeners, useWorkspaceListenersStore } from "../stores/workspaceListenersStore";

/** How often the workspace on screen is asked what it serves. */
export const LISTENERS_POLL_MS = 3000;

/**
 * Whether `workspaceId` has a live process that may serve something: a Run
 * session in the server (Globe) role, a running Talk background process, or
 * a Direct run with a stage running. Only then is it worth asking `lsof`.
 */
export function useServesSomething(workspaceId: string | null): boolean {
  const server = useTerminalsStore((s) =>
    workspaceId ? s.getTerminals(workspaceId).some((t) => t.running && t.role === "dev") : false,
  );
  const talk = useBackgroundProcessStore((s) =>
    workspaceId ? workspaceProcesses(s.byThread, workspaceId).some((p) => p.running) : false,
  );
  const stage = useRunsStore((s) => (workspaceId ? s.getRuns(workspaceId).some((r) => r.status === "running") : false));
  return server || talk || stage;
}

/** Whether the app's window has focus, following its focus and blur. */
function useWindowFocused(): boolean {
  const [focused, setFocused] = useState(() => document.hasFocus());
  useEffect(() => {
    const on = () => setFocused(true);
    const off = () => setFocused(false);
    window.addEventListener("focus", on);
    window.addEventListener("blur", off);
    return () => {
      window.removeEventListener("focus", on);
      window.removeEventListener("blur", off);
    };
  }, []);
  return focused;
}

/**
 * What the workspace on screen serves (#1599): asks `workspace_listeners`
 * every {@link LISTENERS_POLL_MS}, at most one request in flight, and keeps
 * the answer in the listeners store. It polls only while the window has
 * focus and the workspace has a server-like process
 * ({@link useServesSomething}); with none, it serves nothing and says so. On
 * blur the last answer stays until the next one. Mount it once.
 */
export function useWorkspaceListeners(workspaceId: string | null): WorkspaceListener[] {
  const serves = useServesSomething(workspaceId);
  const focused = useWindowFocused();
  const polling = !!workspaceId && serves && focused;
  // Outlives the effect, so a quick blur and focus can't start a second ask.
  const inFlight = useRef(false);

  useEffect(() => {
    if (!workspaceId) return;
    if (!serves) {
      useWorkspaceListenersStore.getState().set(workspaceId, []);
      return;
    }
    if (!polling) return;
    let live = true;
    const ask = () => {
      if (inFlight.current) return;
      inFlight.current = true;
      // Through `then` so a missing or throwing IPC keeps the last answer.
      void Promise.resolve()
        .then(() => ipc.workspaceListeners(workspaceId))
        .then(
          (found) => {
            if (live && Array.isArray(found)) useWorkspaceListenersStore.getState().set(workspaceId, found);
          },
          () => {},
        )
        .finally(() => {
          inFlight.current = false;
        });
    };
    ask();
    const timer = window.setInterval(ask, LISTENERS_POLL_MS);
    return () => {
      live = false;
      window.clearInterval(timer);
    };
  }, [workspaceId, serves, polling]);

  return useWorkspaceListenersStore(selectListeners(workspaceId));
}
