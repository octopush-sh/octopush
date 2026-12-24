/**
 * PrComposer — "Open a pull request" from Review (ChangesPanel CTA, ⌘K, ⌘⇧P).
 *
 * Preflights the same way "Ship it" does (a GitHub remote + a signed-in `gh`)
 * and dead-ends honestly when either is missing. When ready it drafts a title
 * and body through `ai_complete` from the branch's diff against the base, its
 * commits, the workspace task, the linked ticket and the "How this change was
 * built" provenance — filling the repo's PR template when it has one. The
 * human edits and clicks; nothing is opened on their behalf. Unpublished
 * commits are pushed first, then `gh pr create` runs with the body in a file.
 */

import { tourId } from "../lib/tour/ids";
import { useCallback, useEffect, useRef, useState } from "react";
import { GitBranch, Loader2, PenLine } from "lucide-react";
import { ipc } from "../lib/ipc";
import { formatUsd } from "../lib/cost";
import type { BranchList, Workspace } from "../lib/types";
import {
  PR_SYSTEM,
  buildPrPrompt,
  diffPaths,
  bareBase,
  canOpenPrFrom,
  issueRef,
  parsePrDraft,
  prBaseFor,
  provenanceSummary,
  provenanceTurns,
} from "../lib/prDraft";
import { usePrStore } from "../stores/prStore";
import { PUBLISH_OFF, useShipsNothing } from "../lib/missionIntent";
import { Button, IconAction } from "./controls/Button";
import { SheetFoot, SheetHead, SheetTitle } from "./controls/Sheet";
import { Switch } from "./controls/Switch";
import { FIELD, SHEET_FRAME } from "../lib/sheetStyles";
import { ModalShell } from "./ModalShell";
import { BaseBranchPicker } from "./BaseBranchPicker";
import { FadeSwap } from "./primitives/FadeSwap";
import { pushToast } from "./Toasts";
import { SecretGuardDialog } from "./SecretGuardDialog";
import { secretRefusal, type SecretRefusal } from "../lib/secretGuard";
import { resolveHelperModel } from "../lib/helperModels";
import { stackedPrBase } from "../lib/stack";
import { StatusLine } from "./StatusLine";
import { errorText, reportTime, statusReport } from "../lib/statusReport";

type Phase =
  | { kind: "checking" }
  | { kind: "no-remote" }
  | { kind: "no-auth" }
  | { kind: "error"; message: string }
  | { kind: "ready" };

interface Props {
  workspace: Workspace;
  workspacePath: string;
  onClose: () => void;
}

