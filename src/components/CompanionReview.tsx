/**
 * CompanionReview — the Review-mode companion ("change intelligence").
 *
 * The left navigator handles file-level Changes/Files and the diff hosts the
 * AI review, so the companion is free to answer the questions those surfaces
 * can't: *Is this ready?*, *How was this change built?*, and *What happens when
 * I publish?* — context that isn't visible anywhere else on screen.
 *
 *   1. Readiness — a one-line verdict synthesised from the working-tree state.
 *   1b. For the agent — the "Ask for a change" comments left on the diff, and
 *      one action that sends them to the agent (only while there is one).
 *   1c. Changed by — the crew stages that last changed the files on the
 *      canvas, each a filter to its files (only with a crew record, #1477).
 *   2. Provenance — the agentic story of the diff: the crew stages that
 *      changed it (the same record as Changed by, #1581), which agent turns
 *      shaped it, expandable to the turn's model + message, and the files
 *      neither touched. Octopush's signature.
 *   3. Branch & publish — upstream / ahead-behind / last commit at a glance,
 *      and the on-demand "Scan this branch's commits" for secrets.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { Check, GitBranch, GitCompareArrows, Loader2, ChevronDown, GitCommit, GitCompare, ShieldAlert, ShieldCheck } from "lucide-react";
import { ipc } from "../lib/ipc";
import type { LastCommit } from "../lib/ipc";
import type { GitStatus, FileEdit, ChatMessage } from "../lib/types";
import { PARTIAL_NOTE, PREVIEW_TIP, branchScanSummary, findingLocation, previewSummary, type SecretPreview } from "../lib/secretGuard";
import { formatRelTime } from "../lib/relTime";
import { collisionTooltip, notable, shownCount } from "../lib/collisions";
import { useCollisionStore } from "../stores/collisionStore";
import { useWorkspaceStore } from "../stores/workspaceStore";
import { useReviewSource } from "../stores/reviewSourceStore";
import { useReviewUnshown } from "../stores/reviewUnshownStore";
import { useChangedBy } from "../stores/changedByStore";
import { OUTSIDE } from "../lib/changedBy";
import { EvidenceLine } from "./direct/EvidenceLine";
import { tourId } from "../lib/tour/ids";
import { baseName, commitCount } from "../lib/reviewSource";
import { Reveal } from "./primitives/Reveal";
import { collisionTone, useWorkspaceCollisions } from "./CollisionMark";
import { CommentTray } from "./review/CommentTray";
import { SECTION_HEAD, SECTION_SPACE, SECTION_TITLE } from "../lib/companionStyles";
import { Chip } from "./controls/Chip";

interface Props {
  workspaceId: string;
  workspacePath: string;
  gitStatus: GitStatus | null;
  /** Jump to a file in the diff (scrolls + highlights). */
  onJump?: (file: string, line: number | null) => void;
}

