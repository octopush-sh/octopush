import { Check, CircleHelp, MessageSquarePlus } from "lucide-react";
import { Button, ICON_BUTTON_CLASS } from "../controls/Button";

interface Props {
  /** The range, as the header shows it: `Lines 11–17`. */
  range: string;
  /** The range in full (both sides), for its tooltip. Defaults to `range`. */
  rangeTitle?: string;
  additions: number;
  deletions: number;
  focused: boolean;
  staged: boolean;
  /** Committed changes (#851): Why? only — Accept and Reject act on the
   *  working tree, which this hunk is not in. */
  readOnly?: boolean;
  /** A Talk turn's change (#1152): Why? and Revert, which reverses the
   *  hunk in the working tree. Nothing to accept: it is already there. */
  revertOnly?: boolean;
  /** The Why? drawer is open under this header. */
  whyOpen?: boolean;
  onAccept: () => void;
  onReject: () => void;
  onWhy: () => void;
  /** "Ask for a change" (#956); absent in the committed view. */
  onComment?: () => void;
}

/**
 * A hunk's header (Atelier, refined, #1352, spec §3.10): a 34px bar on
 * `panel-2` between `hairline-soft` lines, sticky at the top of the diff.
 * Left, the range in mono with its `+` / `−` counts; right, in order, Why?
 * (quiet), Ask for a change (icon), Reject (quiet) and Accept (ghost), sans
 * and sentence case. Since base shows Why? only; This turn shows Why? and
 * Revert. The keyboard's focused hunk carries the sanctioned `⟶` focus
 * marker in brass and a 2px brass edge on its left.
 */
export function HunkRail({
  range,
  rangeTitle,
  additions,
  deletions,
  focused,
  staged,
  readOnly = false,
  revertOnly = false,
  whyOpen = false,
  onAccept,
  onReject,
  onWhy,
  onComment,
}: Props) {
  return (
    <div
      data-focused={focused}
      data-hunk-header
      className="sticky top-0 z-10 flex h-[34px] items-center gap-2 border-y border-octo-hairline-soft bg-octo-card-head pl-3 pr-1.5 transition-[box-shadow,opacity] duration-[var(--dur-quick)] ease-[var(--ease-octo)]"
      style={{
        // The focus edge is drawn inside, so it never shifts the range.
        boxShadow: focused ? "inset 2px 0 0 var(--color-octo-brass)" : undefined,
        opacity: staged ? 0.55 : 1,
      }}
    >
      {/* The range is the one elastic atom: on a narrow canvas it ellipsizes
          (full text in its title) so the hunk actions always show whole. */}
      <span className="flex min-w-0 items-center gap-2 font-mono text-[11px]">
        <span
          className="min-w-0 truncate whitespace-nowrap text-octo-mute"
          title={`${rangeTitle ?? range}${staged ? " · staged" : ""}`}
        >
          {focused && (
            <span aria-hidden data-focus-marker className="text-octo-brass">
              {"⟶ "}
            </span>
          )}
          {range}
        </span>
        {additions > 0 && <span className="shrink-0 text-octo-verdigris">+{additions}</span>}
        {deletions > 0 && <span className="shrink-0 text-octo-rouge">−{deletions}</span>}
        {staged && (
          <span className="flex shrink-0 items-center gap-1 text-octo-sage">
            <Check size={12} aria-hidden />
            staged
          </span>
        )}
      </span>
      {!staged && (
        <span className="ml-auto flex shrink-0 items-center gap-0.5 whitespace-nowrap">
          <Button
            size="sm"
            variant="quiet"
            icon={CircleHelp}
            onClick={onWhy}
            aria-label="Why this change?"
            aria-expanded={whyOpen}
            title="Which agent turn wrote this (w)"
          >
            Why?
          </Button>
          {revertOnly && !readOnly && (
            <Button
              size="sm"
              variant="quiet"
              onClick={onReject}
              aria-label="Revert hunk"
              title="Revert this hunk in the working tree (x), if it still applies"
            >
              Revert
            </Button>
          )}
          {!readOnly && !revertOnly && (
            <>
              {onComment && (
                <button
                  type="button"
                  data-tour="review-hunk-comment"
                  onClick={onComment}
                  aria-label="Ask for a change"
                  title="Ask for a change (m)"
                  className={ICON_BUTTON_CLASS}
                >
                  <MessageSquarePlus size={15} aria-hidden />
                </button>
              )}
              <Button size="sm" variant="quiet" onClick={onReject} aria-label="Reject hunk" title="Reject this hunk (x)">
                Reject
              </Button>
              <Button size="sm" variant="ghost" onClick={onAccept} aria-label="Accept hunk" title="Accept this hunk (a)">
                Accept
              </Button>
            </>
          )}
        </span>
      )}
    </div>
  );
}
