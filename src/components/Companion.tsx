import { useEffect, useMemo, useState } from "react";
import { PanelRightClose, PanelRightOpen } from "lucide-react";
import { type WorkspaceMode } from "../lib/modes";
import type { Budget, SpendSnapshot, ProjectInfo, Workspace, Issue, GitStatus } from "../lib/types";
import type { ChangeStats } from "../lib/runChanges";
import { CompanionContext } from "./CompanionContext";
import { CompanionReview } from "./CompanionReview";
import { CompanionHistory, type CompanionHistoryChat } from "./CompanionHistory";
import { CompanionCrewJournal } from "./CompanionCrewJournal";
import { CompanionRun, type CommitsAhead } from "./CompanionRun";
import { CompanionRuns } from "./CompanionRuns";
import { LogbookCard } from "./LogbookCard";
import { WorkContextPanel } from "./WorkContextPanel";
import { ElsewhereFooter } from "./ElsewhereFooter";
import { ElsewhereModal } from "./ElsewhereModal";
import { FadeSwap } from "./primitives/FadeSwap";
import { useIssuesStore, useKnownStory } from "../stores/issuesStore";
import { useChatStore } from "../stores/chatStore";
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
  onOpenLogbook?: () => void;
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
  /** Collapsed state is owned by the parent (App), mirroring the rail. When
   *  collapsed the companion shrinks to a slim strip carrying only the expand
   *  control — the modes live in the band above the canvas, which stays put
   *  either way, so the strip has nothing else to hold. */
  collapsed: boolean;
  /** Collapsed because Run shows more than one pane, not by the user's choice. */
  foldedForPanes?: boolean;
  onToggleCollapsed: () => void;
  /** Opens the Logbook Room (⌘⇧L) from the Companion Logbook card. */
  onOpenLogbook?: () => void;
  /** Promote a Sketchbook thread to a real project — only wired when the active
   *  project IS the Sketchbook, so the CTA is hidden everywhere else. */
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
  foldedForPanes = false,
  onToggleCollapsed,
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

  // ── Collapsed strip — slim, like the workspace rail ─────────────
  if (collapsed) {
    return (
      <aside
        // Flush to the window's right edge, floor to ceiling — the mirror of
        // the WorkspaceRail. One `border-l` hairline, no radius, no margin.
        className="flex h-full min-h-0 flex-col items-center gap-1 border-l border-octo-hairline bg-octo-panel py-2"
        aria-label="Companion"
      >
        <button
          type="button"
          onClick={onToggleCollapsed}
          aria-label="Expand companion"
          title={foldedForPanes ? "Folded to make room for the panes · ⌘\\" : "Expand companion"}
          className="flex h-7 w-7 items-center justify-center rounded text-octo-mute transition-colors hover:bg-[var(--brass-ghost)] hover:text-octo-brass focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-octo-brass"
        >
          <PanelRightOpen size={16} />
        </button>
      </aside>
    );
  }

  // ── Expanded panel ──────────────────────────────────────────────
  return (
    <aside
      // Flush to the window's right edge, floor to ceiling — the mirror of the
      // WorkspaceRail. One `border-l` hairline, no radius, no margin, so the
      // app reads as three columns with two hairlines rather than a canvas
      // with a card floating beside it.
      className="flex h-full min-h-0 flex-col overflow-y-auto border-l border-octo-hairline bg-octo-panel"
      aria-label="Companion"
    >
      {/* Header: the panel's name and its collapse control. The mode switcher
          used to live here; it now has a band of its own above the canvas. */}
      <div className="flex items-center gap-1 border-b border-octo-hairline px-3 py-2">
        <span className="min-w-0 flex-1 truncate font-mono text-[10px] uppercase tracking-[0.25em] text-octo-mute">
          Companion
        </span>
        <button
          type="button"
          onClick={onToggleCollapsed}
          aria-label="Collapse companion"
          title="Collapse companion"
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded text-octo-mute transition-colors hover:bg-[var(--brass-ghost)] hover:text-octo-brass focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-octo-brass"
        >
          <PanelRightClose size={16} />
        </button>
      </div>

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
          mode changes, following the band's gliding brass indicator. The
          shared header and Jira block above stay outside this wrapper so they
          persist across modes. Review mode shows a "change intelligence"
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
                and everything about the one on screen (context, cost, the
                mission line, capabilities, budgets). */}
            <CompanionHistory {...historyProps} />
            <CompanionContext
              {...contextProps}
              workspaceId={workspaceId ?? undefined}
              projectId={workspace?.projectId ?? project?.id ?? undefined}
              worktreePath={workspace?.worktreePath ?? undefined}
              onOpenLogbook={onOpenLogbook}
            />
            {onMakeProject && (
              <div className="border-t border-octo-hairline px-3 py-3">
                <button
                  type="button"
                  onClick={onMakeProject}
                  title="Turn this sketch into a real project — a crew builds it from here"
                  className="w-full rounded-md px-3 py-2 font-serif text-[13px] text-octo-brass transition-colors duration-[180ms] hover:text-octo-brass-hi"
                  style={{ background: "var(--brass-ghost)", border: "1px solid var(--brass-dim)" }}
                >
                  Make it a project
                </button>
              </div>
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
            onOpenLogbook={onOpenLogbook}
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
            <LogbookCard workspaceId={workspaceId} onOpenRoom={onOpenLogbook} />
          </div>
        )}
      </FadeSwap>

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
