import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { FolderOpen } from "lucide-react";
import { ipc } from "../lib/ipc";
import { useChatStore } from "../stores/chatStore";
import { useRunRecipeStore } from "../stores/runRecipeStore";
import { useBackgroundProcessStore } from "../stores/backgroundProcessStore";
import { ANSWER_WAIT_MS, POLL_MS } from "./OpenItDialog";
import { StatusLine } from "./StatusLine";
import { workspaceReport } from "../lib/stageReport";
import { errorText } from "../lib/statusReport";
import {
  CHANGED_SINCE,
  localUrl,
  postureLine,
  recipePlace,
  recipePort,
  shownCommand,
  type RecipeOutcome,
  type RecipeReport,
  type RunRecipe,
} from "../lib/runRecipe";
import {
  LOOKED_FOR,
  endsWith,
  templateMissed,
  templatePromise,
  filesWord,
  oneClick,
  primaryRecipe,
  servesWithoutClick,
  windowCaption,
  windowCta,
  windowUrl,
  type CrewNotes,
  type ReceiptRow,
} from "../lib/resultCard";

const RING = "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-octo-brass";
/** The card's links: upright serif, sage, ivory on hover (the card keeps one brass element). */
const LINK = `rounded font-serif text-[13px] text-octo-sage underline decoration-octo-hairline underline-offset-2 transition-colors duration-[var(--dur-quick)] hover:text-octo-ivory ${RING}`;
const CTA = `rounded-md border border-[color:var(--brass-dim)] bg-[var(--brass-ghost)] px-3 py-1.5 font-serif text-[13px] text-octo-brass transition-colors duration-[var(--dur-quick)] hover:text-octo-brass-hi disabled:cursor-default disabled:opacity-50 ${RING}`;
const STOP = `rounded-md border border-[color:var(--rouge-border)] px-2.5 py-1 font-mono text-[10px] text-octo-rouge transition-colors duration-[var(--dur-quick)] hover:bg-[var(--rouge-active-bg)] ${RING}`;
/** A block's name in the receipt: the label voice (#1352; it was mono caps). */
const EYEBROW = "octo-label m-0";

/** The page the window frames is laid out at this size, then scaled to the
 *  window's width (16:10), so it reads as the page and not as its phone layout. */
const PAGE_W = 1280;
const PAGE_H = 800;
/** How often the window checks that the preview still answers. */
const ANSWER_CHECK_MS = 5000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const whatWentWrong = (e: unknown) => errorText(e) || "unknown error";

/** What the card's window shows. */
export type WindowState =
  | { at: "reading" }
  | { at: "unreadable"; why: string }
  | { at: "idle" }
  | { at: "starting" }
  | { at: "serving"; url: string; port: number }
  | { at: "gone"; port: number }
  | { at: "left" }
  | { at: "running" }
  | { at: "ran"; ok: boolean; stopped: boolean; output: string }
  | { at: "started"; threadId: string; procId: string; port: number; live: "waiting" | "answering" | "ended" | "slow"; why?: string; output: string }
  | { at: "refused"; message: string };

/**
 * The window's run: the workspace's recipe report, the preview served without
 * a click for a static page, a kept recipe run on one click, everything else
 * handed to the "Open it" dialog, whose outcome comes back here. It runs only
 * through `startRunRecipe`, the engine's one entry (#1312), so the card has no
 * trust path of its own.
 */
