import { ArrowRight, RotateCw } from "lucide-react";
import { Button, FOCUS_RING } from "../controls/Button";
import { baseName, commitCount, type ReviewSource } from "../../lib/reviewSource";
import type { TurnReadState } from "../../lib/turnChanges";

/** Which view is empty and what the other one holds (#851). */
export interface EmptyDiffContext {
  source: ReviewSource;
  /** Commits since the base. */
  commitsAhead: number;
  base: string | null;
  /** Changed files in the working tree. */
  workingCount: number;
  /** ±WS is on: whitespace-only changes are hidden, so commits that only
   *  re-indent leave an empty committed diff (#903). */
  ignoreWhitespace?: boolean;
  /** This turn's diff is still being read, or couldn't be (#1152). */
  turnRead?: TurnReadState;
}

/** The empty state's title and line, by case. Exported for tests. A `quiet`
 *  copy is a wait, not an outcome: one muted line, no mark. */
export function emptyDiffCopy(
  stagedCount: number,
  ctx: EmptyDiffContext | undefined,
): { title: string; body: string; showCommitted: boolean; quiet?: boolean } {
  const commits = ctx?.commitsAhead ?? 0;
  const base = baseName(ctx?.base);
  if (ctx?.source === "turn" && ctx.turnRead === "loading") {
    return { title: "", body: "Reading this turn's changes…", showCommitted: false, quiet: true };
  }
  if (ctx?.source === "turn" && typeof ctx.turnRead === "object" && ctx.turnRead) {
    return { title: "This turn's changes couldn't be read.", body: ctx.turnRead.error, showCommitted: false };
  }
  if (ctx?.source === "turn") {
    return {
      title: "Nothing to review.",
      body: ctx.ignoreWhitespace
        ? "With whitespace ignored, this turn changes nothing."
        : "This turn left the files as they were.",
      showCommitted: false,
    };
  }
  if (ctx?.source === "committed") {
    return {
      title: "Nothing to review.",
      body: ctx.ignoreWhitespace
        ? `With whitespace ignored, the ${commitCount(commits)} since ${base} change nothing.`
        : `The ${commitCount(commits)} since ${base} leave the code as it was.`,
      showCommitted: false,
    };
  }
  if (stagedCount > 0) {
    return {
      title: `${stagedCount} file${stagedCount !== 1 ? "s" : ""} staged.`,
      body: "Write a commit message in the Changes rail and commit when you're ready.",
      showCommitted: false,
    };
  }
  if (commits > 0) {
    return {
      title: "The working tree is clean.",
      body: `This workspace's work is committed: ${commitCount(commits)} since ${base}.`,
      showCommitted: true,
    };
  }
  return {
    title: "Nothing to review.",
    body: ctx
      ? `The working tree is clean, and there are no commits since ${base}.`
      : "When the agent edits files in this workspace, the diff will appear here for hunk-by-hunk approval.",
    showCommitted: false,
  };
}

/**
 * The empty diff (Atelier, refined, #1352, spec §4.5): one serif headline,
 * one sans line in sage and, where the committed view has something, the
 * link that switches to it (sans, with an arrow icon that turns brass on
 * hover). A wait (`quiet`) is the loading card instead.
 */
export function EmptyDiffState({
  stagedCount,
  context,
  onShowCommitted,
}: {
  stagedCount: number;
  context?: EmptyDiffContext;
  onShowCommitted?: () => void;
}) {
  const copy = emptyDiffCopy(stagedCount, context);
  if (copy.quiet) return <DiffLoadingState label={copy.body} />;
  return (
    <div className="octo-fade-in flex h-full flex-col items-center justify-center gap-2.5 px-6 text-center">
      <h2 className="m-0 font-serif text-[26px] font-medium leading-[1.2] tracking-[-0.01em] text-octo-ivory">{copy.title}</h2>
      <p className="m-0 max-w-[440px] text-[13px] leading-[1.5] text-octo-sage">{copy.body}</p>
      {copy.showCommitted && onShowCommitted && (
        <button
          type="button"
          onClick={onShowCommitted}
          title="Show the committed changes since the base, read-only"
          className={`group/link mt-1 inline-flex items-center gap-[5px] rounded-control text-[12.5px] font-medium text-octo-ivory ${FOCUS_RING}`}
        >
          Read what was committed
          <ArrowRight
            size={13}
            aria-hidden
            className="text-octo-mute transition-[color,transform] duration-[var(--dur-quick)] ease-[var(--ease-octo)] group-hover/link:translate-x-0.5 group-hover/link:text-octo-brass"
          />
        </button>
      )}
    </div>
  );
}

/** The diff is being read (spec §4.5): a card with the label and skeleton
 *  rows, never a spinner. It fades in after a beat, so a read that lands at
 *  once never flashes it. */
export function DiffLoadingState({ label = "Reading the diff…" }: { label?: string }) {
  return (
    <div className="px-0.5">
      <div
        role="status"
        aria-busy="true"
        data-testid="review-diff-loading"
        className="octo-fade-in flex flex-col gap-2.5 rounded-card border border-octo-hairline-soft bg-octo-panel p-4 shadow-[var(--lift-soft)]"
        style={{ animationDelay: "120ms" }}
      >
        <span className="octo-label">{label}</span>
        <div aria-hidden className="mt-1 h-2.5 w-[60%] rounded-[5px] bg-octo-panel-2" />
        <div aria-hidden className="h-2.5 w-[85%] rounded-[5px] bg-octo-panel-2" />
        <div aria-hidden className="h-2.5 w-[72%] rounded-[5px] bg-octo-panel-2" />
      </div>
    </div>
  );
}

/** Git couldn't read the diff (spec §4.5): a rouge label, one sentence and
 *  the ghost action that reads it again. */
export function DiffErrorState({ onRetry }: { onRetry?: () => void }) {
  return (
    <div role="alert" className="octo-fade-in flex h-full flex-col items-center justify-center gap-2.5 px-6 text-center">
      <span className="octo-label text-octo-rouge">Couldn&apos;t read the diff</span>
      <p className="m-0 max-w-[440px] text-[13px] leading-[1.5] text-octo-sage">Git didn&apos;t answer for this worktree.</p>
      {onRetry && (
        <Button variant="ghost" icon={RotateCw} onClick={onRetry} className="mt-1">
          Read it again
        </Button>
      )}
    </div>
  );
}