export function CompanionReview({ workspaceId, workspacePath, gitStatus, onJump }: Props) {
  const files = gitStatus?.changedFiles ?? [];
  const staged = files.filter((f) => f.staged).length;
  const conflicted = gitStatus?.conflicted ?? 0;
  const fileCount = files.length;
  // Files Review's diff has no lines for yet, or none at all (#1470): kept
  // out of the files to review and named apart, so the count is what can
  // be read. Only set while Review's canvas is on screen.
  const unshown = useReviewUnshown((s) => s.byWs[workspaceId]);
  const reading = unshown?.reading ?? 0;
  const empty = unshown?.empty ?? 0;
  const toReview = Math.max(0, fileCount - reading - empty);
  const secret = useStagedSecretPreview(workspacePath, gitStatus);
  const held = secret ? Math.max(secret.total, secret.findings.length) > 0 || secret.partial : false;

  // ── Verdict — deliberately AI-free; the AI review lives in the diff. ──
  // The file count and +/− stat live once, in the window bar's tail; the
  // verdict names its unit ("files") so it reads against the diff's hunks.
  // The section's title names the same state as the verdict under it (#1407):
  // "Ready to commit?" only once something is staged, never over a count of
  // files still to review.
  const verdict =
    fileCount === 0
      ? { title: "Working tree", text: "Working tree is clean.", tone: "text-octo-mute" }
      : conflicted > 0
        ? { title: "Conflicts", text: `Resolve ${conflicted} conflict${conflicted !== 1 ? "s" : ""} first.`, tone: "text-octo-rouge" }
        : staged > 0 && held
          ? { title: "Ready to commit?", text: `${staged} staged · the secret guard will ask first.`, tone: "text-octo-rouge" }
          : staged > 0
            ? { title: "Ready to commit?", text: `${staged} staged · ready to commit.`, tone: "text-octo-ivory" }
            : { title: "To review", text: toReviewText(toReview, reading, empty), tone: "text-octo-ivory" };

  return (
    // The Companion's body scrolls; these are its sections (Atelier,
    // refined, #1352, spec §4.5).
    <div className="flex flex-col">
      {/* ── Readiness — the verdict, then the secret guard's and the
          collision radar's lines ──────────────────────────────────────── */}
      <Section title={verdict.title}>
        <div data-tour="review-companion-verdict" className={`text-[12.5px] leading-[1.5] ${verdict.tone}`}>{verdict.text}</div>
        <SecretVerdict preview={staged > 0 && conflicted === 0 ? secret : null} onJump={onJump} />
        <CollisionVerdict workspaceId={workspaceId} />
      </Section>

      {/* ── Comments for the agent (#956) ───────────────────────── */}
      <CommentTray workspaceId={workspaceId} workspacePath={workspacePath} onJump={onJump} />

      {/* ── Changed by (#1477) ──────────────────────────────────── */}
      <ChangedBy workspaceId={workspaceId} />

      {/* ── Provenance ──────────────────────────────────────────── */}
      <Provenance workspaceId={workspaceId} files={files} onJump={onJump} />

      {/* ── Branch & publish ────────────────────────────────────── */}
      <BranchPublish workspaceId={workspaceId} workspacePath={workspacePath} gitStatus={gitStatus} />
    </div>
  );
}

/** The "To review" verdict (#1470): the files with lines to read, then the
 *  ones still being read and the ones with no lines, each only when there is
 *  one. Exported for tests. */
export function toReviewText(toReview: number, reading: number, empty: number): string {
  const files = (n: number) => `${n} file${n !== 1 ? "s" : ""}`;
  const parts: string[] = [];
  if (toReview > 0) parts.push(`${files(toReview)} to review`);
  if (reading > 0) parts.push(parts.length ? `${reading} still being read` : `${files(reading)} still being read`);
  if (empty > 0) parts.push(parts.length ? `${empty} with no lines` : `${files(empty)} with no lines`);
  return `${parts.join(" · ") || `${files(0)} to review`}.`;
}

// ─── Changed by (#1477) ───────────────────────────────────────────

/** One chip per crew stage that last changed a file on Review's canvas (and
 *  "outside the crew"), with its count; a click shows only that stage's
 *  files, a second click every file again. Only while the canvas is on
 *  screen and the workspace has a crew record. Unfolds on the grid-rows
 *  Reveal; the last chips stay mounted while it folds away. */
export function ChangedBy({ workspaceId }: { workspaceId: string }) {
  const current = useChangedBy((s) => s.shownByWs[workspaceId]);
  const picked = useChangedBy((s) => s.filterByWs[workspaceId] ?? null);
  // What the stage that last changed the diff ran (#1483).
  const touch = useChangedBy((s) => s.dataByWs[workspaceId]?.data.lastTouch ?? null);
  const open = !!current && current.length > 0;
  const [shown, setShown] = useState(current);
  useEffect(() => {
    if (current && current.length > 0) setShown(current);
  }, [current]);
  const groups = open ? current : shown;
  const filter = groups?.find((g) => g.key === picked) ?? null;
  const total = groups?.reduce((n, g) => n + g.files, 0) ?? 0;
  const setFilter = (key: string | null) => useChangedBy.getState().setFilter(workspaceId, key);
  return (
    <Reveal open={open}>
      {groups && groups.length > 0 && (
        <Section title="Changed by">
          <div data-tour="review-companion-changed-by" className="flex flex-wrap gap-1">
            {groups.map((g) => {
              const on = filter?.key === g.key;
              return (
                <Chip
                  key={g.key}
                  pressed={on}
                  icon={on ? Check : undefined}
                  onClick={() => setFilter(on ? null : g.key)}
                  title={on ? "Show every file again" : `Show only the files ${g.key === OUTSIDE ? "changed outside the crew" : `${g.label} changed last`}`}
                >
                  <span className="block min-w-0 truncate">{g.label}</span>
                  <span className="octo-tabular text-octo-mute">{g.files}</span>
                </Chip>
              );
            })}
          </div>
          {filter && (
            <p className="octo-fade-in mt-1.5 text-[12px] leading-snug text-octo-mute">
              Showing {filter.files} of {total} file{total !== 1 ? "s" : ""}.
            </p>
          )}
          {touch && (
            <EvidenceLine evidence={touch.evidence} stage={touch.stage} beside={touch.beside} tour={tourId("review-companion-evidence")} className="mt-1.5" />
          )}
        </Section>
      )}
    </Reveal>
  );
}

