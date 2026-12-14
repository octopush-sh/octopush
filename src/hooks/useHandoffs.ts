import { useEffect, useRef } from "react";
import { ipc, type HandoffChanged } from "../lib/ipc";
import { notifyHandoffs } from "../lib/handoffs";
import { useHandoffStore } from "../stores/handoffStore";

/**
 * Hand-offs from outside agents (#1686), app side. Mount once, in the main
 * window: reads the list now and on window focus, and follows the backend's
 * `handoff://changed` (it watches the store for octopush-mcp's writes, which
 * need no focus): the list is replaced, each new hand-off is announced once,
 * and `refresh` reloads what the new ones touch (the rail, missions, runs).
 */
export function useHandoffWatch(refresh: (changed: HandoffChanged) => void): void {
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  useEffect(() => {
    void useHandoffStore.getState().load();
    const onFocus = () => void useHandoffStore.getState().load();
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
 * brief in the composer, unsent; the brief is taken once. "Opening" is the
 * workspace becoming the active one (a rail click, a jump, the launch
 * restoring it), looked at once the list has been read. The effect reads the
 * list but doesn't follow it: a brief that arrives for the workspace already
 * on screen doesn't pull the person away from what they are doing (the
 * notification and Mission Control say so).
 */
export function useHandoffOnOpen(workspaceId: string | null, toTalk: (workspaceId: string) => void): void {
  const loaded = useHandoffStore((s) => s.loaded);
  const toTalkRef = useRef(toTalk);
  toTalkRef.current = toTalk;
  useEffect(() => {
    if (!workspaceId || !loaded) return;
    const store = useHandoffStore.getState();
    if (!store.hasBrief(workspaceId)) return;
    toTalkRef.current(workspaceId);
    void store.take(workspaceId);
  }, [workspaceId, loaded]);
}
