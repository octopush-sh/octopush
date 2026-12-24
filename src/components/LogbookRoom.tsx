import { tourId } from "../lib/tour/ids";
import { useEffect, useMemo, useRef, useState } from "react";
import { Copy, Lock } from "lucide-react";
import { OverlayRoom, RoomClose, RoomHeader } from "./primitives/OverlayRoom";
import { Button } from "./controls/Button";
import { SEGMENT_TRAY, segmentClass } from "./controls/SegmentedControl";
import { OctoMark } from "./icons/OctoMark";
import { MidTruncate } from "./primitives/MidTruncate";
import { ProductionSummary } from "./ProductionSummary";
import { StatusLine } from "./StatusLine";
import { errorText, reportTime, statusReport } from "../lib/statusReport";
import { ipc } from "../lib/ipc";
import { isUpgradeRequired } from "../lib/upgradeError";
import { useUpgradeStore } from "../stores/upgradeStore";
import { useEntitlementStore } from "../stores/entitlementStore";
import { useWorkspaceStore } from "../stores/workspaceStore";
import { copyToClipboard } from "../lib/clipboard";
import { INTENT_ICON } from "../lib/missionIntent";
import { formatUsd } from "../lib/cost";
import {
  PERIODS,
  type PeriodKey,
  periodRange,
  periodPhrase,
  previousFrom,
  fmtHours,
  logbookTotals,
  logbookToMarkdown,
} from "../lib/logbook";
import type { LogbookMissionRow, ProductionMetrics, ProjectInfo } from "../lib/types";

const LOGBOOK_FEATURE = "logbook.reports";

/** One line of the room's header: the window bar's height (#1402). */
const LINE = "h-[var(--bar-h)]";

type Scope = "project" | "global";

interface Props {
  open: boolean;
  onClose: () => void;
  project: ProjectInfo | null;
}

/**
 * The Logbook Room — the cross-mission rollup (⌘⇧L). Project and global scopes
 * are Pro (`logbook.reports`); per-mission stays free in the Companion card.
 * A free user still opens the room but meets a proactive upsell rather than a
 * failed fetch.
 */
