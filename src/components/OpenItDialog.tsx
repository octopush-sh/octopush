import { tourId } from "../lib/tour/ids";
import { useEffect, useRef, useState } from "react";
import { ModalShell } from "./ModalShell";
import { StatusLine } from "./StatusLine";
import { workspaceReport } from "../lib/stageReport";
import { errorText } from "../lib/statusReport";
import { Button, FOCUS_RING, buttonClass } from "./controls/Button";
import { DIALOG_ACTIONS, DIALOG_SHEET, DIALOG_TITLE } from "../lib/sheetStyles";
import { ipc } from "../lib/ipc";
import { useRunRecipeStore } from "../stores/runRecipeStore";
import { useChatStore } from "../stores/chatStore";
import { useBackgroundProcessStore } from "../stores/backgroundProcessStore";
import {
  CHANGED_SINCE,
  RUN_FILE,
  ctaFor,
  kindWord,
  localUrl,
  postureLine,
  downloadsFirst,
  recipeChoices,
  recipePlace,
  recipePort,
  recipeOrigin,
  recipePromise,
  sameRecipe,
  shownCommand,
  type RecipeOutcome,
  type RecipeReport,
  type RunRecipe,
} from "../lib/runRecipe";

const RING = FOCUS_RING;
/** Stop is the ghost beside what runs (spec §3.8: Stop is a ghost). */
const STOP = buttonClass("ghost", false, "sm");
/** Open a served page: the quiet button (no edge, sage). */
const LINK = buttonClass("quiet", false, "sm");
/** A heading over a list of lines (It runs, Also runs): the label voice. */
const LIST_LABEL = "octo-label m-0";

/** How long a started dev server may take to answer before the dialog stops waiting. */
export const ANSWER_WAIT_MS = 90_000;
/** How often the dialog looks for it. */
export const POLL_MS = 1000;

