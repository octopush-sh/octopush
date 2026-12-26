import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import { ipc } from "../lib/ipc";
import type { ChatStreamEvent } from "../lib/types";

/** The sketches to offer to make a project of (#1950). When a Talk turn ends,
 *  on screen or not, the backend says whether its sketch holds a project file
 *  for the first time; the offer then waits here for the Companion to show it
 *  (`useSketchOffer`), until the person answers or the app closes. */
interface SketchOfferState {
  waiting: Record<string, true>;
  /** Answered since the app opened: not offered again, even when the backend
   *  couldn't note it. */
  answered: Record<string, true>;
  /** Answered: the offer goes, for good. Noted once more, in case the note it
   *  came up with failed. */
  answer: (sketchId: string) => void;
}

export const useSketchOfferStore = create<SketchOfferState>((set, get) => {
  void listen<ChatStreamEvent>("chat://stream", async ({ payload }) => {
    if (!payload.done || !payload.workspaceId) return;
    const sketchId = await ipc.sketchToOffer(payload.workspaceId).catch(() => null);
    if (sketchId && !get().answered[sketchId]) set((s) => ({ waiting: { ...s.waiting, [sketchId]: true } }));
  });
  return {
    waiting: {},
    answered: {},
    answer: (sketchId) => {
      set((s) => {
        const { [sketchId]: _gone, ...waiting } = s.waiting;
        return { waiting, answered: { ...s.answered, [sketchId]: true } };
      });
      void ipc.sketchOffered(sketchId).catch(() => {});
    },
  };
});