// ─── Collision radar (#732) ───────────────────────────────────────

/** One line under the verdict when another live workspace of the project
 *  changes the same files — the moment the director decides what to land
 *  first — with a jump to that workspace. Warn only: nothing is blocked.
 *  Unfolds on the grid-rows Reveal; the last line stays mounted while it
 *  folds away so the text doesn't vanish mid-motion. */
export function CollisionVerdict({ workspaceId }: { workspaceId: string }) {
  const list = useWorkspaceCollisions(workspaceId);
  const projectId = useWorkspaceStore(
    (s) => s.workspaces.find((w) => w.id === workspaceId)?.projectId ?? null,
  );
  useEffect(() => {
    if (projectId) void useCollisionStore.getState().refresh(projectId);
  }, [projectId, workspaceId]);

  const current = useMemo(() => {
    const top = notable(list)[0];
    if (!top) return null;
    const n = shownCount(top);
    const files = `${n} file${n === 1 ? "" : "s"}`;
    return {
      top,
      text:
        top.severity === "conflict"
          ? `Will conflict with ${top.otherName} in ${files}.`
          : `Overlaps ${top.otherName} in ${files}.`,
      tip: collisionTooltip(list) ?? "",
    };
  }, [list]);
  const [shown, setShown] = useState(current);
  useEffect(() => {
    if (current) setShown(current);
  }, [current]);
  const view = current ?? shown;

  return (
    <Reveal open={!!current}>
      {view && (
        <div
          data-tour="review-companion-collision"
          className="mt-1.5 flex items-start gap-1.5 text-[12px] leading-snug text-octo-sage"
        >
          <GitCompareArrows
            size={12}
            aria-hidden
            className={`mt-[2px] shrink-0 ${collisionTone(view.top.severity)}`}
          />
          <span className="min-w-0" title={view.tip}>
            {view.text}{" "}
            <button
              type="button"
              onClick={() => useWorkspaceStore.getState().select(view.top.otherId)}
              title={`Open ${view.top.otherName}`}
              className="rounded-control font-medium text-octo-ivory underline decoration-octo-hairline-soft underline-offset-2 transition-colors duration-[var(--dur-quick)] ease-[var(--ease-octo)] hover:decoration-octo-brass focus-visible:outline-[1.5px] focus-visible:outline-offset-2 focus-visible:outline-octo-brass"
            >
              Open {view.top.otherName}
            </button>
          </span>
        </div>
      )}
    </Reveal>
  );
}

// ─── Secret guard (#835) ──────────────────────────────────────────

/** How often the preview rescans while something is staged, on top of every
 *  new git status. Catches a hunk staged into an already-staged file (or an
 *  agent's edit + re-add between two polls), which leaves the status as is. */
export const SECRET_RESCAN_MS = 5_000;

/** The guard's scan of the staged diff — what Commit would check — redone on
 *  every new git status and every few seconds while something is staged. A
 *  result that a newer scan has overtaken is dropped. `null` while nothing is
 *  staged, with the guard off, or when the scan can't run (Commit still scans
 *  on its own). */
