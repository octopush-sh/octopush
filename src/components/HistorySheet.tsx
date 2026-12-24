import { useEffect, useState } from "react";
import { RefreshCw, X, Laptop, ChevronLeft } from "lucide-react";
import { useHistoryStore } from "../stores/historyStore";
import { useSyncPrefsStore } from "../stores/syncPrefsStore";
import { runStatusMeta, stageStatusWord } from "../lib/runStatus";
import { formatRelTime } from "../lib/relTime";
import { labelForRole } from "../lib/stageMeta";
import { formatUsd, unpricedTitle } from "../lib/cost";
import { iconForRole, iconForTool } from "../lib/roleIcons";
import { ModalShell } from "./ModalShell";
import { Button, FOCUS_RING, ICON_BUTTON_CLASS } from "./controls/Button";
import { SHEET_FRAME, SHEET_HEAD, SHEET_HEADLINE } from "../lib/sheetStyles";
import { FadeSwap } from "./primitives/FadeSwap";
import { StageDots } from "./direct/StageDots";
import { DiffViewer } from "./DiffViewer";
import { ipc, type SyncedRun, type SyncedRunStageDetail } from "../lib/ipc";

const NO_MODELS: ReadonlySet<string> = new Set();

/** The models among `models` this Mac can't price, asked once per distinct
 *  model set. Synced stages carry no price flag (they were priced on another
 *  Mac), so an unknown or gateway model must read "unpriced", never "$0.00". */
function useUnpricedModels(models: (string | null)[]): ReadonlySet<string> {
  const key = [...new Set(models.filter((m): m is string => !!m))].sort().join("\n");
  const [found, setFound] = useState<{ key: string; models: ReadonlySet<string> }>({ key: "", models: NO_MODELS });
  useEffect(() => {
    if (!key) return;
    let live = true;
    ipc
      .unpricedModels(key.split("\n"))
      .then((list) => {
        if (live) setFound({ key, models: new Set(list) });
      })
      .catch(() => {
        // Can't tell — leave the figures as they are.
      });
    return () => {
      live = false;
    };
  }, [key]);
  return key ? found.models : NO_MODELS;
}

/** The unpriced models a run's stages used, in stage order, deduplicated.
 *  Only stages with no cost count: a stage priced on its origin Mac keeps its
 *  figure even when this Mac doesn't know its model. */
function unpricedIn(stages: { model: string | null; cost_usd: number }[], unpriced: ReadonlySet<string>): string[] {
  return [
    ...new Set(
      stages
        .filter((s) => s.cost_usd === 0)
        .map((s) => s.model)
        .filter((m): m is string => !!m && unpriced.has(m)),
    ),
  ];
}

type MarkedStage = { model: string | null; status: string; includes_unpriced?: boolean };

/** The summary stage that stands in for stages cut to fit the sync size
 *  limit: status "truncated", no model (`drop_trailing_stages`). */
function isFoldSummary(s: MarkedStage): boolean {
  return s.status === "truncated" && !s.model;
}

/** Whether a run's summary stage says stages folded into it (cut to fit the
 *  sync size limit) were unpriced on the Mac that ran them (#978). Their
 *  models didn't travel, so this Mac can't check them itself. */
function foldedUnpriced(stages: MarkedStage[]): boolean {
  return stages.some((s) => s.includes_unpriced === true && isFoldSummary(s));
}

/** Whether a stage's cost had no figure when it was synced (#1601): it is
 *  sent as 0 marked unpriced, and is an unknown, never a free stage. */
function noFigure(s: MarkedStage | undefined): boolean {
  return !!s && s.includes_unpriced === true && !isFoldSummary(s);
}

const FOLDED_UNPRICED_TITLE =
  "Some stages were folded into one summary to fit the sync limit, and at least one had no price on the Mac that ran it — those calls are not counted as spend or as savings.";

const NO_FIGURE_STAGE_TITLE = "This stage's cost didn't reach the account, so it isn't counted.";

const NO_FIGURE_RUN_TITLE = "A stage's cost didn't reach the account, so it isn't counted.";