export function useResultWindow(workspaceId: string) {
  const [report, setReport] = useState<RecipeReport | null>(null);
  const [state, setState] = useState<WindowState>({ at: "reading" });
  const alive = useRef(true);
  // A CLI or test run the card started: leaving the card stops it, as
  // closing the dialog does, since nothing else shows its output.
  const foreground = useRef(false);
  // The dialog outcomes already shown.
  const seenSeq = useRef(useRunRecipeStore.getState().outcomes[workspaceId]?.seq ?? 0);
  const served = useRef(false);

  const recipe = primaryRecipe(report);

  const load = useCallback(async (): Promise<RecipeReport | null> => {
    const threadId = useChatStore.getState().getActiveThread(workspaceId);
    try {
      const r = await ipc.runRecipes(workspaceId, threadId);
      if (alive.current) setReport(r);
      return r;
    } catch (e) {
      if (alive.current) setState({ at: "unreadable", why: whatWentWrong(e) });
      return null;
    }
  }, [workspaceId]);

  const follow = useCallback(
    async (started: Extract<RecipeOutcome, { outcome: "started" }>) => {
      const base = { at: "started" as const, threadId: started.threadId, procId: started.procId, port: started.port, output: started.output };
      setState({ ...base, live: "waiting" });
      const deadline = Date.now() + ANSWER_WAIT_MS;
      while (alive.current && Date.now() < deadline) {
        await sleep(POLL_MS);
        if (!alive.current) return;
        const list = await ipc.listWorkspaceBackgroundProcesses(workspaceId).catch(() => null);
        if (!list) continue;
        const proc = list.find((p) => p.threadId === started.threadId && p.id === started.procId);
        if (!proc || !proc.running) {
          const why = !proc ? "It is no longer listed." : proc.stopped ? "It was stopped." : proc.exitCode == null ? "It ended." : `It ended with exit ${proc.exitCode}.`;
          setState({ ...base, live: "ended", why });
          return;
        }
        const at = proc.port ?? ((await ipc.recipePortAnswers(started.port).catch(() => false)) ? started.port : null);
        if (at != null && alive.current) {
          setState({ ...base, port: at, live: "answering" });
          return;
        }
      }
      if (alive.current) setState({ ...base, live: "slow" });
    },
    [workspaceId],
  );

  const apply = useCallback(
    (outcome: RecipeOutcome) => {
      if (!alive.current) return;
      switch (outcome.outcome) {
        case "serving":
          setState({ at: "serving", url: outcome.url, port: outcome.port });
          break;
        case "ran":
          setState({ at: "ran", ok: outcome.ok, stopped: outcome.stopped, output: outcome.output });
          break;
        case "started":
          void useBackgroundProcessStore.getState().loadWorkspace(workspaceId);
          if (outcome.running) void follow(outcome);
          else {
            const why = outcome.exitCode == null ? "It ended." : `It ended with exit ${outcome.exitCode}.`;
            setState({ at: "started", threadId: outcome.threadId, procId: outcome.procId, port: outcome.port, live: "ended", why, output: outcome.output });
          }
          break;
        case "refused":
          setState({ at: "refused", message: outcome.message });
          // The project changed since the report: read it again, so what the
          // window shows is what would run.
          if (outcome.message === CHANGED_SINCE) void load();
          break;
      }
    },
    [follow, load, workspaceId],
  );

  /** Run `r` through the engine: no click needed for a static page, the
   *  user's one click for a kept recipe. */
  const run = useCallback(
    async (r: RunRecipe) => {
      let threadId: string | null = null;
      if (r.kind !== "static") {
        threadId = await useChatStore
          .getState()
          .ensureThread(workspaceId)
          .catch(() => "");
        if (!threadId) {
          apply({ outcome: "refused", message: "Not run: no conversation could be opened in this workspace." });
          return;
        }
      }
      setState(r.kind === "cli" || r.kind === "tests" ? { at: "running" } : { at: "starting" });
      foreground.current = r.kind === "cli" || r.kind === "tests";
      let outcome: RecipeOutcome;
      try {
        outcome = await ipc.startRunRecipe(workspaceId, threadId, r);
      } catch (e) {
        outcome = { outcome: "refused", message: whatWentWrong(e) };
      } finally {
        foreground.current = false;
      }
      apply(outcome);
    },
    [apply, workspaceId],
  );

  useEffect(() => {
    alive.current = true;
    void load();
    return () => {
      alive.current = false;
      if (foreground.current) void ipc.stopRunRecipe(workspaceId).catch(() => false);
    };
  }, [load, workspaceId]);

  // The report is in: a preview already serving shows; a static page on one
  // click's terms serves without one; anything else waits for its CTA.
  useEffect(() => {
    if (!report) return;
    setState((s) => {
      if (s.at !== "reading") return s;
      if (report.preview && recipe?.kind === "static") return { at: "serving", url: report.preview.url, port: report.preview.port };
      return { at: "idle" };
    });
    if (!served.current && !report.preview && recipe && servesWithoutClick(recipe, report)) {
      served.current = true;
      void run(recipe);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per report
  }, [report]);

  // What the "Open it" dialog's run came to shows here; a choice kept there
  // is read again when it closes.
  useEffect(() => {
    return useRunRecipeStore.subscribe((s, prev) => {
      const noted = s.outcomes[workspaceId];
      if (noted && noted.seq > seenSeq.current) {
        seenSeq.current = noted.seq;
        apply(noted.outcome);
      }
      if (prev.openFor === workspaceId && s.openFor !== workspaceId) void load();
    });
  }, [apply, load, workspaceId]);

  // Before it frames a page, the window asks the preview whether it would
  // serve that page there (#1330): one that holds a meta refresh or a
  // preconnect, prefetch or prerender link isn't framed and opens in the
  // browser instead. A check that fails frames nothing.
  const servingUrl = state.at === "serving" ? state.url : null;
  const [frameCheck, setFrameCheck] = useState<{ url: string; why: string | null } | null>(null);
  useEffect(() => {
    if (servingUrl == null) return;
    let path: string;
    try {
      path = new URL(servingUrl).pathname;
    } catch {
      setFrameCheck({ url: servingUrl, why: COULDNT_CHECK });
      return;
    }
    let live = true;
    ipc
      .previewWindowRefusal(workspaceId, path)
      .then((why) => live && setFrameCheck({ url: servingUrl, why: why ?? null }))
      .catch(() => live && setFrameCheck({ url: servingUrl, why: COULDNT_CHECK }));
    return () => {
      live = false;
    };
  }, [servingUrl, workspaceId]);
  /** The check for the page on show: `undefined` while it is asked. */
  const refusal = frameCheck && frameCheck.url === servingUrl ? frameCheck.why : undefined;

  // While it frames the preview, the window checks it still answers.
  const servingPort = state.at === "serving" ? state.port : null;
  useEffect(() => {
    if (servingPort == null) return;
    const timer = setInterval(() => {
      void ipc
        .recipePortAnswers(servingPort)
        .then((ok) => {
          if (!ok && alive.current) setState((s) => (s.at === "serving" && s.port === servingPort ? { at: "gone", port: servingPort } : s));
        })
        .catch(() => {});
    }, ANSWER_CHECK_MS);
    return () => clearInterval(timer);
  }, [servingPort]);

  /** The window's CTA: one click runs a kept recipe or serves a static page
   *  again; anything else opens the "Open it" dialog. */
  const primary = useCallback(() => {
    if (recipe && oneClick(recipe, report)) void run(recipe);
    else useRunRecipeStore.getState().open(workspaceId);
  }, [recipe, report, run, workspaceId]);

  const stop = useCallback(() => {
    void ipc.stopRunRecipe(workspaceId).catch(() => false);
  }, [workspaceId]);

  /** The frame left the preview (it navigated): it is taken down. */
  const left = useCallback(() => setState({ at: "left" }), []);

  /** Where **Open it** takes the user: the page or the server in their
   *  browser once there is one; otherwise the dialog. */
  const openUrl = state.at === "serving" ? state.url : state.at === "started" && state.live === "answering" ? localUrl(state.port) : null;

  return { report, recipe, state, primary, stop, left, openUrl, refusal };
}

/** Why the window doesn't show a page whose check couldn't be made. */
export const COULDNT_CHECK = "Octopush couldn't check it";

/** Props shared by the card's two forms. */
interface Props {
  workspaceId: string;
  workspacePath: string;
  /** Direct's two-column card with the receipt; Talk and Run show the
   *  compact form: title, window (or the line and its CTA), link line. */
  variant: "full" | "compact";
  /** The card's title (Direct: the brief). Without one, the recipe's label. */
  title?: string | null;
  eyebrow?: string;
  /** Files the build changed, when known. */
  files?: number | null;
  onReadDiff?: () => void;
  /** Receipt rows after "Ends with" (Direct: At most, Ran in). */
  rows?: ReceiptRow[];
  /** The crew's own lists from its README. */
  notes?: CrewNotes | null;
  /** The card's foot (Direct, once the run completed), given the recipe. */
  foot?: (recipe: RunRecipe | null) => ReactNode;
  /** Move focus to the title on mount (the reveal), never to a CTA. */
  focusTitle?: boolean;
}

/**
 * The result card (#1321): at the end of a build in Talk, Direct or Run it
 * names what was built and offers the inferred recipe as one upright-serif
 * phrase. A static page serves without a click into a script-less window; a
 * kept recipe runs on one click; anything else opens the "Open it" dialog.
 */
export function ResultCard({ workspaceId, workspacePath, variant, title, eyebrow, files, onReadDiff, rows = [], notes, foot, focusTitle }: Props) {
  const w = useResultWindow(workspaceId);
  const titleRef = useRef<HTMLHeadingElement | null>(null);
  useEffect(() => {
    if (focusTitle) titleRef.current?.focus({ preventScroll: true });
  }, [focusTitle]);

  const shownTitle = title?.trim() || w.recipe?.label || "What the build made";
  const openIt = () => {
    if (w.openUrl) void ipc.openFileInSystem(w.openUrl).catch(() => {});
    else useRunRecipeStore.getState().open(workspaceId);
  };
  const links = (
    <div className="mt-2 flex flex-wrap items-baseline gap-x-2 gap-y-1 text-[12px] text-octo-mute">
      <button
        type="button"
        onClick={openIt}
        title={w.openUrl ? "Opens it in your default browser" : "Run or preview what this workspace builds"}
        className={LINK}
      >
        Open it
      </button>
      {onReadDiff && (
        <>
          <span aria-hidden>·</span>
          <button type="button" onClick={onReadDiff} title="Open this build's diff in Review" className={LINK}>
            Read the diff
          </button>
        </>
      )}
      {files != null && files > 0 && (
        <>
          <span aria-hidden>·</span>
          <span className="octo-tabular font-mono text-[11px]">{filesWord(files)}</span>
        </>
      )}
    </div>
  );

  const theWindow = <ResultWindow w={w} workspaceId={workspaceId} workspacePath={workspacePath} boxed={variant === "full" || w.recipe?.kind === "static"} />;

  if (variant === "compact") {
    return (
      <section data-tour="result-card" aria-label="What the build made" className="octo-fade-in flex min-w-0 flex-col gap-2">
        <h3 ref={titleRef} tabIndex={-1} className="m-0 truncate font-serif text-[15px] leading-snug text-octo-ivory outline-none" title={shownTitle}>
          {shownTitle}
        </h3>
        {theWindow}
        {links}
      </section>
    );
  }

  return (
    <section data-tour="result-card" aria-label="What the build made" className="octo-result min-h-0 flex-1 overflow-y-auto px-5 py-4">
      <div className="octo-result-grid">
        <div className="octo-fade-in min-w-0">
          {theWindow}
          {links}
        </div>
        <div className="octo-fade-in min-w-0">
          {eyebrow && <p className="octo-label m-0">{eyebrow}</p>}
          <h3 ref={titleRef} tabIndex={-1} className="m-0 mb-3.5 mt-1.5 font-serif text-[22px] leading-tight text-octo-ivory outline-none">
            {shownTitle}
          </h3>
          <div data-tour="result-receipt" className="flex flex-col">
            {[endsRow(w), ...rows].map((row, i) => (
              <div
                key={row.label}
                className="octo-rise-in grid grid-cols-[74px_minmax(0,1fr)] gap-x-2.5 gap-y-0.5 border-t border-octo-hairline py-[7px] font-mono text-[12px]"
                style={{ animationDelay: `calc(var(--stagger-step) * ${i})` }}
              >
                <span className="pt-[3px] text-[9px] uppercase tracking-[0.2em] text-octo-mute">{row.label}</span>
                <span className="octo-tabular min-w-0 text-octo-ivory" title={row.title}>
                  {row.value}
                </span>
                <span
                  aria-live={i === 0 ? "polite" : undefined}
                  className={`octo-tabular col-start-2 text-[11px] ${
                    row.tone === "kept" ? "text-octo-verdigris" : row.tone === "warning" ? "text-octo-warning" : "text-octo-sage"
                  }`}
                >
                  {row.how}
                </span>
              </div>
            ))}
          </div>
          {notes && (notes.checked.length > 0 || notes.notChecked.length > 0) && (
            <div className="octo-rise-in mt-3.5" style={{ animationDelay: "calc(var(--stagger-step) * 3)" }}>
              {notes.checked.length > 0 && (
                <>
                  <p className={EYEBROW}>The crew checked</p>
                  <ul className="m-0 mb-2.5 mt-1 pl-3.5 text-[12px] text-octo-sage">
                    {notes.checked.map((n) => (
                      <li key={n}>{n}</li>
                    ))}
                  </ul>
                </>
              )}
              {notes.notChecked.length > 0 && (
                <>
                  <p className={EYEBROW}>The crew did not check</p>
                  <ul className="m-0 mb-2.5 mt-1 pl-3.5 text-[12px] text-octo-sage">
                    {notes.notChecked.map((n) => (
                      <li key={n}>{n}</li>
                    ))}
                  </ul>
                </>
              )}
              <p className="m-0 text-[11px] text-octo-mute">The crew's own words, from its README.</p>
            </div>
          )}
          {foot?.(w.recipe)}
        </div>
      </div>
    </section>
  );
}

/** The receipt's first row, from what the window shows. */
function endsRow(w: ReturnType<typeof useResultWindow>): ReceiptRow {
  const kind = w.recipe?.kind ?? "unknown";
  const s = w.state;
  // A project from a template (#1320): the clause is the template's own, and
  // a build that doesn't end that way says so in amber, with no tick.
  const promise = templatePromise(w.report, w.recipe);
  const value = promise ? promise.endsWith : w.report ? endsWith(kind) : "not known yet";
  if (promise && !promise.kept) {
    return { label: "Ends with", value, how: templateMissed(w.recipe, promise.kind, promise.why), tone: "warning", title: promise.why ?? undefined };
  }
  const row = (how: string, tone: ReceiptRow["tone"]): ReceiptRow =>
    promise
      ? {
          label: "Ends with",
          value,
          how: `${how} · from the template`,
          tone,
          title: `The ${promise.name} template promised it, and Octopush checked it against what the crew built`,
        }
      : { label: "Ends with", value, how, tone };
  if (s.at === "reading") return row("reading the workspace…", "plain");
  if (s.at === "unreadable") return row("the workspace couldn't be read", "warning");
  if (kind === "unknown") return row("Octopush found no way to run it", "warning");
  switch (s.at) {
    case "starting":
      return row(kind === "static" ? "starting the preview…" : "starting…", "plain");
    case "serving":
      return w.refusal ? row("✓ serving now · open it in your browser", "kept") : row("✓ serving now", "kept");
    case "gone":
      return row("the preview stopped answering", "warning");
    case "left":
      return row("the window was closed", "warning");
    case "running":
      return row("running…", "plain");
    case "ran":
      return s.stopped ? row("stopped", "plain") : s.ok ? row("✓ ran, exit 0", "kept") : row("it ran and failed", "warning");
    case "started":
      return s.live === "answering"
        ? row("✓ running now", "kept")
        : s.live === "ended"
          ? row(s.why ?? "it ended", "warning")
          : row("started, not answering yet", "plain");
    case "refused":
      return row("not run", "warning");
    default:
      return row("ready to run, on your word", "plain");
  }
}

/**
 * The window: a static page in a frame that runs no script (the frame's
 * `sandbox` has no `allow-scripts`, and the preview serves the page under its
 * window policy, `run_recipe::preview::FRAMED_CSP`); it takes no pointer,
 * focus or keyboard (`inert`), is skipped by Tab and is taken down if it ever
 * loads a second document. Other kinds show their exact line and CTA, then
 * what came of the run.
 */
function ResultWindow({
  w,
  workspaceId,
  workspacePath,
  boxed,
}: {
  w: ReturnType<typeof useResultWindow>;
  workspaceId: string;
  workspacePath: string;
  boxed: boolean;
}) {
  const { recipe, report, state } = w;
  const kind = recipe?.kind ?? "unknown";
  const box = useRef<HTMLDivElement | null>(null);
  const [scale, setScale] = useState(0.4);
  useEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      const width = el.clientWidth;
      if (width > 0) setScale(width / PAGE_W);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [boxed]);

  const port = recipe && report ? recipePort(recipe, report.ports) : null;
  const command = recipe ? shownCommand(recipe, port) : null;
  const posture = recipe && kind !== "static" ? postureLine(report?.posture ?? null) : null;
  const viaDialog = !!recipe && kind !== "unknown" && !oneClick(recipe, report);
  const cta = kind === "static" && state.at !== "gone" && state.at !== "left" ? "Serve it" : windowCta(kind);
  const ctaTitle = viaDialog ? "Opens Open it, with every script and setting it runs shown before your yes" : undefined;

  const mono = (text: string, tone = "text-octo-mute") => <p className={`m-0 font-mono text-[11px] ${tone}`}>{text}</p>;

  let inner: ReactNode;
  let caption: string | null = null;
  if (state.at === "reading") {
    inner = <div className="m-auto">{mono("reading the workspace…")}</div>;
  } else if (state.at === "unreadable") {
    inner = (
      <StatusLine
        role="alert"
        text={state.why}
        lines={4}
        copy={() => workspaceReport(state.why, workspaceId)}
        box="m-auto px-4"
        className="text-[12px] leading-[1.5] text-octo-rouge"
      />
    );
  } else if (kind === "unknown") {
    inner = (
      <div className="m-auto flex max-w-[44ch] flex-col items-center gap-2 px-4 text-center">
        <p className="m-0 text-[12px] text-octo-sage">Octopush couldn't find a way to run this.</p>
        {mono(LOOKED_FOR)}
        <div className="mt-1 flex flex-wrap items-baseline justify-center gap-3">
          <button type="button" onClick={w.primary} className={CTA} title="Opens Open it, where you can see what Octopush found">
            Tell it how to run it
          </button>
          {workspacePath && (
            <button type="button" onClick={() => void ipc.openFileInSystem(workspacePath).catch(() => {})} className={LINK} title="Opens the workspace folder in Finder">
              <FolderOpen size={12} className="mr-1 inline align-[-1px]" aria-hidden />
              Open the folder
            </button>
          )}
        </div>
      </div>
    );
  } else if (state.at === "serving") {
    const src = windowUrl(state.url, state.port);
    const url = state.url;
    if (!src) {
      inner = <div className="m-auto">{mono("The preview isn't on this Mac's loopback, so the window doesn't show it.")}</div>;
    } else if (w.refusal === undefined) {
      inner = <div className="m-auto">{mono("checking the page…")}</div>;
    } else if (w.refusal) {
      // Not framed (#1330): it opens in the browser, on the user's click.
      caption = `127.0.0.1:${state.port} · serving · not shown in this window`;
      inner = (
        <div className="m-auto flex max-w-[48ch] flex-col items-center gap-2 px-4 text-center">
          <p className="m-0 text-[12px] leading-relaxed text-octo-sage">The window doesn't show this page: {w.refusal}.</p>
          <button
            type="button"
            onClick={() => void ipc.openFileInSystem(url).catch(() => {})}
            className={`${CTA} mt-1`}
            title="Opens it in your default browser"
          >
            Open it in your browser
          </button>
        </div>
      );
    } else {
      caption = windowCaption(state.port);
      inner = <FramedPage key={src} src={src} scale={scale} onLeft={w.left} />;
    }
  } else if (state.at === "starting") {
    inner = <div className="m-auto">{mono(kind === "static" ? "starting the preview…" : "starting…")}</div>;
  } else if (state.at === "running" || state.at === "ran") {
    const output = state.at === "ran" ? state.output : "";
    caption = state.at === "running" ? "running once" : state.stopped ? "stopped" : state.ok ? "ran once · exit 0" : "ran once · it failed";
    inner = (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <OutputPane text={output || (state.at === "running" ? "running…" : "It printed nothing.")} boxed={boxed} />
        {state.at === "running" && (
          <div className="flex justify-end border-t border-octo-hairline px-3 py-1.5">
            <button type="button" onClick={w.stop} className={STOP}>
              Stop it
            </button>
          </div>
        )}
      </div>
    );
  } else if (state.at === "started") {
    caption =
      state.live === "answering"
        ? `localhost:${state.port} · running · stop it from Talk's process panel`
        : state.live === "waiting"
          ? `waiting for it to answer on port ${state.port}…`
          : state.live === "slow"
            ? "It hasn't answered yet; its output is in Talk's process panel."
            : state.why ?? "It ended.";
    inner = (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <OutputPane
          text={state.live === "ended" && state.output ? state.output : `Started as ${state.procId} in this workspace's conversation.`}
          boxed={boxed}
        />
      </div>
    );
  } else if (state.at === "refused") {
    inner = (
      <div className="m-auto flex flex-col items-center gap-2 px-4 text-center">
        <StatusLine
          role="alert"
          text={state.message}
          lines={4}
          copy={() => workspaceReport(state.message, workspaceId)}
          className="text-left text-[12px] leading-relaxed text-octo-rouge"
          // Opened, a long message scrolls in the window rather than being
          // clipped by it (#2000).
          openClassName="octo-scroll max-h-32 overflow-y-auto"
        />
        <button type="button" onClick={() => useRunRecipeStore.getState().open(workspaceId)} className={LINK}>
          Read it in Open it
        </button>
      </div>
    );
  } else {
    // idle, gone, left: the exact line (or what it serves) and the CTA.
    const lead =
      state.at === "gone" ? "The preview stopped answering." : state.at === "left" ? "The page tried to leave the preview, so the window closed it." : null;
    inner = (
      <div className="m-auto flex min-w-0 max-w-full flex-col items-center gap-2 px-4 py-3 text-center">
        {lead && <p className="m-0 text-[12px] text-octo-sage">{lead}</p>}
        {command ? (
          <>
            <p className={EYEBROW}>It runs</p>
            <code className="max-w-full break-all font-mono text-[12px] text-octo-ivory">{command}</code>
            {recipe && mono(`${recipePlace(recipe)}${posture ? ` · ${posture}` : ""}`, "text-octo-mute text-[10px]")}
          </>
        ) : (
          recipe && kind === "static" && !lead && mono(`It serves ${recipePlace(recipe)}, read-only, on this Mac.`)
        )}
        <button type="button" onClick={w.primary} className={`${CTA} mt-1`} title={ctaTitle}>
          {cta}
        </button>
        {viaDialog && mono("Open it shows every script it runs before your yes.", "text-octo-mute text-[10px]")}
      </div>
    );
  }

  return (
    <div>
      <div
        ref={box}
        data-tour="result-window"
        className={`flex min-w-0 overflow-hidden rounded-[10px] border border-octo-hairline bg-octo-onyx ${boxed ? "aspect-[16/10]" : "min-h-[96px]"}`}
      >
        {inner}
      </div>
      <p aria-live="polite" className="m-0 mt-2 min-h-[14px] truncate font-mono text-[10px] text-octo-mute octo-tabular" title={caption ?? undefined}>
        {caption && <span className="octo-fade-in">{caption}</span>}
      </p>
    </div>
  );
}

