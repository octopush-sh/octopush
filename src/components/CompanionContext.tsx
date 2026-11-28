import { useEffect, useRef, useState } from "react";
import { Maximize2 } from "lucide-react";
import type { Budget, ThreadCost } from "../lib/types";
import { meterCaps, spendKey, stillStanding, type CachedSpend, type CapStanding } from "../lib/budgetCaps";
import { ipc } from "../lib/ipc";
import { useChatStore } from "../stores/chatStore";
import { useMissionLogbook } from "../hooks/useMissionLogbook";
import { fmtHours } from "../lib/logbook";
import { formatUsd, unpricedTitle } from "../lib/cost";
import { CompanionSection } from "./CompanionSection";
import { ContextMeter, contextTone } from "./ContextMeter";
import { CompanionMcpScope } from "./CompanionMcpScope";
import { CompanionProjectServers } from "./CompanionProjectServers";
import { CompanionGrants } from "./CompanionGrants";
import { CompanionInstructions } from "./CompanionInstructions";

interface Props {
  tokensUsed: number;
  tokensLimit: number;
  unstaged: number;
  toolCalls: number;
  /** Active workspace id — for workspace-level spend lookups */
  workspaceId?: string;
  /** The workspace's project — its project budget covers this conversation. */
  projectId?: string;
  budgets?: Budget[];
  spend?: Record<string, CachedSpend>;
  /** The workspace's worktree: whose instruction files the "follows" row and
   *  whose MCP servers the "can use" row list. */
  worktreePath?: string;
  /** Jump to Review mode (e.g. clicking the unstaged-changes row). */
  onReviewClick?: () => void;
  /** Open Settings (e.g. clicking a spending row to manage budgets). */
  onSettingsClick?: () => void;
  /** Open the Logbook Room (the mission line is its teaser). */
  onOpenLogbook?: () => void;
}

/** `$4.20`, `$12,843.27` — three decimals under a cent so a cheap turn never
 *  reads as free. */
export function usd(n: number): string {
  return n > 0 && n < 0.01 ? `$${n.toFixed(3)}` : formatUsd(n);
}

/** The cost lines of a conversation from its ledger figures. Pure so the
 *  wording is tested: spent (sub-agents' share aside), and the saving
 *  against every token running on the strong tier — only when that tier is
 *  priced and the saving is real. */
export function costLines(cost: ThreadCost | null): Array<{ key: string; label: string; value: string; tone: "brass" | "sage" | "verdigris" }> {
  if (!cost || cost.calls <= 0) return [];
  const unpricedCalls = cost.unpricedCalls ?? 0;
  const allUnpriced = unpricedCalls > 0 && unpricedCalls >= cost.calls;
  const lines: Array<{ key: string; label: string; value: string; tone: "brass" | "sage" | "verdigris" }> = [
    // Every call unpriced: the cost is unknown, never "$0.00".
    { key: "spent", label: "spent", value: allUnpriced ? "unpriced" : usd(cost.spentUsd), tone: allUnpriced ? "sage" : "brass" },
  ];
  if (cost.subagentsUsd > 0) {
    lines.push({ key: "agents", label: "of which sub-agents", value: usd(cost.subagentsUsd), tone: "sage" });
  }
  if (cost.strongPriced && cost.baselineUsd > cost.spentUsd) {
    const saved = cost.baselineUsd - cost.spentUsd;
    const pct = Math.round((saved / cost.baselineUsd) * 100);
    lines.push({ key: "saved", label: "saved vs all-strong", value: `${usd(saved)} · ${pct}%`, tone: "verdigris" });
  }
  if (unpricedCalls > 0) {
    // Named so the gap is visible; these calls are in neither figure above.
    lines.push({ key: "unpriced", label: "unpriced", value: (cost.unpricedModels ?? []).join(", ") || `${unpricedCalls} calls`, tone: "sage" });
  }
  return lines;
}

/**
 * The Conversation section — everything about the thread on screen in one
 * place: how full its context is, what it has cost (from the ledger, so the
 * figure matches Settings › Usage: director rounds and sub-agent runs,
 * cache-aware), the mission's logbook line, the instruction files it
 * follows, the MCP servers it can use and the budgets it counts against. One eyebrow, quiet labels,
 * no boxes inside boxes.
 */