export function PrComposer({ workspace, workspacePath, onClose }: Props) {
  const [phase, setPhase] = useState<Phase>({ kind: "checking" });
  const shipsNothingHere = useShipsNothing(workspace.id);
  const [branches, setBranches] = useState<BranchList>({ local: [], remote: [] });
  const [branch, setBranch] = useState<string | null>(null);
  const [base, setBase] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [draft, setDraft] = useState(false);
  const [drafting, setDrafting] = useState(false);
  // Secret guard (#730): the push and the PR are scanned separately, and
  // each refusal is confirmed on its own — one override never covers both.
  const [secretHold, setSecretHold] = useState<{
    action: "push" | "pr";
    refusal: SecretRefusal;
    /** Fingerprints already confirmed in this attempt. */
    allow: { push?: string; pr?: string };
  } | null>(null);
  const [draftNote, setDraftNote] = useState<{ tone: "mute" | "rouge"; text: string } | null>(null);
  // Stacked on another mission's unmerged branch (#1767): the proposed base,
  // why, and the base it would have had otherwise.
  const [stacked, setStacked] = useState<{ base: string; why: string; own: string | null } | null>(null);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [unpushed, setUnpushed] = useState(false);
  // Nothing to open: the branch has no diff and no commits against the base.
  const [noChanges, setNoChanges] = useState(false);
  const draftGen = useRef(0);
  // The human typed since the last draft: a base change then keeps their text.
  const edited = useRef(false);

  /** Reads the branch against `onto` and drafts from it — or, with
   *  `keepText`, only checks there are changes and leaves the text alone. */
  const runDraft = useCallback(
    async (onto: string, keepText = false) => {
      const gen = ++draftGen.current;
      setDrafting(true);
      setDraftNote(null);
      setNoChanges(false);
      try {
        const ctx = await ipc.prDraftContext(workspacePath, onto);
        if (gen !== draftGen.current) return;
        setBranch(ctx.branch);
        if (!ctx.diff.trim() && ctx.commits.length === 0) {
          setNoChanges(true);
          setDraftNote({ tone: "rouge", text: `This branch has no changes against ${onto} yet.` });
          return;
        }
        if (keepText) {
          setDraftNote({ tone: "mute", text: `Your edits are kept — draft again to write it against ${onto}.` });
          return;
        }
        const edits = await ipc.listFileEdits(workspace.id).catch(() => []);
        const turns = provenanceTurns(edits, diffPaths(ctx.diff));
        const withModels = await Promise.all(
          turns.map(async (t, i) => ({
            ...t,
            model: i < 12 ? ((await ipc.getMessage(t.messageId).catch(() => null))?.model ?? null) : null,
          })),
        );
        const draftModel = await resolveHelperModel("review");
        const r = await ipc.aiComplete(
          draftModel,
          PR_SYSTEM,
          buildPrPrompt({
            diff: ctx.diff,
            commits: ctx.commits,
            template: ctx.template,
            task: workspace.task,
            issueKey: workspace.linkedIssueKey,
            provenance: provenanceSummary(withModels),
          }),
          { workspaceId: workspace.id },
        );
        if (gen !== draftGen.current) return;
        const parsed = parsePrDraft(r.text, workspace.linkedIssueKey);
        setTitle(parsed.title);
        setBody(parsed.body);
        edited.current = false;
        // Never `$0` and never a missing figure: an unknown cost says so.
        const cost =
          typeof r.costUsd === "number" && r.costUsd > 0
            ? ` · ${r.costUsd < 0.01 ? `$${r.costUsd.toFixed(4)}` : formatUsd(r.costUsd)}`
            : " · unpriced";
        setDraftNote({
          tone: "mute",
          text: `Drafted by ${draftModel}${ctx.template ? " from the repo's template" : ""}${cost}`,
        });
      } catch (e) {
        if (gen !== draftGen.current) return;
        setDraftNote({ tone: "rouge", text: `Couldn't draft: ${errorText(e)}` });
      } finally {
        if (gen === draftGen.current) setDrafting(false);
      }
    },
    [workspacePath, workspace.id, workspace.task, workspace.linkedIssueKey],
  );

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const readiness = await ipc.githubShipReadiness(workspacePath);
        if (cancelled) return;
        if (!readiness.githubRemote) return setPhase({ kind: "no-remote" });
        if (!readiness.ghAuthenticated) return setPhase({ kind: "no-auth" });
        const [list, status, stack] = await Promise.all([
          ipc.listBranches(workspacePath).catch((): BranchList => ({ local: [], remote: [], repoDefault: null })),
          ipc.getGitStatus(workspacePath).catch(() => null),
          Promise.resolve().then(() => ipc.getStack(workspace.id)).catch(() => null),
        ]);
        if (cancelled) return;
        const head = status?.branch ?? null;
        const own = prBaseFor(head, workspace.fromBranch, list);
        // A stacked mission (#1767) proposes the lower layer's branch.
        const stackedOn = stackedPrBase(stack);
        const onto = stackedOn && stackedOn.base !== head ? stackedOn.base : own;
        if (stackedOn && onto === stackedOn.base) setStacked({ ...stackedOn, own });
        if (!canOpenPrFrom(head, list)) {
          return setPhase({
            kind: "error",
            message: head && head !== "HEAD"
              ? "Pull requests open from a feature branch — this workspace is on the repository's default branch."
              : "This workspace isn't on a named branch, so there's nothing to open a pull request from.",
          });
        }
        if (!onto) {
          return setPhase({
            kind: "error",
            message: "Couldn't tell this repository's default branch. Set origin/HEAD (git remote set-head origin --auto) and try again.",
          });
        }
        setBranches(list);
        setBase(onto);
        setUnpushed(!!status && (!status.hasUpstream || status.ahead > 0));
        // A Jira-style key seeds the title before any draft arrives.
        const prefix = issueRef(workspace.linkedIssueKey).titlePrefix;
        setTitle(prefix ? `${prefix}: ${workspace.task}` : workspace.task);
        setPhase({ kind: "ready" });
        void runDraft(onto);
      } catch (e) {
        if (!cancelled) setPhase({ kind: "error", message: errorText(e) });
      }
    })();
    return () => {
      cancelled = true;
      draftGen.current++;
    };
    // Preflight once per open; the draft re-runs on request or a new base.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspacePath]);

  /** `allow`: the fingerprints the user confirmed, one per scan. */
  async function handleCreate(allow: { push?: string; pr?: string } = {}) {
    if (!base || !title.trim()) return;
    setCreating(true);
    setCreateError(null);
    let step: "push" | "pr" = "push";
    try {
      const status = await ipc.getGitStatus(workspacePath);
      // Never push the base branch itself: a PR needs a branch other than its base.
      if (!status.branch || status.branch === "HEAD" || status.branch === bareBase(base, branches)) {
        throw new Error(`Pick a base other than ${status.branch ?? "this branch"}.`);
      }
      // Secret guard (#730): the push and the PR each refuse a branch with a
      // possible credential until the user confirms that scan's findings.
      if (!status.hasUpstream || status.ahead > 0) {
        if (allow.push) await ipc.pushBranch(workspacePath, allow.push);
        else await ipc.pushBranch(workspacePath);
      }
      step = "pr";
      const pr = allow.pr
        ? await ipc.createPullRequest(workspacePath, base, title.trim(), body, draft, allow.pr)
        : await ipc.createPullRequest(workspacePath, base, title.trim(), body, draft);
      usePrStore.getState().setPr(workspace.id, pr);
      pushToast({
        level: "success",
        title: `Pull request #${pr.number} opened`,
        body: pr.title,
        action: { label: "View on GitHub", onClick: () => void ipc.openFileInSystem(pr.url) },
      });
      onClose();
    } catch (e) {
      const refusal = secretRefusal(e);
      if (refusal) setSecretHold({ action: step, refusal, allow });
      else setCreateError(errorText(e));
    } finally {
      setCreating(false);
    }
  }

  /** What **Copy** takes beside what went wrong here (#1898). */
  const report = (message: string) =>
    statusReport(message, [
      ["Pull request", title],
      ["Branch", branch && base ? `${branch} into ${base}` : branch],
      ["Workspace", workspace.name],
      ["Time", reportTime(Date.now())],
    ]);

  // A mission that ships nothing (#1592): the push and the PR this button
  // starts are refused, so it is off here.
  const publishOff = shipsNothingHere ? PUBLISH_OFF : null;
  const canCreate =
    phase.kind === "ready" && !!base && title.trim().length > 0 && !creating && !drafting && !noChanges && !publishOff;

  function changeBase(next: string) {
    if (next === base) return;
    setBase(next);
    setCreateError(null);
    void runDraft(next, edited.current);
  }

  return (
    <ModalShell onClose={onClose} closeOnBackdrop={false} ariaLabel="Open a pull request" panelClassName="w-full max-w-[680px]">
      <div className={`${SHEET_FRAME} flex max-h-[84vh] flex-col`}>
        <SheetHead onClose={onClose}>
          <span className="octo-label">Pull request</span>
        </SheetHead>
        <header className="px-5 pt-[22px] pb-1">
          <SheetTitle title="Open a pull request" />
          {phase.kind === "ready" && (
            <div className="mt-2 flex flex-wrap items-center gap-2 font-mono text-[11px] text-octo-mute">
              <span title="Branch" className="flex items-center">
                <GitBranch size={12} aria-hidden />
              </span>
              <span className="max-w-[28ch] truncate text-octo-sage" title={branch ?? undefined}>
                {branch ?? workspace.branch}
              </span>
              <span className="font-sans text-[12px]">into</span>
              <BaseBranchPicker
                branches={branches.local}
                remoteBranches={branches.remote}
                value={base}
                onSelect={changeBase}
              />
            </div>
          )}
          {phase.kind === "ready" && stacked && base === stacked.base && (
            <div data-tour="pr-composer-stacked" className="octo-rise-in mt-2 flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="text-[12px] text-octo-mute">{stacked.why}</span>
              {stacked.own && (
                <Button size="sm" variant="quiet" onClick={() => stacked.own && changeBase(stacked.own)}>
                  Open it against <span className="font-mono">{stacked.own}</span> instead
                </Button>
              )}
            </div>
          )}
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          <FadeSwap swapKey={phase.kind}>
            {phase.kind === "checking" && (
              <div className="flex items-center gap-2 py-6 text-[13px] text-octo-sage">
                <Loader2 size={13} aria-hidden className="animate-spin text-octo-mute" />
                Checking GitHub…
              </div>
            )}
            {phase.kind === "no-remote" && (
              <p className="py-6 text-center text-[13px] text-octo-sage">
                This project has no GitHub remote — there is nowhere to open the pull request.
              </p>
            )}
            {phase.kind === "no-auth" && (
              <div className="py-6 text-center">
                <p className="text-[13px] text-octo-sage">
                  The GitHub CLI isn't installed or signed in — it opens the pull request.
                </p>
                <p className="mt-2 font-mono text-[11px] text-octo-mute">
                  Run <span className="text-octo-ivory">gh auth login</span> in a terminal, then try again.
                </p>
              </div>
            )}
            {phase.kind === "error" && (
              <StatusLine
                text={phase.message}
                lines={6}
                copy={() => report(phase.message)}
                box="justify-center py-6"
                className="font-mono text-[11.5px] leading-[1.5] text-octo-mute"
              />
            )}
            {phase.kind === "ready" && (
              <div className="space-y-3">
                <div className="flex items-center gap-2">
                  <input
                    value={title}
                    onChange={(e) => {
                      edited.current = true;
                      setTitle(e.target.value);
                    }}
                    disabled={drafting || creating}
                    placeholder="Name the change…"
                    aria-label="Pull request title"
                    className={`${FIELD} h-8 min-w-0 flex-1 disabled:opacity-50`}
                  />
                  <IconAction
                    icon={drafting ? Loader2 : PenLine}
                    label="Draft the title and description again from the diff"
                    onClick={() => base && void runDraft(base)}
                    disabled={!base || drafting || creating}
                    className={drafting ? "[&>svg]:animate-spin" : ""}
                  />
                </div>
                <textarea
                  value={body}
                  onChange={(e) => {
                    edited.current = true;
                    setBody(e.target.value);
                  }}
                  disabled={drafting || creating}
                  rows={14}
                  placeholder={drafting ? "Drafting from the diff…" : "Describe the change…"}
                  aria-label="Pull request description"
                  className={`${FIELD} resize-y p-2.5 font-mono text-[12px] leading-[1.55] disabled:opacity-50`}
                />
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                  <label className="flex items-center gap-2 text-[12.5px] text-octo-sage">
                    <Switch checked={draft} onChange={(on) => !creating && setDraft(on)} ariaLabel="Open as a draft" />
                    Draft
                  </label>
                  {unpushed && <span className="text-[12px] text-octo-mute">Unpublished commits are pushed first.</span>}
                </div>
                {draftNote && (
                  <StatusLine
                    key={draftNote.text}
                    text={draftNote.text}
                    lines={3}
                    tour={tourId("pr-composer-draft-note")}
                    copy={draftNote.tone === "rouge" ? () => report(draftNote.text) : undefined}
                    box="octo-rise-in"
                    className={`text-[12px] leading-[1.5] ${draftNote.tone === "rouge" ? "text-octo-rouge" : "text-octo-mute"}`}
                  />
                )}
                {createError && (
                  <StatusLine
                    role="alert"
                    key={createError}
                    text={createError}
                    lines={3}
                    copy={() => report(createError)}
                    box="octo-rise-in"
                    className="text-[12.5px] leading-[1.5] text-octo-rouge"
                  />
                )}
              </div>
            )}
          </FadeSwap>
        </div>

        <SheetFoot>
          <Button variant="quiet" onClick={onClose}>
            Cancel
          </Button>
          {phase.kind === "ready" && (
            <Button
              variant="ink"
              tour={tourId("pr-composer-create")}
              onClick={() => void handleCreate()}
              disabled={!canCreate}
              disabledReason={publishOff}
            >
              {creating && <Loader2 size={14} aria-hidden className="animate-spin" />}
              {draft ? "Open the draft pull request" : "Open the pull request"}
            </Button>
          )}
        </SheetFoot>
      </div>
      {secretHold && (
        <SecretGuardDialog
          action={secretHold.action}
          refusal={secretHold.refusal}
          onLeaveOut={() => {
            setSecretHold(null);
            setCreateError(
              secretHold.refusal.total > 0
                ? "Held: take the possible secret out of the branch, then open the pull request."
                : "Held: the branch couldn't be checked in full for secrets.",
            );
          }}
          onOverride={() => {
            const { action, refusal, allow } = secretHold;
            setSecretHold(null);
            void handleCreate({ ...allow, [action]: refusal.fingerprint });
          }}
        />
      )}
    </ModalShell>
  );
}
