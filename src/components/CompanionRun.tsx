import { useRef } from "react";
import { GitCompare } from "lucide-react";
import type { FileChange, GitStatus, SessionUsage } from "../lib/types";
import { runBuildEndedAt, useTerminalsStore } from "../stores/terminalsStore";
import { useRunRecipeStore } from "../stores/runRecipeStore";
import { useSessionUsage } from "../hooks/useSessionUsage";
import { baseName, commitCount } from "../lib/reviewSource";
import { estimatedCostNote } from "../lib/cost";
import {
  changesMeta,
  MAX_CHANGE_ROWS,
  NO_CHANGE_STATS,
  pathTail,
  STATUS_LETTER,
  STATUS_WORD,
  type ChangeStats,
  type CommitsAhead,
} from "../lib/runChanges";
import { tourId } from "../lib/tour/ids";
import { CompanionSection } from "./CompanionSection";
import { CompanionLink } from "./CompanionLink";
import { compactCaption, compactsEarly, ContextMeter, contextTone } from "./ContextMeter";
import { usd } from "./CompanionContext";
import { MidTruncate } from "./primitives/MidTruncate";
import { Reveal } from "./primitives/Reveal";
import { ResultCard } from "./ResultCard";
import { FadeSwap } from "./primitives/FadeSwap";

export type { CommitsAhead };

interface Props {
  workspaceId: string;
  /** The workspace's folder (the result card's "Open the folder"). */
  workspacePath?: string;
  /** The workspace's git status, from App's own poll (Review reads the same). */
  gitStatus: GitStatus | null;
  /** Lines added and removed per uncommitted file, from the working diff App
   *  reads while this panel is open in Run. */
  changeStats?: ChangeStats;
  /** Commits on the branch since its base, read while the tree is clean
   *  (null: none, or not read). */
  ahead?: CommitsAhead | null;
  /** Open Review at a file of the working diff. */
  onJumpToFile?: (file: string, line: number | null) => void;
  /** Switch to Review. */
  onReadDiff?: () => void;
}

/**
 * Run mode's Companion: what the terminals can't show.
 *
 * Two sections on the Companion's one chrome (`CompanionSection`), top to
 * bottom: **Context** — how much room and money the focused pane's agent
 * session has used; **Changes** — what the sessions have changed in this
 * worktree, and the way into Review. The mission's worked time and spend are
 * the Companion's foot, in every mode (`CompanionFoot`, #1352). Nothing here
 * repeats the canvas: a session's name, state and controls live on its pane.
 *
 * A section that doesn't apply is not drawn: Context folds away unless the
 * focused pane runs a Claude Code session Octopush has figures for.
 */
export function CompanionRun({
  workspaceId,
  workspacePath,
  gitStatus,
  changeStats = NO_CHANGE_STATS,
  ahead = null,
  onJumpToFile,
  onReadDiff,
}: Props) {
  return (
    <div className="flex flex-col">
      <ContextSection workspaceId={workspaceId} />
      <ChangesSection
        workspaceId={workspaceId}
        workspacePath={workspacePath}
        gitStatus={gitStatus}
        stats={changeStats}
        ahead={ahead}
        onJumpToFile={onJumpToFile}
        onReadDiff={onReadDiff}
      />
    </div>
  );
}

// ─── Context ──────────────────────────────────────────────────────

/** The section's 26px label/value rows (spec §3.5): a sans label in sage, a
 *  mono value in ivory at the right. */
const ROWS = "m-0 grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3";
const LABEL = "flex min-h-[26px] items-center text-[12.5px] text-octo-sage";
const VALUE = "octo-tabular m-0 truncate text-right font-mono text-[11.5px] text-octo-ivory";

/** The session's spend as the Spent row prints it. Every call unpriced: the
 *  cost is unknown, never `$0.00` (the rule Talk's cost line follows). Some
 *  unpriced: the figure is a floor, and the row says so itself. Some on
 *  replies that ended early: the figure is approximate, `≈ $1.50` (#1735). */
export function spentLabel(usage: Pick<SessionUsage, "spentUsd" | "calls" | "unpricedCalls" | "estimatedCalls">): string {
  if (usage.unpricedCalls > 0 && usage.unpricedCalls >= usage.calls) return "unpriced";
  const figure = (usage.estimatedCalls ?? 0) > 0 ? `≈ ${usd(usage.spentUsd)}` : usd(usage.spentUsd);
  return usage.unpricedCalls > 0 ? `${figure} · partly unpriced` : figure;
}

/** The Spent row's tooltip. */
export function spentTitle(usage: Pick<SessionUsage, "calls" | "unpricedCalls" | "estimatedCalls">): string {
  const base =
    usage.unpricedCalls > 0
      ? `This session's cost in the ledger · ${usage.unpricedCalls} of ${usage.calls} model calls ran on a model with no price and are not in it`
      : `This session's cost in the ledger · ${usage.calls} model calls`;
  const estimated = estimatedCostNote(usage.estimatedCalls ?? 0);
  return estimated ? `${base}. ${estimated}` : base;
}

