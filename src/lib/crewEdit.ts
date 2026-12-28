import type { PipelineDraft, PipelineWithStages } from "./ipc";
import { usePipelineStore } from "../stores/pipelineStore";
import { pushToast } from "../components/Toasts";

/** What the toast says when the crew is gone by the time the edit is saved. */
export const CREW_DELETED = "This crew was deleted since the launcher read it.";

/** What the toast says when the crew was saved elsewhere meanwhile. */
export function crewChangedLine(again: string): string {
  return `This crew changed since the launcher read it. Check it and ${again}.`;
}

function byPosition(crew: PipelineWithStages) {
  return [...crew.stages].sort((a, b) => a.position - b.position);
}

/** Whether two reads hold the same saved crew: its name, its description and
 *  every stage as stored (a save gives each stage a new id). */
export function sameCrew(a: PipelineWithStages, b: PipelineWithStages): boolean {
  return a.pipeline.name === b.pipeline.name
    && a.pipeline.description === b.pipeline.description
    && JSON.stringify(byPosition(a)) === JSON.stringify(byPosition(b));
}

/**
 * Saves an edit made outside the builder (a suggestion, a model switch, a
 * pinned effort). A save writes every stage, so the crew is read again first:
 * if it was changed meanwhile (another window, an agent through octopush-mcp)
 * or deleted, nothing is written and a toast says so. Otherwise `edit` makes
 * its one change on the copy just read. Returns the saved id (a builtin's
 * lands as its fork), or null when nothing was saved.
 */
export async function saveCrewEdit(
  loaded: PipelineWithStages,
  edit: (crew: PipelineWithStages) => PipelineDraft | null,
  words: { title: string; again: string },
): Promise<string | null> {
  try {
    await usePipelineStore.getState().load();
    const { pipelines, error, save } = usePipelineStore.getState();
    if (error) throw new Error(error);
    const crew = pipelines.find((p) => p.pipeline.id === loaded.pipeline.id);
    if (!crew) throw new Error(CREW_DELETED);
    if (!sameCrew(loaded, crew)) throw new Error(crewChangedLine(words.again));
    const draft = edit(crew);
    if (!draft) return null;
    return await save(draft);
  } catch (e) {
    pushToast({
      level: "error",
      title: words.title,
      body: (e instanceof Error ? e.message : String(e)).replace(/^other: /, ""),
    });
    return null;
  }
}
