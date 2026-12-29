import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Check, ChevronRight } from "lucide-react";
import { HunkRail } from "./HunkRail";
import { Button, FOCUS_RING } from "../controls/Button";
import { STATUS_LETTER, STATUS_WORD } from "../../lib/runChanges";
import { BinaryBody } from "./BinaryBody";
import { DiffLines } from "./DiffLines";
import { HunkCommentComposer, HunkCommentList } from "./HunkComments";
import { MidTruncate } from "../primitives/MidTruncate";
import { useReviewPrefs } from "../../stores/reviewPrefsStore";
import { ipc } from "../../lib/ipc";
import { diffGrammarReady, highlightFile, loadDiffGrammar } from "../../lib/diffSyntax";
import { hunkFingerprint, type DiffFile } from "../../lib/diffParser";
import { binaryChange, noHunksLabel } from "../../lib/binaryChange";
import { commentLocation, type CommentDraft, type ReviewComment } from "../../lib/reviewComments";
import type { UnshownChange } from "../../lib/unshownChanges";
import { tourId } from "../../lib/tour/ids";
import { changedByLine, changedByTitle, type FileAttribution } from "../../lib/changedBy";

/** The file header's icon buttons: the icon button's frame (28px, 6px,
 *  `panel-2` under the pointer) with no pressed fill, since an open fold and
 *  a viewed mark are states, not a held button. */
const HEAD_ICON = `inline-flex h-7 w-7 flex-none items-center justify-center rounded-control transition-colors duration-[var(--dur-quick)] ease-[var(--ease-octo)] hover:bg-octo-panel-2 ${FOCUS_RING}`;

/** Larger files are highlighted hunk by hunk, without the rest of the file. */
const MAX_CONTEXT_BYTES = 1_000_000;

interface Props {
  file: DiffFile;
  /** Lets the section read the file on disk, so hunks are highlighted in the
   *  context of the whole file. Without it each hunk is its own context. */
  workspacePath?: string;
  /** The workspace's folder, whatever the diff compares: a binary's versions
   *  are read from it, on disk or from git. */
  root?: string;
  focusedHunk: number;
  /** The keyboard focus is on the card itself: a file with no hunk. */
  cardFocused?: boolean;
  viewed: boolean;
  collapsed: boolean;
  /** This file changed after it was marked viewed (cleared on re-mark). */
  changedSinceViewed?: boolean;
  /** Changed by (#1477): the crew stage that last changed the file, or null
   *  when none did. Absent (no crew record): no line. */
  changedBy?: FileAttribution | null;
  /** This card carries the line's tour anchor (the first card). */
  changedByTour?: boolean;
  /** Committed changes (#851): the hunk rails carry no Accept / Reject. */
  readOnly?: boolean;
  /** The This turn view (#1152): the hunk rails carry Revert only. */
  revertOnly?: boolean;
  onAccept: (hunkIdx: number) => void;
  onReject: (hunkIdx: number) => void;
  onWhy: (hunkIdx: number) => void;
  onToggleViewed: () => void;
  onToggleCollapsed: () => void;
  /** Opens the file as it is on disk (a changed image's way to the editor). */
  onOpen?: () => void;
  /** The hunk whose Why? drawer is open, and the drawer (spec §3.10: it
   *  opens under that hunk's header). */
  whyHunk?: number;
  whyDrawer?: ReactNode;
  /** Review comments (#956), working tree only. The draft comment open on
   *  this file (its hunk, rows and note); this file's comments, shown under
   *  their hunk. */
  draft?: CommentDraft | null;
  comments?: ReviewComment[];
  /** Open a draft on a hunk, or on one of its rows (`extend` = shift-click). */
  onStartComment?: (hunkIdx: number, rowIdx?: number, extend?: boolean) => void;
  onDraftNote?: (note: string) => void;
  /** The draft's keyboard line picking: move its line, or extend its range. */
  onMovePick?: (dir: -1 | 1, extend: boolean) => void;
  onSubmitComment?: () => void;
  onCancelComment?: () => void;
  onRemoveComment?: (id: string) => void;
}

