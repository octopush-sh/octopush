import { useEffect, useRef, useState } from "react";
import { FolderOpen } from "lucide-react";
import type { Run, RunDetail, RunStage } from "../../lib/ipc";
import { ipc } from "../../lib/ipc";
import { navigate } from "../../lib/tour/surfaces";
import { useMissionsStore } from "../../stores/missionsStore";
import { usePipelineStore } from "../../stores/pipelineStore";
import { useRunsStore } from "../../stores/runsStore";
import { Reveal } from "../primitives/Reveal";
import { ResultCard } from "../ResultCard";
import { briefTitle, costRow, crewNotes, diffFileCount, opensAs, placeRow, type CrewNotes } from "../../lib/resultCard";
import type { RunRecipe } from "../../lib/runRecipe";
import { firstBuildRanIn } from "../../lib/promise";
import { KEPT_CELEBRATION_MS } from "../../stores/firstBuildStore";

const RING = "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-octo-brass";

/** The crew's README at the workspace root, read again when the run's
 *  status changes (its Verify stage writes it). Empty lists when there is
 *  none or it can't be read. */
function useCrewNotes(workspacePath: string, runId: string, status: string): CrewNotes | null {
  const [notes, setNotes] = useState<CrewNotes | null>(null);
  useEffect(() => {
    let live = true;
    const path = `${workspacePath.replace(/\/+$/, "")}/README.md`;
    ipc
      .readFile(path)
      .then((text) => live && setNotes(crewNotes(typeof text === "string" ? text : "")))
      .catch(() => live && setNotes(null));
    return () => {
      live = false;
    };
  }, [workspacePath, runId, status]);
  return notes;
}

/**
 * Direct's result card (#1321): in the focus pane once the run is at its end
 * (the last stage at its gate, or the run completed). The window, then the
 * brief as its title, the receipt (what it ends with, what it cost, where it
 * ran), the crew's own lists, and, once the run completed, the hand-over foot
 * with **Give it the next slice**.
 */
export function DirectResult({
  run,
  stages,
  detail = null,
  stoppedAt = null,
  workspaceId,
  workspacePath,
  focusTitle,
  focusNext,
}: {
  run: Run;
  stages: RunStage[];
  /** The run's detail: a First build that ran on its own keeps its promise
   *  on the receipt (#1318), where it ran and what its boundary refused. */
  detail?: RunDetail | null;
  /** The stage a First build's budget stopped it at, when the user opened
   *  the card on what exists (#1318, B4). */
  stoppedAt?: string | null;
  workspaceId: string;
  workspacePath: string;
  /** The reveal happened while the canvas was on screen: focus the title. */
  focusTitle: boolean;
  /** The run just completed on screen: focus **Give it the next slice**. */
  focusNext: boolean;
}) {
  const execIsolation = useMissionsStore((s) => s.missionByWorkspaceId[workspaceId]?.execIsolation ?? null);
  const gitIsolation = useMissionsStore((s) => s.missionByWorkspaceId[workspaceId]?.gitIsolation ?? null);
  const notes = useCrewNotes(workspacePath, run.id, run.status);
  const completed = run.status === "completed";
  // The promise strip comes back as the receipt: a First build that ran on
  // its own to its end ran in its proven sandbox.
  const ranIn = firstBuildRanIn(detail);

  return (
    <ResultCard
      workspaceId={workspaceId}
      workspacePath={workspacePath}
      variant="full"
      eyebrow={ranIn ? "First build" : "The build"}
      title={briefTitle(run.task)}
      files={diffFileCount(stages)}
      onReadDiff={() => navigate({ kind: "mode", mode: "review" })}
      rows={[
        stoppedAt ? { ...costRow(run, stages), how: `stopped at ${stoppedAt}`, tone: "warning" } : costRow(run, stages),
        // A read-only mission confines a Routine's run, and no other (#2155).
        ranIn ?? placeRow(stages, execIsolation, detail?.byRoutine ? gitIsolation : null),
      ]}
      notes={notes}
      focusTitle={focusTitle}
      foot={(recipe) => (
        <Reveal open={completed}>
          <ResultFoot
            run={run}
            stages={stages}
            workspaceId={workspaceId}
            workspacePath={workspacePath}
            recipe={recipe}
            leftOut={notes?.notChecked ?? []}
            focus={completed && focusNext}
            ranOnItsOwn={!!ranIn}
          />
        </Reveal>
      )}
    />
  );
}

/** How many commits the repository at `path` holds (up to 100), read again
 *  when the run's status changes; null when it can't be read. */
function useCommitCount(path: string, status: string): number | null {
  const [count, setCount] = useState<number | null>(null);
  useEffect(() => {
    let live = true;
    Promise.resolve()
      .then(() => ipc.gitLog(path, 100, 0))
      .then((log) => live && setCount(Array.isArray(log) ? log.length : null))
      .catch(() => live && setCount(null));
    return () => {
      live = false;
    };
  }, [path, status]);
  return count;
}