export function CompanionContext({
  tokensUsed,
  tokensLimit,
  unstaged,
  toolCalls,
  workspaceId,
  projectId,
  budgets = [],
  spend = {},
  worktreePath,
  onReviewClick,
  onSettingsClick,
  onOpenLogbook,
}: Props) {
  // The meter warns as the context window fills — amber past 80%, rouge
  // past 95% (`ContextMeter`, shared with Run's Context section).
  const { pct } = contextTone(tokensUsed, tokensLimit);

  const cost = useThreadCost(workspaceId ?? "");
  const logbook = useMissionLogbook(workspaceId ?? "");
  const recordedCap = useChatStore((s) => (workspaceId ? s.budgetCapByWs[workspaceId] ?? null : null));
  const spendingRows = buildSpendingRows(budgets, spend, workspaceId ?? "", projectId ?? "", recordedCap);
  const lines = costLines(cost);
  const logbookHasWork = !!logbook.row && (logbook.row.hoursSecs > 0 || logbook.row.costUsd > 0);

  return (
    <CompanionSection title="Conversation" storageKey="conversation" testId="companion-conversation">
      <div className="px-4 pb-3 pt-1 text-[11px] text-octo-sage">
        {/* Context meter */}
        <ContextMeter
          label="context"
          used={tokensUsed}
          limit={tokensLimit}
          title={
            pct >= 80
              ? `${Math.round(pct)}% of the context window used — consider a new conversation`
              : "The last prompt's size against the model's context window"
          }
        />

        {/* Cost — from the ledger, so it agrees with Settings › Usage. */}
        {lines.length > 0 && (
          <div className="octo-fade-in mt-3 space-y-1" data-testid="conversation-cost">
            {lines.map((l) => (
              <Row
                key={l.key}
                label={l.label}
                value={l.value}
                valueColor={
                  l.tone === "brass"
                    ? "var(--color-octo-brass)"
                    : l.tone === "verdigris"
                      ? "var(--color-octo-verdigris)"
                      : "var(--color-octo-sage)"
                }
                title={
                  l.key === "spent" && cost?.cacheHitPct != null
                    ? `${cost.calls} model calls · ${Math.round(cost.cacheHitPct)}% of the prompt served from the cache`
                    : l.key === "saved"
                      ? "What the same tokens would have cost with every call on the strong tier"
                      : l.key === "unpriced" || (l.key === "spent" && l.value === "unpriced")
                        ? unpricedTitle(cost?.unpricedModels ?? [])
                        : undefined
                }
              />
            ))}
          </div>
        )}

        <div className="mt-3 space-y-1">
          <Row
            label="unstaged"
            value={String(unstaged)}
            onClick={unstaged > 0 ? onReviewClick : undefined}
            title={unstaged > 0 && onReviewClick ? "Review changes" : undefined}
          />
          <Row label="tool calls" value={String(toolCalls)} />
          {logbook.missionId && (
            <Row
              label="mission"
              value={
                logbookHasWork
                  ? `${fmtHours(logbook.row!.hoursSecs)} · ${usd(logbook.row!.costUsd)}${
                      logbook.row!.savingsUsd > 0 ? ` · saved ${usd(logbook.row!.savingsUsd)}` : ""
                    }`
                  : logbook.loaded
                    ? "no work yet"
                    : ""
              }
              title="This mission's worked time and spend — the Logbook"
              onClick={onOpenLogbook}
              trailing={
                onOpenLogbook ? (
                  <Maximize2 size={10} aria-hidden className="ml-1.5 shrink-0 text-octo-mute" />
                ) : null
              }
            />
          )}
        </div>

        {/* Capabilities — the instruction files this conversation follows,
            then the MCP servers it can use, each a toggle for this
            conversation only, and the counts of its skills and sub-agent
            types. Skills run per message (`/name` in the text), so their
            list only offers to add one to the draft. */}
        <CompanionInstructions worktreePath={worktreePath} workspaceId={workspaceId} />
        <CompanionMcpScope worktreePath={worktreePath} workspaceId={workspaceId} />
        <CompanionProjectServers worktreePath={worktreePath} workspaceId={workspaceId} />
        {/* What this conversation may do without asking (#1229). */}
        <CompanionGrants workspaceId={workspaceId} />

        {/* Budgets — only when one exists (an empty block earns no space). */}
        {spendingRows.length > 0 && (
          <div className="octo-rise-in mt-3 space-y-2">
            {spendingRows.map((row) => (
              <SpendRow key={row.key} row={row} onClick={onSettingsClick} />
            ))}
          </div>
        )}
      </div>
    </CompanionSection>
  );
}

/** The active thread's ledger cost, re-read when a turn settles or a
 *  sub-agent continuation ends — the edges that add spend (not per row: a
 *  tool-heavy turn lands dozens, and the ledger only matters once it is
 *  over). */