export function FileDiffSection({
  file,
  workspacePath,
  root,
  focusedHunk,
  cardFocused = false,
  viewed,
  collapsed,
  changedSinceViewed = false,
  changedBy,
  changedByTour = false,
  readOnly = false,
  revertOnly = false,
  onAccept,
  onReject,
  onWhy,
  onToggleViewed,
  onToggleCollapsed,
  onOpen,
  whyHunk = -1,
  whyDrawer = null,
  draft = null,
  comments = [],
  onStartComment,
  onDraftNote,
  onMovePick,
  onSubmitComment,
  onCancelComment,
  onRemoveComment,
}: Props) {
  const mode = useReviewPrefs((s) => s.readingMode);

  // The file as on disk (the diff's new side), read once the section is open.
  // New and deleted files need no read: their one hunk is the whole file.
  const [disk, setDisk] = useState<{ file: DiffFile; text: string } | null>(null);
  useEffect(() => {
    if (!workspacePath || collapsed || file.changeType !== "modified" || file.hunks.length === 0) return;
    let live = true;
    ipc.readFileChecked(`${workspacePath}/${file.filePath}`, MAX_CONTEXT_BYTES)
      .then((r) => { if (live && r.kind === "text") setDisk({ file, text: r.content }); })
      .catch(() => {});
    return () => { live = false; };
  }, [workspacePath, file, collapsed]);
  const newContent = disk?.file === file ? disk.text : null;

  // Grammars load on first use. Until this one lands the rows are plain; the
  // load starts at mount, beside the disk read, and highlighting runs again
  // when it resolves. On a warm cache it is already here: no plain frame.
  const grammarReady = diffGrammarReady(file.filePath);
  const [, setGrammarLanded] = useState(0);
  useEffect(() => {
    if (grammarReady) return;
    let live = true;
    void loadDiffGrammar(file.filePath).then(() => { if (live) setGrammarLanded((n) => n + 1); });
    return () => { live = false; };
  }, [file.filePath, grammarReady]);
  const tokens = useMemo(
    () => highlightFile(file, newContent),
    // `grammarReady` re-highlights once the grammar lands.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [file, newContent, grammarReady],
  );

  // The status letter, never brass: modified sits in mute like the hunk
  // count (#398); new is verdigris, deleted rouge.
  const status = file.changeType;
  const statusColor =
    status === "new" ? "text-octo-verdigris" : status === "deleted" ? "text-octo-rouge" : "text-octo-mute";

  const id = `review-file-${encodeURIComponent(file.filePath)}`;
  // A binary has no hunks: its card says what it is and, for an image, shows
  // both versions (#1890). Committed and turn views compare two git trees;
  // only the working tree's new side is the file on disk.
  const workingTree = !readOnly && !revertOnly;
  const binary = useMemo(() => binaryChange(file, workingTree), [file, workingTree]);
  const n = file.hunks.length;
  const none = !binary && n === 0 ? noHunksLabel(file) : null;
  const hunkLabel = binary ? "Binary" : none?.label ?? `${n} hunk${n === 1 ? "" : "s"}`;

  return (
    // A file is one card (spec §4.5). `overflow-clip`, not `hidden`: it rounds
    // the rows into the corners without making the card a scroll container,
    // so each hunk header still sticks to the top of the diff as it scrolls.
    <div
      className="scroll-mt-3 overflow-clip rounded-card border border-octo-card-edge bg-octo-card shadow-[var(--lift-card)]"
      id={id}
      data-file-card
    >
      {/* ── File header row ─────────────────────────────────────────── */}
      {/* The path is the only elastic item (middle-truncated, tail pinned);
          every other atom is flex-none + nowrap, and the hunk count is the
          first to go when the column narrows (`.octo-filehead`, styles.css).
          Its cell is `flex-1 min-w-0`, so the box elides into a DEFINITE
          width (design-system E1): a cell sized from its own text left
          WebKit cutting the path's head with no ellipsis (#868). A focused
          card (no hunk to focus) wears a hunk rail's brass edge. */}
      <div
        data-card-focused={cardFocused}
        data-tour={cardFocused ? tourId("review-file-card-focus") : undefined}
        className="octo-filehead flex h-10 items-center gap-2 bg-octo-card-head pl-3 pr-1.5 transition-[box-shadow] duration-[var(--dur-quick)] ease-[var(--ease-octo)]"
        style={{ boxShadow: cardFocused ? "inset 2px 0 0 var(--color-octo-brass)" : undefined }}
      >
        <span
          role="img"
          aria-label={STATUS_WORD[status]}
          title={STATUS_WORD[status]}
          className={`flex h-[18px] w-[18px] flex-none items-center justify-center rounded-[4px] bg-octo-panel-2 font-mono text-[10px] ${statusColor}`}
        >
          {STATUS_LETTER[status]}
        </span>
        <span
          title={file.filePath}
          className="flex min-w-0 flex-1 font-mono text-[12px] text-octo-ivory"
        >
          <MidTruncate text={file.filePath} tail={pathTail(file.filePath)} />
        </span>
        <span className="octo-demote octo-demote-hunks font-mono text-[11px] text-octo-mute">{hunkLabel}</span>
        {changedSinceViewed && (
          <span
            data-tour="review-file-changed"
            title="This file changed after you marked it viewed"
            className="octo-pop-in flex-none whitespace-nowrap rounded-control bg-octo-panel-2 px-[7px] py-[2px] text-[11.5px] text-octo-verdigris"
          >
            Changed since viewed
          </span>
        )}
        <button
          type="button"
          onClick={onToggleCollapsed}
          aria-label={collapsed ? "Expand file" : "Collapse file"}
          aria-expanded={!collapsed}
          title={collapsed ? "Expand file (Space)" : "Collapse file (Space)"}
          className={`${HEAD_ICON} text-octo-mute hover:text-octo-ivory`}
        >
          <ChevronRight
            size={14}
            aria-hidden
            className={collapsed ? "" : "rotate-90"}
            style={{
              transition: "transform var(--dur-quick) var(--ease-octo)",
            }}
          />
        </button>
        <button
          type="button"
          data-tour="review-file-viewed"
          onClick={onToggleViewed}
          aria-pressed={viewed}
          aria-label={viewed ? "Viewed" : "Mark as viewed"}
          title={viewed ? "Viewed. Click to mark as not viewed (v)" : "Mark as viewed (v)"}
          // Verdigris once viewed: the check is the state, the word is in its name.
          className={`${HEAD_ICON} ${viewed ? "text-octo-verdigris" : "text-octo-mute hover:text-octo-ivory"}`}
        >
          <Check size={15} aria-hidden />
        </button>
      </div>
      {/* Changed by (#1477): one muted line under the path, aligned with
          it. Data (stage, model, loop) is mono; the sentence for a file no
          stage changed is sans. */}
      {changedBy !== undefined && (
        <div
          data-tour={changedByTour ? tourId("review-file-changed-by") : undefined}
          data-testid="review-file-changed-by"
          title={changedByTitle(changedBy)}
          className={`octo-fade-in truncate bg-octo-card-head pb-1.5 pl-[38px] pr-3 text-[11px] leading-[1.4] text-octo-mute ${changedBy ? "font-mono" : ""}`}
        >
          {changedByLine(changedBy)}
        </div>
      )}

      {/* ── Collapsible content — grid-rows 0fr↔1fr idiom ──────────── */}
      <div
        data-collapsed={collapsed}
        className="grid grid-cols-[minmax(0,1fr)] transition-[grid-template-rows] duration-[var(--dur-standard)]"
        style={{ gridTemplateRows: collapsed ? "0fr" : "1fr" }}
      >
        {/* `overflow-clip` for the same reason as the card: the fold clips,
            and the hunk headers inside still stick. Clip makes no scroll
            container, so `min-w-0` keeps a long code line from widening the
            column (the rows scroll sideways inside their own `pre`). */}
        <div className="min-h-0 min-w-0 overflow-clip">
          {none && <p className="octo-selectable m-0 break-words px-3 py-2 text-[12px] leading-[1.5] text-octo-mute">{none.line}</p>}
          {binary && root && (
            <BinaryBody
              change={binary}
              workspacePath={root}
              collapsed={collapsed}
              onOpen={workingTree && binary.new ? onOpen : undefined}
            />
          )}
          {file.hunks.map((hunk, i) => {
            const range = fmtRange(hunk.header);
            return (
            <div key={i} data-tour="review-diff-hunk">
              {/* staged is always false here: the Review diff source is the
                  index→workdir (unstaged) diff, so an accepted hunk leaves this
                  view on refetch rather than dimming in place. Per-hunk staged
                  dimming needs the staged diff too — that's part of G4's staging
                  model. HunkRail keeps the `staged` prop as the ready hook. */}
              <HunkRail
                range={range.label}
                rangeTitle={range.title}
                additions={hunk.additions}
                deletions={hunk.deletions}
                focused={focusedHunk === i}
                staged={false}
                readOnly={readOnly}
                revertOnly={revertOnly}
                whyOpen={whyHunk === i && !!whyDrawer}
                onAccept={() => onAccept(i)}
                onReject={() => onReject(i)}
                onWhy={() => onWhy(i)}
                onComment={onStartComment && (() => onStartComment(i))}
              />
              {whyHunk === i && whyDrawer}
              <DiffLines
                rows={hunk.rows}
                filePath={file.filePath}
                mode={mode}
                tokens={tokens[i]}
                selected={draft?.hunkIdx === i ? draft.rows : undefined}
                onRowClick={onStartComment && ((r, extend) => onStartComment(i, r, extend))}
              />
              {onRemoveComment && (
                <HunkCommentList
                  comments={comments.filter((c) => c.fingerprint === hunkFingerprint(hunk))}
                  onRemove={onRemoveComment}
                />
              )}
              {draft?.hunkIdx === i && onDraftNote && onSubmitComment && onCancelComment && (
                <HunkCommentComposer
                  location={commentLocation(draft.anchor)}
                  note={draft.note}
                  stale={draft.stale}
                  onNoteChange={onDraftNote}
                  onSubmit={onSubmitComment}
                  onCancel={onCancelComment}
                  onMovePick={onMovePick}
                />
              )}
            </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

/** A changed file the diff has no lines for (#1407): the file card's frame
 *  and header (status letter, path), and one quiet line saying why (a
 *  reading state while its lines are still on their way, #1470), with a
 *  ghost way to open the file (none for a deleted file or a folder entry).
 *  No fold, no viewed mark: there is nothing to read. */
export function UnshownFileCard({ change, tour = false, onOpen }: { change: UnshownChange; tour?: boolean; onOpen?: () => void }) {
  const { status } = change;
  const statusColor =
    status === "new" ? "text-octo-verdigris" : status === "deleted" ? "text-octo-rouge" : "text-octo-mute";
  return (
    <div
      className="octo-rise-in scroll-mt-3 overflow-clip rounded-card border border-octo-card-edge bg-octo-card shadow-[var(--lift-card)]"
      id={`review-file-${encodeURIComponent(change.path)}`}
      data-file-card
      data-unshown
    >
      <div className="octo-filehead flex h-10 items-center gap-2 bg-octo-card-head pl-3 pr-1.5">
        <span
          role="img"
          aria-label={STATUS_WORD[status]}
          title={STATUS_WORD[status]}
          className={`flex h-[18px] w-[18px] flex-none items-center justify-center rounded-[4px] bg-octo-panel-2 font-mono text-[10px] ${statusColor}`}
        >
          {STATUS_LETTER[status]}
        </span>
        <span title={change.path} className="flex min-w-0 flex-1 font-mono text-[12px] text-octo-ivory">
          <MidTruncate text={change.path} tail={pathTail(change.path)} />
        </span>
      </div>
      <div className="flex items-center gap-2 px-3 py-2">
        {change.reading ? (
          // Its lines are still on their way (#1470): the label and a
          // skeleton row, faded in after a beat so a diff that lands at once
          // never flashes it; never a bare sentence that reads as a failure.
          <div
            role="status"
            aria-busy="true"
            data-tour={tour ? tourId("review-file-no-lines") : undefined}
            data-testid="review-file-reading"
            className="octo-fade-in flex min-w-0 flex-1 flex-col gap-1.5"
            style={{ animationDelay: "120ms" }}
          >
            <span className="text-[12px] leading-[1.5] text-octo-mute">{change.why}</span>
            <div aria-hidden className="h-2 w-[55%] rounded-[4px] bg-octo-panel-2" />
          </div>
        ) : (
          <span
            data-tour={tour ? tourId("review-file-no-lines") : undefined}
            className="min-w-0 flex-1 text-[12px] leading-[1.5] text-octo-mute"
          >
            {change.why}
          </span>
        )}
        {onOpen && (
          <Button variant="ghost" size="sm" onClick={onOpen} title={`Open ${change.path} in the editor`}>
            Open the file
          </Button>
        )}
      </div>
    </div>
  );
}

/** How much of a path <MidTruncate> pins: at least the file name and the
 *  slash before it, so the elision only ever eats directories. */
export function pathTail(path: string): number {
  const base = path.length - path.lastIndexOf("/");
  return Math.max(12, base);
}

/** A hunk's range as its header shows it (spec §3.10, `Lines 11–17`): the
 *  new side's lines, or the old side's for a hunk that only removes. The
 *  title keeps both sides. Exported for tests. */
export function fmtRange(header: string): { label: string; title: string } {
  const m = header.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
  if (!m) return { label: header, title: header };
  const span = (start: string, count: string | undefined) => {
    const a = parseInt(start, 10);
    const n = parseInt(count ?? "1", 10);
    return { n, text: n <= 1 ? `${a}` : `${a}–${a + n - 1}` };
  };
  const oldSide = span(m[1], m[2]);
  const newSide = span(m[3], m[4]);
  const word = (s: { n: number; text: string }) => (s.n === 1 ? `Line ${s.text}` : `Lines ${s.text}`);
  const label = newSide.n === 0 ? `${word(oldSide)} (removed)` : word(newSide);
  const title =
    oldSide.n === 0
      ? `New lines ${newSide.text}`
      : newSide.n === 0
        ? `Removed lines ${oldSide.text}`
        : `${word(oldSide)} before, ${newSide.text} after`;
  return { label, title };
}
