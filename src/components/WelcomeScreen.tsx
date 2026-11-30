import { useEffect, useState } from "react";
import { Folder, FolderOpen, FolderPlus, RotateCcw } from "lucide-react";
import type { TemplateChoice } from "../lib/projectTemplate";
import type { GenesisStart } from "../lib/genesis";
import { useProjectStore } from "../stores/projectStore";
import { useRunRecipeStore } from "../stores/runRecipeStore";
import { useConnectionStore, wasConnected } from "../stores/connectionStore";
import type { ProjectInfo } from "../lib/types";
import { keptWhen, opensAs } from "../lib/resultCard";
import { OctoMark } from "./icons/OctoMark";
import { GENESIS_ACTION_CLASS, GENESIS_CHIP_CLASS, GENESIS_ICON_BUTTON_CLASS, GenesisPrompt } from "./GenesisPrompt";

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
  // connects, and idles otherwise. Its size follows the last launch (72px
  // cold, 88px once connected: three quarters of what it was before the
  // desk, #1341), never changing while the screen is open.
  const [heroSize] = useState(() => (wasConnected() ? 88 : 72));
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

  // ⌘O opens a folder from disk, as the desk's icon does; never behind a
  // modal (ModalShell, the tour and the updater mark theirs aria-modal).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || document.querySelector('[aria-modal="true"]')) return;
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "o") {
        e.preventDefault();
        setShowPathInput(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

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
      <h1 className="brand-wordmark mt-4 text-[30px] leading-[1.05] text-octo-ivory">
        Octopush
      </h1>

      {/* Tagline */}
      <div className="mt-2 font-mono text-[10px] uppercase tracking-[0.3em] text-octo-mute">
        an atelier for agentic developers
      </div>

      {/* The desk: describe what you want to build; a crew scaffolds it.
          The project is born from the prompt (intent before the repo). */}
      <div className="mt-7 w-full max-w-[680px]">
        <GenesisPrompt
          loading={loading}
          onSubmit={(p, n, model, template, start) => onGenesis(p, n, model, template, start)}
          onSketch={onSketch}
          actions={
            // Project-first routes, as icons on the desk's bar. A folder can
            // also be dropped anywhere on the window.
            <>
              <button
                type="button"
                onClick={onNewProject}
                data-tour="welcome-new-study"
                title="Begin a new study: an empty project, a clone, or a folder"
                aria-label="Begin a new study"
                className={GENESIS_ICON_BUTTON_CLASS}
              >
                <FolderPlus size={15} aria-hidden />
              </button>
              <button
                type="button"
                onClick={handleOpenClick}
                data-tour="welcome-open-folder"
                title="Open a folder from disk  ⌘O (or drop one anywhere on this window)"
                aria-label="Open a folder from disk"
                className={GENESIS_ICON_BUTTON_CLASS}
              >
                <FolderOpen size={15} aria-hidden />
              </button>
            </>
          }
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
        <div className="octo-rise-in flex w-full max-w-[680px] shrink-0 flex-col gap-5 pb-10">
          {recent.length > 0 && (
            <div>
              <div className="mb-2.5 font-mono text-[9px] uppercase tracking-[0.25em] text-octo-mute">
                Recent
              </div>
              <ul className="m-0 flex list-none flex-wrap items-start gap-x-2 gap-y-2 p-0">
                {recent.slice(0, 5).map((project: ProjectInfo) => (
                  <li key={project.id} className="flex flex-col items-start gap-1">
                    <button
                      type="button"
                      onClick={() => open(project.path)}
                      className={`${GENESIS_CHIP_CLASS} font-serif text-[13px] text-octo-ivory`}
                      title={`Open ${project.path}`}
                      aria-label={`Open ${project.name}`}
                    >
                      <Folder size={13} aria-hidden className="shrink-0 text-octo-mute" />
                      <span>{project.name}</span>
                    </button>
                    {project.recipe && <RecentRecipe project={project} onOpen={open} />}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {closed.length > 0 && (
            <div>
              <div className="mb-2.5 font-mono text-[9px] uppercase tracking-[0.25em] text-octo-mute">
                Recently closed
              </div>
              <ul className="m-0 flex list-none flex-wrap items-center gap-1.5 p-0">
                {closed.slice(0, 5).map((project: ProjectInfo) => (
                  <li key={project.id}>
                    <button
                      type="button"
                      onClick={() => open(project.path)}
                      className={GENESIS_CHIP_CLASS}
                      title={`Reopen ${project.path}`}
                      aria-label={`Reopen ${project.name}`}
                    >
                      <RotateCcw size={11} aria-hidden className="shrink-0 text-octo-mute" />
                      <span>{project.name}</span>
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
    <div className="octo-fade-in flex items-center gap-2 pl-0.5">
      <span className="font-mono text-[10px] text-octo-mute">
        {keptWhen(recipe.keptAt)} · opens as {opensAs(recipe.kind)}
      </span>
      <button
        type="button"
        onClick={() => void openIt()}
        data-tour="welcome-recent-open-it"
        title="Opens the project and runs the recipe you kept"
        className={GENESIS_ACTION_CLASS}
      >
        Open it
      </button>
    </div>
  );
}
