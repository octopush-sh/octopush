import { CheckCircle, XCircle, HelpCircle, MessageSquarePlus } from "lucide-react";

interface Props {
  range: string;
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
  onAccept: () => void;
  onReject: () => void;
  onWhy: () => void;
  /** "Ask for a change" (#956); absent in the committed view. */
  onComment?: () => void;
}

/** The hunk actions speak the toolbar's voice (#1228): mono caps, like
 *  Accept all and mark viewed. Set on each button, since the browser's own
 *  button style resets the rail's `uppercase`. */
const ACTION = "font-mono text-[10px] uppercase tracking-[0.12em]";

export function HunkRail({
  range,
  additions,
  deletions,
  focused,
  staged,
  readOnly = false,
  revertOnly = false,
  onAccept,
  onReject,
  onWhy,
  onComment,
}: Props) {
  return (
    <div
      data-focused={focused}
      className="sticky top-0 z-10 flex items-center gap-2 border-l-2 px-3 py-1 font-mono text-[10px] uppercase tracking-[0.12em] backdrop-blur-sm"
      style={{
        borderLeftColor: focused ? "var(--brass-dim)" : "var(--brass-rule-dim)",
        background: focused ? "var(--brass-faint)" : "var(--onyx-40)",
        opacity: staged ? 0.55 : 1,
      }}
    >
      {/* The range is the one elastic atom: on a narrow canvas it ellipsizes
          (full text in its title) so the hunk actions always show whole. */}
      <span
        className="min-w-0 truncate whitespace-nowrap text-octo-mute"
        title={`${range}${staged ? " · staged" : ""}`}
      >
        {focused ? "⟶ " : ""}
        {range}
        {staged ? " · staged ✓" : ""}
      </span>
      <span className="ml-auto flex shrink-0 items-center gap-2 whitespace-nowrap">
        {additions > 0 && (
          <span className="text-octo-verdigris">+{additions}</span>
        )}
        {deletions > 0 && (
          <span className="text-octo-rouge">−{deletions}</span>
        )}
        {!staged && (
          <>
            <button
              onClick={onWhy}
              aria-label="Why this change?"
              className={`${ACTION} rounded px-1.5 py-0.5 text-octo-mute transition-colors hover:text-octo-sage focus-visible:ring-1 focus-visible:ring-octo-brass`}
            >
              <HelpCircle size={11} className="inline" /> Why?
            </button>
            {revertOnly && !readOnly && (
              <button
                onClick={onReject}
                aria-label="Revert hunk"
                title="Revert this hunk in the working tree (x), if it still applies"
                className={`${ACTION} rounded px-1.5 py-0.5 text-octo-sage transition-colors hover:text-octo-rouge focus-visible:ring-1 focus-visible:ring-octo-brass`}
              >
                <XCircle size={11} className="inline" /> Revert
              </button>
            )}
            {!readOnly && !revertOnly && (
            <>
            {onComment && (
              <button
                data-tour="review-hunk-comment"
                onClick={onComment}
                aria-label="Ask for a change"
                title="Ask for a change (m)"
                className="rounded px-1 py-0.5 text-octo-mute transition-colors hover:text-octo-sage focus-visible:ring-1 focus-visible:ring-octo-brass"
              >
                <MessageSquarePlus size={11} className="inline" />
              </button>
            )}
            <button
              onClick={onReject}
              aria-label="Reject hunk"
              className={`${ACTION} rounded px-1.5 py-0.5 text-octo-sage transition-colors hover:text-octo-rouge focus-visible:ring-1 focus-visible:ring-octo-brass`}
            >
              <XCircle size={11} className="inline" /> Reject
            </button>
            {/* Ghost: the toolbar's Accept all is the one brass action;
                a hunk's Accept only warms to brass on hover. */}
            <button
              onClick={onAccept}
              aria-label="Accept hunk"
              className={`${ACTION} rounded border border-octo-border-strong px-2 py-0.5 text-octo-sage transition-colors hover:border-[var(--brass-dim)] hover:bg-[var(--brass-ghost)] hover:text-octo-brass focus-visible:ring-1 focus-visible:ring-octo-brass`}
            >
              <CheckCircle size={11} className="inline" /> Accept
            </button>
            </>
            )}
          </>
        )}
      </span>
    </div>
  );
}