function useStagedSecretPreview(workspacePath: string, gitStatus: GitStatus | null): SecretPreview | null {
  const hasStaged = (gitStatus?.changedFiles ?? []).some((f) => f.staged);
  const [preview, setPreview] = useState<SecretPreview | null>(null);
  const [tick, setTick] = useState(0);
  const inFlight = useRef(0);

  // Heartbeat: skipped while the window is hidden or a scan is still running.
  useEffect(() => {
    if (!hasStaged) return;
    const id = setInterval(() => {
      if (document.visibilityState !== "visible" || inFlight.current > 0) return;
      setTick((t) => t + 1);
    }, SECRET_RESCAN_MS);
    return () => clearInterval(id);
  }, [workspacePath, hasStaged]);

  useEffect(() => {
    if (!hasStaged) {
      setPreview(null);
      return;
    }
    let cancelled = false;
    inFlight.current += 1;
    Promise.resolve()
      .then(() => ipc.secretScanStaged(workspacePath))
      .then((p) => { if (!cancelled) setPreview(p ?? null); })
      .catch(() => { if (!cancelled) setPreview(null); })
      .finally(() => { inFlight.current -= 1; });
    return () => { cancelled = true; };
  }, [workspacePath, gitStatus, hasStaged, tick]);
  return preview;
}

const SECRET_LINE_TIP = "Secret guard: Commit will ask before recording this";

/** One line under the verdict when Commit would stop for a possible secret
 *  ("possible secret · GitHub token in a.ts:3"), with a jump to the first
 *  finding. Unfolds on the grid-rows Reveal; the last line stays mounted
 *  while it folds away. */
export function SecretVerdict({
  preview,
  onJump,
}: {
  preview: SecretPreview | null;
  onJump?: (file: string, line: number | null) => void;
}) {
  const current = useMemo(() => {
    const text = previewSummary(preview);
    return text ? { text, first: preview?.findings[0] ?? null } : null;
  }, [preview]);
  const [shown, setShown] = useState(current);
  useEffect(() => {
    if (current) setShown(current);
  }, [current]);
  const view = current ?? shown;

  return (
    <Reveal open={!!current}>
      {view && (
        <div
          data-tour="review-companion-secret"
          className="mt-1.5 flex items-start gap-1.5 text-[12px] leading-snug text-octo-sage"
        >
          <ShieldAlert size={12} aria-hidden className="mt-[2px] shrink-0 text-octo-rouge" />
          <span className="min-w-0 break-words" title={SECRET_LINE_TIP}>
            {view.text}
            {view.first && onJump && (
              <>
                {" "}
                <button
                  type="button"
                  onClick={() => onJump(view.first!.file, view.first!.line)}
                  title={`Jump to ${findingLocation(view.first)}`}
                  className="rounded-control font-medium text-octo-ivory underline decoration-octo-hairline-soft underline-offset-2 transition-colors duration-[var(--dur-quick)] ease-[var(--ease-octo)] hover:decoration-octo-brass focus-visible:outline-[1.5px] focus-visible:outline-offset-2 focus-visible:outline-octo-brass"
                >
                  Show it
                </button>
              </>
            )}
          </span>
        </div>
      )}
    </Reveal>
  );
}

// ─── Provenance ───────────────────────────────────────────────────

interface Turn {
  messageId: number;
  files: string[];
  tools: Set<string>;
  latest: number;
}