function useThreadCost(workspaceId: string): ThreadCost | null {
  const threadId = useChatStore((s) => (workspaceId ? s.activeThreadByWs[workspaceId] ?? null : null));
  const streaming = useChatStore((s) => s.streamingByWs[workspaceId] ?? false);
  const continuing = useChatStore((s) => Object.keys(s.continuingCalls).length);
  const [cost, setCost] = useState<ThreadCost | null>(null);
  const seq = useRef(0);
  const prevThread = useRef<string | null>(null);

  useEffect(() => {
    if (!threadId) {
      seq.current += 1;
      prevThread.current = null;
      setCost(null);
      return;
    }
    if (prevThread.current !== threadId) {
      prevThread.current = threadId;
      setCost(null);
    }
    const token = ++seq.current;
    void ipc
      .getThreadCost(threadId)
      .then((c) => {
        if (seq.current === token) setCost(c);
      })
      .catch(() => {
        /* the meter and the rest of the section stand without it */
      });
  }, [threadId, streaming, continuing]);

  return cost;
}

interface SpendRowData {
  key: string;
  label: string;
  /** Whose cap: `global`, `project` or `workspace`. */
  scope: string;
  costUsd: number;
  limitUsd: number;
  period: string;
}

/** One row per period with a cap covering this conversation: the cap that
 *  blocks Talk when one is reached (the scope the line beside the Composer
 *  names, #1309), else the narrowest. A refusal the backend reported shows
 *  its cap until the figures here catch up. */
export function buildSpendingRows(
  budgets: Budget[],
  spend: Record<string, CachedSpend>,
  workspaceId: string,
  projectId = "",
  recorded: CapStanding | null = null,
): SpendRowData[] {
  const caps = meterCaps(budgets, spend, { workspaceId, projectId });
  const standing = recorded ? stillStanding(recorded, budgets) : null;
  return caps.map((c) => {
    const cap = standing && standing.period === c.period && c.spentUsd < c.limitUsd ? standing : c;
    return {
      key: spendKey(cap.scope, cap.scopeId, cap.period),
      label: `budget · ${cap.period === "daily" ? "today" : "this month"}`,
      scope: cap.scope,
      costUsd: cap.spentUsd,
      limitUsd: cap.limitUsd,
      period: cap.period,
    };
  });
}

function SpendRow({ row, onClick }: { row: SpendRowData; onClick?: () => void }) {
  const pct = row.limitUsd > 0 ? Math.min(100, (row.costUsd / row.limitUsd) * 100) : 0;
  const barColor = pct >= 100
    ? "var(--color-octo-rouge)"
    : pct >= 80
    ? "var(--color-octo-warning)"
    : "var(--color-octo-brass)";

  const body = (
    <>
      <div className="flex items-baseline justify-between">
        <span className="text-octo-sage">
          <span>{row.label}</span>
          <span className="text-octo-mute"> · {row.scope}</span>
        </span>
        <span className="octo-tabular font-mono text-[10px] text-octo-ivory">
          {formatUsd(row.costUsd)} / {formatUsd(row.limitUsd)}
        </span>
      </div>
      <div
        className="mt-1 h-[3px] rounded-sm"
        style={{ background: "var(--color-octo-hairline)" }}
      >
        <div
          className="h-full rounded-sm transition-[width] duration-[220ms]"
          style={{ width: `${pct}%`, background: barColor }}
        />
      </div>
    </>
  );

  if (!onClick) return <div>{body}</div>;
  return (
    <button
      type="button"
      onClick={onClick}
      title="Manage budgets in Settings"
      className="w-full rounded text-left transition-colors hover:bg-[var(--brass-ghost)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-octo-brass"
    >
      {body}
    </button>
  );
}

function Row({
  label,
  value,
  valueColor,
  onClick,
  title,
  trailing,
}: {
  label: string;
  value: string;
  valueColor?: string;
  onClick?: () => void;
  title?: string;
  trailing?: React.ReactNode;
}) {
  const content = (
    <>
      <span className="shrink-0">{label}</span>
      <span className="flex min-w-0 items-center justify-end">
        <span
          className="octo-tabular truncate font-mono text-[10px]"
          style={{ color: valueColor ?? "var(--color-octo-ivory)" }}
        >
          {value}
        </span>
        {trailing}
      </span>
    </>
  );
  if (!onClick) {
    return (
      <div className="flex items-baseline justify-between gap-3" title={title}>
        {content}
      </div>
    );
  }
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      className="-mx-1 flex w-[calc(100%+0.5rem)] items-baseline justify-between gap-3 rounded px-1 text-left transition-colors hover:bg-[var(--brass-ghost)] hover:text-octo-brass focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-octo-brass"
    >
      {content}
    </button>
  );
}

