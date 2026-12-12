/**
 * ChangesPanel — interactive stage/commit/push rail for the Review mode.
 *
 * Job 1: a clickable index of changed files split into Staged / Unstaged.
 *        Click a row's box to toggle its stage status.
 * Job 2: type a commit message and commit the staged changes (or commit and
 *        push in one go, from the Commit button's chevron).
 * Job 3: publish the branch (push --set-upstream), fetch and pull.
 *
 * Atelier, refined (#1352, spec §4.5): the lists sit on the canvas's ground
 * under label-voice headings; the commit card (message, then a bar: Draft
 * the message, Amend, the git menu) and the split ink Commit button sit at
 * the foot, with Push, Fetch and Pull under them. Commit history moved to the
 * Review toolbar's history icon.
 *
 * Identity (branch name, project) lives in the window bar above — this panel
 * deliberately doesn't restate it.
 */

import { useEffect, useState, useCallback, useId, useRef } from "react";
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  GitMerge,
  GitPullRequest,
  PenLine,
  Pencil,
  X,
} from "lucide-react";
import { ipc } from "../lib/ipc";
import { tourId } from "../lib/tour/ids";
import { canOpenPrFrom } from "../lib/prDraft";
import { PUBLISH_OFF, useShipsNothing } from "../lib/missionIntent";
import type { LastCommit } from "../lib/ipc";
import type { FileChange, GitStatus } from "../lib/types";
import { STATUS_LETTER, STATUS_WORD } from "../lib/runChanges";
import { Button, FOCUS_RING, IconAction } from "./controls/Button";
import { LIFTED_GROUND } from "../lib/menuStyles";
import { pushToast } from "./Toasts";
import { ConfirmDialog } from "./ConfirmDialog";
import { DIALOG_ACTIONS, DIALOG_SHEET, DIALOG_TEXT, DIALOG_TITLE } from "../lib/sheetStyles";
import { SecretGuardDialog } from "./SecretGuardDialog";
import { secretRefusal, type SecretRefusal } from "../lib/secretGuard";
import { ModalShell } from "./ModalShell";
import { ConflictAiModal } from "./ConflictAiModal";
import { GitOpsMenu } from "./GitOpsMenu";
import { ProvenanceTrailers } from "./review/ProvenanceTrailers";
import { COMMIT_SYSTEM, buildCommitPrompt } from "../lib/commitMessage";
import { resolveHelperModel } from "../lib/helperModels";
import { useCollisionStore } from "../stores/collisionStore";
import { useWorkspaceStore } from "../stores/workspaceStore";
import { useProjectStore } from "../stores/projectStore";
import { useAiReview } from "../stores/aiReviewStore";
import { usePrStore } from "../stores/prStore";

interface Props {
  projectPath: string;
  /** Optional workspace id — keys the per-workspace review model used by
   *  AI conflict resolution. Falls back to the store default when absent. */
  workspaceId?: string;
  /** Diff text — drives the +/- line summary in the eyebrow. */
  diff?: string;
  /** Optional: called when a file row is clicked. The parent typically
   *  scrolls the canvas to that file's diff section. */
  onFileClick?: (filePath: string) => void;
  /** Optional: called after a successful commit or push, so the parent can
   *  refresh git status / diff downstream. */
  onChange?: () => void;
  /** Optional: hands the parent a function that focuses the commit textarea
   *  (wired to the `c` keyboard shortcut in App). */
  registerFocusCommit?: (fn: () => void) => void;
}

const POLL_MS = 5_000;

/** Toast-facing labels for the in-progress multi-step operation. */
const OP_LABEL = {
  merge: "Merge",
  rebase: "Rebase",
  "cherry-pick": "Cherry-pick",
} as const;

const MAX_VISIBLE_FILES = 200;

/** A status letter's ink. Never brass: modified sits in mute (#398). */
const STATUS_INK: Record<FileChange["status"], string> = {
  new: "text-octo-verdigris",
  modified: "text-octo-mute",
  deleted: "text-octo-rouge",
  renamed: "text-octo-sage",
  unknown: "text-octo-mute",
  conflicted: "text-octo-rouge",
};