function Provenance({
  workspaceId,
  files,
  onJump,
}: {
  workspaceId: string;
  files: GitStatus["changedFiles"];
  onJump?: (file: string, line: number | null) => void;
}) {
  const [edits, setEdits] = useState<FileEdit[] | null>(null);
  // The canvas's crew attribution, the one "Changed by" and each file
  // card's line read (#1581): while it is published, its files are the ones
  // this section tells the story of, so the three never disagree.
  const published = useChangedBy((s) => s.pathsByWs[workspaceId]);
  const crew = published && Object.keys(published).length > 0 ? published : null;

  // Key the fetch on the set of changed paths so accepting/reverting a file
  // re-derives the story rather than showing a stale snapshot.
  const changedPaths = useMemo(() => (crew ? Object.keys(crew) : files.map((f) => f.path)), [crew, files]);
  const changedKey = useMemo(() => [...changedPaths].sort().join("|"), [changedPaths]);

  useEffect(() => {
    if (!workspaceId) return;
    let cancelled = false;
    ipc.listFileEdits(workspaceId)
      .then((e) => { if (!cancelled) setEdits(e); })
      .catch(() => { if (!cancelled) setEdits([]); });
    return () => { cancelled = true; };
  }, [workspaceId, changedKey]);

  const turns = useMemo<Turn[]>(() => {
    if (!edits) return [];
    const map = new Map<number, Turn>();
    for (const e of edits) {
      if (e.messageId == null || !changedPaths.some((p) => samePath(e.filePath, p))) continue;
      const t = map.get(e.messageId) ?? { messageId: e.messageId, files: [], tools: new Set(), latest: 0 };
      if (!t.files.includes(e.filePath)) t.files.push(e.filePath);
      t.tools.add(e.toolName);
      const ts = Date.parse(e.createdAt);
      if (!Number.isNaN(ts)) t.latest = Math.max(t.latest, ts);
      map.set(e.messageId, t);
    }
    return [...map.values()].sort((a, b) => b.latest - a.latest);
  }, [edits, changedPaths]);

  const touched = useMemo(() => new Set(turns.flatMap((t) => t.files)).size, [turns]);
  const story = useMemo(() => buildStory(changedPaths, crew, turns), [changedPaths, crew, turns]);

  if (changedPaths.length === 0) return null;
  const nFiles = (n: number) => `${n} file${n !== 1 ? "s" : ""}`;

  return (
    <Section title="How this change was built">
      {edits === null ? (
        <div className="flex items-center gap-2 text-[12.5px] text-octo-sage">
          <Loader2 size={12} className="animate-spin" /> Tracing edits…
        </div>
      ) : story.untracked.length === changedPaths.length ? (
        <p className="text-[12.5px] leading-[1.5] text-octo-mute">
          No agent edits tracked for these files — likely hand-written (or made before edit tracking).
        </p>
      ) : (
        <div className="space-y-1.5">
          {story.crewFiles > 0 && (
            <p data-tour="review-companion-built-crew" className="text-[12.5px] leading-[1.5] text-octo-sage">
              The crew changed <span className="text-octo-ivory">{nFiles(story.crewFiles)}</span>:{" "}
              <span className="font-mono text-[11.5px]">{story.stages.join(", ")}</span>.
            </p>
          )}
          {turns.length > 0 && (
            <p className="text-[12.5px] leading-[1.5] text-octo-sage">
              Shaped by{" "}
              <span className="text-octo-ivory">{turns.length} agent turn{turns.length !== 1 ? "s" : ""}</span>{" "}
              across {nFiles(touched)}.
            </p>
          )}
          {turns.map((t) => (
            <ProvenanceTurn key={t.messageId} turn={t} onJump={onJump} />
          ))}
          {story.untracked.length > 0 && (
            <p
              data-tour="review-companion-built-untracked"
              className="text-[12.5px] leading-[1.5] text-octo-mute"
              title={story.untracked.join("\n")}
            >
              No agent edits tracked for{" "}
              <span className="font-mono text-[11.5px] text-octo-sage">{namedFiles(story.untracked)}</span> — likely
              hand-written (or made before edit tracking).
            </p>
          )}
        </div>
      )}
    </Section>
  );
}

/** An edit's path and a changed path name the same file (one may be
 *  absolute, or relative to another root). */
function samePath(editPath: string, p: string): boolean {
  return editPath === p || editPath.endsWith("/" + p) || p.endsWith("/" + editPath);
}

/** What "How this change was built" says (#1581): the files a crew stage
 *  changed last and those stages (the same record as "Changed by"), and the
 *  files neither a stage nor a Talk turn touched, which alone read as
 *  hand-written. `crew` maps each file to its "Changed by" key, null outside
 *  the crew; null with no crew record. Exported for tests. */
export function buildStory(
  paths: string[],
  crew: Record<string, string | null> | null,
  turns: Pick<Turn, "files">[],
): { crewFiles: number; stages: string[]; untracked: string[] } {
  const edited = turns.flatMap((t) => t.files);
  const stages: string[] = [];
  let crewFiles = 0;
  const untracked: string[] = [];
  for (const p of paths) {
    const stage = crew?.[p] ?? null;
    if (stage !== null) {
      crewFiles += 1;
      if (!stages.includes(stage)) stages.push(stage);
    } else if (!edited.some((e) => samePath(e, p))) {
      untracked.push(p);
    }
  }
  return { crewFiles, stages, untracked };
}

