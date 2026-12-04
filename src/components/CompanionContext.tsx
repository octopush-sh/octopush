import { useEffect, useRef, useState } from "react";
import type { Budget, ThreadCost } from "../lib/types";
import { meterCaps, spendKey, stillStanding, type CachedSpend, type CapStanding } from "../lib/budgetCaps";
import { ipc } from "../lib/ipc";
import { useChatStore } from "../stores/chatStore";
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
export function costLines(cost: ThreadCost | null): Array<{ key: string; label: string; value: string; tone: "ivory" | "sage" | "verdigris" }> {
  if (!cost || cost.calls <= 0) return [];
  const unpricedCalls = cost.unpricedCalls ?? 0;
  const allUnpriced = unpricedCalls > 0 && unpricedCalls >= cost.calls;
  const lines: Array<{ key: string; label: string; value: string; tone: "ivory" | "sage" | "verdigris" }> = [
    // Every call unpriced: the cost is unknown, never "$0.00".
    // A cost is data, so ivory like every row's value (spec §3.5; Run's
    // Spent reads the same), never brass.
    { key: "spent", label: "spent", value: allUnpriced ? "unpriced" : usd(cost.spentUsd), tone: allUnpriced ? "sage" : "ivory" },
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
 * cache-aware), the instruction files it follows, the MCP servers it can use
 * and the budgets it counts against. One title, 26px label/value rows (a
 * sans label in sage, a mono value in ivory), no boxes inside boxes. The
 * mission's logbook line is the Companion's foot (#1352).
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
}: Props) {
  // The meter warns as the context window fills — amber past 80%, rouge
  // past 95% (`ContextMeter`, shared with Run's Context section). It takes
  // no compaction point (#1445): Talk runs on its own engine, which never
  // compacts the conversation. Its context guard (`context::budget`) only
  // shortens older tool results in the request past 70% of the window, and a
  // conversation with little tool output grows to the window's end.
  const { pct } = contextTone(tokensUsed, tokensLimit);

  const cost = useThreadCost(workspaceId ?? "");
  const recordedCap = useChatStore((s) => (workspaceId ? s.budgetCapByWs[workspaceId] ?? null : null));
  const spendingRows = buildSpendingRows(budgets, spend, workspaceId ?? "", projectId ?? "", recordedCap);
  const lines = costLines(cost);

  return (
    <CompanionSection title="Conversation" storageKey="conversation" testId="companion-conversation">
      <div className="px-3.5 pt-1 text-[12.5px] text-octo-sage">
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
          <div className="octo-fade-in mt-1.5" data-testid="conversation-cost">
            {lines.map((l) => (
              <Row
                key={l.key}
                label={l.label}
                value={l.value}
                valueColor={
                  l.tone === "ivory"
                    ? "var(--color-octo-ivory)"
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

        <div className="mt-1.5">
          <Row
            label="unstaged"
            value={String(unstaged)}
            onClick={unstaged > 0 ? onReviewClick : undefined}
            title={unstaged > 0 && onReviewClick ? "Review changes" : undefined}
          />
          <Row label="tool calls" value={String(toolCalls)} />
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
          <div className="octo-rise-in mt-2 space-y-2">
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
        <span className="octo-tabular font-mono text-[11.5px] text-octo-ivory">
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
      className="-mx-1.5 w-[calc(100%+12px)] rounded-control px-1.5 py-1 text-left transition-colors duration-[var(--dur-quick)] hover:bg-octo-panel-2 focus-visible:outline-[1.5px] focus-visible:outline-offset-[-1.5px] focus-visible:outline-octo-brass"
    >
      {body}
    </button>
  );
}

/** A 26px label/value row (spec §3.5): the label in sans sage, the value in
 *  mono ivory at the right. A row that is a link is a quiet full-width
 *  button, `panel-2` under the pointer. */
function Row({
  label,
  value,
  valueColor,
  onClick,
  title,
}: {
  label: string;
  value: string;
  valueColor?: string;
  onClick?: () => void;
  title?: string;
}) {
  const content = (
    <>
      <span className="shrink-0">{label}</span>
      <span className="flex min-w-0 items-center justify-end">
        <span
          className="octo-tabular truncate font-mono text-[11.5px]"
          style={{ color: valueColor ?? "var(--color-octo-ivory)" }}
        >
          {value}
        </span>
      </span>
    </>
  );
  if (!onClick) {
    return (
      <div className="flex min-h-[26px] items-center justify-between gap-3" title={title}>
        {content}
      </div>
    );
  }
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      className="-mx-1.5 flex min-h-[26px] w-[calc(100%+12px)] items-center justify-between gap-3 rounded-control px-1.5 text-left transition-colors duration-[var(--dur-quick)] hover:bg-octo-panel-2 hover:text-octo-ivory focus-visible:outline-[1.5px] focus-visible:outline-offset-[-1.5px] focus-visible:outline-octo-brass"
    >
      {content}
    </button>
  );
}