export function ChangesPanel({ projectPath, workspaceId, diff = "", onFileClick, onChange, registerFocusCommit }: Props) {
  const [gitStatus, setGitStatus] = useState<GitStatus | null>(null);
  const [commitMessage, setCommitMessage] = useState("");
  const [busyPath, setBusyPath] = useState<string | null>(null);
  const [committing, setCommitting] = useState(false);
  const [pushing, setPushing] = useState(false);
  const [amend, setAmend] = useState(false);
  const [lastCommit, setLastCommit] = useState<LastCommit | null>(null);
  const [drafting, setDrafting] = useState(false);
  const [discardTarget, setDiscardTarget] = useState<string | null>(null);
  // `thenPush`: the hold came from Commit and push, so a confirmed commit
  // goes on to push.
  const [secretHold, setSecretHold] = useState<{ action: "commit" | "push"; refusal: SecretRefusal; thenPush?: boolean } | null>(null);
  // The Commit button's chevron menu (Commit and push).
  const [commitMenu, setCommitMenu] = useState(false);
  const commitMenuTrigger = useRef<HTMLButtonElement>(null);
  // Closing the menu from inside it (a pick, Escape) hands focus back to the
  // chevron, like the other menus; an outside click leaves focus where it went.
  const closeCommitMenu = useCallback((refocus: boolean) => {
    setCommitMenu(false);
    if (refocus) commitMenuTrigger.current?.focus();
  }, []);
  const [reconcile, setReconcile] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [resolvingPath, setResolvingPath] = useState<string | null>(null);
  const [abortConfirm, setAbortConfirm] = useState(false);
  const [opBusy, setOpBusy] = useState(false);
  const [aiTarget, setAiTarget] = useState<string | null>(null);
  const [trailers, setTrailers] = useState<string[]>([]);
  const commitRef = useRef<HTMLTextAreaElement>(null);
  const modelFor = useAiReview((s) => s.modelFor);
  // Per-workspace review model; modelFor falls back to its default for
  // unknown keys, so the projectPath fallback is always safe.
  const aiModel = modelFor(workspaceId ?? projectPath);
  const shipsNothingHere = useShipsNothing(workspaceId);

  useEffect(() => {
    registerFocusCommit?.(() => commitRef.current?.focus());
  }, [registerFocusCommit]);

  const refresh = useCallback(async () => {
    try {
      const status = await ipc.getGitStatus(projectPath);
      setGitStatus(status);
    } catch {
      // silently ignore — project may not be a git repo yet
    }
  }, [projectPath]);

  useEffect(() => {
    refresh();
    const id = setInterval(refresh, POLL_MS);
    return () => clearInterval(id);
  }, [refresh]);

  // "Open a pull request" — offered once the branch is published, a lookup
  // found no PR for it, it isn't the repo's default branch, and the repo is
  // on GitHub. A missing or signed-out `gh` shows the guidance instead.
  const knownPr = usePrStore((s) => (workspaceId ? s.byWorkspace[workspaceId] : undefined));
  const [prOffer, setPrOffer] = useState<"open" | "no-auth" | null>(null);
  const publishedBranch = gitStatus?.hasUpstream ? gitStatus.branch : null;
  const noPr = knownPr === null;
  useEffect(() => {
    if (!workspaceId || !publishedBranch || !noPr) {
      setPrOffer(null);
      return;
    }
    let cancelled = false;
    void Promise.all([ipc.githubShipReadiness(projectPath), ipc.listBranches(projectPath)])
      .then(([r, b]) => {
        if (cancelled) return;
        if (!r.githubRemote || !canOpenPrFrom(publishedBranch, b)) setPrOffer(null);
        else setPrOffer(r.ghAuthenticated ? "open" : "no-auth");
      })
      .catch(() => {
        if (!cancelled) setPrOffer(null);
      });
    return () => {
      cancelled = true;
    };
  }, [projectPath, workspaceId, publishedBranch, noPr]);

  const files = gitStatus?.changedFiles ?? [];
  const staged = files.filter((f) => f.staged);
  const unstaged = files.filter((f) => f.unstaged);
  const ahead = gitStatus?.ahead ?? 0;
  const hasUpstream = gitStatus?.hasUpstream ?? false;
  const behind = gitStatus?.behind ?? 0;
  const conflicted = gitStatus?.conflicted ?? 0;
  const branchName = gitStatus?.branch ?? null;
  const operation = gitStatus?.operation ?? null;
  const conflictFiles = files.filter((f) => f.conflicted);
  // During a rebase git swaps sides: --ours is the upstream/onto branch,
  // --theirs is the commit being replayed (yours). Labels follow suit.
  const isRebase = operation === "rebase";
  const oursLabel = isRebase ? "Upstream" : "Ours";
  const oursTitle = isRebase
    ? "Keep the upstream version — git checkout --ours"
    : "Keep our version — git checkout --ours";
  const theirsLabel = isRebase ? "Mine" : "Theirs";
  const theirsTitle = isRebase
    ? "Keep your commit's version — git checkout --theirs"
    : "Keep their version — git checkout --theirs";

  // +/− line totals derived from the diff.
  const addCount = diff
    ? diff.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++")).length
    : 0;
  const delCount = diff
    ? diff.split("\n").filter((l) => l.startsWith("-") && !l.startsWith("---")).length
    : 0;

  async function toggleStage(file: FileChange) {
    setBusyPath(file.path);
    try {
      if (file.staged && !file.unstaged) {
        await ipc.unstageFile(projectPath, file.path);
      } else {
        await ipc.stageFile(projectPath, file.path);
      }
      await refresh();
      onChange?.();
    } catch (e) {
      pushToast({ level: "error", title: "Stage toggle failed", body: String(e) });
    } finally {
      setBusyPath(null);
    }
  }

  async function handleUnstageAll() {
    if (staged.length === 0) return;
    setBusyPath("__all__");
    try {
      await ipc.unstageAllChanges(projectPath);
      await refresh();
      onChange?.();
    } catch (e) {
      pushToast({ level: "error", title: "Unstage all failed", body: String(e) });
    } finally {
      setBusyPath(null);
    }
  }

  async function handleDraft() {
    setDrafting(true);
    try {
      const d = await ipc.getStagedDiff(projectPath);
      const model = await resolveHelperModel("review");
      const r = await ipc.aiComplete(model, COMMIT_SYSTEM, buildCommitPrompt(d), {
        workspaceId,
      });
      setCommitMessage(r.text.trim());
    } catch (e) {
      pushToast({ level: "error", title: "Couldn't draft message", body: String(e) });
    } finally {
      setDrafting(false);
    }
  }

  async function toggleAmend(next: boolean) {
    if (next) {
      try {
        const lc = await ipc.getLastCommit(projectPath);
        if (!lc) {
          pushToast({ level: "info", title: "Nothing to amend", body: "This branch has no commits yet." });
          return;
        }
        setAmend(true);
        setLastCommit(lc);
        const prefill = lc.subject + (lc.body ? "\n\n" + lc.body : "");
        setCommitMessage((prev) => (prev.trim() === "" ? prefill : prev));
      } catch {
        pushToast({ level: "error", title: "Couldn't load the last commit" });
      }
    } else {
      setAmend(false);
      const prefill = lastCommit ? lastCommit.subject + (lastCommit.body ? "\n\n" + lastCommit.body : "") : "";
      setCommitMessage((prev) => (prev === prefill ? "" : prev));
      setLastCommit(null);
    }
  }

  /** `allowFindings`: the fingerprint of the refusal the user confirmed.
   *  `thenPush`: Commit and push — push once the commit landed. */
  async function handleCommitOrAmend(allowFindings?: string, thenPush = false) {
    const msg = commitMessage.trim();
    if (!msg || (!amend && staged.length === 0)) return;
    // The menu says why; a pick that raced a push starting changes nothing.
    if (thenPush && commitThenPushReason) return;
    setCommitting(true);
    let committed = false;
    try {
      const commit = amend ? ipc.amendCommit : ipc.commitChanges;
      // Provenance trailers (#1262) go along only when there are some.
      const sha = trailers.length > 0
        ? await commit(projectPath, msg, allowFindings, trailers)
        : allowFindings ? await commit(projectPath, msg, allowFindings) : await commit(projectPath, msg);
      // A commit changes the worktree's dirty state — refresh the rail signal.
      const pid = useProjectStore.getState().current?.id;
      if (pid) {
        void useWorkspaceStore.getState().loadGitSummaries(pid);
        void useCollisionStore.getState().refresh(pid, { force: true });
      }
      pushToast({ level: "success", title: amend ? "Amended" : "Committed", body: sha });
      setCommitMessage(""); setAmend(false); setLastCommit(null);
      committed = true;
      await refresh();
      onChange?.();
    } catch (e) {
      // Secret guard (#730): a possible credential in the staged diff asks
      // first instead of failing. A confirmed fingerprint that no longer
      // matches comes back as a new refusal with the new findings.
      const refusal = secretRefusal(e);
      if (refusal) setSecretHold({ action: "commit", refusal, thenPush });
      else pushToast({ level: "error", title: amend ? "Amend failed" : "Commit failed", body: String(e) });
    } finally {
      setCommitting(false);
    }
    if (committed && thenPush) await handlePush();
  }

  async function confirmDiscard() {
    const path = discardTarget;
    if (!path) return;
    setDiscardTarget(null);
    try {
      await ipc.discardFile(projectPath, path);
      pushToast({ level: "success", title: "Changes discarded", body: path });
      await refresh();
      onChange?.();
    } catch (e) {
      pushToast({ level: "error", title: "Discard failed", body: String(e) });
    }
  }

  async function handlePush(allowFindings?: string) {
    setPushing(true);
    try {
      const result = allowFindings ? await ipc.pushBranch(projectPath, allowFindings) : await ipc.pushBranch(projectPath);
      pushToast({
        level: "success",
        title: "Branch published",
        body: result.split("\n").slice(-1)[0] || undefined,
      });
      await refresh();
      onChange?.();
      // Look the PR up now rather than at the next 60s poll, so the
      // "Open a pull request" offer appears right after publishing.
      if (workspaceId) {
        void ipc
          .findPrForBranch(projectPath)
          .then((pr) => usePrStore.getState().setPr(workspaceId, pr))
          .catch(() => {});
      }
    } catch (e) {
      const refusal = secretRefusal(e);
      if (refusal) setSecretHold({ action: "push", refusal });
      else pushToast({ level: "error", title: "Push failed", body: String(e) });
    } finally {
      setPushing(false);
    }
  }

  async function runPull(strategy: "ffOnly" | "rebase" | "merge") {
    setSyncing(true);
    try {
      const r = await ipc.pull(projectPath, strategy);
      if (r.kind === "ok") {
        pushToast({ level: "success", title: "Pulled", body: r.output.split("\n").slice(-1)[0] || undefined });
      } else if (r.kind === "diverged") {
        setReconcile(true);
      } else if (r.kind === "conflict") {
        pushToast({ level: "warning", title: "Merge conflicts", body: "Resolve the conflicted files." });
      } else {
        pushToast({ level: "error", title: "Pull failed", body: r.output });
      }
      await refresh();
      onChange?.();
    } catch (e) {
      pushToast({ level: "error", title: "Pull failed", body: String(e) });
    } finally {
      setSyncing(false);
    }
  }

  async function handleFetch() {
    setSyncing(true);
    try {
      await ipc.fetchChanges(projectPath);
      pushToast({ level: "success", title: "Fetched" });
      await refresh(); onChange?.();
    } catch (e) {
      pushToast({ level: "error", title: "Fetch failed", body: String(e) });
    } finally {
      setSyncing(false);
    }
  }

  async function reconcileWith(strategy: "rebase" | "merge") {
    setReconcile(false);
    await runPull(strategy);
  }

  // ─── Conflict resolution (G7 slice II) ───────────────────────────

  async function takeSide(file: string, side: "ours" | "theirs") {
    setResolvingPath(file);
    try {
      await ipc.resolveConflictTake(projectPath, file, side);
      await refresh();
      onChange?.();
    } catch (e) {
      pushToast({ level: "error", title: "Couldn't resolve the conflict", body: String(e) });
    } finally {
      setResolvingPath(null);
    }
  }

  async function handleContinue() {
    if (!operation) return;
    setOpBusy(true);
    try {
      const r = await ipc.continueOperation(projectPath);
      if (r.kind === "ok") {
        pushToast({
          level: "success",
          title: operation === "merge" ? "Merge completed" : `${OP_LABEL[operation]} continued`,
          body: r.output.trim().split("\n").slice(-1)[0] || undefined,
        });
      } else if (r.kind === "moreConflicts") {
        pushToast({
          level: "warning",
          title: "Next step has conflicts",
          body: "Resolve the new conflicts, then continue again.",
        });
      } else {
        pushToast({ level: "error", title: "Continue failed", body: r.output });
      }
      await refresh();
      onChange?.();
    } catch (e) {
      pushToast({ level: "error", title: "Continue failed", body: String(e) });
    } finally {
      setOpBusy(false);
    }
  }

  async function confirmAbort() {
    setAbortConfirm(false);
    if (!operation) return;
    setOpBusy(true);
    try {
      await ipc.abortOperation(projectPath);
      pushToast({ level: "success", title: `${OP_LABEL[operation]} aborted` });
      await refresh();
      onChange?.();
    } catch (e) {
      pushToast({ level: "error", title: "Abort failed", body: String(e) });
    } finally {
      setOpBusy(false);
    }
  }

  // Push enabled when:
  //  - there are commits ahead of upstream (normal case), OR
  //  - the branch has no upstream yet AND there's at least one commit to push
  //    (first publish). We can't easily tell "has any commits" from here, but
  //    a branch without an upstream effectively needs a first publish, so we
  //    enable Publish unconditionally in that case; the backend will surface
  //    a clear error if the branch is genuinely empty.
  // A mission that ships nothing (#1592): the backend refuses the push and
  // the PR, so their controls are off here.
  const publishOff = shipsNothingHere ? PUBLISH_OFF : null;
  const canPush = !pushing && (ahead > 0 || !hasUpstream);

  const commitReason = committing
    ? "Committing…"
    : commitMessage.trim().length === 0
      ? "Describe the change first"
      : !amend && staged.length === 0
        ? "Stage a change first: Accept a hunk, or tick a file"
        : null;
  const pushTitle = !hasUpstream
    ? "Push this branch to origin for the first time."
    : ahead === 0
      ? "Nothing to publish — make a commit first."
      : `Push ${ahead} commit${ahead !== 1 ? "s" : ""} to origin`;
  const commitThenPushLabel = `${amend ? "Amend" : "Commit"} and ${hasUpstream ? "push" : "publish"}`;
  // Commit and push can't push now: a push is running, or the amend rewrites
  // a commit origin already has, which git refuses without a force (and
  // Octopush never forces).
  const commitThenPushReason = publishOff
    ? publishOff
    : pushing
    ? "Pushing…"
    : amend && hasUpstream && ahead === 0
      ? "The last commit is pushed: git would refuse to push the amend."
      : null;

  return (
    <aside aria-label="Changes" className="flex h-full w-full min-w-0 flex-col overflow-hidden">
      {(conflicted > 0 || operation) && (
        <div
          className="octo-rise-in mt-2 shrink-0 rounded-card border border-octo-hairline-soft bg-octo-panel pb-1 shadow-[var(--lift-soft)]"
          data-testid="conflict-section"
        >
          <div className="flex items-center gap-2 px-3 pb-1 pt-2.5">
            {conflicted > 0 ? (
              <span className="octo-label text-octo-rouge">
                {conflicted} conflict{conflicted !== 1 ? "s" : ""}
                {operation ? ` · ${operation}` : ""}
              </span>
            ) : (
              <span className="octo-label text-octo-sage">All conflicts resolved{operation ? ` · ${operation}` : ""}</span>
            )}
          </div>

          {conflictFiles.length > 0 && (
            <ul className="pb-1">
              {conflictFiles.map((f) => (
                <li key={f.path} className="px-3 py-1">
                  <span className="block truncate font-mono text-[11.5px] text-octo-ivory" title={f.path}>
                    {shortenPath(f.path)}
                  </span>
                  <span className="-ml-2 mt-0.5 flex items-center gap-0.5">
                    <Button
                      size="sm"
                      variant="quiet"
                      onClick={() => takeSide(f.path, "ours")}
                      disabledReason={resolvingPath === f.path ? "Resolving…" : null}
                      title={oursTitle}
                    >
                      {oursLabel}
                    </Button>
                    <Button
                      size="sm"
                      variant="quiet"
                      onClick={() => takeSide(f.path, "theirs")}
                      disabledReason={resolvingPath === f.path ? "Resolving…" : null}
                      title={theirsTitle}
                    >
                      {theirsLabel}
                    </Button>
                    <span className="flex-1" />
                    <IconAction icon={Pencil} label="Open in editor" onClick={() => onFileClick?.(f.path)} />
                    <IconAction
                      icon={GitMerge}
                      label="Resolve with AI"
                      onClick={() => setAiTarget(f.path)}
                      disabledReason={resolvingPath === f.path ? "Resolving…" : null}
                    />
                  </span>
                </li>
              ))}
            </ul>
          )}

          {conflicted === 0 && operation && (
            <div className="flex items-center gap-1 px-2 pb-1.5 pt-1">
              <Button
                variant="ghost"
                onClick={handleContinue}
                disabledReason={opBusy ? "Working…" : null}
                title={`Run git ${operation} --continue`}
              >
                {`Continue ${operation}`}
              </Button>
              <Button
                variant="quiet"
                onClick={() => setAbortConfirm(true)}
                disabledReason={opBusy ? "Working…" : null}
                title={`Abort the ${operation} and return to the previous state`}
                className="hover:text-octo-rouge"
              >
                Abort
              </Button>
            </div>
          )}
        </div>
      )}

      {/* The lists: Staged, then Unstaged, under label-voice headings. */}
      <div className="min-h-0 flex-1 overflow-y-auto pt-1.5" data-testid="changes-list">
        {files.length === 0 ? (
          <EmptyHint />
        ) : (
          <>
            <Section
              label="Staged"
              count={staged.length}
              files={staged}
              busyPath={busyPath}
              onRowClick={onFileClick}
              onToggle={toggleStage}
              onDiscard={(p) => setDiscardTarget(p)}
              toggleMode="unstage"
              emptyHint="Nothing staged."
              headerAction={
                staged.length > 0 ? (
                  <button
                    type="button"
                    onClick={handleUnstageAll}
                    disabled={busyPath === "__all__"}
                    className={`rounded-control px-1 text-[12px] text-octo-mute transition-colors duration-[var(--dur-quick)] hover:text-octo-ivory disabled:opacity-45 ${FOCUS_RING}`}
                    title="Move every staged file back to unstaged"
                  >
                    {busyPath === "__all__" ? "Unstaging…" : "Unstage all"}
                  </button>
                ) : null
              }
            />
            <Section
              label="Unstaged"
              count={unstaged.length}
              files={unstaged}
              busyPath={busyPath}
              onRowClick={onFileClick}
              onToggle={toggleStage}
              onDiscard={(p) => setDiscardTarget(p)}
              toggleMode="stage"
              emptyHint="Nothing pending."
              // The diff the panel gets is the unstaged one: its line totals
              // belong to this list.
              meta={
                addCount > 0 || delCount > 0 ? (
                  <span className="font-mono text-[10.5px] octo-tabular" title="Lines added and removed in the unstaged changes">
                    <span className="text-octo-verdigris">+{addCount}</span>{" "}
                    <span className="text-octo-rouge">−{delCount}</span>
                  </span>
                ) : null
              }
            />
          </>
        )}
      </div>

      {/* The commit card, Commit, then Push / Fetch / Pull */}
      <div className="shrink-0 space-y-2 pb-0.5 pt-2">
        <div
          data-testid="commit-card"
          className="rounded-card border border-octo-hairline-soft bg-octo-panel shadow-[var(--lift-soft)] transition-colors duration-[var(--dur-quick)] focus-within:border-octo-border-strong"
        >
          <textarea
            ref={commitRef}
            value={commitMessage}
            onChange={(e) => setCommitMessage(e.target.value)}
            placeholder="Describe the change"
            aria-label="Commit message"
            rows={3}
            disabled={committing}
            className="block w-full resize-none bg-transparent px-3 py-2.5 text-[13px] leading-[1.5] text-octo-ivory outline-none placeholder:text-octo-mute disabled:opacity-50"
          />
          <div className="flex items-center gap-1 border-t border-octo-hairline-soft px-1.5 py-1">
            <IconAction
              icon={PenLine}
              label="Draft the message from the staged diff"
              onClick={handleDraft}
              disabledReason={drafting ? "Drafting the message…" : staged.length === 0 ? "Stage a change first" : null}
            />
            <label className="flex cursor-pointer items-center gap-1.5 rounded-control px-1 text-[12px] text-octo-mute">
              <input
                type="checkbox"
                checked={amend}
                disabled={committing}
                onChange={(e) => toggleAmend(e.target.checked)}
                aria-label="Amend last commit"
                className={`accent-octo-brass ${FOCUS_RING}`}
              />
              Amend
            </label>
            <span className="flex-1" />
            <GitOpsMenu
              projectPath={projectPath}
              branch={branchName}
              dirty={files.length > 0}
              untrackedCount={files.filter((f) => f.status === "new" && f.unstaged && !f.staged).length}
              onChanged={() => {
                void refresh();
                onChange?.();
              }}
            />
          </div>
        </div>

        {amend && lastCommit && (
          <div className="truncate px-1 text-[11.5px] text-octo-mute" title={`Folds the staged changes into ${lastCommit.shortSha} "${lastCommit.subject}"`}>
            Folds the staged changes into <span className="font-mono">{lastCommit.shortSha}</span> {`"${lastCommit.subject}"`}
          </div>
        )}
        {amend && ahead === 0 && hasUpstream && (
          <div className="px-1 text-[11.5px] text-octo-rouge">
            The last commit is pushed: amending rewrites history.
          </div>
        )}
        {workspaceId && (
          <ProvenanceTrailers
            workspaceId={workspaceId}
            workspacePath={projectPath}
            staged={staged.map((f) => f.path)}
            amendSha={amend ? (lastCommit?.shortSha ?? null) : null}
            message={commitMessage}
            disabled={committing}
            onTrailers={setTrailers}
          />
        )}

        {/* Commit, as a split ink button: the chevron commits and pushes. */}
        <div className="relative flex gap-px" data-tour="review-commit">
          <Button
            variant="ink"
            onClick={() => void handleCommitOrAmend()}
            disabledReason={commitReason}
            title="Commit the staged changes (c focuses the message)"
            className="min-w-0 flex-1 rounded-r-none"
            data-testid="commit-button"
          >
            {committing ? "Committing…" : amend ? "Amend" : "Commit"}
          </Button>
          <Button
            ref={commitMenuTrigger}
            variant="ink"
            onClick={() => setCommitMenu((v) => !v)}
            disabledReason={commitReason}
            aria-label="More ways to commit"
            aria-haspopup="menu"
            aria-expanded={commitMenu}
            title={commitThenPushLabel}
            className="rounded-l-none px-1.5"
          >
            <ChevronDown size={14} aria-hidden />
          </Button>
          {commitMenu && (
            <CommitMenu
              label={commitThenPushLabel}
              disabledReason={commitThenPushReason}
              onPick={() => {
                closeCommitMenu(true);
                void handleCommitOrAmend(undefined, true);
              }}
              onDismiss={closeCommitMenu}
            />
          )}
        </div>

        {/* Publish and sync — git's remote side lives with commit, not in a
            header, so the navigator's head stays a clean Changes|Files. */}
        <div className="flex items-center gap-0.5">
          <Button
            variant="ghost"
            icon={ArrowUp}
            onClick={() => void handlePush()}
            disabledReason={publishOff ?? (pushing ? "Pushing…" : !canPush ? pushTitle : null)}
            title={pushTitle}
            tour={publishOff ? tourId("review-push-ships-nothing") : undefined}
            aria-label={!hasUpstream ? "Publish branch" : ahead > 0 ? `Push ${ahead} commit${ahead !== 1 ? "s" : ""}` : "Push"}
          >
            {!hasUpstream ? "Publish branch" : "Push"}
            {ahead > 0 && <span className="font-mono text-[11px] text-octo-sage octo-tabular">{ahead}</span>}
          </Button>
          <span className="flex-1" />
          <Button
            variant="quiet"
            onClick={handleFetch}
            disabledReason={syncing ? "Syncing with the remote…" : null}
            title="Fetch from remote"
          >
            Fetch
          </Button>
          <Button
            variant="quiet"
            icon={ArrowDown}
            onClick={() => runPull("ffOnly")}
            disabledReason={syncing ? "Syncing with the remote…" : behind === 0 ? "Nothing to pull from remote" : null}
            title={behind > 0 ? `Pull ${behind} commit${behind !== 1 ? "s" : ""} from remote` : "Pull from remote"}
            aria-label={behind > 0 ? `Pull ${behind} commit${behind !== 1 ? "s" : ""}` : "Pull"}
          >
            Pull
            {behind > 0 && <span className="font-mono text-[11px] octo-tabular">{behind}</span>}
          </Button>
        </div>

        {prOffer === "open" && workspaceId && (
          <Button
            variant="quiet"
            icon={GitPullRequest}
            tour={tourId("review-open-pr")}
            onClick={() => usePrStore.getState().openComposer(workspaceId)}
            disabledReason={publishOff}
            title="Draft a title and description from the diff, then open the PR on GitHub (⌘⇧P)"
            className="octo-rise-in -ml-0.5"
          >
            Open a pull request
          </Button>
        )}
        {prOffer === "no-auth" && (
          <p className="octo-rise-in m-0 px-1 text-[12px] leading-[1.5] text-octo-mute">
            Run <code className="font-mono text-[11.5px] text-octo-ivory">gh auth login</code> in a terminal to open a pull request from here.
          </p>
        )}
      </div>

      {secretHold && (
        <SecretGuardDialog
          action={secretHold.action}
          refusal={secretHold.refusal}
          onLeaveOut={() => {
            // Take the user to the first finding's diff so they can drop it.
            const first = secretHold.refusal.findings[0];
            setSecretHold(null);
            if (first) onFileClick?.(first.file);
          }}
          onOverride={() => {
            const { action, refusal, thenPush } = secretHold;
            setSecretHold(null);
            if (action === "commit") void handleCommitOrAmend(refusal.fingerprint, thenPush);
            else void handlePush(refusal.fingerprint);
          }}
        />
      )}

      {discardTarget && (
        <ConfirmDialog
          title="Discard changes"
          body={`Discard changes to ${discardTarget.split("/").pop()}? This can't be undone.`}
          destructiveLabel="Discard"
          cancelLabel="Cancel"
          onConfirm={confirmDiscard}
          onCancel={() => setDiscardTarget(null)}
        />
      )}

      {aiTarget && (
        <ConflictAiModal
          workspacePath={projectPath}
          workspaceId={workspaceId}
          file={aiTarget}
          model={aiModel}
          onClose={() => setAiTarget(null)}
          onResolved={() => {
            setAiTarget(null);
            void refresh().then(() => onChange?.());
          }}
        />
      )}

      {abortConfirm && operation && (
        <ConfirmDialog
          title={`Abort ${operation}`}
          body={`Abort the ${operation}? Conflict resolutions in progress are discarded.`}
          destructiveLabel={`Abort ${operation}`}
          cancelLabel="Cancel"
          onConfirm={confirmAbort}
          onCancel={() => setAbortConfirm(false)}
        />
      )}

      {reconcile && (
        <ModalShell onClose={() => setReconcile(false)} ariaLabel="Reconcile diverged branch">
          <div className={`${DIALOG_SHEET} w-[420px]`}>
            <h2 className={DIALOG_TITLE}>The branch has diverged</h2>
            <p className={DIALOG_TEXT}>Your branch and its upstream have diverged. Reconcile by:</p>
            <div className={DIALOG_ACTIONS}>
              <Button variant="quiet" onClick={() => setReconcile(false)}>Cancel</Button>
              <Button variant="ghost" onClick={() => reconcileWith("merge")}>Merge</Button>
              <Button variant="ink" onClick={() => reconcileWith("rebase")}>Rebase</Button>
            </div>
          </div>
        </ModalShell>
      )}
    </aside>
  );
}