function whatWentWrong(e: unknown): string {
  return errorText(e) || "unknown error";
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A started dev server, as the dialog follows it. */
type Live = { state: "waiting" } | { state: "open"; url: string } | { state: "ended"; why: string } | { state: "slow" };

type Phase = { at: "idle" } | { at: "running" } | { at: "done"; outcome: RecipeOutcome };

/** How a choice row names a recipe that isn't plainly inferred. */
function originWord(origin: ReturnType<typeof recipeOrigin>): string | null {
  if (origin === "saved") return "saved";
  if (origin === "template") return "from the template";
  if (origin === "suggested") return "suggested by the repo";
  return null;
}

function ended(exitCode: number | null, stopped = false): string {
  if (stopped) return "It was stopped.";
  return exitCode == null ? "It ended." : `It ended with exit ${exitCode}.`;
}

/** Mounts the dialog while `runRecipeStore` holds a workspace. */
export function OpenItHost() {
  const workspaceId = useRunRecipeStore((s) => s.openFor);
  const beginKept = useRunRecipeStore((s) => s.beginKept);
  const close = useRunRecipeStore((s) => s.close);
  if (!workspaceId) return null;
  return <OpenItDialog key={workspaceId} workspaceId={workspaceId} onClose={close} beginKept={beginKept} />;
}

/**
 * "Open it" (#1310, slice A): what this workspace builds, how Octopush would
 * run it and why, and, on the user's yes, running it through the paths that
 * already carry the guards. A static site is served read-only on loopback, a
 * dev server starts in the background in the workspace's conversation, a
 * CLI or the tests run once with their output here. Web kinds open in the
 * default browser. The full result card comes later.
 */
export function OpenItDialog({
  workspaceId,
  onClose,
  beginKept = false,
}: {
  workspaceId: string;
  onClose: () => void;
  /** Run the kept recipe once the report confirms it is still the one
   *  chosen in Octopush (#1321: the Recent list's Open it). Anything else
   *  waits for the yes. */
  beginKept?: boolean;
}) {
  const [report, setReport] = useState<RecipeReport | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [chosen, setChosen] = useState(0);
  const [remember, setRemember] = useState(true);
  const [phase, setPhase] = useState<Phase>({ at: "idle" });
  const [live, setLive] = useState<Live | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const alive = useRef(true);
  // A CLI or test run in flight: closing the dialog stops it.
  const foreground = useRef(false);
  const confirm = useRef<HTMLButtonElement | null>(null);

  const load = () => {
    const threadId = useChatStore.getState().getActiveThread(workspaceId);
    return ipc
      .runRecipes(workspaceId, threadId)
      .then((r) => alive.current && setReport(r))
      .catch((e) => alive.current && setLoadError(whatWentWrong(e)));
  };

  useEffect(() => {
    alive.current = true;
    void load();
    return () => {
      alive.current = false;
      if (foreground.current) void ipc.stopRunRecipe(workspaceId).catch(() => {});
    };
  }, [workspaceId]);

  const choices = report ? recipeChoices(report) : [];
  const recipe: RunRecipe | null = choices[Math.min(chosen, choices.length - 1)] ?? null;
  const port = recipe && report ? recipePort(recipe, report.ports) : null;
  const command = recipe ? shownCommand(recipe, port) : null;
  const isSaved = !!(report?.saved && recipe && sameRecipe(recipe, report.saved));
  const runnable = !!recipe && recipe.kind !== "unknown";
  const busy = phase.at === "running";
  const posture = recipe && recipe.kind !== "static" ? postureLine(report?.posture ?? null) : null;

  const open = (url: string) => {
    ipc.openFileInSystem(url).catch(() => alive.current && setNote(`Couldn't open ${url}.`));
  };

  const follow = async (started: Extract<RecipeOutcome, { outcome: "started" }>) => {
    setLive({ state: "waiting" });
    const deadline = Date.now() + ANSWER_WAIT_MS;
    while (alive.current && Date.now() < deadline) {
      await sleep(POLL_MS);
      if (!alive.current) return;
      const list = await ipc.listWorkspaceBackgroundProcesses(workspaceId).catch(() => null);
      if (!list) continue;
      const proc = list.find((p) => p.threadId === started.threadId && p.id === started.procId);
      if (!proc || !proc.running) {
        setLive({ state: "ended", why: proc ? ended(proc.exitCode, proc.stopped) : "It is no longer listed." });
        return;
      }
      // The URL it printed, else the port it was given, once something answers there.
      let at = proc.port;
      if (at == null && (await ipc.recipePortAnswers(started.port).catch(() => false))) at = started.port;
      if (at != null && alive.current) {
        const url = localUrl(at);
        setLive({ state: "open", url });
        open(url);
        return;
      }
    }
    if (alive.current) setLive({ state: "slow" });
  };

  const begin = async () => {
    if (!recipe || !runnable || busy) return;
    setPhase({ at: "running" });
    setLive(null);
    setNote(null);
    if (remember && !isSaved) {
      try {
        await ipc.saveRunRecipe(workspaceId, recipe);
      } catch (e) {
        setNote(`Couldn't save ${RUN_FILE}: ${whatWentWrong(e)}`);
      }
    }
    let threadId: string | null = null;
    if (recipe.kind !== "static") {
      threadId = await useChatStore
        .getState()
        .ensureThread(workspaceId)
        .catch(() => "");
      if (!threadId) {
        setPhase({ at: "done", outcome: { outcome: "refused", message: "Not run: no conversation could be opened in this workspace." } });
        return;
      }
    }
    foreground.current = recipe.kind === "cli" || recipe.kind === "tests";
    let outcome: RecipeOutcome;
    try {
      outcome = await ipc.startRunRecipe(workspaceId, threadId, recipe);
    } catch (e) {
      outcome = { outcome: "refused", message: whatWentWrong(e) };
    } finally {
      foreground.current = false;
    }
    if (!alive.current) return;
    setPhase({ at: "done", outcome });
    // A result card of this workspace shows what it came to (#1321).
    useRunRecipeStore.getState().noteOutcome(workspaceId, outcome);
    // The project changed since the report: read it again, so what the
    // dialog shows is what would run.
    if (outcome.outcome === "refused" && outcome.message === CHANGED_SINCE) void load();
    if (outcome.outcome === "serving") open(outcome.url);
    if (outcome.outcome === "started") {
      void useBackgroundProcessStore.getState().loadWorkspace(workspaceId);
      if (outcome.running) void follow(outcome);
      else setLive({ state: "ended", why: ended(outcome.exitCode) });
    }
  };

  const stopServing = async () => {
    await ipc.stopStaticPreview(workspaceId).catch(() => false);
    if (!alive.current) return;
    setReport((r) => (r ? { ...r, preview: null } : r));
    setPhase({ at: "idle" });
    setNote("Stopped serving.");
  };

  const stopStarted = async (threadId: string, procId: string) => {
    try {
      await ipc.stopBackgroundProcess(threadId, procId);
      if (alive.current) setLive({ state: "ended", why: "It was stopped." });
    } catch (e) {
      if (alive.current) setNote(`Couldn't stop it: ${whatWentWrong(e)}`);
    }
  };

  // The Recent list's Open it already was the click: a recipe still kept
  // (`report.saved`, chosen first) runs once, through the same begin.
  const began = useRef(false);
  useEffect(() => {
    // One that downloads waits for the yes, kept or not (#1314).
    if (!beginKept || began.current || !report || !recipe || !isSaved || chosen !== 0 || downloadsFirst(recipe)) return;
    began.current = true;
    void begin();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, when the report arrives
  }, [beginKept, report]);

  const outcome = phase.at === "done" ? phase.outcome : null;
  const title = loadError ? "The workspace couldn't be read" : recipe ? recipe.label : "Reading the workspace…";

  return (
    <ModalShell
      onClose={onClose}
      closeOnBackdrop={false}
      ariaLabel="Open what this workspace builds"
      initialFocus={confirm}
      panelClassName="w-full max-w-[560px]"
    >
      <div
        data-tour="open-it-dialog"
        className={`${DIALOG_SHEET} flex max-h-[80vh] w-full flex-col overflow-y-auto normal-case tracking-normal`}
      >
        <p className="octo-label m-0">Open it</p>
        <h2 className={`mt-2 ${DIALOG_TITLE}`} title={title}>
          {title}
        </h2>
        {loadError && (
          <StatusLine
            role="alert"
            text={loadError}
            lines={4}
            copy={() => workspaceReport(loadError, workspaceId)}
            box="octo-fade-in mt-3"
            className="text-[12.5px] leading-[1.5] text-octo-rouge"
          />
        )}

        {report?.expectedMismatch && (
          <p className="octo-fade-in m-0 mt-3 text-[12.5px] leading-[1.5] text-octo-warning">{report.expectedMismatch}</p>
        )}

        {choices.length > 1 && (
          <ul aria-label="What Octopush can run here" className="m-0 mt-4 flex list-none flex-col gap-1 p-0">
            {choices.map((r, i) => (
              <li key={`${i}:${r.kind}:${r.cwd}`}>
                <button
                  type="button"
                  aria-pressed={i === chosen}
                  disabled={busy}
                  onClick={() => {
                    setChosen(i);
                    setPhase({ at: "idle" });
                    setLive(null);
                  }}
                  className={`octo-rise-in flex h-8 w-full items-center gap-3 rounded-control border px-3 text-left transition-colors duration-[var(--dur-quick)] ${RING} ${
                    i === chosen
                      ? "border-[color:var(--brass-dim)] bg-[var(--brass-ghost)] text-octo-ivory"
                      : "border-transparent text-octo-sage hover:bg-octo-panel-2"
                  }`}
                >
                  <span className="min-w-0 flex-1 truncate text-[12.5px]" title={r.label}>
                    {r.label}
                  </span>
                  <span className="shrink-0 text-[12px] text-octo-mute">
                    {originWord(recipeOrigin(r, report)) ?? kindWord(r.kind)}
                    {r.runsProjectCode && " · runs project code"}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}

        {recipe && (
          <div key={`${recipe.kind}:${chosen}`} className="octo-fade-in mt-4 flex flex-col gap-3">
            {recipeOrigin(recipe, report) === "suggested" && (
              <p data-tour="open-it-suggested" className="m-0 text-[12.5px] leading-[1.5] text-octo-warning">
                {report?.changed && report.changed.length > 0
                  ? `Changed since you chose it in Octopush, so it needs your yes again. Read what changed before you run it.`
                  : report?.chosenUnresolved
                    ? `You chose it in Octopush, but Octopush can't resolve everything it runs, so it asks for your yes every time. Read every script below before you run it.`
                    : `Suggested by the repo's ${RUN_FILE}, not chosen in Octopush yet. Read the line before you run it.`}
              </p>
            )}
            {recipeOrigin(recipe, report) === "suggested" && report?.changed && report.changed.length > 0 && (
              <div>
                <p className={LIST_LABEL}>What changed since you chose it</p>
                <ul data-tour="open-it-changed" className="m-0 mt-1 flex list-none flex-col gap-0.5 p-0">
                  {report.changed.map((line) => (
                    <li
                      key={line}
                      className={`break-all font-mono text-[11.5px] ${line.startsWith("+ ") ? "text-octo-verdigris" : "text-octo-rouge"}`}
                    >
                      {line}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {recipe.runsProjectCode && (
              <p data-tour="open-it-project-code" className="m-0 text-[12.5px] leading-[1.5] text-octo-warning">
                It runs project code, so what it does is up to that code.
              </p>
            )}
            <p className="m-0 text-[13px] leading-[1.5] text-octo-sage">{recipePromise(recipe, port)}</p>
            {command && (
              <div>
                <p className={LIST_LABEL}>It runs</p>
                <pre
                  data-tour="open-it-command"
                  className="m-0 mt-1.5 whitespace-pre-wrap break-all rounded-control bg-octo-onyx px-3 py-2 font-mono text-[11.5px] text-octo-ivory"
                >
                  {command}
                </pre>
                <p className="m-0 mt-1 font-mono text-[11px] text-octo-mute">
                  {recipePlace(recipe)}
                  {posture && ` · ${posture}`}
                </p>
              </div>
            )}
            {recipe.kind === "static" && (
              <p className="m-0 font-mono text-[11px] text-octo-mute">
                {recipePlace(recipe)}
                {port != null && ` · 127.0.0.1:${port}`}
              </p>
            )}
            {recipe.alsoRuns && recipe.alsoRuns.length > 0 && (
              <div>
                <p className={LIST_LABEL}>Also runs</p>
                <ul data-tour="open-it-also-runs" className="m-0 mt-1 flex list-none flex-col gap-0.5 p-0">
                  {recipe.alsoRuns.map((line) => (
                    <li key={line} className="break-all font-mono text-[11.5px] text-octo-ivory">
                      {line}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {recipe.reads && recipe.reads.length > 0 && (
              <div>
                <p className={LIST_LABEL}>Package manager settings it reads</p>
                <ul data-tour="open-it-reads" className="m-0 mt-1 flex list-none flex-col gap-0.5 p-0">
                  {recipe.reads.map((line) => (
                    <li key={line} className="break-all font-mono text-[11.5px] text-octo-sage">
                      {line}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {recipe.usesPackageManager && (
              <p data-tour="open-it-global-config" className="m-0 text-[12px] leading-[1.5] text-octo-mute">
                Your own global package manager settings (~/.npmrc and the like) apply too. Octopush doesn't read them.
              </p>
            )}
            {recipe.setup && (
              <p className="m-0 text-[12.5px] text-octo-warning">
                It installs dependencies first: <span className="font-mono text-[11.5px]">{recipe.setup}</span>
              </p>
            )}
            {downloadsFirst(recipe) && (
              <div data-tour="open-it-downloads">
                <p className="m-0 text-[12.5px] leading-[1.5] text-octo-warning">
                  It may download before or while it runs, so Octopush asks for your yes every time:
                </p>
                <ul className="m-0 mt-1 flex list-none flex-col gap-0.5 p-0">
                  {recipe.downloads?.map((what) => (
                    <li key={what} className="text-[12px] leading-snug text-octo-warning">
                      {what}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {recipe.evidence.length > 0 && (
              <div>
                <p className={LIST_LABEL}>Why Octopush thinks so</p>
                <ul data-tour="open-it-evidence" className="m-0 mt-1 flex list-none flex-col gap-0.5 p-0">
                  {recipe.evidence.map((e) => (
                    <li key={e} className="break-words text-[12px] leading-snug text-octo-sage">
                      {e}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {report?.savedError && (
              <p className="m-0 text-[12px] text-octo-rouge">{report.savedError}</p>
            )}
            {runnable && !isSaved && (
              <label className="flex cursor-pointer items-center gap-2 text-[12.5px] text-octo-sage">
                <input
                  type="checkbox"
                  checked={remember}
                  disabled={busy}
                  onChange={(e) => setRemember(e.target.checked)}
                  className={`accent-octo-brass ${RING}`}
                />
                Remember this for the workspace in <span className="font-mono text-[11.5px]">{RUN_FILE}</span>
              </label>
            )}
          </div>
        )}

        {report?.preview && phase.at === "idle" && (
          <div className="octo-fade-in mt-4 flex items-center gap-2 text-[12.5px] text-octo-sage">
            <span className="min-w-0 flex-1 truncate">Serving now at {report.preview.url}</span>
            <button type="button" className={LINK} onClick={() => open(report.preview!.url)}>
              Open
            </button>
            <button type="button" className={STOP} onClick={() => void stopServing()}>
              Stop serving
            </button>
          </div>
        )}

        <Result
          workspaceId={workspaceId}
          outcome={outcome}
          live={live}
          onOpen={open}
          onStopServing={() => void stopServing()}
          onStopStarted={(t, p) => void stopStarted(t, p)}
        />
        {busy && recipe && (recipe.kind === "cli" || recipe.kind === "tests") && (
          <div className="octo-fade-in mt-4 flex items-center gap-3">
            <p className="m-0 flex-1 text-[12.5px] text-octo-sage">Running…</p>
            <button type="button" className={STOP} onClick={() => void ipc.stopRunRecipe(workspaceId).catch(() => false)}>
              Stop it
            </button>
          </div>
        )}
        {note && (
          <StatusLine role="status" text={note} lines={4} box="octo-fade-in mt-3" className="text-[12px] leading-[1.5] text-octo-mute" />
        )}

        <div className={DIALOG_ACTIONS}>
          <Button variant="quiet" onClick={onClose}>
            {outcome ? "Close" : "Not now"}
          </Button>
          {runnable && (
            <Button ref={confirm} variant="ink" tour={tourId("open-it-begin")} disabled={busy} onClick={() => void begin()}>
              {outcome ? "Again" : ctaFor(recipe!.kind)}
            </Button>
          )}
        </div>
      </div>
    </ModalShell>
  );
}

function Result({
  workspaceId,
  outcome,
  live,
  onOpen,
  onStopServing,
  onStopStarted,
}: {
  workspaceId: string;
  outcome: RecipeOutcome | null;
  live: Live | null;
  onOpen: (url: string) => void;
  onStopServing: () => void;
  onStopStarted: (threadId: string, procId: string) => void;
}) {
  if (!outcome) return null;
  if (outcome.outcome === "refused") {
    return (
      <StatusLine
        role="alert"
        tour={tourId("open-it-result")}
        text={outcome.message}
        lines={4}
        copy={() => workspaceReport(outcome.message, workspaceId)}
        box="octo-fade-in mt-4"
        className="text-[12.5px] leading-[1.5] text-octo-rouge"
      />
    );
  }
  if (outcome.outcome === "serving") {
    return (
      <div data-tour="open-it-result" className="octo-fade-in mt-4 flex items-center gap-2 text-[12.5px] text-octo-sage">
        <span className="min-w-0 flex-1 truncate">Serving at {outcome.url}</span>
        <button type="button" className={LINK} onClick={() => onOpen(outcome.url)}>
          Open again
        </button>
        <button type="button" className={STOP} onClick={onStopServing}>
          Stop serving
        </button>
      </div>
    );
  }
  if (outcome.outcome === "started") {
    const running = live?.state === "waiting" || live?.state === "open" || live?.state === "slow";
    return (
      <div data-tour="open-it-result" className="octo-fade-in mt-4 flex flex-col gap-2 text-[12.5px] text-octo-sage">
        <div className="flex items-center gap-3">
          <span className="min-w-0 flex-1">
            Started as <span className="font-mono text-[11.5px]">{outcome.procId}</span> in this workspace's conversation.
            {live?.state === "waiting" && ` Waiting for it to answer on port ${outcome.port}…`}
            {live?.state === "slow" && " It hasn't answered yet; its output is in Talk's process panel."}
            {live?.state === "ended" && ` ${live.why}`}
          </span>
          {running && (
            <button type="button" className={STOP} onClick={() => onStopStarted(outcome.threadId, outcome.procId)}>
              Stop it
            </button>
          )}
        </div>
        {live?.state === "open" && (
          <button type="button" className={`${LINK} self-start`} onClick={() => onOpen(live.url)}>
            Open {live.url} again
          </button>
        )}
        {live?.state === "ended" && outcome.output && (
          <pre className="m-0 max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-control bg-octo-onyx px-3 py-2 font-mono text-[11.5px] text-octo-sage">
            {outcome.output}
          </pre>
        )}
      </div>
    );
  }
  return (
    <div data-tour="open-it-result" className="octo-fade-in mt-4 flex flex-col gap-2">
      <p className={`m-0 text-[12.5px] ${outcome.ok ? "text-octo-verdigris" : "text-octo-rouge"}`}>
        {outcome.stopped ? "Stopped." : outcome.ok ? "It ran and exited 0." : "It failed."}
      </p>
      {outcome.output && (
        <pre className="m-0 max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-control bg-octo-onyx px-3 py-2 font-mono text-[11.5px] text-octo-sage">
          {outcome.output}
        </pre>
      )}
    </div>
  );
}
