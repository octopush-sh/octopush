import { create } from "zustand";
import { ipc, type PipelineDraft, type PipelineWithStages } from "../lib/ipc";

interface PipelineState {
  pipelines: PipelineWithStages[];
  loaded: boolean;
  error: string | null;
  load: () => Promise<void>;
  /** Create / fork / update via save_pipeline; reloads the list. Returns the saved id. */
  save: (draft: PipelineDraft) => Promise<string>;
  /** Delete a custom pipeline; reloads the list. */
  remove: (pipelineId: string) => Promise<void>;
  /** The launcher's "Resume after a plan limit" for one crew (#831): shown
   *  at once, put back if saving it fails. */
  setPlanAutoResume: (pipelineId: string, on: boolean) => Promise<void>;
}

function withPlanAutoResume(
  pipelines: PipelineWithStages[],
  pipelineId: string,
  on: boolean | null | undefined,
): PipelineWithStages[] {
  return pipelines.map((p) =>
    p.pipeline.id === pipelineId ? { ...p, pipeline: { ...p.pipeline, planAutoResume: on } } : p,
  );
}

export const usePipelineStore = create<PipelineState>((set, get) => ({
  pipelines: [],
  loaded: false,
  error: null,
  load: async () => {
    try {
      const pipelines = await ipc.listPipelines();
      set({ pipelines, loaded: true, error: null });
    } catch (e) {
      set({ loaded: true, error: e instanceof Error ? e.message : String(e) });
    }
  },
  save: async (draft) => {
    const id = await ipc.savePipeline(draft);
    await get().load();
    return id;
  },
  remove: async (pipelineId) => {
    await ipc.deletePipeline(pipelineId);
    await get().load();
  },
  setPlanAutoResume: async (pipelineId, on) => {
    const before = get().pipelines.find((p) => p.pipeline.id === pipelineId)?.pipeline.planAutoResume;
    set({ pipelines: withPlanAutoResume(get().pipelines, pipelineId, on) });
    try {
      await ipc.setPipelinePlanAutoResume(pipelineId, on);
    } catch (e) {
      set({ pipelines: withPlanAutoResume(get().pipelines, pipelineId, before) });
      throw e;
    }
  },
}));