function ContextSection({ workspaceId }: { workspaceId: string }) {
  const terminals = useTerminalsStore((s) => s.getTerminals(workspaceId));
  const activeId = useTerminalsStore((s) => s.getActiveId(workspaceId));
  const session = terminals.find((t) => t.id === activeId) ?? null;
  // Octopush can read context and spend for Claude Code only. A shell, a dev
  // server, a log tail, or another agent CLI in the pane (Codex, aider, …,
  // which share the agent role) is never asked about.
  // Nor is a session whose PTY failed or is gone: nothing runs there.
  const claude =
    !!session && session.role === "agent" && session.agentCli === "claude" && session.running && !session.failed;
  const usage = useSessionUsage(claude ? session.id : null);
  const open = claude && !!usage;

  // What the section last showed, kept while it folds away so the figures
  // leave with it instead of blanking first. Always a session's own pair:
  // its name with its numbers.
  const shown = useRef<{ label: string; usage: SessionUsage } | null>(null);
  if (open) shown.current = { label: session.label, usage };
  const view = shown.current;

  return (
    <Reveal open={open}>
      {view && (
        <CompanionSection
          title="Context"
          meta={view.label}
          hint={`What the Claude Code session in ${view.label} has used: its last prompt against the model's context window, and its cost`}
          storageKey="run-context"
          testId="companion-run-context"
          tourId={tourId("companion-run-context")}
        >
          <ContextBody usage={view.usage} />
        </CompanionSection>
      )}
    </Reveal>
  );
}

function ContextBody({ usage }: { usage: SessionUsage }) {
  const { contextTokens, maxContext } = usage;
  // Where Claude Code will compact the session, when that is short of the
  // window (#1445): the meter and the warning measure against it, less the
  // buffer Claude Code compacts short of it by (#1448).
  const compactAt = compactsEarly(usage.compactAt, maxContext) ? usage.compactAt! : null;
  const { pct, tone } = contextTone(contextTokens ?? 0, maxContext ?? 0, compactAt, true);
  const warn = contextTokens != null && maxContext != null && tone !== "ok";
  const compactNote = compactAt != null ? `; Claude Code ${compactCaption(compactAt, !!usage.compactCertain)}` : "";
  return (
    <div className="px-3.5 pt-1">
      {contextTokens != null && (
        <div className="mb-1.5">
          <ContextMeter
            used={contextTokens}
            limit={maxContext}
            compactAt={compactAt}
            compactCertain={usage.compactCertain}
            claudeCode
            testId="run-context-meter"
            title={
              maxContext != null
                ? `The last prompt's size against the model's context window · ${Math.round(pct)}% used${compactNote}`
                : "The last prompt's size · this model's context window isn't in the catalog"
            }
          />
        </div>
      )}
      <dl className={ROWS}>
        <dt className={LABEL}>Spent</dt>
        <dd
          data-testid="run-context-spent"
          className={VALUE}
          title={spentTitle(usage)}
        >
          {spentLabel(usage)}
        </dd>
        {usage.cacheHitPct != null && (
          <>
            <dt className={LABEL}>Cached</dt>
            <dd
              data-testid="run-context-cached"
              className={VALUE}
              title="The share of this session's prompt tokens served from the cache"
            >
              {Math.round(usage.cacheHitPct)}% of prompt tokens
            </dd>
          </>
        )}
        <dt className={LABEL}>Model</dt>
        <dd data-testid="run-context-model" className={VALUE} title={usage.model}>
          {usage.model}
        </dd>
      </dl>
      <Reveal open={warn}>
        <p data-testid="run-context-warning" className="m-0 pt-2 font-mono text-[10px] text-octo-warning">
          {/* Not "past 80%": the tone measures against where compaction
              triggers, short of the figures the meter prints (#1448). */}
          Nearing compaction · /compact soon
        </p>
      </Reveal>
    </div>
  );
}

// ─── Changes ──────────────────────────────────────────────────────