/** Commit's chevron menu: one more way to commit (and push). It opens above
 *  the button, at most as wide as the commit row so a narrow navigator never
 *  clips it, and closes on a pick, Escape or a click outside. With
 *  `disabledReason` its item stays focusable and says why it can't run. */
function CommitMenu({
  label,
  disabledReason,
  onPick,
  onDismiss,
}: {
  label: string;
  disabledReason: string | null;
  onPick: () => void;
  /** `refocus`: closed from inside the menu (Escape), so focus goes back to
   *  the chevron. */
  onDismiss: (refocus: boolean) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const reasonId = useId();
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (target && ref.current?.parentElement?.contains(target)) return;
      onDismiss(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      onDismiss(true);
    };
    // Capture, so a press that starts a window drag closes it too: Tauri's
    // `document` listener stops a press on the window bar before it bubbles.
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [onDismiss]);
  return (
    <div
      ref={ref}
      role="menu"
      aria-label="More ways to commit"
      className={`octo-menu-enter absolute bottom-full right-0 z-30 mb-1.5 w-56 max-w-full rounded-pop border border-octo-hairline p-1 ${LIFTED_GROUND}`}
      style={{ transformOrigin: "bottom right" }}
    >
      <button
        type="button"
        role="menuitem"
        aria-label={label}
        aria-disabled={disabledReason ? true : undefined}
        aria-describedby={disabledReason ? reasonId : undefined}
        title={disabledReason ?? undefined}
        onClick={disabledReason ? undefined : onPick}
        className={`flex min-h-7 w-full items-start gap-2 rounded-control px-2 py-1.5 text-left text-[12.5px] transition-colors duration-[var(--dur-quick)] focus-visible:outline-[1.5px] focus-visible:outline-offset-[-1.5px] focus-visible:outline-octo-brass ${
          disabledReason ? "cursor-default text-octo-mute" : "text-octo-ivory hover:bg-octo-panel-2 focus-visible:bg-octo-panel-2"
        }`}
      >
        <ArrowUp size={14} aria-hidden className="mt-px shrink-0 text-octo-mute" />
        <span className="min-w-0">
          <span className="block">{label}</span>
          {disabledReason && (
            <span id={reasonId} className="mt-0.5 block text-[11.5px] leading-[1.4] text-octo-mute">
              {disabledReason}
            </span>
          )}
        </span>
      </button>
    </div>
  );
}

