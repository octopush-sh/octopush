import { useEffect, useState } from "react";
import type { TemplateChoice } from "../lib/projectTemplate";
import type { GenesisStart } from "../lib/genesis";
import { useProjectStore } from "../stores/projectStore";
import { useRunRecipeStore } from "../stores/runRecipeStore";
import { useConnectionStore, wasConnected } from "../stores/connectionStore";
import type { ProjectInfo } from "../lib/types";
import { keptWhen, opensAs } from "../lib/resultCard";
import { OctoMark } from "./icons/OctoMark";
import { GENESIS_LINK_CLASS, GenesisPrompt } from "./GenesisPrompt";

interface Props {
  onNewProject: () => void;
  /** Prompt genesis: describe what to build → a project is born + a crew is
   *  staged. `name` is the (editable) derived slug. */
  onGenesis: (prompt: string, name: string, model: string | null, template: TemplateChoice | null, start: GenesisStart) => void;
  /** "Think it through first": open the Sketchbook and start a Talk thread with
   *  the prompt — no build yet. */
  onSketch: (prompt: string) => void;
}

export function WelcomeScreen({ onNewProject, onGenesis, onSketch }: Props) {
  const { open, loadRecent, recent, loading, error, closed, loadClosed } = useProjectStore();
  const [showPathInput, setShowPathInput] = useState(false);
  const [pathValue, setPathValue] = useState("");
  const [dragOver, setDragOver] = useState(false);
  // The Octo looks while detection runs, gives one happy beat when a click
  // connects, and idles otherwise. Its size follows the last launch (96px
  // cold, 116px once connected), never changing while the screen is open.
  const [heroSize] = useState(() => (wasConnected() ? 116 : 96));
  const detecting = useConnectionStore((s) => s.phase === "detecting" && s.report === null);
  const connectedAt = useConnectionStore((s) => s.connectedAt);
  const [beat, setBeat] = useState(false);
  useEffect(() => {
    if (!connectedAt) return;
    setBeat(true);
    const t = setTimeout(() => setBeat(false), 700);
    return () => clearTimeout(t);
  }, [connectedAt]);

  useEffect(() => {
    loadRecent();
    loadClosed();
  }, [loadRecent, loadClosed]);

  function handleOpenClick() {
    setShowPathInput(true);
    setPathValue("");
  }

  function handleConfirmPath() {
    const trimmed = pathValue.trim();
    if (!trimmed) return;
    open(trimmed);
  }

  function handlePathKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter") handleConfirmPath();
    if (e.key === "Escape") {
      setShowPathInput(false);
      setPathValue("");
    }
  }

  function handleDragOver(e: React.DragEvent) {
    e.preventDefault();
    setDragOver(true);
  }

  function handleDragLeave() {
    setDragOver(false);
  }

  function handleDrop(e: React.DragEvent) {
    e.preventDefault();
    setDragOver(false);
    const items = Array.from(e.dataTransfer.items);
    for (const item of items) {
      if (item.kind === "file") {
        const file = item.getAsFile();
        if (file) {
          const path = (file as File & { path?: string }).path;
          if (path) {
            open(path);
            return;
          }
        }
      }
    }
    setShowPathInput(true);
  }

  return (
    <div
      data-tauri-drag-region
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className="relative flex h-full w-full flex-col items-center overflow-y-auto bg-octo-bg px-6 *:shrink-0"
      style={{
        background:
          "radial-gradient(ellipse at center top, rgba(212,165,116,0.06), transparent 55%), var(--color-octo-onyx)",
      }}
    >
      {/* The block sits centred in the space the Recent list leaves at the
          foot. With the template row (#1320) a short window scrolls instead of
          letting the two overlap. */}
      <div aria-hidden className="min-h-10 flex-1" />

      {/* Mark — The Octo. Matches the app icon; rendered as SVG so it sharps
          at every DPI without a separate asset. */}
      <OctoMark size={heroSize} state={beat ? "pushed-beat" : detecting ? "search" : "idle"} />

      {/* Wordmark */}
      <h1 className="brand-wordmark mt-6 text-[32px] leading-[1.05] text-octo-ivory">
        Octopush
      </h1>

      {/* Tagline */}
      <div className="mt-2 font-mono text-[10px] uppercase tracking-[0.35em] text-octo-mute">
        an atelier for agentic developers
      </div>

      {/* ⊕ Genesis — describe what you want to build; a crew scaffolds it.
          The project is born from the prompt (intent before the repo). */}
      <div className="mt-8 w-full max-w-[560px]">
        <GenesisPrompt
          loading={loading}
          onSubmit={(p, n, model, template, start) => onGenesis(p, n, model, template, start)}
          onSketch={onSketch}
          links={[
            // Project-first routes (unchanged), on the genesis block's one
            // quiet secondary line. A folder can also be dropped anywhere.
            <button
              type="button"
              onClick={onNewProject}
              data-tour="welcome-new-study"
              className={GENESIS_LINK_CLASS}
            >
              Begin a new study
            </button>,
            <button
              type="button"
              onClick={handleOpenClick}
              title="Or drop a folder anywhere on this window"
              className={GENESIS_LINK_CLASS}
            >
              open one from disk
            </button>,
          ]}
        />
      </div>

      {/* Open from disk: the path field */}
      {showPathInput && (
        <div className="mt-4 flex w-72 items-center gap-2 octo-fade-in">
          <input
            autoFocus
            value={pathValue}
            onChange={(e) => setPathValue(e.target.value)}
            onKeyDown={handlePathKeyDown}
            placeholder="/path/to/project"
            className="min-w-0 flex-1 rounded-md border border-octo-border-strong bg-octo-onyx px-3 py-2 font-mono text-[12px] text-octo-ivory outline-none placeholder:text-octo-mute focus:border-octo-brass"
          />
          <button
            type="button"
            onClick={handleConfirmPath}
            disabled={!pathValue.trim() || loading}
            className="rounded-md px-3 py-2 font-mono text-[10px] uppercase tracking-[0.2em] text-octo-brass disabled:opacity-40"
            style={{ background: "var(--brass-ghost)", border: "1px solid var(--brass-dim)" }}
          >
            Open
          </button>
          <button
            type="button"
            onClick={() => { setShowPathInput(false); setPathValue(""); }}
            className="px-2 py-2 text-[12px] text-octo-mute hover:text-octo-sage"
          >
            Cancel
          </button>
        </div>
      )}

      {/* Error */}
      {error && (
        <div
          className="mt-4 max-w-md rounded-md px-3 py-2 text-[12px] text-octo-rouge octo-fade-in"
          style={{ borderLeft: "1px solid var(--color-octo-rouge)", background: "rgba(209, 139, 139, 0.08)" }}
        >
          {error}
        </div>
      )}

      {/* Dropzone hint when dragging */}
      {dragOver && (
        <div className="pointer-events-none absolute inset-8 rounded-2xl"
          style={{ border: "1px dashed var(--brass-dim)", background: "rgba(212, 165, 116, 0.04)" }}
        />
      )}

      <div aria-hidden className="min-h-10 flex-1" />

      {/* Recent + Recently closed, stacked at the foot */}
      {(recent.length > 0 || closed.length > 0) && (
        <div className="octo-rise-in flex shrink-0 flex-col items-center gap-5 pb-10">
          {recent.length > 0 && (
            <div>
              <div className="mb-3 text-center font-mono text-[9px] uppercase tracking-[0.3em] text-octo-mute">
                Recent
              </div>
              <ul className="flex items-stretch gap-3">
                {recent.slice(0, 5).map((project: ProjectInfo) => (
                  <li key={project.id} className="flex flex-col items-start">
                    <button
                      type="button"
                      onClick={() => open(project.path)}
                      className="flex items-center gap-2.5 rounded-md px-3 py-2 transition hover:bg-octo-panel"
                      title={project.path}
                    >
                      <span
                        className="flex h-7 w-7 items-center justify-center rounded-md font-serif text-[14px] text-octo-brass"
                        style={{
                          background: "var(--brass-ghost)",
                          border: "1px solid var(--brass-dim)",
                        }}
                      >
                        {project.name.charAt(0).toUpperCase() || "?"}
                      </span>
                      <span className="font-serif text-[13px] text-octo-ivory">
                        {project.name}
                      </span>
                    </button>
                    {project.recipe && <RecentRecipe project={project} onOpen={open} />}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {closed.length > 0 && (
            <div>
              <div className="mb-2 text-center font-mono text-[9px] uppercase tracking-[0.3em] text-octo-mute">
                ⟲ Recently closed
              </div>
              <ul className="flex flex-wrap items-center justify-center gap-x-4 gap-y-1">
                {closed.slice(0, 5).map((project: ProjectInfo) => (
                  <li key={project.id}>
                    <button
                      type="button"
                      onClick={() => open(project.path)}
                      className="font-mono text-[11px] text-octo-sage transition hover:text-octo-brass"
                      title={`Reopen ${project.path}`}
                    >
                      {project.name}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * A recent project's kept recipe (#1321): `kept yesterday · opens as a page`
 * and **Open it**, which opens the project and runs that recipe through the
 * "Open it" dialog, which runs it at once only while it is still the one the
 * user chose (a static page serves at once) and otherwise asks, as always.
 */
function RecentRecipe({ project, onOpen }: { project: ProjectInfo; onOpen: (path: string) => Promise<void> }) {
  const recipe = project.recipe;
  if (!recipe) return null;
  const openIt = async () => {
    await onOpen(project.path);
    if (useProjectStore.getState().current) useRunRecipeStore.getState().open(recipe.workspaceId, { beginKept: true });
  };
  return (
    <div className="octo-fade-in -mt-1 flex items-baseline gap-2 pl-[50px] pr-3">
      <span className="font-mono text-[10px] text-octo-mute">
        {keptWhen(recipe.keptAt)} · opens as {opensAs(recipe.kind)}
      </span>
      <button
        type="button"
        onClick={() => void openIt()}
        data-tour="welcome-recent-open-it"
        title="Opens the project and runs the recipe you kept"
        className="rounded font-serif text-[12px] text-octo-sage underline decoration-octo-hairline underline-offset-2 transition-colors duration-[var(--dur-quick)] hover:text-octo-ivory focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-octo-brass"
      >
        Open it
      </button>
    </div>
  );
}