/** A command's output, its end in view. */
function OutputPane({ text, boxed }: { text: string; boxed: boolean }) {
  const ref = useRef<HTMLPreElement | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [text]);
  return (
    <pre
      ref={ref}
      className={`octo-fade-in octo-scroll m-0 min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-all px-4 py-3 font-mono text-[11.5px] text-octo-sage ${boxed ? "" : "max-h-56"}`}
    >
      {text}
    </pre>
  );
}

/**
 * The page in the window. The frame's `sandbox` grants only
 * `allow-same-origin`: no scripts, forms, popups, modals, downloads or top
 * navigation, so it can never run code or move the app; its own origin
 * (`127.0.0.1:<port>`, never the app's) is kept so its styles and images load
 * past the preview's `Cross-Origin-Resource-Policy: same-origin`. The page is
 * asked for with the window's query, so the preview serves it under its own
 * policy too: scripts off, and nothing loaded from anywhere but the preview.
 * `inert` and `pointer-events: none` keep every click, key and focus out; a
 * second load (it navigated anyway) takes it down.
 */
function FramedPage({ src, scale, onLeft }: { src: string; scale: number; onLeft: () => void }) {
  const loads = useRef(0);
  return (
    <div className="relative min-w-0 flex-1 overflow-hidden bg-octo-ivory">
      <iframe
        src={src}
        title="Preview of the page the crew built"
        sandbox="allow-same-origin"
        referrerPolicy="no-referrer"
        tabIndex={-1}
        inert
        onLoad={(e) => {
          // The frame's initial empty document is the app's own origin and
          // readable; the preview's is not. Only a document Octopush can't
          // read counts, so a second one means the frame navigated.
          const doc = e.currentTarget.contentDocument;
          if (doc && doc.URL === "about:blank") return;
          loads.current += 1;
          if (loads.current > 1) onLeft();
        }}
        className="octo-fade-in pointer-events-none absolute left-0 top-0 origin-top-left border-0 bg-octo-ivory"
        style={{ width: PAGE_W, height: PAGE_H, transform: `scale(${scale})` }}
      />
    </div>
  );
}
