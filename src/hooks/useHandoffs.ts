import { useEffect, useRef } from "react";
import { ipc, type HandoffChanged } from "../lib/ipc";
import { notifyHandoffs } from "../lib/handoffs";
import { useHandoffStore } from "../stores/handoffStore";

/**
 * Hand-offs from outside agents (#1686), app side. Mount once, in the main
 * window: reads the list now and on window focus, and follows the backend's
 * `handoff://changed` (it watches the store for octopush-mcp's writes, which
 * need no focus, and for what the Epiku reader kept): the list is replaced,
 * each new hand-off is announced once, and `refresh` reloads what the new
 * ones touch (the rail, missions, runs). Window focus also asks Epiku for
 * hand-offs at once (#1698; the backend reads a project at most once in
 * 15 seconds that way).
 */
export function useHandoffWatch(refresh: (changed: HandoffChanged) => void): void {
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  useEffect(() => {
    void useHandoffStore.getState().load();
    const onFocus = () => {
      void useHandoffStore.getState().load();
      if (typeof ipc.pokeEpikuHandoffs === "function") void ipc.pokeEpikuHandoffs().catch(() => {});
    };
    window.addEventListener("focus", onFocus);
    const unlisten =
      typeof ipc.onHandoffsChanged === "function"
        ? ipc.onHandoffsChanged((changed) => {
            useHandoffStore.getState().apply(changed.handoffs);
            notifyHandoffs(changed);
            if (changed.added.length > 0) refreshRef.current(changed);
          })
        : null;
    return () => {
      window.removeEventListener("focus", onFocus);
      void unlisten?.then((u) => u()).catch(() => {});
    };
  }, []);
}

/**
 * Opening a workspace whose brief waits (#1686) lands on its Talk, with the
 * brief in the composer, unsent. "Opening" is the workspace becoming the
 * active one, so on screen (a rail click, a jump, the launch restoring it),
 * looked at once the list has been read. It switches to Talk only when it
 * seeds the brief: once a session, and again after a relaunch while the
 * brief is still unsent; a draft given back on a switch waits in Talk without
 * pulling the person there. The effect reads the list but doesn't follow it:
 * a brief that arrives for the workspace already on screen doesn't pull the
 * person away from what they are doing (the notification and Mission Control
 * say so).
 */
export function useHandoffOnOpen(workspaceId: string | null, toTalk: (workspaceId: string) => void): void {
  const loaded = useHandoffStore((s) => s.loaded);
  const toTalkRef = useRef(toTalk);
  toTalkRef.current = toTalk;
  useEffect(() => {
    if (!workspaceId || !loaded) return;
    const store = useHandoffStore.getState();
    if (!store.hasBrief(workspaceId)) return;
    void store.take(workspaceId).then((seededNow) => {
      if (seededNow) toTalkRef.current(workspaceId);
    });
  }, [workspaceId, loaded]);
}