/** Up to three file names, then "and N more". Exported for tests. */
export function namedFiles(paths: string[]): string {
  const names = paths.slice(0, 3).map((p) => p.split("/").pop() ?? p);
  const more = paths.length - names.length;
  return more > 0 ? `${names.join(", ")} and ${more} more` : names.join(", ");
}

function ProvenanceTurn({ turn, onJump }: { turn: Turn; onJump?: (file: string, line: number | null) => void }) {
  const [open, setOpen] = useState(false);
  const [msg, setMsg] = useState<ChatMessage | null>(null);
  const [loading, setLoading] = useState(false);

  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (next && !msg && !loading) {
      setLoading(true);
      ipc.getMessage(turn.messageId)
        .then(setMsg)
        .catch(() => {})
        .finally(() => setLoading(false));
    }
  };

  return (
    <div className="rounded-sm border-l-2 border-[var(--brass-dim)] pl-2">
      <button
        type="button"
        onClick={toggle}
        aria-expanded={open}
        className="flex w-full items-center gap-1.5 py-1 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-octo-brass"
      >
        <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full bg-octo-brass" />
        <span className="font-mono text-[10.5px] text-octo-sage">
          {turn.latest ? formatRelTime(turn.latest) : "edit"}
        </span>
        <span className="font-mono text-[10.5px] text-octo-mute">
          · {turn.files.length} file{turn.files.length !== 1 ? "s" : ""}
        </span>
        <ChevronDown
          size={11}
          aria-hidden
          className={`ml-auto text-octo-mute transition-transform duration-[var(--dur-quick)] ease-[var(--ease-octo)] ${open ? "" : "-rotate-90"}`}
        />
      </button>

      <div
        className="grid transition-[grid-template-rows] duration-[var(--dur-quick)] ease-[var(--ease-octo)]"
        style={{ gridTemplateRows: open ? "1fr" : "0fr" }}
      >
        <div className="min-h-0 overflow-hidden pb-1.5">
          {/* File chips — click to jump to the file in the diff. */}
          <div className="mb-1 flex flex-wrap gap-1">
            {turn.files.map((f) => (
              // A chip (spec §3.9): data, mono 11 on `panel-2`, no border.
              // The chip is a flex box, so the ellipsis lives on its text: a
              // min-w-0 block that can shrink. The title carries the full path.
              <Chip key={f} onClick={() => onJump?.(f, null)} title={`Jump to ${f}`}>
                <span data-testid="provenance-chip-name" className="block min-w-0 truncate">
                  {f.split("/").pop()}
                </span>
              </Chip>
            ))}
          </div>
          {loading ? (
            <div className="flex items-center gap-2 text-[11px] text-octo-mute">
              <Loader2 size={11} className="animate-spin" /> Loading turn…
            </div>
          ) : msg ? (
            <>
              {msg.model && (
                <div className="font-mono text-[10.5px] text-octo-mute">{msg.model}</div>
              )}
              <p className="mt-0.5 max-h-24 overflow-y-auto whitespace-pre-wrap text-[12.5px] leading-[1.5] text-octo-sage">
                {msg.content.length > 360 ? msg.content.slice(0, 360) + "…" : msg.content}
              </p>
            </>
          ) : (
            <p className="text-[12px] text-octo-mute">No message linked to this turn.</p>
          )}
        </div>
      </div>
    </div>
  );
}

// ─── Branch & publish ─────────────────────────────────────────────

