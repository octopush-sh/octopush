import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { FileDiffSection, UnshownFileCard } from "./FileDiffSection";
import { DiffErrorState, DiffLoadingState, EmptyDiffState, type EmptyDiffContext } from "./EmptyDiffState";
import { focusStops, useDiffKeyboard, type FlatHunk } from "./useDiffKeyboard";
import type { DiffFile } from "../../lib/diffParser";
import { fileFingerprints } from "../../lib/binaryChange";
import { commentAnchor, liveHunkKeys, reanchorDraft, stepPick, type CommentDraft } from "../../lib/reviewComments";
import { pushToast } from "../Toasts";
import { LIFTED_GROUND } from "../../lib/menuStyles";
import { isFolderEntry, type UnshownChange } from "../../lib/unshownChanges";
import { selectComments, useReviewComments } from "../../stores/reviewCommentsStore";
import type { FileAttribution } from "../../lib/changedBy";

export interface DiffAnchor { filePath: string; startLine: number; endLine: number; }

interface Props {
  /** True while REVIEW is the mode on screen. The canvas stays mounted under
   *  ModeOverlay, so without this the bare-letter hunk hotkeys (a/x/A) would
   *  accept or reject changes from TALK, RUN and DIRECT. */
  active?: boolean;
  files: DiffFile[];
  workspacePath: string;
  /** Turns on review comments (#956) in the working-tree view: their tray is
   *  per workspace. */
  workspaceId?: string;
  /** The workspace `files` were fetched for; null while none is (a switch
   *  with its fetch in flight, or a mode that fetches no diff). Until it is
   *  `workspaceId`, the diff on screen says nothing about that workspace's
   *  draft. Left out, `files` are taken as `workspaceId`'s. */
  diffWorkspaceId?: string | null;
  stagedCount?: number;
  /** The committed view (#851): no Accept / Reject, by click or key. */
  readOnly?: boolean;
  /** The This turn view (#1152): no Accept and no comments; `x` and the
   *  rail's Revert reverse a hunk in the working tree. */
  revertOnly?: boolean;
  /** Highlight hunks in the context of the file on disk (default true). Off
   *  when the disk no longer matches the diff's new side. */
  diskContext?: boolean;
  /** What the empty state says: which source, and what the other one holds. */
  empty?: EmptyDiffContext;
  onShowCommitted?: () => void;
  /** With no files on screen: the diff is still being read ("loading"), or
   *  git couldn't read it ("error", with `onRetry`). Takes the empty state's
   *  place, so the view (and its viewed marks) stays mounted. */
  status?: "loading" | "error";
  onRetry?: () => void;
  /** The open Why? drawer: its hunk, and the drawer to show under that
   *  hunk's header (spec §3.10). */
  why?: { filePath: string; hunkIdx: number; drawer: ReactNode } | null;
  onAccept: (filePath: string, hunkIdx: number) => void;
  onReject: (filePath: string, hunkIdx: number) => void;
  onWhy: (filePath: string, hunkIdx: number) => void;
  onOpen: (filePath: string, line: number) => void;
  onViewedChange?: (filePath: string, viewed: boolean) => void;
  onFocusFilter?: () => void;
  onFocusCommit?: () => void;
  anchorSlot?: (anchor: DiffAnchor, clear: () => void) => React.ReactNode;
  /** Changed files the diff has no lines for (#1407): each gets a quiet
   *  card after the others, saying why, so none goes missing. */
  unshown?: UnshownChange[];
  /** Changed by (#1477): each file's crew stage (null = changed outside the
   *  crew). Absent when the workspace has no crew record: no line at all. */
  changedBy?: Map<string, FileAttribution | null> | null;
}