// ─── Section ───────────────────────────────────────────────────────

function Section({
  label,
  count,
  files,
  busyPath,
  onRowClick,
  onToggle,
  onDiscard,
  toggleMode,
  emptyHint,
  headerAction,
  meta,
}: {
  label: string;
  count: number;
  files: FileChange[];
  busyPath: string | null;
  onRowClick?: (path: string) => void;
  onToggle: (file: FileChange) => void;
  onDiscard: (path: string) => void;
  toggleMode: "stage" | "unstage";
  emptyHint: string;
  headerAction?: React.ReactNode;
  /** Data at the heading's right (the unstaged diff's line totals). */
  meta?: React.ReactNode;
}) {
  return (
    <div className="pb-2">
      <div className="flex h-6 items-center gap-1.5 px-1">
        <span className="octo-label">{label}</span>
        <span className="font-mono text-[10.5px] text-octo-mute octo-tabular">{count}</span>
        {(meta || headerAction) && (
          <span className="ml-auto flex items-center gap-2">
            {meta}
            {headerAction}
          </span>
        )}
      </div>
      {count === 0 ? (
        <div className="px-1 pb-1 text-[12px] text-octo-mute">{emptyHint}</div>
      ) : (
        <ul>
          {files.slice(0, MAX_VISIBLE_FILES).map((file) => (
            <FileRow
              key={file.path}
              file={file}
              busy={busyPath === file.path}
              onClick={() => onRowClick?.(file.path)}
              onToggle={() => onToggle(file)}
              onDiscard={onDiscard}
              toggleMode={toggleMode}
            />
          ))}
          {files.length > MAX_VISIBLE_FILES && (
            <li className="px-1 py-1.5 text-[12px] text-octo-mute">
              +{files.length - MAX_VISIBLE_FILES} more changed files
            </li>
          )}
        </ul>
      )}
    </div>
  );
}

