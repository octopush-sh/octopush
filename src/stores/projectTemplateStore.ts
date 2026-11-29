import { create } from "zustand";
import { ipc } from "../lib/ipc";
import type { ProjectTemplateCard } from "../lib/projectTemplate";

/**
 * The bundled project templates (#1320) for the genesis block's gallery.
 * Read again on every mount of the block (`load`), since a toolchain may have
 * been installed meanwhile; what was shown stays while it is read. A failed
 * read leaves no cards, and the gallery isn't drawn.
 */
interface ProjectTemplateState {
  /** `idle` until the first read; `failed` when it couldn't be read. */
  status: "idle" | "loading" | "ready" | "failed";
  cards: ProjectTemplateCard[];
  load: () => Promise<void>;
}

// A read that a newer one started after must not land.
let latest = 0;

export const useProjectTemplateStore = create<ProjectTemplateState>((set) => ({
  status: "idle",
  cards: [],
  load: async () => {
    const mine = ++latest;
    set((s) => (s.status === "ready" ? s : { status: "loading" }));
    try {
      const cards = await ipc.listProjectTemplates();
      if (mine !== latest) return;
      const list = Array.isArray(cards) ? cards : [];
      set({ status: list.length > 0 ? "ready" : "failed", cards: list });
    } catch {
      if (mine === latest) set({ status: "failed", cards: [] });
    }
  },
}));