/** `/Users/me/x` as `~/x` when it is under the home folder Octopush can see. */
function shortPath(path: string): string {
  const m = /^\/Users\/[^/]+(\/.*)?$/.exec(path);
  return m ? `~${m[1] ?? ""}` : path;
}

/**
 * The card's foot once the run completed (moment 8a): where the work is and
 * what it opens as, the hand-over sentence, what the crew left out in its own
 * words, and **Give it the next slice**, which opens the Direct launcher on
 * this workspace with the first left-out line as the brief and a gated crew.
 */
function ResultFoot({
  run,
  stages,
  workspaceId,
  workspacePath,
  recipe,
  leftOut,
  focus,
  ranOnItsOwn = false,
}: {
  run: Run;
  stages: RunStage[];
  workspaceId: string;
  workspacePath: string;
  recipe: RunRecipe | null;
  leftOut: string[];
  focus: boolean;
  /** A First build that ran on its own (#1318, B4): the hand-over says so. */
  ranOnItsOwn?: boolean;
}) {
  const pipelines = usePipelineStore((s) => s.pipelines);
  const next = useRef<HTMLButtonElement | null>(null);
  // The beacon lands on the CTA once the ceremony of Keep it has played.
  const [beacon, setBeacon] = useState(false);
  useEffect(() => {
    if (!focus) return;
    next.current?.focus({ preventScroll: true });
    if (!ranOnItsOwn) return;
    const t = setTimeout(() => setBeacon(true), KEPT_CELEBRATION_MS);
    return () => clearTimeout(t);
  }, [focus, ranOnItsOwn]);
  const commits = useCommitCount(workspacePath, run.status);

  const giveNextSlice = () => {
    // This run's crew when it stopped at gates; else the gated Greenfield crew.
    const gated = stages.some((s) => s.checkpoint);
    const greenfield = pipelines.find((p) => p.pipeline.name === "Greenfield")?.pipeline.id ?? null;
    const pipelineId = gated || !greenfield ? run.pipelineId : greenfield;
    const store = useRunsStore.getState();
    store.setLauncherPrefill({
      task: leftOut[0] ?? "",
      pipelineId,
      overrides: pipelineId === run.pipelineId ? stages.map((s) => [s.position, s.agentModel] as [number, string]) : [],
      workspaceId,
    });
    store.selectRun(workspaceId, null);
  };

  return (
    <div className="mt-[18px] border-t border-octo-hairline pt-3.5">
      <div className="flex min-w-0 items-center gap-1.5 font-mono text-[11px] text-octo-sage">
        <button
          type="button"
          onClick={() => void ipc.revealInFinder(workspacePath).catch(() => {})}
          title="Show in Finder"
          aria-label="Show in Finder"
          className={`flex shrink-0 rounded text-octo-mute transition-colors duration-[var(--dur-quick)] hover:text-octo-ivory ${RING}`}
        >
          <FolderOpen size={12} aria-hidden />
        </button>
        <span className="min-w-0 truncate" title={workspacePath}>
          {shortPath(workspacePath)}
          {commits != null && ` · a git repository · ${commits === 1 ? "1 commit" : `${commits} commits`}`}
          {recipe && recipe.kind !== "unknown" && ` · opens as ${opensAs(recipe.kind)}`}
        </span>
      </div>
      {ranOnItsOwn ? (
        <>
          <p className="m-0 mb-0.5 mt-2.5 font-serif text-[18px] leading-snug text-octo-ivory">That one ran on its own. From here, you direct.</p>
          <p className="m-0 text-[12px] text-octo-sage">The next run stops at each gate for your call: the plan, the diff, the review.</p>
        </>
      ) : (
        <>
          <p className="m-0 mb-0.5 mt-2.5 font-serif text-[18px] leading-snug text-octo-ivory">It is yours, and you directed it.</p>
          <p className="m-0 text-[12px] text-octo-sage">The next run works the same way: the plan, the diff, the review, each on your call.</p>
        </>
      )}
      {leftOut.length > 0 && (
        <>
          <p className="m-0 mt-3 font-mono text-[9px] uppercase tracking-[0.2em] text-octo-mute">What the crew left out</p>
          <ul className="m-0 mb-3 mt-1 pl-3.5 text-[12px] text-octo-sage">
            {leftOut.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        </>
      )}
      <button
        ref={next}
        type="button"
        onClick={giveNextSlice}
        data-tour="result-next-slice"
        title={leftOut.length > 0 ? "Opens the Direct launcher with the crew's first note as the brief" : "Opens the Direct launcher on this workspace"}
        className={`${beacon ? "octo-stage-pulse " : ""}mt-3 rounded-md border border-[color:var(--brass-dim)] bg-[var(--brass-ghost)] px-4 py-2 font-serif text-[14px] text-octo-brass transition-colors duration-[var(--dur-quick)] hover:text-octo-brass-hi ${RING}`}
      >
        Give it the next slice
      </button>
    </div>
  );
}
