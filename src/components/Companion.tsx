import { useEffect, useMemo, useRef, useState } from "react";
import { type WorkspaceMode } from "../lib/modes";
import type { Budget, SpendSnapshot, ProjectInfo, Workspace, Issue, GitStatus } from "../lib/types";
import type { ChangeStats } from "../lib/runChanges";
import { CompanionContext } from "./CompanionContext";
import { CompanionReview } from "./CompanionReview";
import { CompanionHistory, type CompanionHistoryChat } from "./CompanionHistory";
import { CompanionCrewJournal } from "./CompanionCrewJournal";
import { CompanionRun, type CommitsAhead } from "./CompanionRun";
import { CompanionRuns } from "./CompanionRuns";
import { CompanionFoot } from "./CompanionFoot";
import { Button } from "./controls/Button";
import { SketchOffer, useSketchOffer } from "./SketchOffer";
import { WorkContextPanel } from "./WorkContextPanel";
import { ElsewhereFooter } from "./ElsewhereFooter";
import { ElsewhereModal } from "./ElsewhereModal";
import { FadeSwap } from "./primitives/FadeSwap";
import { Reveal } from "./primitives/Reveal";
import { useIssuesStore, useKnownStory } from "../stores/issuesStore";
import { useChatStore } from "../stores/chatStore";
import { useSketchOfferStore } from "../stores/sketchOfferStore";
import { findCrewAgent } from "./chat/CrewCard";

// Stable empties so the selectors never hand React a fresh array per render.
const EMPTY_MESSAGES: never[] = [];
const EMPTY_LIVE: never[] = [];
import { selectElsewhereCount } from "../lib/issueTrackerSelectors";
import { detectTrackerKey } from "../lib/detectIssueKey";

interface ContextProps {
  tokensUsed: number;
  tokensLimit: number;
  unstaged: number;
  toolCalls: number;
  budgets?: Budget[];
  spend?: Record<string, SpendSnapshot>;
  onReviewClick?: () => void;
  onSettingsClick?: () => void;
}

interface HistoryProps {
  chats: CompanionHistoryChat[];
  activeChatId: string | null;
  onSelectChat: (id: string) => void;
  onNewChat: () => void;
  onDeleteChat?: (id: string) => void;
  onRenameChat?: (id: string, title: string) => void;
  onExportChat?: (id: string) => void;
  onPinChat?: (id: string, pinned: boolean) => void;
  streamingChatIds?: string[];
}

interface Props {
  mode: WorkspaceMode;
  workspaceId: string | null;
  contextProps: ContextProps;
  historyProps: HistoryProps;
  workspace: Workspace | null;
  project: ProjectInfo | null;
  issueTrackerConfigured: boolean;
  onBacklogTicketContextMenu?: (issue: Issue, x: number, y: number) => void;
  /** Review-mode context for the companion cockpit (scope, provenance, sync). */
  reviewProps?: { gitStatus: GitStatus | null; workspacePath: string } | null;
  /** Run-mode context for the Changes section: the workspace's git status,
   *  the lines each uncommitted file's working diff adds and removes, and
   *  the commits ahead of the base while the tree is clean. */
  runProps?: { gitStatus: GitStatus | null; changeStats: ChangeStats; ahead: CommitsAhead | null } | null;
  /** Jump to a file in the diff from the companion (a provenance chip in
   *  Review, a changed file in Run). */
  onJumpToFile?: (file: string, line: number | null) => void;
  /** Switch to Review (Run's "Read the diff"). */
  onOpenReview?: () => void;
  /** Collapsed state is owned by the parent (App), mirroring the rail. Folded,
   *  the Companion is gone (Atelier, refined, #1352): its toggle is in the
   *  window bar (and `⌘\\`), so nothing is left standing for it. */
  collapsed: boolean;
  /** Opens the Logbook Room (⌘⇧L) from the mission foot. */
  onOpenLogbook?: () => void;
  /** Name the sketch and make it a project where it is (#1950). Only wired
   *  while the active project is a sketch, so the CTA is hidden elsewhere. */
  onMakeProject?: () => void;
}