function BranchPublish({
  workspaceId,
  workspacePath,
  gitStatus,
}: {
  workspaceId: string;
  workspacePath: string;
  gitStatus: GitStatus | null;
}) {
  const [lastCommit, setLastCommit] = useState<LastCommit | null>(null);
  // Commits since the base (#851), from the committed view App fetches in
  // Review — no IPC of its own.
  const committed = useReviewSource((s) => s.committedByWs[workspaceId] ?? null);
  const sinceBase = committed && committed.commits > 0 ? committed : null;

  const ahead = gitStatus?.ahead ?? 0;
  const behind = gitStatus?.behind ?? 0;
  const hasUpstream = gitStatus?.hasUpstream ?? false;
  const branch = gitStatus?.branch ?? null;

  // Re-fetch the tip commit when the commit state moves (ahead count / branch),
  // not just on workspace switch — so committing from the left panel updates
  // the cockpit's "last commit" instead of leaving it stale.
  useEffect(() => {
    let cancelled = false;
    ipc.getLastCommit(workspacePath)
      .then((c) => { if (!cancelled) setLastCommit(c); })
      .catch(() => { if (!cancelled) setLastCommit(null); });
    return () => { cancelled = true; };
  }, [workspacePath, ahead, branch]);

  // git timed out (or failed) counting commits: 0/0 would read as in sync,
  // which it may not be.
  const aheadBehindKnown = gitStatus?.aheadBehindKnown ?? true;

  const sync = !hasUpstream
    ? { text: "Not published yet", tone: "text-octo-brass" }
    : !aheadBehindKnown
      ? { text: "—", tone: "text-octo-mute", title: "Ahead/behind unknown: git couldn't compare with origin in time" }
      : ahead === 0 && behind === 0
      ? { text: "Up to date with origin", tone: "text-octo-verdigris" }
      : { text: `${ahead > 0 ? `↑${ahead} ahead` : ""}${ahead > 0 && behind > 0 ? " · " : ""}${behind > 0 ? `↓${behind} behind` : ""}`, tone: "text-octo-sage" };

  return (
    <Section title="Branch & publish">
      <div className="flex items-center gap-1.5 font-mono text-[11.5px]">
        <GitBranch size={12} className="shrink-0 text-octo-mute" aria-hidden />
        <span className={`octo-tabular ${sync.tone}`} title={"title" in sync ? sync.title : undefined}>{sync.text}</span>
      </div>
      {sinceBase && (
        <div
          data-tour="review-companion-ahead"
          className="octo-fade-in mt-1.5 flex items-center gap-1.5 font-mono text-[11.5px] text-octo-sage"
          title={`Commits on this branch since ${baseName(sinceBase.base)}${sinceBase.mergeBase ? ` (merge base ${sinceBase.mergeBase})` : ""}`}
        >
          <GitCompare size={12} className="shrink-0 text-octo-mute" aria-hidden />
          <span className="octo-tabular">
            {commitCount(sinceBase.commits)} ahead of {baseName(sinceBase.base)}
          </span>
        </div>
      )}
      {sinceBase?.base && (
        <BranchSecretScan
          key={`${workspacePath}|${sinceBase.base}|${sinceBase.mergeBase ?? ""}|${sinceBase.head ?? ""}|${sinceBase.commits}`}
          workspacePath={workspacePath}
          base={sinceBase.base}
          commits={sinceBase.commits}
        />
      )}
      {lastCommit && (
        <div className="mt-1.5 flex items-start gap-1.5 text-[12.5px] text-octo-sage">
          <GitCommit size={12} className="mt-0.5 shrink-0 text-octo-mute" aria-hidden />
          <span className="min-w-0">
            <span className="font-mono text-[10.5px] text-octo-mute">{lastCommit.shortSha}</span>{" "}
            <span className="text-octo-sage">{lastCommit.subject}</span>
          </span>
        </div>
      )}
    </Section>
  );
}

// ─── Branch secret scan (#820) ────────────────────────────────────

const SCAN_SHOWN = 5;

type BranchScan =
  | { state: "idle" }
  | { state: "scanning" }
  | { state: "done"; result: SecretPreview }
  | { state: "failed" };

/** "Scan this branch's commits": the secret guard's rules over every commit
 *  since the base, only when asked, never automatic. Read-only: it blocks
 *  nothing. The caller keys it on the branch's commits and HEAD, so a new
 *  commit or an amend drops a result that no longer covers the branch. */