export function LogbookRoom({ open, onClose, project }: Props) {
  const entitled = useEntitlementStore((s) => s.hasFeature(LOGBOOK_FEATURE));
  const showUpgrade = useUpgradeStore((s) => s.show);

  const [scope, setScope] = useState<Scope>(project ? "project" : "global");
  const [period, setPeriod] = useState<PeriodKey>("30d");
  const [rows, setRows] = useState<LogbookMissionRow[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // With no project open, project scope has nothing to key off — force global.
  const effScope: Scope = project ? scope : "global";
  const scopeWord = effScope === "project" ? "project" : "studio";
  const scopeLabel = effScope === "project" ? (project?.name ?? "Project") : "All missions";

  useEffect(() => {
    if (!open || !entitled) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    // Drop the previous scope/period's rows so a switch shows a loading state
    // rather than silently rendering (and letting Copy export) stale numbers
    // under the newly-selected label.
    setRows(null);
    const { from, to } = periodRange(period, new Date());
    const scopeId = effScope === "project" ? (project?.id ?? null) : null;
    void ipc
      .logbookSummary(effScope, scopeId, from, to)
      .then((r) => {
        if (cancelled) return;
        setRows(r);
        setLoading(false);
      })
      .catch((e) => {
        if (cancelled) return;
        const up = isUpgradeRequired(e);
        if (up) showUpgrade(up);
        else setError(errorText(e));
        setRows(null);
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, entitled, effScope, period, project?.id, showUpgrade]);

  // The production metrics (#1869), read beside the rows: when theirs fails,
  // the list still shows. An answer counts only for the scope and period it
  // was asked for; a change of crew keeps the last one until the next lands.
  const projectId = effScope === "project" ? (project?.id ?? null) : null;
  const productionKey = `${projectId}|${period}`;
  const [crew, setCrew] = useState("");
  const [reads, setReads] = useState(0);
  const [answer, setAnswer] = useState<{ key: string; metrics: ProductionMetrics | null; error: string | null } | null>(null);
  const production = answer?.key === productionKey ? answer : null;
  useEffect(() => {
    if (!open || !entitled) return;
    let cancelled = false;
    const now = new Date();
    const { from, to } = periodRange(period, now);
    void ipc.productionMetrics(projectId, crew || null, from, to, previousFrom(period, now)).then(
      (metrics) => !cancelled && setAnswer({ key: productionKey, metrics, error: null }),
      (e) => !cancelled && setAnswer({ key: productionKey, metrics: null, error: errorText(e) }),
    );
    return () => {
      cancelled = true;
    };
  }, [open, entitled, projectId, period, crew, productionKey, reads]);

  // A mission archived since the merged pull requests were last read can't be
  // told shipped from not. The rail's own read settles it: once a visit.
  const reread = useRef<string | null>(null);
  const figures = production?.metrics;
  const unchecked = !!figures && figures.current.unchecked + (figures.previous?.unchecked ?? 0) > 0;
  useEffect(() => {
    if (!unchecked || !project || !projectId || reread.current === projectId) return;
    reread.current = projectId;
    void useWorkspaceStore
      .getState()
      .loadMergedPrs(projectId, project.path)
      .then((ok) => ok && setReads((n) => n + 1));
  }, [unchecked, project, projectId]);

  const totals = useMemo(() => logbookTotals(rows ?? []), [rows]);
  const sorted = useMemo(
    () => [...(rows ?? [])].sort((a, b) => b.costUsd - a.costUsd),
    [rows],
  );

  const onCopy = () => {
    if (!rows || rows.length === 0) return;
    void copyToClipboard(
      logbookToMarkdown(rows, { scopeLabel, periodLabel: periodPhrase(period) }),
      "Logbook copied as Markdown",
    );
  };

  if (!open) return null;

  const hasRows = !!rows && rows.length > 0;
  const hasProduction =
    !!production?.error || !!crew || (!!figures && (hasRows || figures.current.missions > 0 || !!figures.previous?.missions));

  return (
    <OverlayRoom onClose={onClose} ariaLabel="Logbook">
      {/* Header (Atelier, refined, #1352): the room's recipe, as Settings
          has it: the Octo and the label, then the scope and the period as
          small segmented controls, the totals, Copy and Close. It wraps on a
          narrow window; every item is a `--bar-h` line, so each line of the
          header is one and the traffic lights stay on the first
          (`RoomHeader`, #1402). */}
      <RoomHeader className="flex-wrap gap-x-4 border-b border-octo-hairline-soft pr-4">
        <span className={`flex shrink-0 items-center gap-2.5 ${LINE}`}>
          <OctoMark size={18} />
          <h1 className="octo-label">Logbook</h1>
        </span>

        {/* Scope switch — hidden when there is no project to scope to. */}
        {project && (
          <span className={`flex items-center ${LINE}`}>
            <Segmented
              options={[
                { key: "project", label: project.name, identifier: true },
                { key: "global", label: "All missions" },
              ]}
              value={scope}
              onChange={(k) => {
                setScope(k as Scope);
                setCrew("");
              }}
            />
          </span>
        )}

        <span className={`flex items-center ${LINE}`}>
          <Segmented
            options={PERIODS.map((p) => ({ key: p.key, label: p.label }))}
            value={period}
            onChange={(k) => setPeriod(k as PeriodKey)}
          />
        </span>

        <span className={`ml-auto flex shrink-0 items-center gap-2 ${LINE}`}>
          {entitled && hasRows && (
            <>
              <span className="mr-1 flex items-baseline gap-3 font-mono text-[11.5px]">
                <span className="octo-tabular text-octo-sage" title="Total worked time">
                  {fmtHours(totals.hoursSecs)}
                </span>
                {totals.savingsUsd > 0 && (
                  <span
                    className="octo-tabular text-octo-verdigris"
                    title="Saved vs an all-premium baseline"
                  >
                    saved {formatUsd(totals.savingsUsd)}
                  </span>
                )}
                <span className="octo-tabular text-octo-ivory" title="Total spend">
                  spent {formatUsd(totals.costUsd)}
                </span>
              </span>
              <Button
                variant="quiet"
                icon={Copy}
                onClick={onCopy}
                title="Copy this Logbook as Markdown"
                aria-label="Copy this Logbook as Markdown"
              >
                Copy
              </Button>
            </>
          )}
          <RoomClose onClose={onClose} label="Close Logbook" />
        </span>
      </RoomHeader>

      <div className="flex-1 overflow-y-auto px-6 pb-8">
        {!entitled ? (
          <Upsell onUpgrade={() => showUpgrade({ feature: LOGBOOK_FEATURE, used: 0, limit: 0 })} />
        ) : (loading && !hasRows) || !production ? (
          <div
            role="status"
            aria-busy="true"
            className="octo-fade-in mt-6 flex flex-col gap-2.5 rounded-card border border-octo-hairline-soft bg-octo-panel p-4 shadow-[var(--lift-soft)]"
          >
            <span className="octo-label">Gathering the logbook…</span>
            <div aria-hidden className="mt-1 h-2.5 w-[60%] rounded-[5px] bg-octo-panel-2" />
            <div aria-hidden className="h-2.5 w-[85%] rounded-[5px] bg-octo-panel-2" />
            <div aria-hidden className="h-2.5 w-[72%] rounded-[5px] bg-octo-panel-2" />
          </div>
        ) : error ? (
          <StatusLine
            text={error}
            lines={4}
            copy={() => statusReport(error, [["Where", "Logbook"], ["Time", reportTime(Date.now())]])}
            box="octo-fade-in mt-10 justify-center"
            className="text-[13px] leading-[1.5] text-octo-sage"
          />
        ) : !hasRows && !hasProduction ? (
          <div className="mt-16 flex flex-col items-center gap-2 octo-fade-in">
            <OctoMark size={40} />
            <p className="mt-2 font-serif text-[24px] text-octo-ivory">Nothing logged yet.</p>
            <p className="text-[13px] text-octo-sage">
              {period === "all"
                ? `No missions have logged work in this ${scopeWord} yet.`
                : `No work logged in this ${scopeWord} in the ${periodPhrase(period).toLowerCase()}.`}
            </p>
          </div>
        ) : (
          <>
            {hasProduction && (
              <ProductionSummary
                metrics={production.metrics}
                error={production.error}
                crew={crew}
                onCrew={setCrew}
                period={PERIODS.find((p) => p.key === period)?.label ?? ""}
              />
            )}
            {hasRows ? (
              <LogbookTable rows={sorted} />
            ) : (
              <p className="mt-6 text-[13px] text-octo-sage">No open missions to list.</p>
            )}
          </>
        )}
      </div>
    </OverlayRoom>
  );
}

/** An option's label box: the 160px button minus its 2 × 8px padding. */
const OPTION_LABEL_PX = 144;
/** A conservative advance for the segment's sans 12px: wider than the
 *  system sans's average, so a label that is said to fit really does. */
const OPTION_PX_PER_CHAR = 7.5;
/** Characters a middle-truncated option keeps pinned at its end. */
const OPTION_TAIL = 10;

/** Whether an option's label renders whole in its 160px button. */
export function optionLabelFits(label: string): boolean {
  return label.length * OPTION_PX_PER_CHAR <= OPTION_LABEL_PX;
}

/** The small segmented control's look (Atelier, refined, #1352: the tray
 *  and the raised chosen segment, `SEGMENT_TRAY` / `segmentClass`), kept as
 *  toggle buttons (`aria-pressed`): scope and period each re-read the
 *  logbook. An `identifier` option (the project name) that can't fit is
 *  MIDDLE-truncated (E1) inside a fixed width — the header is shrink-to-fit,
 *  and the MidTruncate box needs a definite one — with the full label as its
 *  title. */
function Segmented({
  options,
  value,
  onChange,
}: {
  options: { key: string; label: string; identifier?: boolean }[];
  value: string;
  onChange: (key: string) => void;
}) {
  return (
    <div className={`${SEGMENT_TRAY} inline-flex`}>
      {options.map((o) => {
        const active = o.key === value;
        const mid = !!o.identifier && !optionLabelFits(o.label);
        return (
          <button
            key={o.key}
            type="button"
            onClick={() => onChange(o.key)}
            aria-pressed={active}
            title={o.identifier ? o.label : undefined}
            className={`${segmentClass({ chosen: active, size: "sm" })} ${
              mid ? "flex w-[160px] min-w-0 justify-start" : "max-w-[160px] truncate"
            }`}
          >
            {mid ? <MidTruncate text={o.label} tail={OPTION_TAIL} /> : o.label}
          </button>
        );
      })}
    </div>
  );
}

function LogbookTable({ rows }: { rows: LogbookMissionRow[] }) {
  return (
    <table className="mt-6 w-full border-collapse text-[13px]">
      <thead>
        <tr className="border-b border-octo-hairline-soft text-left">
          <th className="octo-label py-2 pr-4">Mission</th>
          <th className="octo-label py-2 pr-4 text-right">Worked</th>
          <th className="octo-label py-2 pr-4 text-right">Spent</th>
          <th className="octo-label py-2 pr-4 text-right">Saved</th>
          <th className="octo-label py-2 pr-4 text-right">Runs</th>
          <th className="octo-label py-2 text-right">Messages</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r, i) => {
          const Icon = INTENT_ICON[r.intent] ?? INTENT_ICON.build;
          return (
            <tr
              key={r.missionId}
              className="octo-rise-in border-b border-octo-hairline-soft"
              style={{ animationDelay: `${Math.min(i, 10) * 40}ms` }}
            >
              <td className="max-w-[280px] py-2.5 pr-4">
                <span className="flex items-center gap-2">
                  <Icon size={13} className="shrink-0 text-octo-mute" aria-hidden />
                  <span className="truncate text-octo-ivory" title={r.title}>
                    {r.title}
                  </span>
                </span>
              </td>
              <td className="octo-tabular py-2.5 pr-4 text-right font-mono text-[12px] text-octo-sage">
                {fmtHours(r.hoursSecs)}
              </td>
              <td className="octo-tabular py-2.5 pr-4 text-right font-mono text-[12px] text-octo-sage">
                {formatUsd(r.costUsd)}
              </td>
              <td className="octo-tabular py-2.5 pr-4 text-right font-mono text-[12px] text-octo-verdigris">
                {r.savingsUsd > 0 ? formatUsd(r.savingsUsd) : "—"}
              </td>
              <td className="octo-tabular py-2.5 pr-4 text-right font-mono text-[12px] text-octo-mute">{r.runsCount}</td>
              <td className="octo-tabular py-2.5 text-right font-mono text-[12px] text-octo-mute">{r.messagesCount}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/** The Pro upsell shown to a free user who opens the room. */
function Upsell({ onUpgrade }: { onUpgrade: () => void }) {
  return (
    <div className="mx-auto mt-16 flex max-w-[440px] flex-col items-center gap-4 text-center octo-fade-in">
      <span className="flex h-[30px] w-[30px] items-center justify-center rounded-control bg-octo-panel-2 text-octo-sage">
        <Lock size={15} aria-hidden />
      </span>
      <span className="octo-label">Logbook · reports</span>
      <h2 className="font-serif text-[24px] leading-[1.2] text-octo-ivory">
        See where every mission's hours and dollars went.
      </h2>
      <p className="text-[13px] leading-relaxed text-octo-sage">
        Per-mission totals are always free. Upgrade to Pro for the cross-mission rollup — worked
        time, spend, and savings across a whole project or your entire studio, in one view, with
        export.
      </p>
      <Button variant="ink" onClick={onUpgrade} tour={tourId("logbook-upsell-cta")} className="mt-2">
        Open the full logbook with Pro
      </Button>
    </div>
  );
}