export function Companion({
  mode,
  workspaceId,
  contextProps,
  historyProps,
  workspace,
  project,
  issueTrackerConfigured,
  onBacklogTicketContextMenu,
  reviewProps,
  runProps,
  onJumpToFile,
  onOpenReview,
  collapsed,
  onOpenLogbook,
  onMakeProject,
}: Props) {
  const issues = useIssuesStore((s) => s.issues);
  const tracker = useIssuesStore((s) => s.tracker);
  const epiku = tracker === "epiku";
  const [elsewhereOpen, setElsewhereOpen] = useState(false);
  // A chosen sub-agent takes the whole Talk panel — its room, not a card
  // squeezed above the other sections. Only while it still resolves: a focus
  // the thread no longer holds falls back to the sections, never to nothing.
  const crewFocusId = useChatStore((s) => (workspaceId ? s.crewFocusByWs[workspaceId] ?? null : null));
  const crewMessages = useChatStore((s) => (workspaceId ? s.getMessages(workspaceId) : EMPTY_MESSAGES));
  const crewLive = useChatStore((s) => (workspaceId ? s.getLiveTools(workspaceId) : EMPTY_LIVE));
  const crewFocus = useMemo(
    () => !!crewFocusId && findCrewAgent(crewMessages, crewLive, crewFocusId) != null,
    [crewFocusId, crewMessages, crewLive],
  );

  // The elsewhere list is scoped to the current project — never let an
  // open modal survive a project switch and show stale context.
  const projectId = project?.id ?? null;
  useEffect(() => {
    setElsewhereOpen(false);
  }, [projectId]);

  const branch = workspace?.branch ?? "";
  const manualKey = workspace?.linkedIssueKey ?? null;
  const isKnownStory = useKnownStory();
  const detectedKey = detectTrackerKey(branch, tracker, project?.jiraProjectKey ?? null, isKnownStory);
  const activeKey = manualKey ?? detectedKey;
  // Backlog project key: the configured key, else a manually-linked ticket's
  // prefix. A key guessed from an arbitrary branch name is NOT used (C5).
  // Epiku's list is the project's already: no key, no Elsewhere.
  const projectKey = epiku
    ? null
    : project?.jiraProjectKey ?? (manualKey ? manualKey.split("-")[0] : null);
  const elsewhereCount = selectElsewhereCount(issues ?? [], projectKey);

  // Gate: only show Jira panels when tracker is configured AND we have a
  // resolved project key. If projectKey is null, the project is not linked to
  // any Jira project — render nothing Jira-related.
  const showJiraBlock =
    issueTrackerConfigured && workspace !== null && project !== null && (epiku || projectKey !== null);

  // The offer to make a sketch a project (#1950), where Talk's sections are.
  const aside = useRef<HTMLElement | null>(null);
  const sketchId = onMakeProject && mode === "talk" && !crewFocus && !collapsed ? projectId : null;
  const body = useRef<HTMLDivElement | null>(null);
  const offer = useSketchOffer(sketchId, aside, body);
  const footCta = useRef<HTMLButtonElement | null>(null);
  const notNow = (focused: boolean) => {
    if (sketchId) useSketchOfferStore.getState().answer(sketchId);
    if (!focused) return;
    // The keyboard goes where the button went.
    requestAnimationFrame(() => footCta.current?.focus({ preventScroll: true }));
  };

  // ── Folded: nothing. The window bar's toggle and ⌘\\ bring it back. ──
  if (collapsed) return null;

  // ── Expanded panel ──────────────────────────────────────────────
  return (
    <aside
      ref={aside}
      // Flush to the window's right edge, floor to ceiling, on the window's
      // ground — the mirror of the WorkspaceRail. One soft hairline toward
      // the canvas, no radius, no margin (Atelier, refined, #1352).
      className="flex h-full min-h-0 flex-col border-l border-octo-hairline-soft bg-octo-companion"
      aria-label="Companion"
    >
      {/* Header: the panel's name in the label voice. Its toggle is in the
          window bar. */}
      <div className="flex h-9 shrink-0 items-center px-3.5">
        <span className="octo-label">Companion</span>
      </div>

      {/* The sections scroll; the mission foot stays pinned under them. */}
      <div ref={body} data-testid="companion-body" className="flex min-h-0 flex-1 flex-col overflow-y-auto pt-1">
      {showJiraBlock && (
        <>
          <WorkContextPanel
            configured={issueTrackerConfigured}
            projectKey={projectKey}
            wholeBacklog={epiku}
            projectId={projectId}
            defaultCollapsed={mode !== "talk"}
            activeKey={activeKey}
            onTicketContextMenu={onBacklogTicketContextMenu}
          />
          {elsewhereCount > 0 && (
            <ElsewhereFooter count={elsewhereCount} onOpen={() => setElsewhereOpen(true)} />
          )}
        </>
      )}

      {/* Mode-specific content — crossfades (exit 120ms, then enter) when the
          mode changes. The shared header, the work context above and the
          mission foot below stay outside this wrapper so they persist across
          modes. Review mode shows a "change intelligence"
          cockpit (readiness, provenance, branch/publish) — the Changes/Files
          navigator lives on the left and AI review inside the diff, so the
          companion answers the questions those surfaces can't. */}
      <FadeSwap swapKey={mode} className="flex min-h-0 flex-1 flex-col">
        {mode === "talk" && workspaceId && crewFocus && (
          <CompanionCrewJournal workspaceId={workspaceId} />
        )}
        {mode === "talk" && !(workspaceId && crewFocus) && (
          <div className="flex flex-col">
            {/* Two sections, one chrome: the conversations of this workspace,
                and everything about the one on screen (context, cost,
                capabilities, budgets). The mission line is the foot. */}
            <SketchOffer shown={!!projectId && offer.shownFor === projectId} open={offer.open} onMakeProject={onMakeProject} onNotNow={notNow} />
            <CompanionHistory {...historyProps} />
            <CompanionContext
              {...contextProps}
              workspaceId={workspaceId ?? undefined}
              projectId={workspace?.projectId ?? project?.id ?? undefined}
              worktreePath={workspace?.worktreePath ?? undefined}
            />
            {/* It begins a project: the ceremonial casting, one per surface. */}
            {onMakeProject && (
              <Reveal open={!offer.open}>
                <div data-tour="talk-make-project" className="px-3.5 pb-[22px] pt-1">
                  <Button
                    ref={footCta}
                    variant="ceremonial"
                    onClick={onMakeProject}
                    // The Enter still held from "Not now" isn't a press of this.
                    onKeyDown={(e) => e.key === "Enter" && e.repeat && e.preventDefault()}
                    className="w-full"
                  >
                    Make it a project
                  </Button>
                </div>
              </Reveal>
            )}
          </div>
        )}
        {/* Run: what the terminals can't show — the focused agent's context
            and cost, what the sessions changed, the mission it serves. */}
        {mode === "run" && workspaceId && (
          <CompanionRun
            workspaceId={workspaceId}
            workspacePath={workspace?.worktreePath ?? undefined}
            gitStatus={runProps?.gitStatus ?? null}
            changeStats={runProps?.changeStats}
            ahead={runProps?.ahead}
            onJumpToFile={onJumpToFile}
            onReadDiff={onOpenReview}
          />
        )}
        {mode === "review" && workspaceId && reviewProps && (
          <CompanionReview
            workspaceId={workspaceId}
            workspacePath={reviewProps.workspacePath}
            gitStatus={reviewProps.gitStatus}
            onJump={onJumpToFile}
          />
        )}
        {mode === "direct" && workspaceId && (
          <div className="flex min-h-0 flex-1 flex-col">
            <CompanionRuns workspaceId={workspaceId} />
          </div>
        )}
      </FadeSwap>
      </div>

      {/* The mission line, pinned in every mode; it opens the Logbook. */}
      {workspaceId && <CompanionFoot workspaceId={workspaceId} onOpenLogbook={onOpenLogbook} />}

      {showJiraBlock && elsewhereOpen && (
        <ElsewhereModal
          issues={issues ?? []}
          activeProjectKey={projectKey}
          onClose={() => setElsewhereOpen(false)}
        />
      )}
    </aside>
  );
}