export function BranchSecretScan({ workspacePath, base, commits }: { workspacePath: string; base: string; commits: number }) {
  const [scan, setScan] = useState<BranchScan>({ state: "idle" });
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  const run = () => {
    setScan({ state: "scanning" });
    ipc.secretScanBranch(workspacePath, base)
      .then((result) => { if (alive.current) setScan({ state: "done", result }); })
      .catch(() => { if (alive.current) setScan({ state: "failed" }); });
  };

  return (
    <div className="mt-1.5 text-[12.5px]">
      {scan.state === "scanning" ? (
        <div className="octo-fade-in flex items-center gap-1.5 font-mono text-octo-sage">
          <Loader2 size={12} aria-hidden className="shrink-0 animate-spin text-octo-mute" />
          Scanning {commitCount(commits)}…
        </div>
      ) : (
        <button
          type="button"
          data-tour="review-companion-scan-branch"
          onClick={run}
          title={`Check every commit since ${baseName(base)} for possible secrets. Changes nothing.`}
          // A Companion link: sage at rest, ivory under the pointer, its
          // icon turning brass (the same tokens and timing as CompanionLink).
          className="group/scan flex min-h-[26px] items-center gap-1.5 rounded-control text-[12.5px] font-medium text-octo-sage transition-colors duration-[var(--dur-quick)] ease-[var(--ease-octo)] hover:text-octo-ivory focus-visible:outline-[1.5px] focus-visible:outline-offset-2 focus-visible:outline-octo-brass"
        >
          <ShieldCheck
            size={12}
            aria-hidden
            className="shrink-0 text-octo-mute transition-colors duration-[var(--dur-quick)] ease-[var(--ease-octo)] group-hover/scan:text-octo-brass"
          />
          {scan.state === "idle" ? "Scan this branch's commits" : "Scan again"}
        </button>
      )}
      {scan.state === "done" && <BranchScanResult result={scan.result} commits={commits} />}
      {scan.state === "failed" && (
        <p className="octo-fade-in mt-1 text-octo-mute">Couldn't read this branch's commits.</p>
      )}
    </div>
  );
}

function BranchScanResult({ result, commits }: { result: SecretPreview; commits: number }) {
  const total = Math.max(result.total, result.findings.length);
  const shown = result.findings.slice(0, SCAN_SHOWN);
  const more = total - shown.length;
  return (
    <div data-tour="review-companion-scan-result" className="octo-fade-in mt-1">
      <div className="flex items-start gap-1.5 leading-snug text-octo-sage">
        {total > 0 ? (
          <ShieldAlert size={12} aria-hidden className="mt-[1px] shrink-0 text-octo-rouge" />
        ) : (
          <ShieldCheck size={12} aria-hidden className="mt-[1px] shrink-0 text-octo-verdigris" />
        )}
        <span className="min-w-0">{branchScanSummary(result, commits)}</span>
      </div>
      {total > 0 && (
        <>
          <ul aria-label="Found in this branch's commits" className="mt-1 space-y-0.5 pl-[18px]">
            {shown.map((f, i) => (
              <li key={`${f.file}:${f.line ?? 0}:${f.rule}:${i}`} className="flex min-w-0 items-baseline gap-2 font-mono text-[10.5px]">
                <span className="shrink-0 text-octo-sage">{f.kind}</span>
                <span className="min-w-0 truncate text-octo-mute" title={findingLocation(f)}>{findingLocation(f)}</span>
                {f.preview && (
                  <span className="ml-auto shrink-0 text-octo-mute" title={PREVIEW_TIP}>{f.preview}</span>
                )}
              </li>
            ))}
            {more > 0 && <li className="font-mono text-[10.5px] text-octo-mute">and {more} more</li>}
          </ul>
          {result.partial && <p className="mt-1 pl-[18px] text-octo-mute">{PARTIAL_NOTE}</p>}
          <p className="mt-1 pl-[18px] leading-snug text-octo-mute">
            A later commit that removes a key leaves it in the history: rotate a real one.
          </p>
        </>
      )}
    </div>
  );
}

// ─── Section shell ────────────────────────────────────────────────

/** A Review section on the Companion's one grammar (spec §3.5): a sans
 *  12.5/600 title, the body under it, 22px of space after it, no rule. */
function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className={SECTION_SPACE}>
      <div className={SECTION_HEAD}>
        <h3 className={SECTION_TITLE}>{title}</h3>
      </div>
      <div className="px-3.5">{children}</div>
    </section>
  );
}