export function DiffView(props: Props) {
  const { files, stagedCount = 0, active = true, readOnly = false, revertOnly = false, diskContext = true } = props;
  const containerRef = useRef<HTMLDivElement>(null);
  const [focused, setFocused] = useState(0);
  // A viewed file maps to the fingerprints of the hunks it had when marked (a
  // binary, to its two versions), so a later agent edit (a hunk or a version
  // we haven't seen) can drop the mark.
  const [viewed, setViewed] = useState<Record<string, string[]>>({});
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [changed, setChanged] = useState<Record<string, boolean>>({});
  const [help, setHelp] = useState(false);

  // Marks belong to one workspace: the same path elsewhere starts unviewed.
  const [scope, setScope] = useState(props.workspacePath);
  if (scope !== props.workspacePath) {
    setScope(props.workspacePath);
    setViewed({});
    setCollapsed({});
    setChanged({});
  }

  // Comments act on the working tree only; the committed and turn views are out of scope.
  const commentWs = !readOnly && !revertOnly ? props.workspaceId : undefined;
  const comments = useReviewComments(selectComments(commentWs ?? ""));
  // The open "Ask for a change" draft: its hunk, the rows picked (if any),
  // the anchor taken at that moment and the note typed so far. It lives in
  // the store, per workspace, not in the field or this view: nothing that
  // remounts the field loses the note, and a workspace switch under the view
  // leaves it waiting in its own workspace (#1051).
  // Right after a workspace switch, `files` are still the previous
  // workspace's diff, then empty until the new fetch lands: reading the
  // draft against them would move it to the wrong hunk or into the tray.
  const ownDiff = props.diffWorkspaceId === undefined || props.diffWorkspaceId === commentWs;
  const stored = useReviewComments((s) => (commentWs ? s.draftByWs[commentWs] ?? null : null));
  const draft = ownDiff ? stored : null;
  const setDraft = (next: CommentDraft | null | ((d: CommentDraft | null) => CommentDraft | null)) => {
    if (commentWs) useReviewComments.getState().setDraft(commentWs, next);
  };
  useEffect(() => {
    if (commentWs && ownDiff) useReviewComments.getState().setLive(commentWs, liveHunkKeys(files));
  }, [commentWs, ownDiff, files]);
  // A refetch (the agent is still editing) must not take a half-typed note
  // away: the draft follows its hunk, stays open as outdated when the hunk
  // changed, and is kept in the tray when its file left the diff.
  useEffect(() => {
    if (!commentWs || !draft) return;
    const next = reanchorDraft(draft, files);
    if (next === draft) return;
    if (next === null && draft.note.trim()) {
      useReviewComments.getState().add(commentWs, { ...draft.anchor, note: draft.note.trim() });
      pushToast({
        level: "info",
        title: "Your comment was kept",
        body: "Its file left the diff while you were writing. It is in the tray, marked outdated.",
      });
    }
    setDraft(next);
  }, [commentWs, draft, files]);
  // Opening on another place (another line, another hunk) moves the draft
  // there with the note typed so far. A folded file opens to show the field.
  const startComment = (filePath: string, hunkIdx: number, rowIdx?: number, extend = false) => {
    const hunk = files.find((f) => f.filePath === filePath)?.hunks[hunkIdx];
    if (!commentWs || !hunk) return;
    setDraft((d) => {
      const same = d && !d.stale && d.filePath === filePath && d.hunkIdx === hunkIdx;
      const rows = rowIdx === undefined ? undefined : extend && same && d.rows ? { from: d.rows.from, to: rowIdx } : { from: rowIdx, to: rowIdx };
      return { filePath, hunkIdx, rows, anchor: commentAnchor(filePath, hunk, rows), note: d?.note ?? "", stale: false };
    });
    setCollapsed((m) => (m[filePath] ? { ...m, [filePath]: false } : m));
  };
  // ⌥↑ / ⌥↓ in the field (⇧ extends): the keyboard's way to pick lines. The
  // draft moves within its hunk, as a click on a line number would move it.
  const movePick = (dir: -1 | 1, extend: boolean) => {
    if (!draft) return;
    const hunk = files.find((f) => f.filePath === draft.filePath)?.hunks[draft.hunkIdx];
    if (!hunk) return;
    const rows = stepPick(draft.stale ? undefined : draft.rows, hunk.rows.length, dir, extend);
    if (rows && draft.rows && !draft.stale && rows.from === draft.rows.from && rows.to === draft.rows.to) return;
    setDraft({ ...draft, rows, anchor: commentAnchor(draft.filePath, hunk, rows), stale: false });
  };
  const submitComment = () => {
    if (!commentWs || !draft || !draft.note.trim()) return;
    useReviewComments.getState().add(commentWs, { ...draft.anchor, note: draft.note.trim() });
    setDraft(null);
  };

  // anchor: null until G5 anchor-selection task wires setAnchor.
  // Declared with setter so TypeScript does not warn about unused state.
  const [anchor, _setAnchor] = useState<DiffAnchor | null>(null);
  // _setAnchor is intentionally unused here; G5 will call it when wiring selection.
  void _setAnchor;

  const flat: FlatHunk[] = useMemo(() => focusStops(files), [files]);
  // Keep focus in range when the diff shrinks/grows after an accept/reject refetch,
  // so the focus ring and the next bare a/x act on a real hunk.
  useEffect(() => {
    setFocused((f) => Math.max(0, Math.min(f, flat.length - 1)));
  }, [flat.length]);
  const cur = flat[focused];
  const curFile = cur ? files[cur.fileIdx] : undefined;
  // The hunk-only keys (a, x, w, m) skip a focused card: it has no hunk.
  const curHunk = cur && cur.hunkIdx >= 0 ? cur : undefined;

  // After a refetch, a viewed file with a hunk it didn't have when marked was
  // changed again: unmark it and open it so the new hunks can't slip past.
  // Accepting or rejecting a hunk only removes fingerprints, so it keeps the mark.
  const onViewedChange = props.onViewedChange;
  useEffect(() => {
    const stale = files
      .filter((f) => viewed[f.filePath] && fileFingerprints(f).some((p) => !viewed[f.filePath].includes(p)))
      .map((f) => f.filePath);
    if (stale.length === 0) return;
    const drop = (m: Record<string, string[]>) => {
      const next = { ...m };
      for (const p of stale) delete next[p];
      return next;
    };
    setViewed(drop);
    setCollapsed((m) => ({ ...m, ...Object.fromEntries(stale.map((p) => [p, false])) }));
    setChanged((m) => ({ ...m, ...Object.fromEntries(stale.map((p) => [p, true])) }));
    stale.forEach((p) => onViewedChange?.(p, false));
  }, [files, viewed, onViewedChange]);

  const toggleViewed = (file: DiffFile) => {
    const path = file.filePath;
    const v = !viewed[path];
    setViewed((m) => {
      const next = { ...m };
      if (v) next[path] = fileFingerprints(file);
      else delete next[path];
      return next;
    });
    setCollapsed((m) => ({ ...m, [path]: v }));
    setChanged((m) => ({ ...m, [path]: false }));
    props.onViewedChange?.(path, v);
  };

  useDiffKeyboard({
    enabled: active && files.length > 0,
    flat,
    focused,
    setFocused,
    containerRef,
    actions: {
      accept: () => !readOnly && !revertOnly && curHunk && props.onAccept(files[curHunk.fileIdx].filePath, curHunk.hunkIdx),
      reject: () => !readOnly && curHunk && props.onReject(files[curHunk.fileIdx].filePath, curHunk.hunkIdx),
      acceptFile: () =>
        !readOnly && !revertOnly && curFile && curFile.hunks.forEach((_, hi) => props.onAccept(curFile.filePath, hi)),
      toggleViewed: () => curFile && toggleViewed(curFile),
      // A focused card opens its file at the top; a deleted one has none to open.
      open: () =>
        curHunk
          ? props.onOpen(files[curHunk.fileIdx].filePath, firstChangedLine(files[curHunk.fileIdx], curHunk.hunkIdx))
          : curFile && curFile.changeType !== "deleted" && props.onOpen(curFile.filePath, 1),
      why: () => curHunk && props.onWhy(files[curHunk.fileIdx].filePath, curHunk.hunkIdx),
      ...(commentWs && { comment: () => curHunk && startComment(files[curHunk.fileIdx].filePath, curHunk.hunkIdx) }),
      toggleCollapse: () => curFile && setCollapsed((m) => ({ ...m, [curFile.filePath]: !m[curFile.filePath] })),
      focusFilter: () => props.onFocusFilter?.(),
      focusCommit: () => props.onFocusCommit?.(),
      toggleHelp: () => setHelp((h) => !h),
    },
  });

  const unshown = props.unshown ?? [];
  if (files.length === 0 && (props.status || unshown.length === 0)) {
    return (
      <div className="absolute inset-0">
        {props.status === "loading" ? (
          <DiffLoadingState />
        ) : props.status === "error" ? (
          <DiffErrorState onRetry={props.onRetry} />
        ) : (
          <EmptyDiffState stagedCount={stagedCount} context={props.empty} onShowCommitted={props.onShowCommitted} />
        )}
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      data-diff-scroll
      tabIndex={0}
      className="octo-fade-in absolute inset-0 overflow-y-auto outline-none"
      role="region"
      aria-label="Diff"
    >
      {/* One card per file, 12px apart (spec §4.5). The 2px side inset keeps
          a card's edge clear of the region's own focus outline. */}
      <div className="space-y-3 px-0.5 pb-3">
        {files.map((file, fi) => (
          <FileDiffSection
            key={file.filePath}
            file={file}
            workspacePath={diskContext ? props.workspacePath : undefined}
            root={props.workspacePath}
            readOnly={readOnly}
            revertOnly={revertOnly}
            focusedHunk={cur?.fileIdx === fi ? cur.hunkIdx : -1}
            cardFocused={cur?.fileIdx === fi && cur.hunkIdx < 0}
            viewed={!!viewed[file.filePath]}
            collapsed={!!collapsed[file.filePath]}
            changedSinceViewed={!!changed[file.filePath] && !viewed[file.filePath]}
            changedBy={props.changedBy ? props.changedBy.get(file.filePath) ?? null : undefined}
            changedByTour={fi === 0}
            onAccept={(hi) => props.onAccept(file.filePath, hi)}
            onReject={(hi) => props.onReject(file.filePath, hi)}
            onWhy={(hi) => props.onWhy(file.filePath, hi)}
            onToggleViewed={() => toggleViewed(file)}
            onToggleCollapsed={() => setCollapsed((m) => ({ ...m, [file.filePath]: !m[file.filePath] }))}
            onOpen={() => props.onOpen(file.filePath, 1)}
            whyHunk={props.why?.filePath === file.filePath ? props.why.hunkIdx : -1}
            whyDrawer={props.why?.filePath === file.filePath ? props.why.drawer : null}
            {...(commentWs && {
              draft: draft?.filePath === file.filePath ? draft : null,
              comments: comments.filter((c) => c.filePath === file.filePath),
              onStartComment: (hi: number, ri?: number, extend?: boolean) => startComment(file.filePath, hi, ri, extend),
              onDraftNote: (note: string) => setDraft((d) => (d ? { ...d, note } : d)),
              onMovePick: movePick,
              onSubmitComment: submitComment,
              onCancelComment: () => setDraft(null),
              onRemoveComment: (id: string) => useReviewComments.getState().remove(commentWs, id),
            })}
          />
        ))}
        {unshown.map((u, i) => (
          <UnshownFileCard
            key={u.path}
            change={u}
            tour={i === 0}
            onOpen={u.status === "deleted" || isFolderEntry(u.path) ? undefined : () => props.onOpen(u.path, 1)}
          />
        ))}
      </div>
      {help && <KeyboardHelp readOnly={readOnly} revertOnly={revertOnly} onClose={() => setHelp(false)} />}
      {anchor && props.anchorSlot?.(anchor, () => {
        /* clear handled when anchor selection lands in G5 */
      })}
    </div>
  );
}

function firstChangedLine(file: DiffFile, hunkIdx: number): number {
  const r = file.hunks[hunkIdx]?.rows.find((row) => row.kind !== "context");
  return r?.newLine ?? r?.oldLine ?? 1;
}

/** The `?` overlay. The committed view is read-only, so it leaves out the
 *  accept / reject keys it ignores (#903); the turn view only reverts.
 *  Exported for tests. */
export function keyboardHelpLine(readOnly: boolean, revertOnly = false): string {
  const act = readOnly ? "" : revertOnly ? " · x revert in the working tree" : " · a accept · x reject · A file";
  const ask = readOnly || revertOnly ? "" : " · m ask for a change (in it, ⌥↑ ⌥↓ pick lines)";
  return `j/k move · ]/[ file · Space fold${act} · v viewed · o open · w why${ask}`;
}

function KeyboardHelp({ readOnly, revertOnly, onClose }: { readOnly: boolean; revertOnly: boolean; onClose: () => void }) {
  return (
    <div
      className={`octo-menu-enter fixed bottom-4 right-4 z-50 max-w-[420px] rounded-pop border border-octo-hairline p-3 ${LIFTED_GROUND}`}
      style={{ transformOrigin: "bottom right" }}
      role="dialog"
      aria-label="Keyboard shortcuts"
    >
      <p className="octo-label m-0 mb-1.5 leading-none">Keyboard · ? closes</p>
      <div className="font-mono text-[11px] leading-[1.6] text-octo-sage">{keyboardHelpLine(readOnly, revertOnly)}</div>
      <button onClick={onClose} className="sr-only">Close</button>
    </div>
  );
}