// ─── File row ──────────────────────────────────────────────────────

/** A changed file: its stage box, its status letter and path (a click opens
 *  its diff), and Discard on hover or focus. 30px, a `panel-2` wash under
 *  the pointer. */
function FileRow({
  file,
  busy,
  onClick,
  onToggle,
  onDiscard,
  toggleMode,
}: {
  file: FileChange;
  busy: boolean;
  onClick: () => void;
  onToggle: () => void;
  onDiscard: (path: string) => void;
  toggleMode: "stage" | "unstage";
}) {
  return (
    <li className="group flex h-[30px] items-center gap-1 rounded-control pl-0.5 pr-0.5 transition-colors duration-[var(--dur-quick)] hover:bg-octo-panel-2">
      {/* Stage / unstage toggle */}
      <button
        type="button"
        onClick={onToggle}
        disabled={busy}
        title={toggleMode === "stage" ? "Stage this file" : "Unstage this file"}
        aria-label={toggleMode === "stage" ? "Stage file" : "Unstage file"}
        className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-control ${FOCUS_RING}`}
      >
        {busy ? (
          <span aria-hidden className="h-3.5 w-3.5 rounded-[3px] border border-octo-border-strong opacity-45" />
        ) : (
          <span
            aria-hidden
            className={`flex h-3.5 w-3.5 items-center justify-center rounded-[3px] border border-octo-border-strong transition-colors duration-[var(--dur-quick)] ${
              toggleMode === "unstage" ? "bg-octo-panel-2 text-octo-ivory" : "group-hover:border-octo-sage"
            }`}
          >
            {toggleMode === "unstage" && <Check size={10} strokeWidth={3} />}
          </span>
        )}
      </button>

      {/* The file — opens its diff */}
      <button
        type="button"
        onClick={onClick}
        className={`flex min-w-0 flex-1 items-center gap-2 rounded-control py-1 text-left ${FOCUS_RING}`}
        title={file.path}
      >
        <span
          aria-label={STATUS_WORD[file.status]}
          title={STATUS_WORD[file.status]}
          className={`w-3 shrink-0 text-center font-mono text-[10.5px] ${STATUS_INK[file.status]}`}
        >
          {STATUS_LETTER[file.status]}
        </span>
        <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-octo-ivory">
          {shortenPath(file.path)}
        </span>
      </button>

      {/* Discard — revealed on row hover / keyboard focus. */}
      <button
        type="button"
        aria-label={`Discard changes to ${file.path.split("/").pop()}`}
        title="Discard changes to this file"
        onClick={(e) => {
          e.stopPropagation();
          onDiscard(file.path);
        }}
        className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-control text-octo-mute opacity-0 transition-[opacity,color] duration-[var(--dur-quick)] group-hover:opacity-100 hover:text-octo-rouge focus-visible:opacity-100 ${FOCUS_RING}`}
      >
        <X size={13} aria-hidden />
      </button>
    </li>
  );
}

function shortenPath(filePath: string): string {
  const parts = filePath.split("/");
  if (parts.length <= 2) return filePath;
  return "…/" + parts.slice(-2).join("/");
}

// ─── Empty hint ────────────────────────────────────────────────────

function EmptyHint() {
  return (
    <div className="px-1 py-6 text-center text-[12.5px] text-octo-sage">
      The working tree is clean.
    </div>
  );
}