function ChangesSection({
  workspaceId,
  workspacePath,
  gitStatus,
  stats,
  ahead: aheadOfBase,
  onJumpToFile,
  onReadDiff,
}: {
  workspaceId: string;
  workspacePath?: string;
  gitStatus: GitStatus | null;
  stats: ChangeStats;
  ahead: CommitsAhead | null;
  onJumpToFile?: (file: string, line: number | null) => void;
  onReadDiff?: () => void;
}) {
  const files = gitStatus?.changedFiles ?? [];
  const clean = !!gitStatus && files.length === 0;
  // The count App read for this panel while the tree is clean. Only the
  // count: the committed diff stays with Review.
  const ahead = clean && aheadOfBase && aheadOfBase.commits > 0 ? aheadOfBase : null;
  const rows = files.slice(0, MAX_CHANGE_ROWS);
  const more = files.length - rows.length;
  // Review has something to read: the working diff, or what was committed.
  const readable = files.length > 0 || !!ahead;
  // A Run session ended a build and left something to look at: the result
  // card (#1321) takes the place of the section's two links.
  const endedAt = useTerminalsStore((s) => runBuildEndedAt(s.terminalsByWs[workspaceId]));
  const card = endedAt != null && readable;

  return (
    <CompanionSection
      title="Changes"
      meta={changesMeta(files, stats)}
      hint="Uncommitted files in this workspace"
      storageKey="run-changes"
      testId="companion-run-changes"
      tourId={tourId("companion-run-changes")}
    >
      <div className="px-3.5 pt-0.5">
        {files.length > 0 && (
          <ul className="-mx-1.5 flex list-none flex-col p-0">
            {rows.map((f) => (
              <ChangeRow key={f.path} file={f} stats={stats} onJump={onJumpToFile} />
            ))}
          </ul>
        )}
        {more > 0 && (
          <p
            data-testid="run-changes-more"
            className="octo-rise-in octo-tabular m-0 pt-1 font-mono text-[10.5px] text-octo-mute"
          >
            +{more} more
          </p>
        )}
        {/* A reserved line while the first status is on its way, so the
            section never claims a clean tree it hasn't seen; the sentence
            fades in once it has. */}
        {files.length === 0 && (
          <p data-testid="run-changes-clean" className="m-0 flex min-h-[26px] items-center text-[12.5px] text-octo-mute">
            {clean && <span className="octo-fade-in">The working tree is clean.</span>}
          </p>
        )}
        {ahead && (
          <div
            data-testid="run-changes-ahead"
            className="octo-fade-in flex min-h-[26px] items-center gap-1.5 font-mono text-[11.5px] text-octo-sage"
            title={`Commits on this branch since ${baseName(ahead.base)}${ahead.mergeBase ? ` (merge base ${ahead.mergeBase})` : ""}`}
          >
            <GitCompare size={12} className="shrink-0 text-octo-mute" aria-hidden />
            <span className="octo-tabular">
              {commitCount(ahead.commits)} ahead of {baseName(ahead.base)}
            </span>
          </div>
        )}
        <FadeSwap swapKey={card ? `card:${endedAt}` : "links"}>
          {card ? (
            <div className="mt-2.5">
              {/* The section's header already counts the files. */}
              <ResultCard workspaceId={workspaceId} workspacePath={workspacePath ?? ""} variant="compact" onReadDiff={onReadDiff} />
            </div>
          ) : (
            // The section's two links (spec §3.5): sans, ivory, with the arrow
            // icon that turns brass under the pointer.
            <div className="mt-2 flex flex-wrap items-center gap-x-3.5 gap-y-1">
              {readable && onReadDiff && (
                <CompanionLink
                  onClick={onReadDiff}
                  tour={tourId("companion-run-read-diff")}
                  title="Open Review"
                  className="octo-fade-in"
                >
                  Read the diff
                </CompanionLink>
              )}
              {/* What the workspace builds, run or previewed (#1310). */}
              <CompanionLink
                onClick={() => useRunRecipeStore.getState().open(workspaceId)}
                tour={tourId("companion-run-open-it")}
                title="Run or preview what this workspace builds"
                className="octo-fade-in"
              >
                Open it
              </CompanionLink>
            </div>
          )}
        </FadeSwap>
      </div>
    </CompanionSection>
  );
}

function ChangeRow({
  file,
  stats,
  onJump,
}: {
  file: FileChange;
  stats: ChangeStats;
  onJump?: (file: string, line: number | null) => void;
}) {
  const stat = stats.byFile[file.path];
  const body = (
    <>
      <span
        className={`w-[10px] shrink-0 text-center ${file.status === "conflicted" ? "text-octo-rouge" : "text-octo-mute"}`}
        title={STATUS_WORD[file.status]}
      >
        {STATUS_LETTER[file.status]}
      </span>
      {/* A flex box with a definite width, so the path elides into the room
          the row leaves and its file name stays whole (design-system E1). */}
      <span className="flex min-w-0 flex-1">
        <MidTruncate text={file.path} tail={pathTail(file.path)} />
      </span>
      {stat && (stat.added > 0 || stat.removed > 0) && (
        <span className="octo-tabular flex shrink-0 gap-1.5">
          {stat.added > 0 && <span className="text-octo-verdigris">+{stat.added}</span>}
          {stat.removed > 0 && <span className="text-octo-rouge">−{stat.removed}</span>}
        </span>
      )}
    </>
  );
  // A 26px row; one that opens Review is a quiet full-width button.
  const row = "octo-rise-in flex min-h-[26px] w-full items-center gap-2 rounded-control px-1.5 font-mono text-[11.5px] text-octo-sage";
  return (
    <li>
      {onJump ? (
        <button
          type="button"
          data-testid="run-change-row"
          onClick={() => onJump(file.path, null)}
          title={`${file.path} · open in Review`}
          className={`${row} text-left transition-colors duration-[var(--dur-quick)] hover:bg-octo-panel-2 hover:text-octo-ivory focus-visible:outline-[1.5px] focus-visible:outline-offset-[-1.5px] focus-visible:outline-octo-brass`}
        >
          {body}
        </button>
      ) : (
        <div data-testid="run-change-row" className={row} title={file.path}>
          {body}
        </div>
      )}
    </li>
  );
}