function runUnpricedTitle(models: string[], folded: boolean, missing: boolean): string {
  return [
    models.length > 0 ? unpricedTitle(models) : "",
    missing ? NO_FIGURE_RUN_TITLE : "",
    folded ? FOLDED_UNPRICED_TITLE : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/** A run's total; " + unpriced" in mute when some of its stages can't be
 *  priced (by model, folded into its summary stage, or with no figure), or
 *  just "unpriced" when none of them could (never "$0.00"). */
function RunTotal({
  costUsd,
  unpricedModels,
  stages,
}: {
  costUsd: number;
  unpricedModels: string[];
  stages: MarkedStage[];
}) {
  const folded = foldedUnpriced(stages);
  const missing = stages.some(noFigure);
  const flagged = unpricedModels.length > 0 || folded || missing;
  const title = runUnpricedTitle(unpricedModels, folded, missing);
  if (costUsd === 0 && flagged) {
    return (
      <span className="text-octo-mute" title={title}>
        unpriced
      </span>
    );
  }
  return (
    <>
      {formatUsd(costUsd)}
      {flagged && (
        <span className="text-octo-mute" title={title}>
          {" "}+ unpriced
        </span>
      )}
    </>
  );
}

/** Global cross-machine run History (Pro-real Part B). The list (B1) shows the
 *  signed-in Pro user's terminal Direct runs from every machine; drilling into
 *  a run (B2) fetches its full story — per-stage journals, artifact texts, and
 *  diff snapshots — lazily from the cloud. Read-only.
 *
 *  SECURITY: every synced value (task, names, journal lines, artifacts, diffs)
 *  originates on another machine and is rendered as INERT TEXT via JSX children
 *  only — never `dangerouslySetInnerHTML`. Do not change that. */
export function HistorySheet() {
  const open = useHistoryStore((s) => s.open);
  const runs = useHistoryStore((s) => s.runs);
  const loading = useHistoryStore((s) => s.loading);
  const error = useHistoryStore((s) => s.error);
  const viewedRunId = useHistoryStore((s) => s.viewedRunId);
  const close = useHistoryStore((s) => s.close);
  const closeRun = useHistoryStore((s) => s.closeRun);
  const refresh = useHistoryStore((s) => s.refresh);
  const syncOn = useSyncPrefsStore((s) => s.historySync);
  const viewedDetail = useHistoryStore((s) => (s.viewedRunId ? s.detailByRun[s.viewedRunId] : undefined));
  const unpriced = useUnpricedModels(
    open
      ? [
          ...runs.flatMap((r) => r.stages.map((s) => s.model)),
          ...(viewedDetail?.stages.map((s) => s.model) ?? []),
        ]
      : [],
  );

  if (!open) return null;

  const viewedRun = viewedRunId ? runs.find((r) => r.run_id === viewedRunId) ?? null : null;

  return (
    <ModalShell onClose={close} ariaLabel="Run history" panelClassName="w-full max-w-[720px]">
      <div className={`${SHEET_FRAME} flex max-h-[76vh] flex-col`}>
        <div className={SHEET_HEAD}>
          {viewedRun && (
            <button
              type="button"
              onClick={closeRun}
              aria-label="Back to the history list"
              title="Back to the list"
              className={`${ICON_BUTTON_CLASS} -ml-2`}
            >
              <ChevronLeft size={15} aria-hidden />
            </button>
          )}
          <span className="octo-label">History across your Macs</span>
          <span className="flex-1" />
          {!viewedRun && (
            <button
              type="button"
              onClick={() => void refresh()}
              disabled={loading || !syncOn}
              aria-label="Refresh history"
              title={syncOn ? "Refresh from the cloud" : "History sync is off"}
              className={`${ICON_BUTTON_CLASS} disabled:opacity-45`}
            >
              <RefreshCw size={15} aria-hidden className={loading ? "animate-spin" : ""} />
            </button>
          )}
          <button type="button" onClick={close} aria-label="Close history" title="Close  Esc" className={ICON_BUTTON_CLASS}>
            <X size={15} aria-hidden />
          </button>
        </div>
        <div className="px-5 pb-3 pt-[22px]">
          <h2 className={`truncate ${SHEET_HEADLINE}`} title={viewedRun?.task}>
            {viewedRun ? viewedRun.task : "Your runs, on every machine."}
          </h2>
        </div>

        {error && runs.length > 0 && !viewedRun && (
          <div className="border-y border-octo-hairline-soft px-5 py-1.5 text-[12px] text-octo-mute">
            Couldn't refresh — showing last-known history.
          </div>
        )}

        <FadeSwap swapKey={viewedRun ? viewedRun.run_id : "list"} className="min-h-0 flex-1 overflow-y-auto">
          {viewedRun ? (
            <RunDetailView run={viewedRun} unpriced={unpriced} />
          ) : (
            <RunList runs={runs} loading={loading} error={error} syncOn={syncOn} unpriced={unpriced} />
          )}
        </FadeSwap>
      </div>
    </ModalShell>
  );
}

function RunList({
  runs,
  loading,
  error,
  syncOn,
  unpriced,
}: {
  runs: SyncedRun[];
  loading: boolean;
  error: string | null;
  syncOn: boolean;
  unpriced: ReadonlySet<string>;
}) {
  const openRun = useHistoryStore((s) => s.openRun);
  if (!syncOn) {
    return (
      <div className="px-5 py-12 text-center" data-testid="history-sync-off">
        <p className="text-[13px] text-octo-sage">History sync is off.</p>
        <p className="mt-1.5 text-[12px] text-octo-mute">
          Turn it on in Settings › Account to see your runs from every Mac.
        </p>
      </div>
    );
  }
  if (runs.length === 0) {
    return (
      <div className="px-5 py-12 text-center">
        <p className="text-[13px] text-octo-sage">
          {loading ? "Syncing your run history…" : "No synced runs yet."}
        </p>
        {!loading && (
          <p className="mt-1.5 text-[12px] text-octo-mute">
            Finish a Direct run and it will appear here — on all your machines.
          </p>
        )}
        {!loading && error && (
          <p className="mt-3 text-[12px] text-octo-mute">
            Couldn't reach the sync service. Showing the last-known history.
          </p>
        )}
      </div>
    );
  }
  return (
    <ul className="border-t border-octo-hairline-soft p-1.5">
      {runs.map((run) => {
        const meta = runStatusMeta(run.status);
        const t = Date.parse(run.created_at);
        const when = Number.isNaN(t) ? "" : formatRelTime(t);
        return (
          <li key={run.run_id}>
            <button
              type="button"
              onClick={() => void openRun(run.run_id)}
              title="Read what this crew did"
              className={`block w-full rounded-control px-3.5 py-2.5 text-left opacity-45 transition-[opacity,background-color] duration-[var(--dur-quick)] hover:bg-octo-panel-2 hover:opacity-85 focus-visible:opacity-85 ${FOCUS_RING}`}
            >
              <div className="flex items-center gap-2">
                <span className={`shrink-0 ${meta.className}`}>{meta.glyph}</span>
                <span className="min-w-0 flex-1 truncate text-[13px] text-octo-ivory">{run.task}</span>
                <span className="shrink-0 font-mono text-[12px] text-octo-ivory octo-tabular">
                  <RunTotal costUsd={run.cost_usd} unpricedModels={unpricedIn(run.stages, unpriced)} stages={run.stages} />
                </span>
              </div>
              <div className="mt-1 flex items-center gap-1.5 font-mono text-[11px] text-octo-mute">
                <span className={meta.className}>{meta.word}</span>
                {run.workspace_name && (
                  <>
                    <span aria-hidden>·</span>
                    <span className="truncate">{run.workspace_name}</span>
                  </>
                )}
                {run.machine_name && (
                  <>
                    <span aria-hidden>·</span>
                    <Laptop size={12} aria-hidden className="shrink-0" />
                    <span className="truncate">{run.machine_name}</span>
                  </>
                )}
                {when && (
                  <>
                    <span aria-hidden>·</span>
                    <span className="shrink-0">{when}</span>
                  </>
                )}
              </div>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** One synced run's full story, fetched lazily (B2). Read-only; inert text. */
function RunDetailView({ run, unpriced }: { run: SyncedRun; unpriced: ReadonlySet<string> }) {
  const detail = useHistoryStore((s) => s.detailByRun[run.run_id]);
  const detailLoading = useHistoryStore((s) => s.detailLoading === run.run_id);
  const detailError = useHistoryStore((s) => s.detailError);
  const openRun = useHistoryStore((s) => s.openRun);
  const meta = runStatusMeta(run.status);

  return (
    <div className="border-t border-octo-hairline-soft px-5 py-4">
      {/* The run at a glance — machine · when · status · dots. */}
      <div className="flex items-center gap-2 font-mono text-[11px] text-octo-mute">
        <span className={meta.className}>{meta.word}</span>
        {run.machine_name && (
          <>
            <span aria-hidden>·</span>
            <Laptop size={12} aria-hidden className="shrink-0" />
            <span className="truncate">{run.machine_name}</span>
          </>
        )}
        {run.workspace_name && (
          <>
            <span aria-hidden>·</span>
            <span className="truncate">{run.workspace_name}</span>
          </>
        )}
        <span aria-hidden>·</span>
        <span className="octo-tabular shrink-0 text-octo-ivory">
          <RunTotal
            costUsd={run.cost_usd}
            unpricedModels={unpricedIn([...run.stages, ...(detail?.stages ?? [])], unpriced)}
            stages={run.stages}
          />
        </span>
        {detail && detail.stages.length > 0 && (
          <StageDots
            className="ml-auto shrink-0"
            stages={detail.stages.map((s) => ({ status: s.status, title: labelForRole(s.role) }))}
          />
        )}
      </div>

      {detailLoading && (
        <p className="py-10 text-center text-[13px] text-octo-sage">Fetching this run's story…</p>
      )}

      {!detailLoading && detailError && (
        <div className="py-10 text-center">
          <p className="text-[13px] text-octo-sage">Couldn't fetch this run's story.</p>
          <Button variant="ghost" className="mt-3" onClick={() => void openRun(run.run_id)}>
            Try again
          </Button>
        </div>
      )}

      {!detailLoading && !detailError && detail === null && (
        <p className="py-10 text-center text-[13px] text-octo-mute">
          This run synced before journals were kept — only its summary is available.
        </p>
      )}

      {!detailLoading && !detailError && detail && detail.stages.length === 0 && (
        <p className="py-10 text-center text-[13px] text-octo-mute">
          No stage records were captured for this run.
        </p>
      )}

      {!detailLoading && !detailError && detail && detail.stages.length > 0 && (
        <div className="mt-3 flex flex-col gap-5">
          {detail.stages.map((stage) => (
            <StageSection
              key={`${detail.run_id}-${stage.position}`}
              stage={stage}
              unpriced={!!stage.model && unpriced.has(stage.model)}
              // The summary at the same position had no figure: an unknown,
              // even when this Mac could price the model.
              missing={noFigure(run.stages[stage.position])}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function StageSection({
  stage,
  unpriced,
  missing,
}: {
  stage: SyncedRunStageDetail;
  unpriced: boolean;
  missing: boolean;
}) {
  const RoleIcon = iconForRole(stage.role);
  const word = stageStatusWord(stage.status);
  return (
    <section>
      {/* Stage header — icon · role · position · model · status · cost. */}
      <div className="flex items-center gap-2 border-b border-octo-hairline-soft pb-1.5">
        <RoleIcon size={14} className="shrink-0 text-octo-sage" aria-hidden />
        <span className="min-w-0 truncate text-[13px] font-semibold text-octo-ivory">
          {labelForRole(stage.role)}
        </span>
        <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-octo-mute">
          {stage.position + 1}
          {stage.model ? ` · ${stage.model}` : ""} · {word}
        </span>
        {missing ? (
          <span className="shrink-0 font-mono text-[11px] text-octo-mute" title={NO_FIGURE_STAGE_TITLE}>
            unpriced
          </span>
        ) : unpriced && stage.cost_usd === 0 ? (
          <span className="shrink-0 font-mono text-[11px] text-octo-mute" title={unpricedTitle(stage.model ? [stage.model] : [])}>
            unpriced
          </span>
        ) : (
          <span className="octo-tabular shrink-0 font-mono text-[11px] text-octo-ivory">
            {formatUsd(stage.cost_usd)}
          </span>
        )}
      </div>

      {stage.error && (
        <p className="octo-selectable mt-2 whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-octo-rouge">
          {stage.error}
        </p>
      )}

      {stage.artifact && (
        <p className="mt-2 max-h-56 overflow-y-auto whitespace-pre-wrap text-[12px] leading-relaxed text-octo-sage">
          {stage.artifact}
        </p>
      )}

      {stage.journal.length > 0 && <Journal entries={stage.journal} />}

      {stage.diff && (
        <div className="mt-2">
          <div className="octo-label">Worktree when this stage finished</div>
          <DiffViewer diff={stage.diff} />
        </div>
      )}
    </section>
  );
}

/** A journal entry as this build understands it. Anything else is skipped —
 *  the wire format is forward-compatible by ignoring the unknown.
 *
 *  Deliberately a SEPARATE renderer from StageFocus's live journal: this one
 *  feeds on cross-machine, cloud-transited values (untrusted — everything must
 *  stay inert text with a narrow parsed shape), is read-only, and must never
 *  inherit interactive affordances the live view grows. It does speak the same
 *  visual vocabulary (iconForTool lines, verdigris notices, rise-in rows). */
interface JournalLine {
  kind: string;
  text?: string;
  tool?: string;
  hint?: string;
  ok?: boolean;
  detail?: string;
}

function asJournalLine(v: unknown): JournalLine | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (typeof o.kind !== "string") return null;
  return {
    kind: o.kind,
    text: typeof o.text === "string" ? o.text : undefined,
    tool: typeof o.tool === "string" ? o.tool : undefined,
    hint: typeof o.hint === "string" ? o.hint : undefined,
    ok: typeof o.ok === "boolean" ? o.ok : undefined,
    detail: typeof o.detail === "string" ? o.detail : undefined,
  };
}

/** The stage's work journal, rendered as inert mono lines. */
function Journal({ entries }: { entries: unknown[] }) {
  const lines = entries.map(asJournalLine).filter((l): l is JournalLine => l !== null);
  if (lines.length === 0) return null;
  return (
    <div className="mt-2 max-h-64 overflow-y-auto rounded-pop border border-octo-hairline-soft bg-octo-onyx px-3 py-2">
      {lines.map((l, i) => {
        if (l.kind === "reset") {
          return (
            <div key={i} className="octo-label octo-rise-in py-1 text-center">
              New attempt
            </div>
          );
        }
        if (l.kind === "tool" && l.tool) {
          const ToolIcon = iconForTool(l.tool);
          return (
            <div key={i} className="octo-rise-in flex items-baseline gap-1.5 py-0.5 font-mono text-[11px] text-octo-sage">
              <ToolIcon size={11} className="shrink-0 translate-y-[1.5px] text-octo-mute" aria-hidden />
              <span className="shrink-0">{l.tool}</span>
              {l.hint && <span className="min-w-0 truncate text-octo-mute">{l.hint}</span>}
            </div>
          );
        }
        if (l.kind === "tool_result" && (l.detail || l.ok !== undefined)) {
          return (
            // A failed call's words are whole; the view stays inert text.
            <div
              key={i}
              className={`octo-rise-in py-0.5 pl-4 font-mono text-[11px] ${
                l.ok === false ? "octo-selectable whitespace-pre-wrap break-words text-octo-rouge" : "truncate text-octo-mute"
              }`}
            >
              {l.detail ?? (l.ok === false ? "failed" : "ok")}
            </div>
          );
        }
        if ((l.kind === "text" || l.kind === "notice") && l.text) {
          return (
            <div
              key={i}
              className={`octo-rise-in whitespace-pre-wrap py-0.5 font-mono text-[11px] leading-relaxed ${
                l.kind === "notice" ? "text-octo-verdigris" : "text-octo-sage"
              }`}
            >
              {l.text}
            </div>
          );
        }
        return null; // unknown kinds — forward-compat by omission
      })}
    </div>
  );
}
