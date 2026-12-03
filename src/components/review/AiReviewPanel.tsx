import { useMemo } from "react";
import { ChevronDown, Loader2, X, ScanSearch } from "lucide-react";
import { Button, FOCUS_RING, IconAction } from "../controls/Button";
import { useAiReview, diffHash } from "../../stores/aiReviewStore";
import { AiFindingCard } from "./AiFindingCard";
import { FadeSwap } from "../primitives/FadeSwap";
import { ModelPicker } from "../ModelPicker";
import { partialReviewLine, rubricEditedNote, rubricLine } from "../../lib/aiReview";

export function AiReviewPanel({
  workspaceId,
  gitDiff,
  onJump,
  onEdit,
  embedded = false,
  onClose,
}: {
  workspaceId: string;
  gitDiff: string;
  onJump: (file: string, line: number | null) => void;
  /** Open a finding's file in the editor at its line, to fix it directly. */
  onEdit?: (file: string, line: number | null) => void;
  /** Embedded in the Diff canvas drawer: slim header, always-open body, model
   *  picker + run CTA in the body, optional close. Default (companion-style)
   *  keeps the collapse chevron. */
  embedded?: boolean;
  onClose?: () => void;
}) {
  // Collapse lives in the store (per workspace) so it survives the
  // mode-switch remount; a local useState would reopen/reclose on return.
  const collapsed = useAiReview((s) => s.collapsedFor(workspaceId));
  const setCollapsed = useAiReview((s) => s.setCollapsed);
  const model = useAiReview((s) => s.modelFor(workspaceId));
  const setModel = useAiReview((s) => s.setModel);
  const review = useAiReview((s) => s.reviewFor(workspaceId));
  const run = useAiReview((s) => s.run);

  const hasDiff = gitDiff.trim().length > 0;
  const dh = useMemo(() => diffHash(gitDiff), [gitDiff]);
  const stale = review.status === "done" && review.diffHash !== dh;

  const start = () => {
    if (!hasDiff) return;
    setCollapsed(workspaceId, false);
    void run(workspaceId, gitDiff);
  };

  // One discriminant per mutually-exclusive body view, so FadeSwap
  // crossfades between them instead of teleporting the subtree.
  const bodyKey = !hasDiff ? "no-diff" : review.status;

  const findings = review.result?.findings ?? [];
  const count = review.status === "done" ? findings.length : null;
  const countLabel =
    count != null ? `${count} finding${count !== 1 ? "s" : ""}` : null;

  // Findings + summary list, shared by both layouts. A function (not a const)
  // so `review.result` is only dereferenced when actually rendered — i.e. in
  // the "done" branch — never eagerly while idle/running (result is null then).
  const renderFindings = () => (
    <div className="space-y-1.5">
      {stale && (
        <button onClick={start} className="font-mono text-[10px] text-octo-brass focus-visible:ring-1 focus-visible:ring-octo-brass">
          diff changed — re-run
        </button>
      )}
      <p className="text-[11px] leading-[1.5] text-octo-sage">{review.result!.summary}</p>
      {review.partial && (
        <p
          data-tour="ai-review-partial"
          className="font-mono text-[10px] leading-[1.5] text-octo-mute"
          title={
            [
              review.partial.cutFile != null ? `Read in part: ${review.partial.cutFile}` : "",
              review.partial.omitted.length > 0
                ? `Not reviewed:\n${review.partial.omitted.slice(0, 20).join("\n")}${review.partial.omitted.length > 20 ? `\n…and ${review.partial.omitted.length - 20} more` : ""}`
                : "",
            ]
              .filter(Boolean)
              .join("\n") || undefined
          }
        >
          {partialReviewLine(review.partial)}
        </p>
      )}
      {review.rubric && (
        <p
          data-tour="ai-review-rubric"
          data-testid="ai-review-rubric"
          className="text-[10.5px] leading-[1.5] text-octo-mute"
          title="The review followed this repository's REVIEW.md as committed on its default branch, never the workspace's copy. Turn it off in Settings › Projects."
        >
          {rubricLine(review.rubric)}
        </p>
      )}
      {review.rubric?.editedInWorkspace && (
        <p data-tour="ai-review-rubric-edited" className="text-[10.5px] leading-[1.5] text-octo-warning">
          {rubricEditedNote(review.rubric)}
        </p>
      )}
      {findings.map((f, i) => (
        <AiFindingCard key={`${f.file ?? ""}:${f.line ?? ""}:${f.title}:${i}`} finding={f} onJump={onJump} onEdit={onEdit} />
      ))}
      {findings.length === 0 && (
        <p className="text-[11px] text-octo-verdigris">
          {review.partial ? "No issues in what was read." : "No issues found."}
        </p>
      )}
    </div>
  );

  // ── Embedded (Diff drawer) — slim header, body owns the controls ──
  // Atelier, refined (#1352): the review pass's card over the diff. A label
  // header with `ScanSearch` (the retired `Sparkles` gave way), the model
  // picker and one ghost action in the body; sans throughout.
  if (embedded) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <header className="flex h-10 shrink-0 items-center gap-2 border-b border-octo-hairline-soft pl-3 pr-1.5">
          <ScanSearch size={14} aria-hidden className="shrink-0 text-octo-mute" />
          <span className="octo-label whitespace-nowrap">Review pass</span>
          {countLabel && <span className="font-mono text-[10.5px] text-octo-mute">{countLabel}</span>}
          {onClose && <IconAction icon={X} label="Close the review pass" onClick={onClose} className="ml-auto" />}
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3 text-[12.5px]">
          {!hasDiff ? (
            <p className="m-0 text-octo-mute">Nothing to review.</p>
          ) : (
            <>
              {/* Control row — the picker gets the full drawer width here. */}
              <div className="mb-3 flex items-center justify-between gap-2">
                <ModelPicker activeModel={model} onSelectModel={(m) => setModel(workspaceId, m)} />
                {review.status === "done" && (
                  <Button variant="quiet" onClick={start}>
                    Review again
                  </Button>
                )}
              </div>

              <FadeSwap swapKey={bodyKey}>
                {review.status === "running" ? (
                  <p role="status" className="m-0 text-octo-sage">Reading the change…</p>
                ) : review.status === "error" ? (
                  <div className="flex flex-col items-start gap-2">
                    <p className="m-0 text-octo-rouge">{review.error}</p>
                    <Button variant="ghost" onClick={start}>Retry</Button>
                  </div>
                ) : review.status === "done" ? (
                  renderFindings()
                ) : (
                  // Idle — the pass's one action.
                  <Button variant="ghost" icon={ScanSearch} onClick={start} className="w-full">
                    Review this change
                  </Button>
                )}
              </FadeSwap>
            </>
          )}
        </div>
      </div>
    );
  }

  // ── Default (companion-style) — collapse chevron header, grid body ──
  const body = (
    <FadeSwap swapKey={bodyKey} className="px-4 pb-3">
      {!hasDiff ? (
        <p className="text-[11px] text-octo-mute">Nothing to review.</p>
      ) : review.status === "running" ? (
        <div className="flex items-center gap-2 text-[11px] text-octo-sage">
          <Loader2 size={12} className="animate-spin" /> Reading the change…
        </div>
      ) : review.status === "error" ? (
        <p className="text-[11px] text-octo-rouge">
          {review.error}{" "}
          <button onClick={start} className="text-octo-brass focus-visible:ring-1 focus-visible:ring-octo-brass">Retry</button>
        </p>
      ) : review.status === "done" ? (
        renderFindings()
      ) : (
        <p className="text-[11px] text-octo-mute">Run an AI review of the current change.</p>
      )}
    </FadeSwap>
  );

  return (
    <div className="border-b border-octo-hairline">
      <div className="flex h-11 shrink-0 items-center gap-2 px-4">
        <button
          type="button"
          onClick={() => setCollapsed(workspaceId, !collapsed)}
          aria-expanded={!collapsed}
          title={collapsed ? "Expand AI review" : "Collapse AI review"}
          // The section's name in the label voice (#1352): no brass, no mono.
          className={`octo-label flex items-center gap-1.5 rounded-control transition-colors duration-[var(--dur-quick)] hover:text-octo-ivory ${FOCUS_RING}`}
        >
          <span>AI Review</span>
          <ChevronDown
            size={12}
            aria-hidden
            className={`text-octo-mute transition-transform duration-[280ms] ease-[cubic-bezier(0.2,0.8,0.3,1)] ${collapsed ? "-rotate-90" : ""}`}
          />
        </button>
        {countLabel && (
          <span className="font-mono text-[9px] text-octo-mute">{countLabel}</span>
        )}
        <span className="ml-auto flex items-center gap-2">
          <ModelPicker activeModel={model} onSelectModel={(m) => setModel(workspaceId, m)} />
          {hasDiff && review.status !== "running" && (
            <button
              type="button"
              onClick={start}
              className="rounded font-mono text-[10px] text-octo-brass transition hover:text-octo-ivory focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-octo-brass"
            >
              {review.status === "done" ? "re-review" : "review this change"}
            </button>
          )}
        </span>
      </div>

      <div
        className="grid transition-[grid-template-rows] duration-[var(--dur-standard)]"
        style={{ gridTemplateRows: collapsed ? "0fr" : "1fr" }}
      >
        <div className="min-h-0 overflow-hidden">{body}</div>
      </div>
    </div>
  );
}
