import { useEffect, useRef, useState, useCallback, useMemo } from "react";
import { WelcomeScreen } from "./components/WelcomeScreen";
import { NewProjectFlow } from "./components/NewProjectFlow";
import { WorkspaceRail } from "./components/WorkspaceRail";
import { PerfMonitorBar } from "./components/PerfMonitorBar";
import { WindowBar, type ModeAction } from "./components/WindowBar";
import { FileUp, MessageSquarePlus } from "lucide-react";
import { tourId } from "./lib/tour/ids";
import { useScratchpadStore } from "./stores/scratchpadStore";
import { usePerfStore } from "./stores/perfStore";
import { ContextHeader } from "./components/ContextHeader";
import { Companion } from "./components/Companion";
import { WorkspaceCustomizeMenu } from "./components/WorkspaceCustomizeMenu";
import { MissionCreator } from "./components/MissionCreator";
import { WorkspaceContextMenu } from "./components/WorkspaceContextMenu";
import { RenameDialog } from "./components/RenameDialog";
import { StartsAfterDialog } from "./components/StartsAfterDialog";
import { ProjectContextMenu } from "./components/ProjectContextMenu";
import { ProjectCustomizeMenu } from "./components/ProjectCustomizeMenu";
import { ArchivedWorkspacesModal } from "./components/ArchivedWorkspacesModal";
import { ModalShell, isModalOpen } from "./components/ModalShell";
import { JiraTicketPickerModal } from "./components/JiraTicketPickerModal";
import { JiraProjectKeyModal } from "./components/JiraProjectKeyModal";
import { ConfirmDialog } from "./components/ConfirmDialog";
import { DeleteProjectDialog } from "./components/DeleteProjectDialog";
import { MakeProjectDialog } from "./components/MakeProjectDialog";
import { formatBytes } from "./lib/formatBytes";
import { formatUsd } from "./lib/cost";
import { capSentence, msUntilNextLocalMidnight } from "./lib/budgetCaps";
import { BacklogRowContextMenu } from "./components/BacklogRowContextMenu";
import { ProjectPickerModal } from "./components/ProjectPickerModal";
import { ExistingWorkspaceAlertModal } from "./components/ExistingWorkspaceAlertModal";
import { EmptyProjectState } from "./components/EmptyProjectState";
import { ChatView } from "./components/ChatView";
import { TalkSeat } from "./components/chat/TalkSeat";
import { ReviewSidebar } from "./components/ReviewSidebar";
import { EditorWithPreview } from "./components/editor/EditorWithPreview";
import { EditorTabs } from "./components/EditorTabs";
import { EditorBreadcrumb } from "./components/EditorBreadcrumb";
import { ReviewCanvas, type ReviewViewMode } from "./components/ReviewCanvas";
import { DirectCanvas } from "./components/DirectCanvas";
import { ModeOverlay } from "./components/ModeOverlay";
import { useReviewPrefs } from "./stores/reviewPrefsStore";
import { useWorkspacePrefs } from "./stores/workspacePrefsStore";
import { CanvasSplit } from "./components/CanvasSplit";
import { useEditorStore } from "./stores/editorStore";
import { useAttentionStore } from "./stores/attentionStore";
import { usePrStore } from "./stores/prStore";
import { useStackStore } from "./stores/stackStore";
import { PrComposer } from "./components/PrComposer";
import { focus as focusGlobal } from "./lib/focus";
import { TerminalPane } from "./components/TerminalPane";
import { TerminalHost } from "./components/TerminalHost";
import { RunCard } from "./components/run/RunCard";
import { RunEmptyState } from "./components/run/RunEmptyState";
import { SessionSwitcher } from "./components/run/SessionSwitcher";
import { openBesideShortcut } from "./components/run/openBeside";
import { ConversationSwitcher } from "./components/chat/ConversationSwitcher";
import { focusOldestCard } from "./components/chat/ApprovalCard";
import { ReviewTail } from "./components/ReviewTail";
import { CommandPalette } from "./components/CommandPalette";
import { WorkspaceSearchPalette } from "./components/WorkspaceSearchPalette";
import { ToastContainer, pushToast } from "./components/Toasts";
import { UpgradeSheet } from "./components/UpgradeSheet";
import { HistorySheet } from "./components/HistorySheet";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { CompanionDock } from "./components/CompanionDock";
import { useHistoryStore } from "./stores/historyStore";
import { useUpgradeStore } from "./stores/upgradeStore";
import { useWhatsNewStore } from "./stores/whatsNewStore";
import { MissionControl } from "./components/MissionControl";
import { LogbookRoom } from "./components/LogbookRoom";
import { FirstRunInvite } from "./components/FirstRunInvite";
import { useFirstRunStore, crewProviderReady } from "./stores/firstRunStore";
import { connectionPrefill } from "./stores/connectionStore";
import { initCrewNotifications } from "./lib/crewNotifications";
import { initGenesisRename } from "./lib/genesisRename";
import { resolveHelperModel } from "./lib/helperModels";
import type { GenesisStart } from "./lib/genesis";
import { beginSketchTalk, offerUnsentWords } from "./lib/sketch";
import { FIRST_BUILD_PIPELINE } from "./lib/firstBuild";
import { useSyncPrefsStore } from "./stores/syncPrefsStore";
import { runSyncBackfill } from "./lib/syncBackfill";
import { useEntitlementStore } from "./stores/entitlementStore";
import { UpdateNotifier } from "./components/UpdateNotifier";
import { WhatsNewHost } from "./components/WhatsNewHost";
import { CrewImportHost } from "./components/CrewImportSheet";
import { useCrewImportStore } from "./stores/crewImportStore";
import { OpenItHost } from "./components/OpenItDialog";
import { useRunRecipeStore } from "./stores/runRecipeStore";
import { Settings } from "./components/Settings";
import { useProjectStore } from "./stores/projectStore";
import type { TemplateChoice } from "./lib/projectTemplate";
import { useCollisionStore } from "./stores/collisionStore";
import { useWorkspaceStore } from "./stores/workspaceStore";
import { useMissionsStore } from "./stores/missionsStore";
import { setPrerequisiteOpener, usePrerequisitesStore } from "./stores/prerequisitesStore";
import { useThemeStore } from "./stores/themeStore";
import { useTokenStore } from "./stores/tokenStore";
import { useTerminalsStore, type TerminalState } from "./stores/terminalsStore";
import { focus as focusPane, step as stepLayout, tabOrder, useTerminalLayoutStore } from "./stores/terminalLayoutStore";
import { useTerminalSlotsStore } from "./stores/terminalSlotsStore";
import { useChatStore, workingTalkWorkspaces } from "./stores/chatStore";
import { usePermissionModeStore } from "./stores/permissionModeStore";
import type { PermissionMode } from "./lib/permissionModes";
import { useRunsStore } from "./stores/runsStore";
import { usePipelineStore } from "./stores/pipelineStore";
import { useShallow } from "zustand/react/shallow";
import { hasActiveDirectRun } from "./lib/runningWorkspaces";
import { useBudgetsStore } from "./stores/budgetsStore";
import type { ProjectGroup } from "./components/WorkspaceRail";
import { useGroupsStore } from "./stores/groupsStore";
import { layoutProjects, missionGroupsOf, projectGroupsOf, stepInRail } from "./lib/railGroups";
import { holdMissionRowFocus, holdProjectLineFocus } from "./lib/railFocus";
import {
  createMissionGroup,
  revealGroup,
  createProjectGroup,
  moveMissionToGroup,
  moveProjectToGroup,
} from "./lib/groupActions";
import type { Group } from "./lib/types";
import { modKeyLabel } from "./lib/platform";
import { listen } from "@tauri-apps/api/event";
import { deriveChatTitle, deriveChatMeta, formatRelTime, isPlaceholderTitle } from "./lib/chatTitle";
import { titleFailureToast } from "./lib/chatTitleGen";
import type { ModelWithProvider } from "./lib/types";
import type { SettingsTab } from "./lib/settingsTabs";
import { resolveMonogram, storedTint } from "./lib/monogram";
import { saveProjectCustomization } from "./lib/projectCustomization";
import { type WorkspaceMode } from "./lib/modes";
import { useGlobalShortcuts, type ShortcutContext } from "./hooks/useGlobalShortcuts";
import { useCompanionFold } from "./hooks/useCompanionFold";
import { useFoldSettle } from "./hooks/useFoldSettle";
import { NAVIGATE_EVENT, type NavigateDetail } from "./lib/tour/surfaces";
import { diffStat, modeMetaLabel, reviewTailParts, runTailState } from "./lib/modeMeta";
import { diffFileCount, isDiffTruncated, resolveReviewSource, reviewErrorAfterThrow } from "./lib/reviewSource";
import {
  gitStatusSig,
  NO_CHANGE_STATS,
  runChangesReader,
  runChangesTick,
  type ChangeStats,
  type CommitsAhead,
} from "./lib/runChanges";
import { refetchForWorkspace } from "./lib/workspaceRefetch";
import { useReviewSource } from "./stores/reviewSourceStore";
import { useTurnDiff } from "./hooks/useTurnDiff";
import { useWorkspaceListeners } from "./hooks/useWorkspaceListeners";
import { useHandoffOnOpen, useHandoffWatch } from "./hooks/useHandoffs";
import { useHandoffStore } from "./stores/handoffStore";
import type { WaitingItem } from "./lib/handoffs";
import { openServed } from "./lib/served";
import { useReviewDefaultPin, type ReviewAnswers } from "./hooks/useReviewDefaultPin";
import { shouldClearAttention } from "./lib/attentionFocus";
import { resolveWorkspaceTarget } from "./lib/workspaceTarget";
import { ipc, type EpikuHandoff, type HandoffChanged, type HandoffWorkspace, type OpenInWorkspacePayload, type OpenRunPayload, type OpenTalkPayload } from "./lib/ipc";
import { noticeUnreadableSettings } from "./lib/settingsNotice";
import { copyToClipboard } from "./lib/clipboard";
import { conversationToMarkdown } from "./lib/exportConversation";
import type { GitStatus, TintName, Issue, ProjectInfo, Pr, Workspace, EpikuConfigView } from "./lib/types";
import { archivableMissions, archiveMergedBody, runStatesByWs } from "./lib/railState";
import { archiveMergedMissions } from "./lib/archiveMerged";
import { prefillFixChecks } from "./lib/fixChecks";
import { isKnownStory, useIssuesStore } from "./stores/issuesStore";
import { epikuTicketTarget, pickerCandidates, ticketCreateRoute, ticketNoun, type TicketWizardTarget } from "./lib/issueTrackerSelectors";
import { detectIssueKey, detectTrackerKey } from "./lib/detectIssueKey";
import { DIFF_ARRIVAL_WAIT_MS, revealDiffTargetWhenReady, stripDiffPrefix } from "./lib/diffJump";
import { errorText, firstLineOf } from "./lib/statusReport";


type AppView = "project" | "new-project";

/** What the group menus' selectors return while no menu is open. */
const NO_GROUPS: Group[] = [];

// Workspace ids whose terminal hydration is currently in flight. Guards the
// "auto-create Main when empty" branch against double-creation: StrictMode's
// double-effect (and fast A→B→A switches) can resolve two loadTerminals()
// calls that BOTH see an empty list and both create. Module-level so the
// guard survives remounts of <App>.
const terminalInitInFlight = new Set<string>();

/** The crews, read first when nothing has asked for them yet. */
async function loadedPipelines() {
  if (usePipelineStore.getState().pipelines.length === 0) await usePipelineStore.getState().load();
  return usePipelineStore.getState().pipelines;
}

function App() {
  const project = useProjectStore((s) => s.current);
  const loadTheme = useThemeStore((s) => s.load);
  const refreshTokens = useTokenStore((s) => s.refresh);
  // Narrow per-field selectors (codebase norm) — a bare `useStore()` call
  // subscribes App to EVERY store change and re-renders the whole shell.
  const loadBudgets = useBudgetsStore((s) => s.loadAll);
  const refreshAllSpend = useBudgetsStore((s) => s.refreshAllSpend);
  const budgets = useBudgetsStore((s) => s.budgets);
  const spend = useBudgetsStore((s) => s.spend);
  const workspaces = useWorkspaceStore((s) => s.workspaces);
  const activeWorkspaceId = useWorkspaceStore((s) => s.activeId);
  const loadWorkspaces = useWorkspaceStore((s) => s.load);
  const loadAllWorkspaces = useWorkspaceStore((s) => s.loadAllWorkspaces);
  const updateCustomization = useWorkspaceStore((s) => s.updateCustomization);
  const selectWorkspace = useWorkspaceStore((s) => s.select);
  const rememberActiveForProject = useWorkspaceStore((s) => s.rememberActiveForProject);
  const healActiveForProject = useWorkspaceStore((s) => s.healActiveForProject);
  const removeWorkspace = useWorkspaceStore((s) => s.remove);
  const workspacesByProjectId = useWorkspaceStore((s) => s.workspacesByProjectId);
  const lastActiveByProject = useWorkspaceStore((s) => s.lastActiveByProject);
  const pruneProject = useWorkspaceStore((s) => s.pruneProject);
  const gitSummaryByWs = useWorkspaceStore((s) => s.gitSummaryByWs);
  const loadGitSummaries = useWorkspaceStore((s) => s.loadGitSummaries);
  const prByWs = useWorkspaceStore((s) => s.prByWs);
  const loadProjectPrs = useWorkspaceStore((s) => s.loadProjectPrs);
  const mergedPrByWs = useWorkspaceStore((s) => s.mergedPrByWs);
  // The active mission's intent, derived from the active workspace (missions are
  // 1:1 with code workspaces). Drives the ContextHeader intent chip.
  const activeMissionIntent = useMissionsStore((s) =>
    activeWorkspaceId ? s.missionByWorkspaceId[activeWorkspaceId]?.intent ?? null : null,
  );
  // Drive the ContextHeader sandbox (Shield) toggle (#1230).
  const activeMissionId = useMissionsStore((s) =>
    activeWorkspaceId ? s.missionByWorkspaceId[activeWorkspaceId]?.id ?? null : null,
  );
  const activeMissionExecIsolation = useMissionsStore((s) =>
    activeWorkspaceId ? s.missionByWorkspaceId[activeWorkspaceId]?.execIsolation ?? null : null,
  );
  const activeMissionGitIsolation = useMissionsStore((s) =>
    activeWorkspaceId ? s.missionByWorkspaceId[activeWorkspaceId]?.gitIsolation ?? null : null,
  );

  // Per-workspace "actively processing" signal for the rail's marching bar.
  // Each selector derives the SET of workspaces with live activity and is
  // shallow-compared, so a DIRECT run's frequent cost ticks (which mutate
  // runsByWs) don't re-render the shell unless the running set actually changes.
  //
  // RUN/terminal uses `TerminalState.busy` — the daemon's foreground signal
  // ("a non-shell command owns the PTY"), NOT `running` (= shell session alive,
  // which would mark the bar forever for any open terminal).
  // A turn parked on an approval card isn't working: it waits on you, so the
  // rail shows the workspace's needs-you flag instead of the marching edge.
  const chatRunningIds = useChatStore(
    useShallow((s) => workingTalkWorkspaces(s.streamingByWs, s.pendingApprovalsByWs)),
  );
  const directRunningIds = useRunsStore(
    useShallow((s) => Object.keys(s.runsByWs).filter((id) => hasActiveDirectRun(s.runsByWs[id]))),
  );
  const loadActiveRuns = useRunsStore((s) => s.loadActiveRuns);
  // What each mission's crews say (#963), for "Archive merged missions…".
  const runStateByWs = useRunsStore(useShallow((s) => runStatesByWs(s.runsByWs)));
  // Hydrate the global runs tray on launch — surfaces background (running/paused)
  // runs in workspaces not opened this session. Live events keep it fresh after.
  useEffect(() => {
    void loadActiveRuns();
    // Runs that settled while the app was closed join Mission Control's
    // Settled band ("While you were away"), once per session.
    void useRunsStore.getState().loadSettledWhileAway();
    // One-shot first-run invite eligibility (all-time backend count; the
    // persisted dismissed flag short-circuits inside the store).
    void useFirstRunStore.getState().checkEligibility();
    // Crew notifications — a native ping when a crew gates/finishes while
    // the window is unfocused (the fleet's unattended-operation contract).
    initCrewNotifications();
    // Post-build rename: a one-shot suggestion after a genesis project's first
    // crew ships (the built thing knows what it is).
    initGenesisRename();
    // Look up the helper models once, so new builder stages and the AI review
    // default use the builtin lineup's ids.
    void resolveHelperModel("review");
    void resolveHelperModel("fast");
  }, [loadActiveRuns]);

  // Cloud sync is OPT-IN (Settings › Account › Sync; both off by default).
  // Load the two opt-ins once; the effects below only fire while BOTH the
  // entitlement and the user's toggle are on — so turning a toggle on runs the
  // same one-shot backfill a Pro user gets on launch, and with it off nothing
  // is sent or fetched (the Rust core re-checks before every request).
  useEffect(() => {
    void useSyncPrefsStore.getState().load();
  }, []);

  // Cross-machine run history (Pro-real Part B): backfill this machine's runs
  // + pull the full history so the History sheet opens populated. Runs when
  // entitled-and-opted-in flips true (on load, after an upgrade, or the moment
  // the user turns history sync on). Best-effort/silent.
  const historySyncEntitled = useEntitlementStore((s) =>
    s.entitlement.features.includes("history.sync"),
  );
  const historySyncOn = useSyncPrefsStore((s) => s.historySync);
  useEffect(() => {
    if (!historySyncEntitled || !historySyncOn) return;
    // Toast the outcome only for the first backfill after the user turned it on.
    const announce = useSyncPrefsStore.getState().consumeJustEnabled("history");
    void runSyncBackfill("history", { announce });
  }, [historySyncEntitled, historySyncOn]);

  // Library sync (Pro, opt-in): heal-push the whole custom library, pull +
  // merge the other machines' edits (per-item LWW), and refresh the stores
  // that render it. Best-effort and silent — offline just means the library
  // syncs on a later launch.
  const librarySyncEntitled = useEntitlementStore((s) =>
    s.entitlement.features.includes("library.sync"),
  );
  const librarySyncOn = useSyncPrefsStore((s) => s.librarySync);
  useEffect(() => {
    if (!librarySyncEntitled || !librarySyncOn) return;
    const announce = useSyncPrefsStore.getState().consumeJustEnabled("library");
    void runSyncBackfill("library", { announce });
  }, [librarySyncEntitled, librarySyncOn]);
  const terminalBusyIds = useTerminalsStore(
    useShallow((s) =>
      Object.keys(s.terminalsByWs).filter((id) => (s.terminalsByWs[id] ?? []).some((t) => t.busy)),
    ),
  );
  // Workspaces with a live `$`-direct process (promoted long command) — these
  // clear streamingByWs the moment they promote, so the rail would otherwise
  // show idle while a dev server / build streams in the pinned terminal.
  const shellLiveIds = useChatStore(
    useShallow((s) => [...new Set(Object.values(s.liveProcessByThread).map((p) => p.workspaceId))]),
  );
  const runningByWs = useMemo(() => {
    const out: Record<string, boolean> = {};
    for (const id of chatRunningIds) out[id] = true;
    for (const id of directRunningIds) out[id] = true;
    for (const id of terminalBusyIds) out[id] = true;
    for (const id of shellLiveIds) out[id] = true;
    return out;
  }, [chatRunningIds, directRunningIds, terminalBusyIds, shellLiveIds]);

  const [appView, setAppView] = useState<AppView>("project");

  // Per-workspace state — modes. (Conversation threads now live in chatStore:
  // threadsByWs / activeThreadByWs, persisted in the DB via real chat_threads.)
  const [modePerWorkspace, setModePerWorkspace] = useState<Record<string, WorkspaceMode>>({});

  // Terminal store selectors.
  // Important: always call the store's getTerminals/getActiveId selectors with
  // a non-null key — those return stable references (EMPTY_TERMINALS constant
  // or null) when the workspace is unknown. Using an inline `[]` fallback here
  // would create a fresh array each render and trigger an infinite re-render
  // loop (React error #185), the same trap that bit chatStore historically.
  const terminals = useTerminalsStore((s) => s.getTerminals(activeWorkspaceId ?? ""));
  const activeTerminalId = useTerminalsStore((s) => s.getActiveId(activeWorkspaceId ?? ""));
  const terminalsByWs = useTerminalsStore((s) => s.terminalsByWs);
  const loadTerminals = useTerminalsStore((s) => s.loadTerminals);
  const createTerminal = useTerminalsStore((s) => s.createTerminal);
  const markRunning = useTerminalsStore((s) => s.markRunning);
  const markFailed = useTerminalsStore((s) => s.markFailed);
  const markStarted = useTerminalsStore((s) => s.markStarted);
  const setActiveTerminal = useTerminalsStore((s) => s.setActive);
  // Every (workspace, terminal) pair, by id, so the TerminalHost can mount
  // every TerminalPane simultaneously. This is the only way to keep PTYs and
  // their xterm scrollback alive across workspace switches — if we only
  // rendered the active workspace's panes, switching would unmount the
  // previous workspace's panes and their cleanup would kill the PTYs.
  const allTerminalRefs = useMemo(() => {
    const byId = new Map<string, TerminalState & { workspaceId: string }>();
    for (const [wsId, ts] of Object.entries(terminalsByWs)) {
      for (const t of ts) byId.set(t.id, { ...t, workspaceId: wsId });
    }
    return byId;
  }, [terminalsByWs]);
  const allTerminalIds = useMemo(() => [...allTerminalRefs.keys()], [allTerminalRefs]);

  // Project store — for switcher
  const recentProjects = useProjectStore((s) => s.recent);
  const loadRecentProjects = useProjectStore((s) => s.loadRecent);
  const closedProjects = useProjectStore((s) => s.closed);
  const loadClosedProjects = useProjectStore((s) => s.loadClosed);
  const closeProjectAction = useProjectStore((s) => s.closeProject);
  const reopenProjectAction = useProjectStore((s) => s.reopenProject);
  const setProjectPinnedAction = useProjectStore((s) => s.setPinned);
  const storeProjectOrder = useProjectStore((s) => s.setOrder);
  // A refused reorder is already undone in the store: say so.
  const setProjectOrderAction = (ids: string[]) =>
    storeProjectOrder(ids).catch(() =>
      pushToast({ level: "error", title: "Couldn't reorder the projects", body: "Your rail is back as it was." }),
    );
  const openProject = useProjectStore((s) => s.open);
  const getLastOpenedPath = useProjectStore((s) => s.getLastOpenedPath);
  const saveLastOpenedPath = useProjectStore((s) => s.saveLastOpenedPath);

  // Helper to find a project by ID
  const getProjectById = useCallback((projectId: string) => {
    if (project?.id === projectId) return project;
    return recentProjects.find(p => p.id === projectId) ?? null;
  }, [project, recentProjects]);

  // ── Companion resize ─────────────────────────────────────────────
  // The Companion's width persists in localStorage so a workspace's
  // back-and-forth Talk → Run keeps the user's chosen width. Min/max
  // bounds keep the layout sane: < 280 starves the active-ticket meta
  // line; > 600 starves the canvas.
  const COMPANION_DEFAULT_WIDTH = 312;
  const COMPANION_MIN_WIDTH = 280;
  const COMPANION_MAX_WIDTH = 600;
  // Folded, the Companion takes no width at all (Atelier, refined, #1352): its
  // toggle is in the window bar, so no strip is left standing for it.
  const COMPANION_COLLAPSED_WIDTH = 0;
  const [isCompanionCollapsed, setIsCompanionCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem("companionCollapsed") === "1";
    } catch {
      return false;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem("companionCollapsed", isCompanionCollapsed ? "1" : "0");
    } catch {
      /* storage unavailable — keep the in-memory value */
    }
  }, [isCompanionCollapsed]);
  const [companionWidth, setCompanionWidth] = useState<number>(() => {
    const stored = typeof window !== "undefined" ? localStorage.getItem("companionWidth") : null;
    const parsed = stored ? parseInt(stored, 10) : NaN;
    if (Number.isFinite(parsed)) {
      return Math.max(COMPANION_MIN_WIDTH, Math.min(COMPANION_MAX_WIDTH, parsed));
    }
    return COMPANION_DEFAULT_WIDTH;
  });
  const [companionResizing, setCompanionResizing] = useState(false);
  useEffect(() => {
    localStorage.setItem("companionWidth", String(companionWidth));
  }, [companionWidth]);
  function startCompanionResize(e: React.MouseEvent) {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = companionWidth;
    setCompanionResizing(true);
    const onMove = (ev: MouseEvent) => {
      // Companion is on the right; moving the cursor LEFT widens it.
      const dx = startX - ev.clientX;
      const next = Math.max(
        COMPANION_MIN_WIDTH,
        Math.min(COMPANION_MAX_WIDTH, startWidth + dx),
      );
      setCompanionWidth(next);
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
      setCompanionResizing(false);
    };
    document.body.style.userSelect = "none";
    document.body.style.cursor = "col-resize";
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }
  function resetCompanionWidth() {
    setCompanionWidth(COMPANION_DEFAULT_WIDTH);
  }

  // Scratchpad toggle exposed to the window bar (and any future top-level call site).
  const toggleScratchpad = useScratchpadStore((s) => s.toggleOpen);

  // Workspace rail collapsed state. State is owned here so the collapse
  // toggle can live in the footer (PerfMonitorBar) while still driving the
  // rail's width — see WorkspaceRail.isCollapsed and PerfMonitorBar.onToggleRail.
  const [isRailCollapsed, setIsRailCollapsed] = useState(false);

  // Overlay/menu state
  const [settingsTab, setSettingsTab] = useState<SettingsTab | null>(null);
  // A section Settings brings into view on open: Talk's "Raise the cap" and
  // the Companion's budget rows open Settings › Usage at Budgets.
  const [settingsFocus, setSettingsFocus] = useState<"budgets" | null>(null);
  const openBudgetsSettings = useCallback(() => {
    setSettingsFocus("budgets");
    setSettingsTab("usage");
  }, []);
  const [missionControlOpen, setMissionControlOpen] = useState(false);
  const [logbookOpen, setLogbookOpen] = useState(false);
  const [showPalette, setShowPalette] = useState(false);
  const [showSearch, setShowSearch] = useState(false);
  const [searchMode, setSearchMode] = useState<"files" | "text">("files");
  const [showCreator, setShowCreator] = useState(false);
  const [creatorProjectId, setCreatorProjectId] = useState<string | null>(null);
  // Set when the creator was opened from a mission group's "+": the new
  // mission joins that group.
  const [creatorGroupId, setCreatorGroupId] = useState<string | null>(null);
  const [customizingWorkspaceId, setCustomizingWorkspaceId] = useState<string | null>(null);
  const [renamingWorkspace, setRenamingWorkspace] = useState<{ id: string; name: string } | null>(null);
  // "Start after…" (#960): the mission whose wait the dialog edits.
  const [startsAfterFor, setStartsAfterFor] = useState<string | null>(null);
  // When the user opens NewProjectFlow from the switcher (not from the welcome
  // screen), we render it as an overlay on top of the current project — the
  // !project early-return path doesn't fire and the create/clone form needs to
  // live somewhere else.
  const [showAddProject, setShowAddProject] = useState(false);
  // Context menu: which workspace and where
  const [contextMenu, setContextMenu] = useState<{
    workspaceId: string;
    x: number;
    y: number;
    /** Opened with ⇧F10 / the context-menu key on the rail row. */
    fromKeyboard?: boolean;
  } | null>(null);
  // A mission menu the keyboard opened gives its row the focus back when it
  // closes, whichever action closed it (held, not only set: "Move to group"
  // renders the row under another parent). A dialog an action opened keeps
  // the focus it took (`holdMissionRowFocus` only fills a lost focus).
  const keyboardMenuFor = useRef<string | null>(null);
  useEffect(() => {
    if (contextMenu) {
      keyboardMenuFor.current = contextMenu.fromKeyboard ? contextMenu.workspaceId : null;
      return;
    }
    const closing = keyboardMenuFor.current;
    keyboardMenuFor.current = null;
    if (closing) holdMissionRowFocus(closing);
  }, [contextMenu]);
  // The open mission menu lists its project's groups ("Move to group"). The
  // selector is that narrow on purpose: with no menu open it returns one
  // constant, so a group change elsewhere never re-renders the whole shell.
  const contextMenuProjectId = useMemo(() => {
    if (!contextMenu) return null;
    for (const list of Object.values(workspacesByProjectId)) {
      const hit = list.find((w) => w.id === contextMenu.workspaceId);
      if (hit) return hit.projectId;
    }
    return null;
  }, [contextMenu, workspacesByProjectId]);
  const contextMenuGroups = useGroupsStore(
    useShallow((s) => (contextMenuProjectId ? missionGroupsOf(s.groups, contextMenuProjectId) : NO_GROUPS)),
  );
  // Jira ticket picker modal (from workspace context menu)
  const [jiraTicketPickerOpen, setJiraTicketPickerOpen] = useState<{ workspaceId: string; mode: "link" | "change" } | null>(null);
  // Issue tracking modal (from project context menu): the tracker choice and
  // Jira key; Epiku's saved connection is read when it opens.
  const [jiraProjectKeyEditorOpen, setJiraProjectKeyEditorOpen] = useState<{ projectId: string } | null>(null);
  const [epikuSettings, setEpikuSettings] = useState<EpikuConfigView | null>(null);
  // Pending delete confirmation
  const [deletingWorkspaceId, setDeletingWorkspaceId] = useState<string | null>(null);
  // Inline workspace creator shown from the empty-project state.
  const [showInlineCreator, setShowInlineCreator] = useState(false);
  // Project customization state
  const [showProjectCustomizer, setShowProjectCustomizer] = useState(false);
  const [customizingProjectId, setCustomizingProjectId] = useState<string | null>(null);
  const [deletingProjectId, setDeletingProjectId] = useState<string | null>(null);
  const [projectContextMenu, setProjectContextMenu] = useState<{
    projectId: string;
    x: number;
    y: number;
    /** Opened with ⇧F10 or the context-menu key: the project line gets the
     *  focus back when the menu closes. */
    fromKeyboard?: boolean;
  } | null>(null);
  // The open project menu lists the project groups ("Move to group"). Narrow
  // on purpose, like `contextMenuGroups`: one constant while no menu is open.
  const projectMenuOpen = projectContextMenu !== null;
  const projectScopeGroups = useGroupsStore(
    useShallow((s) => (projectMenuOpen ? projectGroupsOf(s.groups) : NO_GROUPS)),
  );
  const [archivedForProject, setArchivedForProject] = useState<{ id: string; name: string; path: string } | null>(null);
  // "Archive merged missions…" (#963): the missions it lists, until confirmed.
  // `localFiles`: what the confirm named, the only local files it may delete.
  const [archivingMerged, setArchivingMerged] = useState<{
    projectId: string;
    path: string;
    missions: Workspace[];
    localFiles: Record<string, string[]>;
  } | null>(null);
  // Counter to trigger re-renders when project customizations change
  const [projectCustomizationsVersion, setProjectCustomizationsVersion] = useState(0);

  // ── Backlog ticket → create workspace orchestration ──
  const [backlogTicketMenu, setBacklogTicketMenu] = useState<{ issue: Issue; x: number; y: number } | null>(null);
  const [existingWsAlert, setExistingWsAlert] = useState<{ ticketKey: string; summary: string; existingName: string; epiku: TicketWizardTarget | null } | null>(null);
  const [projectPickerForTicket, setProjectPickerForTicket] = useState<{ ticketKey: string; summary: string; candidates: ProjectInfo[]; initialIntent?: "test" } | null>(null);
  const [creatorForTicket, setCreatorForTicket] = useState<{ projectId: string; projectPath: string; initialTask: string; linkIssueKeyOnCreate: string; initialIntent?: "test" } | null>(null);

  // Git status + diff (refreshed on workspace change)
  const [gitStatus, setGitStatus] = useState<GitStatus | null>(null);
  const [gitDiff, setGitDiff] = useState<string>("");
  // The workspace `gitDiff` was fetched for; null while none is (a switch
  // with its fetch in flight, or outside Review, where no diff is read). Lets
  // Review's open comment draft wait instead of being read against another
  // workspace's diff (#1051).
  const [gitDiffWs, setGitDiffWs] = useState<string | null>(null);
  // The Ignore whitespace option `gitDiff` was read with: right after the
  // toggle the pref has its new value while the diff is still the old one,
  // so Review's cards for files with no lines wait for the new read (#1407).
  const [gitDiffIgnoreWs, setGitDiffIgnoreWs] = useState(false);
  // Review's working diff couldn't be read (git failed or timed out), and a
  // way to read it again (#1352: the canvas says so instead of "nothing to
  // review"). Bumping the nonce re-runs the refresh effect at once.
  const [reviewDiffError, setReviewDiffError] = useState<string | null>(null);
  const [reviewRetry, setReviewRetry] = useState(0);
  // Lines added and removed per uncommitted file, for Run's Companion
  // (Changes). Counted from the working diff the poll below reads while that
  // panel is open in Run; the diff itself is not kept, so the Review canvas
  // (mounted but hidden outside Review) never renders it.
  const [runChangeStats, setRunChangeStats] = useState<ChangeStats>(NO_CHANGE_STATS);
  // Commits since the base, for the same panel's clean state. Only the count
  // and its base: the committed diff is Review's, and never reaches the
  // store (and so the hidden Review canvas) from Run.
  const [runAhead, setRunAhead] = useState<CommitsAhead | null>(null);
  // Live for the shortcut table, which doesn't re-register on every status poll.
  const gitStatusRef = useRef<GitStatus | null>(null);
  gitStatusRef.current = gitStatus;
  // The git status and committed answer one Review refresh fetched together,
  // tagged with their workspace (#903). Only Review's refresh sets it; a
  // workspace switch or leaving Review drops it, so it is always fresh for
  // this visit. It feeds the default-source pin, never the display.
  const [reviewAnswers, setReviewAnswers] = useState<ReviewAnswers | null>(null);
  // Per-workspace cache of the most recently fetched PR (or null when there
  // isn't one). Keyed by workspace id so switching back to a workspace
  // doesn't flicker until the next refresh; lives in prStore so a PR opened
  // from Review shows on the chip at once.
  const openPrByWs = usePrStore((s) => s.byWorkspace);
  const prComposerFor = usePrStore((s) => s.composerFor);

  // Layout version (forces TerminalPane fit-resize when sidebar/companion toggle)
  const layoutVersionRef = useRef(0);
  const gitSigRef = useRef<string>("");
  const gitDiffRef = useRef<string>("");
  const [layoutVersion, setLayoutVersion] = useState(0);
  const bumpLayout = useCallback(() => {
    layoutVersionRef.current += 1;
    setLayoutVersion(layoutVersionRef.current);
  }, []);

  // ── Startup toast: count restored terminal sessions ──
  // We only fire this once per Octopush lifetime, not on every re-render.
  const restoredToastFiredRef = useRef(false);
  useEffect(() => {
    if (restoredToastFiredRef.current) return;
    const allTerminals = Object.values(terminalsByWs).flat();
    const restoredCount = allTerminals.filter((t) => t.restored).length;
    if (restoredCount > 0) {
      restoredToastFiredRef.current = true;
      pushToast({
        level: "info",
        title: `Restored ${restoredCount} terminal session${restoredCount > 1 ? "s" : ""}`,
        body: "Continuing from before Octopush restarted.",
      });
    }
  }, [terminalsByWs]);

  // ── Startup notice: settings.json exists but can't be read (#642) ──
  const settingsNoticeFiredRef = useRef(false);
  useEffect(() => {
    if (settingsNoticeFiredRef.current) return;
    settingsNoticeFiredRef.current = true;
    void noticeUnreadableSettings();
  }, []);

  // ── Theme load ──
  useEffect(() => {
    loadTheme();
  }, [loadTheme]);

  // ── Load budgets on startup ──
  useEffect(() => {
    loadBudgets();
  }, [loadBudgets]);

  // Daily caps reset at local midnight: re-read the spend then, so a cap
  // reached yesterday stops reading as reached today (#1309). Re-armed each
  // night; a Mac asleep at midnight re-reads when the timer fires on wake.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const arm = () => {
      timer = setTimeout(() => {
        void refreshAllSpend();
        arm();
      }, msUntilNextLocalMidnight(new Date()) + 1000);
    };
    arm();
    return () => clearTimeout(timer);
  }, [refreshAllSpend]);

  // ── Startup: load recent projects and restore last opened project ──
  const startupFiredRef = useRef(false);
  useEffect(() => {
    if (startupFiredRef.current) return;
    startupFiredRef.current = true;

    (async () => {
      await loadRecentProjects();
      void loadClosedProjects();
      void useGroupsStore.getState().load();
      // Check if we have projects stored and no current project
      const state = useProjectStore.getState();
      if (!state.current && state.recent.length > 0) {
        // Try to restore last opened project
        const lastPath = getLastOpenedPath();
        if (lastPath) {
          // What this reopening makes active is the launch restore: the rail
          // leaves its groups folded for it (`workspaceStore.launchRestoredId`).
          useWorkspaceStore.getState().beginLaunchRestore();
          try {
            await openProject(lastPath);
          } catch {
            // If last project can't be opened, leave the welcome screen
          }
          // `open` reports a failure in the store rather than throwing.
          if (!useProjectStore.getState().current) useWorkspaceStore.getState().cancelLaunchRestore();
        }
      }
    })();
  }, [loadRecentProjects, loadClosedProjects, openProject, getLastOpenedPath]);

  // One-time migration of legacy localStorage.projectCustomizations into the
  // backend, so renames/tints survive a localStorage clear. Idempotent and
  // guarded by a persisted flag.
  const customizationsMigratedRef = useRef(false);
  useEffect(() => {
    if (customizationsMigratedRef.current) return;
    customizationsMigratedRef.current = true;
    if (localStorage.getItem("projectCustomizationsMigrated") === "1") return;
    (async () => {
      try {
        const customizations = JSON.parse(localStorage.getItem("projectCustomizations") || "{}");
        const entries = Object.entries(customizations) as Array<[string, { name?: string; tint?: string }]>;
        for (const [id, c] of entries) {
          if (c && (c.name || c.tint)) {
            await ipc.updateProjectCustomization(id, c.name ?? null, c.tint ?? null);
          }
        }
        localStorage.setItem("projectCustomizationsMigrated", "1");
        if (entries.length > 0) await loadRecentProjects();
      } catch {
        /* non-critical */
      }
    })();
  }, [loadRecentProjects]);

  // Performance monitor polling — runs for the whole app lifetime.
  useEffect(() => {
    usePerfStore.getState().start();
    return () => usePerfStore.getState().stop();
  }, []);

  // Refresh token usage periodically so the Companion + Settings · Usage
  // stay current. 30s is enough for a workspace-level glance.
  useEffect(() => {
    refreshTokens();
    const id = setInterval(refreshTokens, 30_000);
    return () => clearInterval(id);
  }, [refreshTokens]);

  // Refresh tokens + budget spend immediately when a chat turn finishes.
  useEffect(() => {
    const unlistenPromise = listen<{ done: boolean }>("chat://stream", async (ev) => {
      if (ev.payload.done) {
        refreshTokens();
        await refreshAllSpend();
        // Check threshold crossings after refreshing spend
        const state = useBudgetsStore.getState();
        for (const b of state.budgets) {
          const key = `${b.scopeType}:${b.scopeId}:${b.period}`;
          const snap = state.spend[key];
          if (!snap || b.limitUsd <= 0) continue;
          const pct = (snap.costUsd / b.limitUsd) * 100;
          const scopeLabel = b.scopeType === "global"
            ? "global"
            : b.scopeType === "project"
            ? `project`
            : `workspace`;

          for (const threshold of [50, 80, 100] as const) {
            if (pct >= threshold) {
              const tKey = `${key}:${threshold}`;
              if (!state.notifiedThresholds.has(tKey)) {
                useBudgetsStore.setState((s) => ({
                  notifiedThresholds: new Set([...s.notifiedThresholds, tKey]),
                }));
                if (threshold === 100) {
                  pushToast({
                    level: "error",
                    title: capSentence({ scope: b.scopeType, period: b.period, limitUsd: b.limitUsd }),
                    body: `${scopeLabel} ${b.period} budget: ${formatUsd(snap.costUsd)} / ${formatUsd(b.limitUsd)}`,
                  });
                } else if (threshold === 80) {
                  pushToast({
                    level: "warning",
                    title: `80% of ${scopeLabel} budget used`,
                    body: `${b.period}: ${formatUsd(snap.costUsd)} / ${formatUsd(b.limitUsd)}`,
                  });
                } else {
                  pushToast({
                    level: "info",
                    title: `50% of ${scopeLabel} budget used`,
                    body: `${b.period}: ${formatUsd(snap.costUsd)} / ${formatUsd(b.limitUsd)}`,
                  });
                }
              }
            }
          }
        }
      }
    });
    return () => {
      unlistenPromise.then((u) => u());
    };
  }, [refreshTokens, refreshAllSpend]);

  // ── Project switch → load workspaces, reset view ──
  useEffect(() => {
    if (project) {
      setAppView("project");
      setShowCreator(false);
      // Close the "Add project" overlay automatically once the new project
      // becomes active (NewProjectFlow's create/clone success sets it).
      setShowAddProject(false);
      // Reset the inline-creator flag so a freshly switched-to project
      // shows the empty state, not the creator from the previous project.
      setShowInlineCreator(false);
      loadWorkspaces(project.id);
      // Refresh the recent-projects list so a freshly created/opened project is
      // present in the rail's stable (creation-ordered) list, not only via the
      // active-project fallback.
      loadRecentProjects();
      // Persist this project as last opened
      saveLastOpenedPath(project.path);
    } else {
      setShowCreator(false);
    }
  }, [project, loadWorkspaces, loadRecentProjects, saveLastOpenedPath]);

  // ── Load all workspaces from all projects for the rail ──
  useEffect(() => {
    if (!project || recentProjects.length === 0) return;

    const projectIds = new Set<string>();
    projectIds.add(project.id);
    recentProjects.forEach((p) => projectIds.add(p.id));

    const ids = Array.from(projectIds);
    loadAllWorkspaces(ids);
    // Rail groups ride with the rows they group: reread them whenever the
    // projects and workspaces are, so a group can never be missing for rows
    // that already point at it.
    void useGroupsStore.getState().load();
    void useMissionsStore.getState().loadAll(ids);
    void usePrerequisitesStore.getState().load(ids);
    const pathById = new Map<string, string>();
    recentProjects.forEach((p) => pathById.set(p.id, p.path));
    if (project) pathById.set(project.id, project.path);
    ids.forEach((id) => {
      void loadGitSummaries(id);
      const p = pathById.get(id);
      if (p) void loadProjectPrs(id, p);
    });
  }, [project, recentProjects, loadAllWorkspaces, loadGitSummaries, loadProjectPrs]);

  // Collision radar (#732): poll the open projects at a modest interval while
  // the window is visible; the store throttles and the backend caches. Read at
  // tick time, only projects with two or more loaded workspaces on a worktree
  // are polled: a lone workspace can't collide with anything.
  useEffect(() => {
    if (!project && recentProjects.length === 0) return;
    const ids = () => {
      const set = new Set<string>(recentProjects.map((p) => p.id));
      if (project) set.add(project.id);
      const byProject = useWorkspaceStore.getState().workspacesByProjectId;
      return [...set].filter(
        (id) => (byProject[id] ?? []).filter((w) => w.worktreePath).length >= 2,
      );
    };
    return useCollisionStore.getState().startPolling(ids);
  }, [project, recentProjects]);

  // Refresh externally-authored data when the window regains focus — calm,
  // event-driven (no polling). octopush-mcp is a separate process writing to
  // the same SQLite store; it cannot emit Tauri events, so anything it authors
  // while you're in another app (workspaces via `create_workspace`, pipelines
  // via `create_pipeline`, draft runs via `create_run`) would otherwise sit
  // invisible behind session-cached lists until a full reload. Each refetch is
  // a background replace that never clobbers UI state: the launcher repairs
  // its own selection against the new list, and run rows are keyed by id.
  useEffect(() => {
    const onFocus = () => {
      const byId = new Map<string, string>();
      if (project) byId.set(project.id, project.path);
      recentProjects.forEach((p) => byId.set(p.id, p.path));
      void loadAllWorkspaces([...byId.keys()]);
      void useGroupsStore.getState().load();
      void useMissionsStore.getState().loadAll([...byId.keys()]);
      void usePrerequisitesStore.getState().load([...byId.keys()]);
      byId.forEach((path, id) => {
        void loadGitSummaries(id);
        void loadProjectPrs(id, path);
        void useCollisionStore.getState().refresh(id);
      });
      // Pipelines (the ensemble picker) + the active workspace's runs list —
      // both read via getState at fire time, so the listener neither
      // re-registers per workspace switch nor closes over stale state. The
      // background flag keeps the refetch passive: the runs list refreshes,
      // but the viewed canvas is never reassigned under the user.
      void usePipelineStore.getState().load();
      const wsId = useWorkspaceStore.getState().activeId;
      if (wsId) void useRunsStore.getState().loadRuns(wsId, { background: true });
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [project, recentProjects, loadAllWorkspaces, loadGitSummaries, loadProjectPrs]);

  // ── Initialize per-workspace state when a new workspace becomes active ──
  useEffect(() => {
    if (!activeWorkspaceId) return;
    // Chat threads are hydrated lazily by the Talk canvas (chatStore.loadHistory
    // ensures a default thread exists), so no seeding is needed here.
    // Hydrate terminals from DB; auto-create "Main" if the workspace is empty.
    // The in-flight guard prevents two concurrent resolutions from both seeing
    // an empty list and creating duplicate "Main" terminals.
    if (terminalInitInFlight.has(activeWorkspaceId)) return;
    terminalInitInFlight.add(activeWorkspaceId);
    loadTerminals(activeWorkspaceId)
      .then(() => {
        const list = useTerminalsStore.getState().getTerminals(activeWorkspaceId);
        if (list.length === 0) {
          // Return the promise so the guard stays held until creation lands.
          return createTerminal(activeWorkspaceId, "Main");
        }
      })
      .catch(console.error)
      .finally(() => terminalInitInFlight.delete(activeWorkspaceId));
  }, [activeWorkspaceId, loadTerminals, createTerminal]);

  // ── Refresh git status + diff on workspace change AND on a 3s interval ──
  // The interval is necessary because the agentic loop in Talk mode can mutate
  // files in the worktree without any UI event we can hook into. Without
  // polling, the Review panel would show stale "Nothing to review" until the
  // user toggled workspaces. 3s is the sweet spot — fast enough to feel live,
  // not so often that we hammer git on huge repos.
  // ── Mode helpers ──
  // The fallback for a workspace with no explicit mode this session is the
  // user-configured default (Settings → General → Workspace defaults), not a
  // hardcoded "talk". Applies to freshly created workspaces and any workspace
  // after an app restart, since mode isn't persisted per-workspace.
  const defaultMode = useWorkspacePrefs((s) => s.defaultMode);
  const activeMode: WorkspaceMode =
    (activeWorkspaceId && modePerWorkspace[activeWorkspaceId]) || defaultMode;

  // ── Companion fold ───────────────────────────────────────────────
  // While Run shows more than one pane the Companion folds away;
  // ⌘\ brings it back over the panes (hooks/useCompanionFold).
  const runPaneCount = useTerminalLayoutStore((s) =>
    activeWorkspaceId ? (s.runByWs[activeWorkspaceId]?.slots.length ?? 1) : 1,
  );
  // Talk's terminal seat folds it the same way.
  const talkSeatOpen = useTerminalLayoutStore((s) =>
    activeWorkspaceId ? (s.talkByWs[activeWorkspaceId]?.open ?? false) : false,
  );
  const talkSeatFocused = useTerminalLayoutStore((s) =>
    activeWorkspaceId ? (s.talkFocusedByWs[activeWorkspaceId] ?? false) : false,
  );
  // The seat keeps its slot through its closing glide; the host keeps
  // drawing Talk until the slot goes.
  const talkSlotShown = useTerminalSlotsStore((s) =>
    Object.values(s.slots).some((slot) => slot.mode === "talk"),
  );
  const panesFold = (activeMode === "run" && runPaneCount > 1) || (activeMode === "talk" && talkSeatOpen);
  const companionFold = useCompanionFold(panesFold, isCompanionCollapsed, setIsCompanionCollapsed);
  const companionCollapsed = companionFold.collapsed;
  // A mode switch that glides the Companion away or back (it folds to no width
  // since #1352) holds every PTY's size until the glide ends: one resize per
  // visible session.
  const companionStrip = isCompanionCollapsed || panesFold;
  const companionRef = useRef<HTMLDivElement>(null);
  const onCompanionGlideEnd = useFoldSettle(activeMode, companionStrip, {
    ref: companionRef,
    width: companionStrip ? COMPANION_COLLAPSED_WIDTH : companionWidth,
  });
  const toggleCompanionFold = companionFold.toggle;
  const toggleCompanion = useCallback(() => {
    toggleCompanionFold();
    bumpLayout();
  }, [toggleCompanionFold, bumpLayout]);

  // Review whitespace pref — when it flips, the review diff is re-fetched
  // (the effect below depends on it) so the canvas honours the toggle.
  const ignoreWs = useReviewPrefs((s) => s.ignoreWhitespace);

  // Reset the git snapshot the moment the workspace identity changes — the
  // refresh below is async, and without this the review surfaces (and the AI
  // review panel) would keep running against the PREVIOUS workspace's diff
  // while the new fetch is in flight. Keyed on the id only, so mode/pref
  // changes within a workspace don't blank the canvas.
  useEffect(() => {
    setGitStatus(null);
    setGitDiff("");
    setGitDiffWs(null);
    setReviewDiffError(null);
    setRunChangeStats(NO_CHANGE_STATS);
    setRunAhead(null);
    setReviewAnswers(null);
    gitSigRef.current = "";
    gitDiffRef.current = "";
  }, [activeWorkspaceId]);
  useEffect(() => {
    if (activeMode !== "review") setReviewAnswers(null);
  }, [activeMode]);

  useEffect(() => {
    const ws = workspaces.find((w) => w.id === activeWorkspaceId);
    const path = ws?.worktreePath ?? project?.path;
    if (!path) {
      setGitStatus(null);
      setGitDiff("");
      setGitDiffWs(null);
      gitSigRef.current = "";
      gitDiffRef.current = "";
      return;
    }
    let cancelled = false;
    // Run's Companion lists the uncommitted files with their line counts, and
    // the commits ahead once the tree is clean. Only while that panel is open
    // in Run; a Companion folded for the panes shows neither.
    const runChanges = activeMode === "run" && !companionCollapsed;
    // What each tick reads for that panel (`runChangesReader`): the working
    // diff while the tree is dirty, the commits-ahead count once per clean
    // state. Review reads its own diffs every tick, as before.
    const runReader = runChangesReader();
    // One refresh at a time: a slow git read (a large diff) must not let the
    // 3 s ticks pile up behind it. A skipped tick loses nothing; the one in
    // flight reports the same state, and the next tick follows it.
    let inFlight = false;
    const refresh = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        // The diff is only consumed by the review panel (ChangesPanel /
        // ReviewCanvas / EditorPane), which is hidden outside review mode, so
        // skip the (non-trivial) diff build in talk/run. Entering review
        // re-runs this effect (activeMode is a dep), fetching the diff then.
        const needDiff = activeMode === "review";
        let diffFailed: string | null = null;
        const [s, d, reviewCommitted] = await Promise.all([
          ipc.getGitStatus(path),
          needDiff
            ? ipc.getGitDiff(path, ignoreWs).catch((e: unknown) => {
                diffFailed = String(e);
                return "";
              })
            : Promise.resolve(""),
          // Review's "Since base" view (#851): what the workspace committed.
          needDiff && ws ? ipc.getCommittedDiff(ws.id, ignoreWs).catch(() => null) : Promise.resolve(undefined),
        ]);
        if (cancelled) return;
        // Status change-detection (file metadata). hasUpstream is intentionally
        // omitted — no App-level gitStatus consumer reads it (ChangesPanel keeps
        // its own git status). The diff is compared separately, by content.
        const sig = gitStatusSig(s);
        if (runChanges) {
          // The backend builds the working diff off the async runtime; only
          // its counts are kept (see `runChangeStats`).
          await runChangesTick(runReader, s, {
            readDiff: () => ipc.getGitDiff(path, ignoreWs).catch(() => ""),
            readAhead: ws
              ? async () => {
                  const c = await ipc.getCommittedDiff(ws.id, ignoreWs).catch(() => null);
                  return c ? { commits: c.commits, base: c.base, mergeBase: c.mergeBase } : null;
                }
              : null,
            setStats: setRunChangeStats,
            setAhead: setRunAhead,
            cancelled: () => cancelled,
          });
          if (cancelled) return;
        }
        if (ws && reviewCommitted !== undefined) {
          useReviewSource.getState().setCommitted(ws.id, reviewCommitted);
          const fresh: ReviewAnswers = {
            workspaceId: ws.id,
            dirty: (s?.changedFiles.length ?? 0) > 0,
            commitsAhead: reviewCommitted?.commits ?? 0,
          };
          setReviewAnswers((prev) =>
            prev &&
            prev.workspaceId === fresh.workspaceId &&
            prev.dirty === fresh.dirty &&
            prev.commitsAhead === fresh.commitsAhead
              ? prev
              : fresh,
          );
        }
        if (sig !== gitSigRef.current) {
          gitSigRef.current = sig;
          setGitStatus(s);
        }
        if (d !== gitDiffRef.current) {
          gitDiffRef.current = d;
          setGitDiff(d);
        }
        setGitDiffWs(needDiff ? ws?.id ?? null : null);
        setGitDiffIgnoreWs(ignoreWs);
        setReviewDiffError(needDiff ? diffFailed : null);
      } catch (e) {
        // Non-fatal; Review says it couldn't read the worktree (a path that
        // isn't a git repository, git timing out) rather than "nothing to review".
        // A read the switch cancelled failed for the previous workspace: its
        // error never reaches the new one.
        const shown = reviewErrorAfterThrow(e, { cancelled, review: activeMode === "review" });
        if (shown !== undefined) setReviewDiffError(shown);
      } finally {
        inFlight = false;
      }
    };
    refresh(); // immediate on workspace/mode change
    // Live polling only where file changes matter (run/review); talk mode
    // refreshes on window focus instead of a tight interval.
    // Skip ticks while the window is hidden — no one is looking, and the
    // focus listener below catches up the moment the user returns.
    const id =
      activeMode !== "talk" && activeMode !== "direct"
        ? setInterval(() => {
            if (document.visibilityState !== "visible") return;
            void refresh();
          }, 3_000)
        : undefined;
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    return () => {
      cancelled = true;
      if (id) clearInterval(id);
      window.removeEventListener("focus", onFocus);
    };
    // `reviewRetry` is here so Review's "Read it again" re-runs this at once.
  }, [activeWorkspaceId, workspaces, project, activeMode, ignoreWs, companionCollapsed, reviewRetry]);

  // ── Open-PR fetch ──
  // Fetch once per workspace switch and then every 60s. GitHub's
  // unauthenticated rate limit is 60 req/hr per IP, so a faster cadence
  // would exhaust it within a few workspace switches.
  useEffect(() => {
    const ws = workspaces.find((w) => w.id === activeWorkspaceId);
    if (!ws) return;
    const path = ws.worktreePath ?? project?.path;
    if (!path) return;
    let cancelled = false;
    const fetchPr = () => {
      ipc
        .findPrForBranch(path)
        .then((pr) => {
          if (!cancelled) usePrStore.getState().setPr(ws.id, pr);
        })
        .catch(() => {
          // Network / auth errors are non-fatal — just leave the chip hidden.
        });
      // "Starts after" (#960) rides the same cadence: a prerequisite's
      // merged PR or finished run starts the mission waiting on it.
      void usePrerequisitesStore.getState().check();
      // A stacked mission (#1767) goes back to its own base once the PR of
      // the mission it is stacked on merged.
      void useStackStore.getState().check(ws.id, (id) => workspaces.find((w) => w.id === id)?.worktreePath);
    };
    fetchPr();
    const id = setInterval(fetchPr, 60_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [activeWorkspaceId, workspaces, project]);

  // ── Focus → background stores ──
  // Mirror the active workspace + mode into the module-level `focus`
  // object so chatStore / TerminalPane can decide whether to fire an
  // attention chime (skip if user is already looking at it).
  //
  // We only CLEAR the workspace's attention flag when the user is on
  // the mode that actually matches the alert. If a terminal in
  // workspace A pings while the user is in A's Talk mode, the Run
  // tab pulses; clearing the flag on workspace-switch would wipe
  // that signal before the user can act on it. Once they switch to
  // Run mode the flag clears.
  useEffect(() => {
    focusGlobal.workspaceId = activeWorkspaceId ?? null;
    focusGlobal.mode = activeMode;
    if (!activeWorkspaceId) return;
    // A terminal ping now names the session that rang, so being in Run mode is
    // no longer enough to clear it — see `lib/attentionFocus.ts` for the rule
    // and why it is narrower than "same mode".
    const flag = useAttentionStore.getState().flagsByWs[activeWorkspaceId];
    if (shouldClearAttention(flag, activeMode, activeTerminalId)) {
      useAttentionStore.getState().clear(activeWorkspaceId);
    }
  }, [activeWorkspaceId, activeMode, activeTerminalId]);

  // The switcher belongs to the Run canvas of one workspace; leaving either
  // takes it with us rather than leaving a stale palette floating.
  useEffect(() => {
    setSessionSwitcher(null);
  }, [activeWorkspaceId, activeMode]);
  // Talk's conversation switcher likewise, though it may open in the very
  // render that switches to Talk (⌘K's "Switch conversation…").
  useEffect(() => {
    setConversationSwitcher(false);
  }, [activeWorkspaceId]);
  useEffect(() => {
    if (activeMode !== "talk") setConversationSwitcher(false);
  }, [activeMode]);

  const setMode = useCallback(
    (next: WorkspaceMode) => {
      if (!activeWorkspaceId) return;
      setModePerWorkspace((p) => ({ ...p, [activeWorkspaceId]: next }));
    },
    [activeWorkspaceId],
  );

  // Everything a tour may have opened over the canvas (Settings, the palettes,
  // the rooms). The tour's `close-overlays` and the menu bar Octo's "open this
  // crew" both close exactly this.
  const closeOverlays = useCallback(() => {
    setSettingsTab(null); setShowPalette(false); setShowSearch(false);
    setMissionControlOpen(false); setLogbookOpen(false);
  }, []);

  // Named-surface navigation for guided tours and recorded demos
  // (src/lib/tour/surfaces.ts, docs/WHATS-NEW.md §3).
  useEffect(() => {
    const onNavigate = (e: Event) => {
      const d = (e as CustomEvent<NavigateDetail>).detail;
      switch (d?.kind) {
        case "settings": setSettingsTab(d.tab); break;
        case "close-settings": setSettingsTab(null); break;
        case "close-overlays": closeOverlays(); break;
        case "mode": setSettingsTab(null); setMode(d.mode); break;
        // "terminal" is handled next to handleSelectWorkspace, below.
        case "palette": setShowPalette(true); break;
        case "conversation-switcher": setSettingsTab(null); setMode("talk"); setConversationSwitcher(true); break;
        case "file-finder": setSearchMode("files"); setShowSearch(true); break;
        case "mission-control": setMissionControlOpen(true); break;
        case "logbook": setLogbookOpen(true); break;
      }
    };
    window.addEventListener(NAVIGATE_EVENT, onNavigate);
    return () => window.removeEventListener(NAVIGATE_EVENT, onNavigate);
  }, [setMode, closeOverlays]);

  // Cross-mode action (P9): take a chat tool's shell command to RUN mode.
  // Switches to the terminal and copies the command to the clipboard so the
  // user pastes + reviews + presses Enter — deliberately a hand-off, not an
  // auto-run: it never injects into a not-yet-spawned PTY (which would silently
  // drop the text) and never auto-executes a multi-line command.
  const handleRunInTerminal = useCallback(
    (command: string) => {
      if (!activeWorkspaceId) return;
      setMode("run");
      void copyToClipboard(command, "Command copied — paste into the terminal to run");
    },
    [activeWorkspaceId, setMode],
  );

  // ── Chat / terminal handlers wired to Companion ──
  // Conversation-thread handlers delegate to chatStore, which persists threads
  // in the DB (real multi-conversation per workspace) and keeps the active
  // thread's messages loaded.
  const handleNewChat = useCallback(() => {
    if (!activeWorkspaceId) return;
    void useChatStore.getState().newThread(activeWorkspaceId).catch(console.error);
  }, [activeWorkspaceId]);

  const handleSelectChat = useCallback(
    (id: string) => {
      if (!activeWorkspaceId) return;
      void useChatStore.getState().selectThread(activeWorkspaceId, id).catch(console.error);
    },
    [activeWorkspaceId],
  );

  const handleDeleteChat = useCallback(
    (id: string) => {
      if (!activeWorkspaceId) return;
      void useChatStore.getState().deleteThread(activeWorkspaceId, id).catch(console.error);
    },
    [activeWorkspaceId],
  );

  const handleRenameChat = useCallback(
    (id: string, title: string) => {
      if (!activeWorkspaceId) return;
      void useChatStore.getState().renameThread(activeWorkspaceId, id, title).catch(console.error);
    },
    [activeWorkspaceId],
  );

  const handleRegenerateTitle = useCallback(
    async (id: string) => {
      if (!activeWorkspaceId) return;
      const failure = await useChatStore.getState().regenerateTitle(activeWorkspaceId, id);
      if (failure) pushToast({ level: "info", ...titleFailureToast(failure) });
    },
    [activeWorkspaceId],
  );

  const handlePinChat = useCallback(
    (id: string, pinned: boolean) => {
      if (!activeWorkspaceId) return;
      void useChatStore.getState().pinThread(activeWorkspaceId, id, pinned).catch(console.error);
    },
    [activeWorkspaceId],
  );

  const handleExportChat = useCallback(
    (id: string) => {
      void (async () => {
        try {
          const msgs = await ipc.listChatMessages(id);
          const thread = useChatStore
            .getState()
            .getThreads(activeWorkspaceId ?? "")
            .find((t) => t.id === id);
          const md = conversationToMarkdown(thread?.title ?? "Conversation", msgs);
          await copyToClipboard(md, "Conversation copied as Markdown");
        } catch (e) {
          console.error(e);
        }
      })();
    },
    [activeWorkspaceId],
  );

  // ── Keyboard shortcuts (spec §3.6; the table is in hooks/useGlobalShortcuts) ──
  // The getters read live state at key time: the mode, the open path and the
  // terminal list are not in the deps, so a closed-over value would be stale.
  const shortcutCtx = useMemo<ShortcutContext>(
    () => ({
      mode: () => focusGlobal.mode,
      workspaceIds: workspaces.map((w) => w.id),
      activeWorkspaceId,
      hasProject: !!project,
      selectWorkspace,
      setMode,
      toggleMissionControl: () => setMissionControlOpen((v) => !v),
      toggleLogbook: () => setLogbookOpen((v) => !v),
      activeEditorPath: () =>
        activeWorkspaceId ? useEditorStore.getState().getActivePath(activeWorkspaceId) : null,
      revealInTree: (path) => locateInTreeFn.current?.(path),
      openCreator: () => setShowCreator(true),
      togglePalette: () => setShowPalette((v) => !v),
      openPrComposer: () => {
        if (activeWorkspaceId) usePrStore.getState().openComposer(activeWorkspaceId);
      },
      activeBranch: () => gitStatusRef.current?.branch ?? null,
      openSearch: (mode) => {
        setSearchMode(mode);
        setShowSearch(true);
      },
      toggleCompanion,
      openSettings: (tab) => setSettingsTab(tab),
      // Toggle, like ⌘K does. When some OTHER dialog owns the screen
      // (Settings, the command palette) the switcher stays shut rather than
      // opening underneath it: `isModalOpen()` is true for our own shell
      // too, hence the open/closed split.
      toggleSessionSwitcher: () =>
        setSessionSwitcher((v) => (v ? null : isModalOpen() ? null : "switch")),
      toggleConversationSwitcher: () => setConversationSwitcher((v) => (v ? false : !isModalOpen())),
      // Shown in Talk, where the new conversation is. Never under a dialog.
      newConversation: () => {
        if (!activeWorkspaceId || isModalOpen()) return false;
        setMode("talk");
        handleNewChat();
        return true;
      },
      // A card never takes the focus by itself; this is the user asking.
      focusApproval: () => !!activeWorkspaceId && !isModalOpen() && focusOldestCard(),
      // Open beside (components/run/openBeside.ts).
      openBeside: () => openBesideShortcut(activeWorkspaceId, () => setSessionSwitcher("pair")),
      // Talk's seat: open or close it (terminalsStore.toggleTalkSeat);
      // an empty seat opens with the pairing switcher.
      toggleTalkSeat: () => {
        if (!activeWorkspaceId) return false;
        const result = useTerminalsStore.getState().toggleTalkSeat(activeWorkspaceId);
        if (result === "pick") setSessionSwitcher("talk");
        return result !== null;
      },
      // The session tabs' order: each grid's sessions together (#1576).
      terminalIds: () =>
        activeWorkspaceId
          ? tabOrder(
              useTerminalsStore.getState().getTerminals(activeWorkspaceId).map((t) => t.id),
              useTerminalLayoutStore.getState().runByWs[activeWorkspaceId],
            )
          : [],
      shownTerminalIds: () =>
        activeWorkspaceId ? useTerminalLayoutStore.getState().getRun(activeWorkspaceId).slots : [],
      activeTerminalId: () =>
        activeWorkspaceId ? useTerminalsStore.getState().getActiveId(activeWorkspaceId) : null,
      paneTerminalId: () =>
        activeWorkspaceId ? useTerminalsStore.getState().getPaneId(activeWorkspaceId) : null,
      setActiveTerminal: (id) => {
        if (activeWorkspaceId) setActiveTerminal(activeWorkspaceId, id);
      },
      stepTerminal: (id) => {
        if (activeWorkspaceId) useTerminalsStore.getState().updateLayout(activeWorkspaceId, (l) => stepLayout(l, id));
      },
      stepPaneFocus: (step) => {
        if (!activeWorkspaceId) return;
        useTerminalsStore.getState().updateLayout(activeWorkspaceId, (l) =>
          focusPane(l, (l.focused + step + l.slots.length) % l.slots.length),
        );
      },
      backToGrid: () => !!activeWorkspaceId && useTerminalsStore.getState().backToGrid(activeWorkspaceId),
    }),
    [workspaces, selectWorkspace, setMode, project, toggleCompanion, activeWorkspaceId, setActiveTerminal, handleNewChat],
  );
  useGlobalShortcuts(shortcutCtx);

  // ── Computed values ──
  const activeWorkspace = workspaces.find((w) => w.id === activeWorkspaceId) ?? null;
  // What the workspace on screen serves (#1599): polled here once; the
  // mission popover and a Run session's caption read the same store.
  const servedListeners = useWorkspaceListeners(activeWorkspace ? activeWorkspaceId : null);
  const activeProject = recentProjects.find((p) => p.id === activeWorkspace?.projectId) ?? (project?.id === activeWorkspace?.projectId ? project : null) ?? null;

  // Gates the empty-project screen so it can never lie: `activeWorkspace`
  // resolving to null does NOT by itself mean the project has no workspaces
  // — a stale flat array or a future bug could leave `activeId` pointing at
  // nothing while `workspacesByProjectId` (what the rail itself renders
  // from) still lists them. Only that map decides genuine emptiness.
  const projectWorkspaceCount = project ? (workspacesByProjectId[project.id]?.length ?? 0) : 0;
  const hasStaleActiveState = !activeWorkspace && projectWorkspaceCount > 0;

  // Self-heal instead of ever showing "No workspaces here yet" for a project
  // that actually has workspaces (2026-07-09 incident: an MCP-created
  // workspace was visible in the rail but activeWorkspace resolved to null).
  useEffect(() => {
    if (hasStaleActiveState && project) {
      healActiveForProject(project.id);
    }
  }, [hasStaleActiveState, project, healActiveForProject]);

  // Dismiss/Escape target for the genuinely-empty screen — the nearest other
  // project that already has workspaces loaded, so the screen is always
  // leavable instead of trapping the user. No target (and no dismiss
  // affordance) when no other project has workspaces yet, e.g. a brand-new
  // install with a single empty project.
  const dismissTarget = useMemo(() => {
    if (!project) return null;
    const candidateProject = recentProjects.find(
      (p) => p.id !== project.id && (workspacesByProjectId[p.id]?.length ?? 0) > 0,
    );
    if (!candidateProject) return null;
    const candidateWorkspaces = workspacesByProjectId[candidateProject.id] ?? [];
    const remembered = lastActiveByProject[candidateProject.id];
    const workspace = candidateWorkspaces.find((w) => w.id === remembered) ?? candidateWorkspaces[0];
    return { projectPath: candidateProject.path, workspace };
  }, [project, recentProjects, workspacesByProjectId, lastActiveByProject]);

  const handleDismissEmptyState = useCallback(() => {
    if (!dismissTarget) return;
    rememberActiveForProject(dismissTarget.workspace.projectId, dismissTarget.workspace.id);
    openProject(dismissTarget.projectPath);
  }, [dismissTarget, rememberActiveForProject, openProject]);

  // Chat state in chatStore is keyed by the real workspace id (the store tracks
  // which thread is active internally). `activeChatId` is therefore the
  // workspace id; the active *thread* id (for highlighting the History row) is
  // read separately below.
  const activeChatId = activeWorkspaceId;
  const activeThreadId = useChatStore((s) => s.getActiveThread(activeWorkspaceId ?? ""));
  // The conversation's permission mode, as the Composer's control last read it (#1231).
  const threadMode = usePermissionModeStore((s) => (activeThreadId ? s.byThread[activeThreadId] : undefined));
  const workspaceThreads = useChatStore((s) => s.getThreads(activeWorkspaceId ?? ""));
  // An approval card waits in the conversation Talk shows (as ChatCanvas
  // scopes them), for ⌘K's "Focus the waiting approval card".
  const approvalWaiting = useChatStore((s) =>
    s
      .getPendingApprovals(activeWorkspaceId ?? "")
      .some((a) => !activeThreadId || a.threadId === activeThreadId),
  );
  // The threads running a turn (for the live pulse in the chat list).
  const streamingThreadIds = useChatStore((s) =>
    activeWorkspaceId ? s.streamingThreadsByWs[activeWorkspaceId] : undefined,
  );
  // Count tool calls live from the active chat's messages — chatStore is
  // updated on every `chat://message-added` event the backend emits, so the
  // counter ticks up in real time as the agent invokes tools.
  const activeChatMessages = useChatStore((s) =>
    s.getMessages(activeChatId ?? ""),
  );
  const liveToolCalls = useMemo(
    () => activeChatMessages.filter((m) => m.role === "tool").length,
    [activeChatMessages],
  );

  const activeModel = useChatStore((s) => s.model);

  // Load the model registry once so we can resolve max_context for the
  // active model. Cheap call; the result is stable across the app lifetime.
  const [modelCatalog, setModelCatalog] = useState<ModelWithProvider[]>([]);
  useEffect(() => {
    ipc.listModels().then(setModelCatalog).catch(() => {});
  }, []);

  // The active project's issue tracker (#1127): Jira, Epiku or none, resolved
  // by the backend from the project's choice and what is configured. Re-read
  // on a project switch and after a tracker setting is saved.
  const activeTracker = useIssuesStore((s) => s.tracker);
  const trackerByProject = useIssuesStore((s) => s.trackerByProject);
  const issueTrackerConfigured = activeTracker !== null;
  const activeProjectId = activeProject?.id ?? null;
  useEffect(() => {
    void useIssuesStore.getState().setProject(activeProjectId);
  }, [activeProjectId]);
  // Every open project's choice, for the workspace menu and the ticket picker.
  useEffect(() => {
    for (const p of recentProjects) void useIssuesStore.getState().loadTracker(p.id);
  }, [recentProjects]);
  const refreshIssueTrackerConfigured = async () => {
    const issues = useIssuesStore.getState();
    for (const p of recentProjects) void issues.loadTracker(p.id);
    await issues.setProject(issues.projectId);
  };

  const activeModelMaxContext = useMemo(() => {
    const found = modelCatalog.find((m) => m.model.id === activeModel);
    return found?.model.maxContext ?? 200_000;
  }, [modelCatalog, activeModel]);

  // Context window usage of the most recent assistant turn in the active
  // chat. Numerator = the LAST prompt's full size (uncached + cached +
  // written — `contextTokens`); rows from before that was recorded fall
  // back to their uncached `inputTokens`. Denominator = max_context of the
  // active model. This lets the user see how close they are to the
  // conversation memory ceiling.
  const lastTurnInputTokens = useMemo(() => {
    for (let i = activeChatMessages.length - 1; i >= 0; i--) {
      const m = activeChatMessages[i];
      if (m.role === "assistant" && (m.contextTokens != null || m.inputTokens != null)) {
        return m.contextTokens ?? m.inputTokens ?? 0;
      }
    }
    return 0;
  }, [activeChatMessages]);

  const companionContextProps = useMemo(() => {
    return {
      tokensUsed: lastTurnInputTokens,
      tokensLimit: activeModelMaxContext,
      unstaged: gitStatus?.changedFiles.length ?? 0,
      toolCalls: liveToolCalls,
      budgets,
      spend,
      onReviewClick: () => setMode("review"),
      onSettingsClick: openBudgetsSettings,
    };
  }, [
    openBudgetsSettings,
    gitStatus,
    lastTurnInputTokens,
    activeModelMaxContext,
    liveToolCalls,
    budgets,
    spend,
    setMode,
  ]);

  // ── Mode band status tail ────────────────────────────────
  // One glanceable line per mode, telling the user what the room they are
  // looking at currently holds. All of it is state App already keeps, so the
  // band costs no extra IPC. The diff stat is only non-zero in review mode —
  // that is the only mode this component fetches `gitDiff` for — which is
  // also the only mode whose tail reads it.
  // ⌘⌥K — the session switcher (Run mode). Opened from the session tabs too
  // (their `+N` tab, or the one button a narrow card folds the tabs into);
  // "pair" is its Open beside mode (⌘D, a session's menu, an empty seat).
  // "talk" is the same pairing, for Talk's seat.
  const [sessionSwitcher, setSessionSwitcher] = useState<"switch" | "pair" | "talk" | null>(null);
  // ⌘⌥K in Talk — the conversation switcher.
  const [conversationSwitcher, setConversationSwitcher] = useState(false);
  const openBeside = useCallback(() => void shortcutCtx.openBeside(), [shortcutCtx]);
  // The `run/open-beside` tour surface: the pairing switcher, in Run only.
  // Only the "pair" action: a tour runs on the user's real data, and an empty
  // seat it left behind would stay open after it.
  useEffect(() => {
    const onNavigate = (e: Event) => {
      const d = (e as CustomEvent<NavigateDetail>).detail;
      if (d?.kind !== "open-beside" || shortcutCtx.mode() !== "run") return;
      if (!activeWorkspaceId || isModalOpen()) return;
      // A tour never changes the grid: with a session shown on its own, ⌘D
      // would place it, so the surface does nothing.
      if (useTerminalLayoutStore.getState().getRun(activeWorkspaceId).solo !== undefined) return;
      if (useTerminalsStore.getState().besideAction(activeWorkspaceId) === "pair") setSessionSwitcher("pair");
    };
    window.addEventListener(NAVIGATE_EVENT, onNavigate);
    return () => window.removeEventListener(NAVIGATE_EVENT, onNavigate);
  }, [activeWorkspaceId, shortcutCtx]);
  const activeRuns = useRunsStore((s) => s.getRuns(activeWorkspaceId ?? ""));
  // Review's source (#851): the working tree, or what the workspace committed
  // since its base when the tree is clean (or the user picked it).
  const committed = useReviewSource((s) =>
    activeWorkspaceId ? s.committedByWs[activeWorkspaceId] ?? null : null,
  );
  const reviewPick = useReviewSource((s) => (activeWorkspaceId ? s.pickByWs[activeWorkspaceId] : undefined));
  const reviewPinned = useReviewSource((s) => (activeWorkspaceId ? s.pinnedByWs[activeWorkspaceId] : undefined));
  // The Talk turn the This turn scope shows (#1152), opened from its row.
  const reviewTurn = useReviewSource((s) => (activeWorkspaceId ? s.turnByWs[activeWorkspaceId] : undefined)) ?? null;
  const reviewSource = resolveReviewSource(
    reviewPick ?? reviewPinned,
    (gitStatus?.changedFiles.length ?? 0) > 0,
    committed?.commits ?? 0,
    reviewTurn !== null,
  );
  const turnDiff = useTurnDiff(activeMode === "review" && reviewSource === "turn" ? reviewTurn : null, ignoreWs);
  // Pin the default once Review has shown it (#903), from this visit's fresh
  // answers only: a crew touching a file must not switch a reader of Since
  // base to the working tree mid-read. Leaving Review drops the pins.
  useReviewDefaultPin(activeMode, activeWorkspaceId, reviewAnswers);
  const reviewDiff =
    reviewSource === "committed"
      ? committed?.diff ?? ""
      : reviewSource === "turn"
        ? turnDiff && "diff" in turnDiff
          ? turnDiff.diff
          : ""
        : gitDiff;
  // Until the turn's diff is read, or when it can't be, the view says so
  // rather than showing the empty "left the files as they were" state.
  const turnRead =
    reviewSource !== "turn" ? null : turnDiff === null ? "loading" : "error" in turnDiff ? turnDiff : null;
  const reviewDiffStat = useMemo(() => diffStat(reviewDiff), [reviewDiff]);
  const reviewChangedCount =
    reviewSource === "working" ? gitStatus?.changedFiles.length ?? 0 : diffFileCount(reviewDiff);
  // The 1 MiB cap can cut a tree diff, so its file count is a floor.
  const reviewCountPartial = reviewSource !== "working" && isDiffTruncated(reviewDiff);
  const modeMetaText = useMemo(
    () =>
      modeMetaLabel(activeMode, {
        terminalCount: terminals.length,
        tokensUsed: lastTurnInputTokens,
        tokensLimit: activeModelMaxContext,
        changedCount: reviewChangedCount,
        changedCountPartial: reviewCountPartial,
        diffStat: reviewDiffStat,
        runState: runTailState(activeRuns),
      }),
    [
      activeMode,
      terminals.length,
      lastTurnInputTokens,
      activeModelMaxContext,
      reviewChangedCount,
      reviewCountPartial,
      reviewDiffStat,
      activeRuns,
    ],
  );

  // The window bar's status tail (#1352). In Review it is a demotion ladder
  // rather than one truncating line, so a narrow slot sheds whole atoms
  // instead of ending on "· …". Run's session tabs are not a tail any more:
  // they head the Run canvas, over the panes they switch.
  const reviewParts = useMemo(
    () => reviewTailParts(reviewChangedCount, reviewDiffStat, reviewCountPartial),
    [reviewChangedCount, reviewDiffStat, reviewCountPartial],
  );
  const modeMeta: React.ReactNode =
    activeMode === "review" && reviewParts && modeMetaText ? (
      <ReviewTail parts={reviewParts} label={modeMetaText} />
    ) : (
      modeMetaText
    );

  // Re-derive titles whenever new messages arrive — title comes from the
  // first user message, meta comes from the relative time of the latest.
  // Select ONLY the active workspace's slice: subscribing to the whole
  // messagesByWs map re-renders App on every message in ANY workspace.
  const activeWsPrimaryMessages = useChatStore((s) =>
    activeWorkspaceId ? s.messagesByWs[activeWorkspaceId] : undefined,
  );
  // Tick once per minute so the meta rolls over (today's "14:32" becomes
  // "YESTERDAY" at midnight) without a full re-render of the chat itself.
  const [tickerNow, setTickerNow] = useState(() => new Date());
  useEffect(() => {
    const id = setInterval(() => setTickerNow(new Date()), 60_000);
    return () => clearInterval(id);
  }, []);

  const companionHistoryProps = useMemo(
    () => {
      // Real conversation threads from chatStore (persisted in the DB). The
      // ACTIVE thread's row derives its title + meta live from its loaded
      // messages so it's self-describing; other rows use their stored title.
      const chats = workspaceThreads.map((t) => {
        if (t.id === activeThreadId) {
          const msgs = activeWsPrimaryMessages ?? [];
          return {
            id: t.id,
            // The stored title (derived at the first send, then generated or
            // set by the user); derived live only while it's the placeholder.
            title: isPlaceholderTitle(t.title) && msgs.length > 0 ? deriveChatTitle(msgs) : t.title,
            meta: deriveChatMeta(msgs, tickerNow),
            pinned: t.pinned,
          };
        }
        return {
          id: t.id,
          title: t.title,
          meta: formatRelTime(t.updatedAt, tickerNow),
          pinned: t.pinned,
        };
      });
      return {
        chats,
        activeChatId: activeThreadId,
        onSelectChat: handleSelectChat,
        onNewChat: handleNewChat,
        onDeleteChat: handleDeleteChat,
        onRenameChat: handleRenameChat,
        onRegenerateTitle: handleRegenerateTitle,
        onExportChat: handleExportChat,
        onPinChat: handlePinChat,
        streamingChatIds: streamingThreadIds,
      };
    },
    [
      workspaceThreads,
      activeThreadId,
      handleSelectChat,
      handleNewChat,
      handleRegenerateTitle,
      handleDeleteChat,
      handleRenameChat,
      handleExportChat,
      handlePinChat,
      streamingThreadIds,
      activeWsPrimaryMessages,
      tickerNow,
    ],
  );

  const openFileAsJump = useEditorStore((s) => s.openAsJump);

  // Large-file confirm dialog state
  const [largeFile, setLargeFile] = useState<{ size: number; path: string } | null>(null);
  const largeFileResolver = useRef<((ok: boolean) => void) | null>(null);
  const focusCommitFn = useRef<(() => void) | null>(null);
  const registerFocusCommit = useCallback((fn: () => void) => { focusCommitFn.current = fn; }, []);
  const confirmLargeFile = useCallback((size: number, path: string) => {
    return new Promise<boolean>((resolve) => {
      largeFileResolver.current = resolve;
      setLargeFile({ size, path });
    });
  }, []);
  const resolveLargeFile = useCallback((ok: boolean) => {
    largeFileResolver.current?.(ok);
    largeFileResolver.current = null;
    setLargeFile(null);
  }, []);

  // Lifted from ReviewCanvas so any surface (terminal, chat link, FILES tree,
  // CHANGES rail) can deep-link straight into either the diff or the editor.
  const [reviewViewMode, setReviewViewMode] = useState<ReviewViewMode>("diff");
  // A turn opened from Talk ("Review these changes") lands on its diff,
  // not on whatever file the editor view last held. A workspace switch
  // onto a workspace that has a turn set is not an opening.
  const lastTurnRef = useRef<{ ws: string | null; turn: typeof reviewTurn }>({ ws: null, turn: null });
  useEffect(() => {
    const prev = lastTurnRef.current;
    lastTurnRef.current = { ws: activeWorkspaceId, turn: reviewTurn };
    if (reviewTurn && prev.ws === activeWorkspaceId && prev.turn !== reviewTurn) setReviewViewMode("diff");
  }, [activeWorkspaceId, reviewTurn]);

  /**
   * Open `path` (relative or absolute) in the Review canvas.
   *
   * @param view  "editor" → switches to the in-canvas Editor and opens the
   *              file as a tab. "diff" → switches to the Diff view and
   *              scrolls the canvas to that file's hunks.
   * @param line  Optional new-file line number (e.g. from an AI review
   *              finding, or the diff's `o` key). In diff view we scroll to
   *              the matching diff row when it's visible, falling back to
   *              the file header. In editor view the cursor lands on that
   *              line (EditorPane consumes the store's pending reveal).
   * @param col   Optional 1-based column on `line` (editor view only).
   */
  // The diff jump still waiting for its file to render, if any (see
  // `navigateToFile`). Dropped when the user leaves Review or the workspace.
  const diffJumpRef = useRef<AbortController | null>(null);
  const dropDiffJump = useCallback(() => {
    diffJumpRef.current?.abort();
    diffJumpRef.current = null;
  }, []);
  // (Not on every mode change: the jump itself switches to Review.)
  useEffect(() => {
    if (activeMode !== "review") dropDiffJump();
  }, [activeMode, dropDiffJump]);
  useEffect(() => dropDiffJump, [activeWorkspaceId, dropDiffJump]);
  const navigateToFile = useCallback(
    (path: string, view: ReviewViewMode = "editor", line?: number | null, col?: number) => {
      if (!activeWorkspace) return;
      const rootPath = activeWorkspace.worktreePath || project!.path;
      // AI findings (and other callers) may pass a git `a/`/`b/`-prefixed path;
      // strip it before resolving so both the editor and diff branches agree.
      const cleaned = stripDiffPrefix(path);
      const absolute = cleaned.startsWith("/") ? cleaned : `${rootPath}/${cleaned}`;
      const relative = absolute.startsWith(rootPath + "/")
        ? absolute.slice(rootPath.length + 1)
        : cleaned;

      setMode("review");
      setReviewViewMode(view);

      if (view === "editor") {
        // ⌘P, search results and every other open land on the back trail.
        openFileAsJump(activeWorkspace.id, absolute, {
          confirm: confirmLargeFile, line: line ?? undefined, col, root: rootPath,
        }).catch((e) =>
          pushToast({
            level: "error",
            title: "Could not open file",
            body: String(e).replace(/^other: /, ""),
          }),
        );
      } else {
        // Diff view — scroll to the anchor for that file. Defer one frame so
        // the canvas has switched modes before we try to find the anchor.
        // A jump from another mode (a changed file in Run's Companion) lands
        // before Review has its diff, which is only read there: wait for the
        // anchor instead of reporting a file that is about to appear.
        const waitMs = activeMode === "review" ? 0 : DIFF_ARRIVAL_WAIT_MS;
        // One jump at a time, and none that outlives its moment: a newer
        // jump, leaving Review or switching workspace drops the wait, so no
        // toast arrives about a file the user is no longer going to.
        diffJumpRef.current?.abort();
        const jump = new AbortController();
        diffJumpRef.current = jump;
        void revealDiffTargetWhenReady(relative, line ?? null, waitMs, { signal: jump.signal }).then((found) => {
          if (diffJumpRef.current === jump) diffJumpRef.current = null;
          // `null`: dropped. Only a wait that ran out is worth a word.
          if (found === false) {
            // File isn't in the current diff (committed, reverted, or the
            // model hallucinated a path) — say so instead of doing nothing.
            pushToast({
              level: "info",
              title: "Not in the current diff",
              body: path,
            });
          }
        });
      }
    },
    [activeWorkspace, project, openFileAsJump, setMode, confirmLargeFile, activeMode],
  );

  // ── Open With → "Continue in the workspace" (from a Quick View window) ──
  // Rust shows this window and emits the target; switch to its project and
  // workspace (the same path as a rail click), then open the file once that
  // workspace is the active one. A request that can't land (the switch never
  // happens) expires instead of ambushing a later, unrelated workspace switch.
  const PENDING_OPEN_TTL_MS = 10_000;
  const [pendingWorkspaceOpen, setPendingWorkspaceOpen] =
    useState<OpenInWorkspacePayload | null>(null);
  const openInWorkspaceRef = useRef<(p: OpenInWorkspacePayload) => void>(() => {});
  openInWorkspaceRef.current = (p) => {
    setPendingWorkspaceOpen(p);
    if (p.projectId === project?.id) {
      selectWorkspace(p.workspaceId);
      return;
    }
    // The payload carries the project path, so this works even before the
    // recent-projects list has loaded (or when it's stale).
    rememberActiveForProject(p.projectId, p.workspaceId);
    void openProject(p.projectPath);
  };
  useEffect(() => {
    const unlisten = listen<OpenInWorkspacePayload>("octo://open-in-workspace", (ev) =>
      openInWorkspaceRef.current(ev.payload),
    );
    return () => {
      unlisten.then((u) => u());
    };
  }, []);
  useEffect(() => {
    if (!pendingWorkspaceOpen) return;
    const t = window.setTimeout(() => setPendingWorkspaceOpen(null), PENDING_OPEN_TTL_MS);
    return () => window.clearTimeout(t);
  }, [pendingWorkspaceOpen]);
  useEffect(() => {
    if (!pendingWorkspaceOpen || !activeWorkspace) return;
    if (activeWorkspace.id !== pendingWorkspaceOpen.workspaceId) return;
    setPendingWorkspaceOpen(null);
    // Absolute, so navigateToFile never mistakes a top-level `a/` or `b/`
    // directory for a git diff prefix.
    const root = activeWorkspace.worktreePath || project!.path;
    navigateToFile(`${root}/${pendingWorkspaceOpen.relativePath}`, "editor");
  }, [pendingWorkspaceOpen, activeWorkspace, project, navigateToFile]);

  // The Changes rail, the secret guard and the provenance chips point at the
  // working tree, so a jump from them while Since base is on screen switches
  // to the working tree first instead of toasting "Not in the current diff"
  // (#903). The switch is an explicit pick, like a click on the toggle.
  const toWorkingTree = useCallback(() => {
    if (activeWorkspaceId && reviewSource !== "working") {
      useReviewSource.getState().pick(activeWorkspaceId, "working");
    }
  }, [activeWorkspaceId, reviewSource]);

  // Companion provenance chips jump into the diff at the file (best-effort line).
  const handleJumpToFile = useCallback(
    (file: string, line: number | null) => {
      toWorkingTree();
      navigateToFile(file, "diff", line);
    },
    [navigateToFile, toWorkingTree],
  );

  // ── Review · locate the open file in the tree ────────────────────
  // The tree never follows the editor on its own (that would shift it under
  // the reader mid-diff); it exposes a `locate` the breadcrumb calls, the same
  // register-a-callback shape ChangesPanel uses for the commit box.
  const locateInTreeFn = useRef<((absPath: string) => void) | null>(null);
  const registerLocateInTree = useCallback((fn: (absPath: string) => void) => {
    locateInTreeFn.current = fn;
  }, []);
  const editorActivePath = useEditorStore((s) =>
    activeWorkspaceId ? s.getActivePath(activeWorkspaceId) : null,
  );
  const fileTreeProps = useMemo(() => {
    if (!activeWorkspace) return undefined;
    const rootPath = activeWorkspace.worktreePath || project!.path;
    return {
      rootPath,
      rootLabel: activeWorkspace.name,
      changedPaths: new Set(
        (gitStatus?.changedFiles ?? []).map((f) => `${rootPath}/${f.path}`),
      ),
      // FILES rail click → land in the Editor with the file open as a tab.
      onFileClick: (p: string) => navigateToFile(p, "editor"),
      activePath: editorActivePath,
      registerLocate: registerLocateInTree,
    };
  }, [
    activeWorkspace,
    project,
    gitStatus,
    navigateToFile,
    editorActivePath,
    registerLocateInTree,
  ]);

  // ── Customize menu submit ──
  const handleCustomizeSubmit = useCallback(
    async (glyph: string | null, tint: TintName | null) => {
      if (!customizingWorkspaceId) return;
      try {
        await updateCustomization(customizingWorkspaceId, glyph, tint);
      } catch (err) {
        console.error("Failed to update workspace customization:", err);
      } finally {
        setCustomizingWorkspaceId(null);
      }
    },
    [customizingWorkspaceId, updateCustomization],
  );

  // ── Workspace delete handler ──
  const handleDeleteWorkspace = useCallback(async () => {
    if (!deletingWorkspaceId) return;
    // Find the workspace across ALL projects (the rail can delete any of them,
    // not just one in the active project) and resolve its owning project path.
    const entry = Object.entries(workspacesByProjectId)
      .flatMap(([pid, wss]) => wss.map((w) => ({ pid, w })))
      .find((e) => e.w.id === deletingWorkspaceId);
    if (!entry) {
      setDeletingWorkspaceId(null);
      return;
    }
    const { pid: wsProjectId, w: ws } = entry;
    const projPath =
      project?.id === wsProjectId
        ? project.path
        : recentProjects.find((p) => p.id === wsProjectId)?.path;
    if (!projPath) {
      setDeletingWorkspaceId(null);
      pushToast({ level: "error", title: "Delete failed", body: "Could not resolve the workspace's project path." });
      return;
    }
    const wsName = ws.name;
    try {
      await removeWorkspace(ws.id, projPath, ws.branch, ws.worktreePath ?? null);
      // If we removed the active workspace, fall back to the first remaining one
      // in the current project so the canvas doesn't drop to the empty state.
      const remaining = useWorkspaceStore.getState().workspaces;
      if (!useWorkspaceStore.getState().activeId && remaining.length > 0) {
        selectWorkspace(remaining[0].id);
      }
      pushToast({ level: "success", title: `Deleted workspace "${wsName}"` });
    } catch (err) {
      pushToast({ level: "error", title: "Delete failed", body: String(err) });
    } finally {
      setDeletingWorkspaceId(null);
    }
  }, [deletingWorkspaceId, project, recentProjects, workspacesByProjectId, removeWorkspace, selectWorkspace]);

  // Selecting a workspace from the rail. If it belongs to a different project,
  // switch the active project to it (the project-switch effect loads that
  // project's workspaces and, thanks to the remembered selection below,
  // activates the clicked workspace). Selecting within the current project is a
  // plain activeId change. Without this, clicking a workspace in another project
  // left the active project unchanged and `activeWorkspace` resolved to null,
  // dropping the user onto the empty "No workspaces here yet" screen.
  const handleSelectWorkspace = useCallback(
    (id: string) => {
      const target = resolveWorkspaceTarget(id, workspacesByProjectId, project?.id, recentProjects);
      if (target.kind === "here") {
        selectWorkspace(id);
        return;
      }
      // Remember the clicked workspace so loadWorkspaces() activates it after
      // the project switch, then switch projects.
      rememberActiveForProject(target.projectId, id);
      openProject(target.projectPath);
    },
    [workspacesByProjectId, project, selectWorkspace, recentProjects, rememberActiveForProject, openProject],
  );

  // `octo:navigate` to one terminal (the setup-failure toast). The user has
  // often switched project by then, so go through the rail's cross-project
  // path. The active terminal and mode are keyed by workspace id and survive
  // the project load (`loadTerminals` keeps an active id that still exists).
  useEffect(() => {
    const onNavigate = (e: Event) => {
      const d = (e as CustomEvent<NavigateDetail>).detail;
      if (d?.kind !== "terminal") return;
      setSettingsTab(null);
      setActiveTerminal(d.workspaceId, d.terminalId);
      setModePerWorkspace((p) => ({ ...p, [d.workspaceId]: "run" }));
      handleSelectWorkspace(d.workspaceId);
    };
    window.addEventListener(NAVIGATE_EVENT, onNavigate);
    return () => window.removeEventListener(NAVIGATE_EVENT, onNavigate);
  }, [handleSelectWorkspace, setActiveTerminal]);

  // Jump from Mission Control to a run's workspace + its Direct surface.
  // (Mode is App-local state, so the room can't navigate on its own.)
  const handleJumpToRun = useCallback(
    (workspaceId: string) => {
      setMissionControlOpen(false);
      handleSelectWorkspace(workspaceId);
      setModePerWorkspace((p) => ({ ...p, [workspaceId]: "direct" }));
    },
    [handleSelectWorkspace],
  );

  // A mission whose prerequisite is met opens on its Direct surface from the toast.
  useEffect(() => setPrerequisiteOpener(handleJumpToRun), [handleJumpToRun]);

  // The menu bar Octo (#718): a crew chosen in its menu. Rust has shown the
  // window; close whatever covers the canvas, then land on the crew's Direct
  // surface as a Mission Control card does, switching project by the payload's
  // path when the crew's isn't open (it works before the recent-projects list
  // loads, like "Continue in the workspace"). Mode is keyed by workspace, so
  // it survives the project load.
  const openRunRef = useRef<(p: OpenRunPayload) => void>(() => {});
  openRunRef.current = (p) => {
    closeOverlays();
    setModePerWorkspace((m) => ({ ...m, [p.workspaceId]: "direct" }));
    if (p.projectId === project?.id) {
      selectWorkspace(p.workspaceId);
      return;
    }
    rememberActiveForProject(p.projectId, p.workspaceId);
    void openProject(p.projectPath);
  };
  useEffect(() => {
    const unlisten = ipc.onOpenRunFromMenuBar((p) => openRunRef.current(p));
    return () => {
      unlisten.then((u) => u());
    };
  }, []);

  // The menu bar Octo: a Talk conversation whose approval card waits. Same
  // landing as a crew, on Talk, with that conversation shown (chosen before
  // the project loads, so `loadHistory` keeps it).
  const openTalkRef = useRef<(p: OpenTalkPayload) => void>(() => {});
  openTalkRef.current = (p) => {
    closeOverlays();
    setModePerWorkspace((m) => ({ ...m, [p.workspaceId]: "talk" }));
    const chat = useChatStore.getState();
    if (chat.activeThreadByWs[p.workspaceId] !== p.threadId) void chat.selectThread(p.workspaceId, p.threadId);
    if (p.projectId === project?.id) {
      selectWorkspace(p.workspaceId);
      return;
    }
    rememberActiveForProject(p.projectId, p.workspaceId);
    void openProject(p.projectPath);
  };
  useEffect(() => {
    const unlisten = ipc.onOpenTalkFromMenuBar((p) => openTalkRef.current(p));
    return () => {
      unlisten.then((u) => u());
    };
  }, []);

  // Mission Control attention items → the mission's Talk (chat) / Run (terminal)
  // surface. Focusing the matching workspace+mode clears the attention flag.
  const handleJumpToAttention = useCallback(
    (workspaceId: string, kind: "chat" | "terminal") => {
      setMissionControlOpen(false);
      handleSelectWorkspace(workspaceId);
      setModePerWorkspace((p) => ({ ...p, [workspaceId]: kind === "chat" ? "talk" : "run" }));
      // A waiting approval card may sit in another conversation: show it.
      if (kind === "chat") useChatStore.getState().showPendingApproval(workspaceId);
    },
    [handleSelectWorkspace],
  );

  // ── Hand-offs from outside agents (#1686) ──
  // octopush-mcp writes from another process; the backend watches the store
  // and says when a hand-off arrives, with no need for window focus. Reload
  // what it touches: the rail and missions of the open and recent projects,
  // and the runs of a staged run's workspace (passively: a staged draft never
  // takes the view).
  const refreshForHandoffs = useCallback(
    (changed: HandoffChanged) => {
      const ids = new Set<string>();
      if (project) ids.add(project.id);
      recentProjects.forEach((p) => ids.add(p.id));
      void loadAllWorkspaces([...ids]);
      void useMissionsStore.getState().loadAll([...ids]);
      const added = new Set(changed.added);
      for (const r of changed.handoffs.runs) {
        if (added.has(`run:${r.runId}`)) void useRunsStore.getState().loadRuns(r.workspaceId, { background: true });
      }
    },
    [project, recentProjects, loadAllWorkspaces],
  );
  useHandoffWatch(refreshForHandoffs);
  // Opening a workspace whose brief waits lands on its Talk, the brief in
  // the composer, unsent.
  useHandoffOnOpen(activeWorkspaceId, (wsId) => setModePerWorkspace((p) => ({ ...p, [wsId]: "talk" })));

  // Mission Control's "Waiting to begin": a brief opens its workspace on
  // Talk with the brief in the composer (never sent); a staged run opens on
  // Direct, shown and ready to begin. Across projects as the menu bar Octo's
  // crews do (the card carries the project's path). The brief is read only
  // once its workspace is on screen: here when it already is, otherwise by
  // `useHandoffOnOpen` as it becomes the active one.
  const handleOpenHandoff = useCallback(
    async (item: WaitingItem) => {
      // An Epiku hand-off has no workspace yet: its card's Open makes one
      // (`handleOpenEpikuHandoff`).
      if (item.kind === "epiku") return;
      setMissionControlOpen(false);
      const target = item.kind === "brief" ? item.workspace : item.run;
      const wsId = target.workspaceId;
      if (item.kind === "brief") {
        setModePerWorkspace((p) => ({ ...p, [wsId]: "talk" }));
        if (useWorkspaceStore.getState().activeId === wsId) {
          void useHandoffStore.getState().take(wsId);
          return;
        }
      } else {
        setModePerWorkspace((p) => ({ ...p, [wsId]: "direct" }));
        useRunsStore.getState().selectRun(wsId, item.run.runId);
      }
      if (target.projectId !== project?.id) {
        rememberActiveForProject(target.projectId, wsId);
        void openProject(target.projectPath);
        return;
      }
      // A workspace the agent just made may not be in the rail's list yet.
      if (!useWorkspaceStore.getState().workspaces.some((w) => w.id === wsId)) {
        await loadAllWorkspaces([target.projectId]);
      }
      selectWorkspace(wsId);
    },
    [project, rememberActiveForProject, openProject, loadAllWorkspaces, selectWorkspace],
  );

  // A hand-off from Epiku (#1698): Open makes the workspace in the chosen
  // project (the backend, as `create_workspace` with a brief does), then it
  // opens like any brief: on Talk, the brief in the composer, unsent. A
  // failure stays on the card (it rejects); the room closes only once the
  // workspace exists.
  const handleOpenEpikuHandoff = useCallback(
    async (handoff: EpikuHandoff, projectId: string) => {
      const opened = await useHandoffStore.getState().openEpiku(handoff, projectId);
      const brief = useHandoffStore.getState().workspaces.find((w) => w.workspaceId === opened.workspaceId);
      const workspace: HandoffWorkspace = brief ?? {
        workspaceId: opened.workspaceId,
        projectId: opened.projectId,
        projectPath: opened.projectPath,
        projectName: "",
        name: "",
        branch: "",
        preview: "",
        handoffAt: opened.handoffAt,
      };
      await handleOpenHandoff({ kind: "brief", key: `workspace:${opened.workspaceId}@${opened.handoffAt}`, at: 0, workspace });
    },
    [handleOpenHandoff],
  );

  // "Send out a crew" — close the room and land on the current workspace's
  // Direct surface (its launcher when no run is executing).
  const handleDispatchCrew = useCallback(() => {
    setMissionControlOpen(false);
    if (activeWorkspaceId) {
      setModePerWorkspace((p) => ({ ...p, [activeWorkspaceId]: "direct" }));
    }
  }, [activeWorkspaceId]);

  // First-run invite CTA: hand off to the Direct launcher with the flagship
  // crew (Feature Factory) preselected and the workspace's task as the brief —
  // one more click ("Begin the run") and the crew is working. If no provider
  // is ready, route honestly to Settings · Models instead (the invite
  // survives; Feature Factory is all-api and would otherwise fail mid-run).
  const handleSendFirstCrew = useCallback(async () => {
    // Capture the click-time workspace: the readiness check awaits two IPC
    // round-trips, and a workspace switch mid-await must not hijack the new
    // one (the prefill is also workspace-scoped as a second guard).
    const wsId = activeWorkspaceId;
    const ws = workspaces.find((w) => w.id === wsId);
    if (!wsId) return;
    if (!(await crewProviderReady())) {
      setSettingsTab("models");
      pushToast({
        level: "info",
        title: "Connect a model first",
        body: "Settings · Models finds what this Mac has: one click with a signed-in Claude Code or Codex, or a key.",
      });
      return;
    }
    let pipelines = usePipelineStore.getState().pipelines;
    if (pipelines.length === 0) {
      await usePipelineStore.getState().load(); // first-ever session may click before the list loads
      pipelines = usePipelineStore.getState().pipelines;
    }
    const flagship =
      pipelines.find((p) => p.pipeline.isBuiltin && p.pipeline.name === "Feature Factory") ??
      pipelines.find((p) => p.pipeline.isBuiltin);
    if (!flagship) {
      pushToast({ level: "error", title: "Couldn't load the crew's pipeline" });
      return;
    }
    // The connection's lineup: a signed-in CLI runs every stage on the CLI.
    const lineup = await connectionPrefill(flagship.pipeline.id, flagship.stages, null);
    useRunsStore.getState().setLauncherPrefill({
      task: ws?.task ?? "",
      pipelineId: flagship.pipeline.id,
      ...lineup,
      workspaceId: wsId,
    });
    useFirstRunStore.getState().markUsed();
    setModePerWorkspace((p) => ({ ...p, [wsId]: "direct" }));
  }, [activeWorkspaceId, workspaces]);

  // PR chip "Fix failing checks…": seed the Direct launcher on this workspace
  // with a brief naming the failed checks and their log tail. The launcher
  // keeps its usual crew selection; nothing starts until the user presses Start.
  const handleFixChecks = useCallback(async (pr: Pr) => {
    const wsId = activeWorkspaceId;
    const ws = workspaces.find((w) => w.id === wsId);
    const path = ws?.worktreePath ?? project?.path;
    if (!wsId || !path || !pr.checks) return;
    await prefillFixChecks(pr, wsId, path);
    setModePerWorkspace((p) => ({ ...p, [wsId]: "direct" }));
  }, [activeWorkspaceId, workspaces, project]);

  // Prompt genesis: a prompt becomes a project + a staged crew (intent before
  // the repo). Composes create_project (born in <1s, local) with the same crew
  // handoff FirstRunInvite uses. Genesis projects live in a visible ~/Octopush —
  // "it's mine, on my disk" is the whole point.
  const genesisInFlight = useRef(false);

  // Stage the Greenfield crew at a workspace's Direct launcher — it knows how to
  // be BORN into an empty repo (choose the stack → gate → scaffold → first
  // increment → honest verify), unlike Feature Factory which assumes an existing
  // codebase. Builtins exist regardless of any provider key, and the
  // workspace-scoped prefill survives a detour to Settings. False when no crew
  // could be read to stage.
  const stageGreenfield = useCallback(async (workspaceId: string, task: string, model: string | null, budgetUsd: number | null) => {
    const pipelines = await loadedPipelines();
    const flagship =
      pipelines.find((p) => p.pipeline.isBuiltin && p.pipeline.name === "Greenfield") ??
      pipelines.find((p) => p.pipeline.isBuiltin && p.pipeline.name === "Feature Factory") ??
      pipelines.find((p) => p.pipeline.isBuiltin);
    if (flagship) {
      // The connection's lineup (#1319): each stage's model and substrate, a
      // signed-in CLI on the CLI; a model picked on the connection line
      // replaces every API stage's (the launcher keys both by position).
      const lineup = await connectionPrefill(flagship.pipeline.id, flagship.stages, model);
      useRunsStore.getState().setLauncherPrefill({ task, pipelineId: flagship.pipeline.id, ...lineup, workspaceId, budgetUsd, focus: true });
    }
    setModePerWorkspace((p) => ({ ...p, [workspaceId]: "direct" }));
    // The genesis block only submits once something is connected, so there
    // is no Settings detour here any more: the panel was already on screen.
    if (await crewProviderReady()) useFirstRunStore.getState().markUsed();
    return !!flagship;
  }, []);

  const handleGenesis = useCallback(async (
    promptText: string,
    name: string,
    location = "~/Octopush",
    model: string | null = null,
    template: TemplateChoice | null = null,
    start: GenesisStart = { kind: "gated", budgetUsd: null },
  ) => {
    // Reentrancy guard: a second submit (double Enter, key-repeat) mid-genesis
    // must not spawn a duplicate project or let one call's error suppress the
    // other's crew staging (they share projectStore.error).
    if (genesisInFlight.current) return;
    genesisInFlight.current = true;
    const sketch = start.kind === "talk";
    try {
    // With a template (#1320) only its id and the user's words go: the
    // backend writes the brief, which becomes the main workspace's task.
    await useProjectStore.getState().create(location, name, template ? null : promptText, template, sketch);
    const proj = useProjectStore.getState().current;
    if (!proj || useProjectStore.getState().error) return; // Welcome shows the error; no navigation.
    // Read workspaces fresh — the project effect also loads them, but the direct
    // read avoids racing the store (same pattern as handleSendFirstCrew).
    const wss = await ipc.listWorkspaces(proj.id);
    const main = wss[0];
    if (!main) return;
    if (sketch) {
      selectWorkspace(main.id);
      setModePerWorkspace((p) => ({ ...p, [main.id]: "talk" }));
      if (model) useChatStore.getState().setModel(model);
      // Not awaited: the turn may run for long, and the next idea needn't wait.
      void beginSketchTalk(main.id, main.worktreePath || proj.path, promptText);
      return;
    }
    const pipelines = await loadedPipelines();
    const task = template ? main.task : start.kind === "gated" && start.brief ? start.brief : promptText;
    // A First build (#1318): the promise the genesis block made, kept. The
    // crew builds the first slice on its own inside the proven sandbox, under
    // the budget the user saw; the backend refuses the posture with the
    // reason when it can't hold, and the gated crew is staged instead.
    if (start.kind === "first_build") {
      const firstBuild = pipelines.find((p) => p.pipeline.isBuiltin && p.pipeline.name === FIRST_BUILD_PIPELINE);
      if (firstBuild) {
        const lineup = await connectionPrefill(firstBuild.pipeline.id, firstBuild.stages, model);
        const began = await useRunsStore
          .getState()
          .beginFirstBuild(main.id, firstBuild.pipeline.id, task, lineup.overrides, lineup.substrates, start.budgetUsd);
        if (began.started) {
          setModePerWorkspace((p) => ({ ...p, [main.id]: "direct" }));
          useFirstRunStore.getState().markUsed();
          return;
        }
        if (began.reason) {
          pushToast({ level: "info", title: "This build goes step by step", body: `${firstLineOf(began.reason)} The crew waits at each gate instead.`, detail: began.reason });
        }
      }
    }
    await stageGreenfield(main.id, task, model, start.budgetUsd);
    } finally {
      genesisInFlight.current = false;
    }
  }, [selectWorkspace, stageGreenfield]);

  // "Think it through" (#1950): the idea gets its own project, a sketch made
  // the way genesis makes one, and its Talk opens with the prompt.
  const handleSketch = useCallback(
    (promptText: string, name: string, model: string | null, location = "~/Octopush") => {
      handleGenesis(promptText, name, location, model, null, { kind: "talk" }).catch((e) =>
        pushToast({ level: "error", title: "Couldn't open the sketch", body: errorText(e) }),
      );
    },
    [handleGenesis],
  );

  // A sketch whose words never became a message (the app closed right after
  // the press) opens on Talk with them in the composer, unsent.
  const sketchMain = activeProject?.sketch && activeWorkspace?.worktreePath === activeProject.path ? activeWorkspace : null;
  useEffect(() => {
    if (!sketchMain || genesisInFlight.current) return;
    const { id } = sketchMain;
    offerUnsentWords(sketchMain)
      .then((waiting) => {
        if (waiting) setModePerWorkspace((p) => ({ ...p, [id]: "talk" }));
      })
      .catch(() => {});
  }, [sketchMain?.id]);

  // "Make it a project" (#1950): a dialog names the sketch, which stops being
  // one where it is. It keeps to the sketch it was opened on, wherever the
  // window goes meanwhile.
  const [makingProject, setMakingProject] = useState<{ sketchId: string; workspaceId: string; main: boolean } | null>(null);
  const makingOf = makingProject && recentProjects.find((p) => p.id === makingProject.sketchId && p.sketch);
  const handleMakeProject = () => {
    if (!activeProject || !activeWorkspace) return;
    const { id: workspaceId, worktreePath } = activeWorkspace;
    setMakingProject({ sketchId: activeProject.id, workspaceId, main: !worktreePath || worktreePath === activeProject.path });
  };

  const keepSketch = useCallback(async (sketch: ProjectInfo, name: string) => {
    let refused: unknown;
    const kept = await ipc.keepSketch(sketch.id, name).catch((e: unknown) => void (refused = e));
    // Read again either way: refused, it may have become a project from
    // elsewhere, and then the dialog goes with the sketch and a toast says
    // why. Otherwise the dialog does.
    await useProjectStore.getState().loadRecent();
    const { current, recent } = useProjectStore.getState();
    const now = recent.find((p) => p.id === sketch.id);
    if (now && current?.id === now.id) useProjectStore.setState({ current: { ...current, ...now } });
    if (!kept) {
      if (now?.sketch === false) pushToast({ level: "info", title: "Nothing changed", body: errorText(refused) });
      throw refused;
    }
    pushToast({ level: "success", title: `${kept.name} is a project now` });
    setMakingProject(null);
  }, []);

  // ── Project context menu handler ──
  const handleProjectContextMenu = (projectId: string, x: number, y: number, fromKeyboard?: boolean) => {
    setProjectContextMenu({ projectId, x, y, fromKeyboard });
  };

  // ── Project rename handler ──
  const handleRenameProject = (projectId: string) => {
    setCustomizingProjectId(projectId);
    setShowProjectCustomizer(true);
    setProjectContextMenu(null);
  };

  // ── Project close handler (soft-close: reversible from Recently closed) ──
  const handleCloseProject = useCallback(
    async (projectId: string) => {
      try {
        await closeProjectAction(projectId); // soft-close; clears current if active (C2)
        pruneProject(projectId); // drop its workspaces from the rail map (C8)
        useGroupsStore.getState().pruneProject(projectId); // and its mission groups
        pushToast({
          level: "success",
          title: "Project closed",
          body: "Restore it from Recently closed.",
        });
      } catch (err) {
        pushToast({
          level: "error",
          title: "Failed to close project",
          body: String(err),
        });
      }
      setProjectContextMenu(null);
    },
    [closeProjectAction, pruneProject]
  );

  // ── Project reopen handler (from the Recently closed drawer) ──
  const handleReopenProject = useCallback(
    async (projectId: string) => {
      try {
        await reopenProjectAction(projectId);
        pushToast({ level: "success", title: "Project restored" });
      } catch (err) {
        pushToast({
          level: "error",
          title: "Failed to restore project",
          body: String(err),
        });
      }
    },
    [reopenProjectAction]
  );

  // ── Project delete handler ──
  const handleDeleteProject = (projectId: string) => {
    setDeletingProjectId(projectId);
    setProjectContextMenu(null);
  };

  // ── Project confirm delete handler ──
  const handleConfirmDeleteProject = useCallback(
    async (projectId: string) => {
      try {
        await ipc.deleteProject(projectId);
        await loadRecentProjects();
        await loadClosedProjects();
        pruneProject(projectId);
        useGroupsStore.getState().pruneProject(projectId);

        // If current project was deleted, go to welcome screen
        if (project?.id === projectId) {
          useProjectStore.getState().close();
        }

        pushToast({
          level: "success",
          title: "Project deleted",
        });
      } catch (err) {
        pushToast({
          level: "error",
          title: "Failed to delete project",
          body: String(err),
        });
      } finally {
        setDeletingProjectId(null);
      }
    },
    [project?.id, loadRecentProjects, loadClosedProjects, pruneProject]
  );

  // ── Project customized handler ──
  // `tint` is null for No tint: `saveProjectCustomization` then clears the
  // stored tint with its own command, so the hexagon goes back to mute ink
  // (#1352).
  const handleProjectCustomized = async (name: string, tint: TintName | null) => {
    if (!customizingProjectId) return;
    try {
      // Update localStorage
      const customizations = JSON.parse(localStorage.getItem("projectCustomizations") || "{}");
      customizations[customizingProjectId] = { name, tint };
      localStorage.setItem("projectCustomizations", JSON.stringify(customizations));

      // Trigger re-render so projectGroups recalculates with new customizations
      setProjectCustomizationsVersion((v) => v + 1);

      // Durably persist to the backend too (survives a localStorage clear).
      await saveProjectCustomization(customizingProjectId, name, tint);
      // Refresh recentProjects so name-derived surfaces (archive modal title,
      // context menus) reflect the new name immediately.
      await loadRecentProjects();
      pushToast({ level: "success", title: "Project updated" });
    } catch (err) {
      pushToast({ level: "error", title: "Failed to update project", body: String(err) });
    } finally {
      setShowProjectCustomizer(false);
      setCustomizingProjectId(null);
    }
  };

  // Stable handlers for the Companion — inline arrows defeat memoized rows
  // (WorkContextPanel's TicketRow memo relies on this identity).
  const handleBacklogTicketContextMenu = useCallback(
    (issue: Issue, x: number, y: number) => setBacklogTicketMenu({ issue, x, y }),
    [],
  );

  // ── Backlog ticket → create workspace orchestration ──
  async function continueCreateForTicket(
    ticketKey: string,
    summary: string,
    initialIntent?: "test",
    epiku: TicketWizardTarget | null = null,
  ) {
    const route = ticketCreateRoute({ key: ticketKey, summary }, epiku, recentProjects, initialIntent);
    if (route.kind === "unlinked") {
      pushToast({
        level: "error",
        title: "No project linked",
        body: `No Octopush Project is linked to "${route.prefix}". Right-click a project to set its Jira key.`,
      });
      return;
    }
    if (route.kind === "wizard") {
      setCreatorForTicket(route.target);
      return;
    }
    setProjectPickerForTicket({ ticketKey, summary, candidates: route.candidates, initialIntent });
  }

  async function startCreateForTicket(issue: Issue) {
    setBacklogTicketMenu(null);
    const epiku = epikuTicketTarget(issue, activeTracker, activeProject);
    const allWorkspaces = epiku ? workspacesByProjectId[epiku.projectId] ?? [] : Object.values(workspacesByProjectId).flat();
    const existing = allWorkspaces.find(
      (w) => w.linkedIssueKey === issue.key || detectIssueKey(w.branch ?? "") === issue.key
    );
    // An Epiku story belongs to the active project, whose backlog listed it;
    // the alert keeps that target for its Continue.
    if (existing) {
      setExistingWsAlert({ ticketKey: issue.key, summary: issue.summary, existingName: existing.name, epiku });
      return;
    }
    await continueCreateForTicket(issue.key, issue.summary, undefined, epiku);
  }

  // ── Render: pre-project views ──
  // ⌘1..⌘9 index the active project's `workspaces` list (see the keyboard
  // handler above); the rail shows the hint on exactly those rows, so it can
  // never name a key that does something else.
  const shortcutByWs = useMemo(() => {
    const mod = modKeyLabel();
    const map: Record<string, string> = {};
    workspaces.slice(0, 9).forEach((w, i) => {
      map[w.id] = `${mod}${i + 1}`;
    });
    return map;
  }, [workspaces]);

  // Memoised on its inputs: the rail memoises its own derived maps on this
  // array's identity, so rebuilding it every render would defeat that.
  const projectGroups: ProjectGroup[] = useMemo(() => {
    // Depend on projectCustomizationsVersion to trigger recalculation when customizations change
    void projectCustomizationsVersion;

    if (!project) return [];

    // Load customizations from localStorage
    const customizations = JSON.parse(localStorage.getItem("projectCustomizations") || "{}");

    // Stable order: follow `recentProjects` (creation order from the backend),
    // and append the active project only if it isn't in that list yet (e.g. one
    // just created this session). We deliberately do NOT hoist the active
    // project to the top — selecting a workspace must never reorder the rail,
    // and newly added projects stay at the end.
    const byId: Record<string, { name: string; tint: string | null; groupId: string | null; pinned: boolean; sketch: boolean }> = {};
    recentProjects.forEach((p) => {
      byId[p.id] = { name: p.name, tint: p.tint, groupId: p.groupId ?? null, pinned: p.pinned, sketch: !!p.sketch };
    });
    if (project) {
      // Membership is read from the listed row when there is one: the list is
      // reloaded often, the open project's own row only when it is opened.
      const listed = byId[project.id];
      byId[project.id] = {
        name: project.name,
        tint: project.tint,
        groupId: listed ? listed.groupId : (project.groupId ?? null),
        pinned: listed ? listed.pinned : project.pinned,
        sketch: listed ? listed.sketch : !!project.sketch,
      };
    }

    const ordered: { id: string; name: string; tint?: string; groupId: string | null; pinned: boolean; sketch: boolean }[] = [];
    const seen = new Set<string>();
    const pushProject = (id: string, fallbackName: string) => {
      if (seen.has(id)) return;
      seen.add(id);
      const backend = byId[id];
      const custom = customizations[id];
      ordered.push({
        id,
        name: backend?.name || custom?.name || fallbackName,
        tint: backend?.tint ?? custom?.tint,
        groupId: backend?.groupId ?? null,
        pinned: backend?.pinned ?? false,
        sketch: backend?.sketch ?? false,
      });
    };
    recentProjects.forEach((p) => pushProject(p.id, p.name));
    pushProject(project.id, project.name);

    const jiraKeyById: Record<string, string | null> = {};
    recentProjects.forEach((p) => {
      jiraKeyById[p.id] = p.jiraProjectKey;
    });
    if (project) jiraKeyById[project.id] = project.jiraProjectKey;

    return ordered.map((p) => ({
      id: p.id,
      name: p.name,
      tint: p.tint,
      groupId: p.groupId,
      pinned: p.pinned,
      sketch: p.sketch,
      jiraProjectKey: jiraKeyById[p.id] ?? null,
      workspaces: workspacesByProjectId[p.id] || [],
    }));
  }, [project, recentProjects, workspacesByProjectId, projectCustomizationsVersion]);

  // ── Hooks end here. Everything below may return early (the no-project
  // view), so no hook may follow — React counts them per render (#310).
  // `App.hooks.test.ts` guards this line.
  if (!project) {
    if (appView === "new-project") {
      return (
        <div className="flex h-screen w-screen bg-octo-bg text-octo-ivory">
          <NewProjectFlow onBack={() => setAppView("project")} onGenesis={handleGenesis} onSketch={handleSketch} />
          <ToastContainer />
        </div>
      );
    }
    return (
      <div className="flex h-screen w-screen bg-octo-bg text-octo-ivory">
        <WelcomeScreen
          onNewProject={() => setAppView("new-project")}
          onGenesis={(p, n, model, template, start) => handleGenesis(p, n, "~/Octopush", model, template, start)}
          onSketch={handleSketch}
        />
        <ToastContainer />
        <WhatsNewHost />
      </div>
    );
  }

  // ── Render: workspace shell ──
  const customizingWorkspace = (() => {
    if (!customizingWorkspaceId) return null;
    // Search across all workspaces from all projects
    for (const projectWs of Object.values(workspacesByProjectId)) {
      const ws = projectWs.find((w) => w.id === customizingWorkspaceId);
      if (ws) return ws;
    }
    return null;
  })();

  // The mode's one action on the window bar (#1352, spec §4.1). Review has
  // none: Accept all stays in its own toolbar, next to the diff. Run has none
  // either (owner feedback on v0.4.169): its "New session" repeated the `+`
  // in the session tabs, which is the one way left.
  const modeAction: ModeAction | null = !activeWorkspace
    ? null
    : activeMode === "talk"
      ? { label: "New chat", title: "Start a new conversation ⌘⌥N", icon: MessageSquarePlus, tour: tourId("bar-new-chat"), onClick: handleNewChat }
      : activeMode === "direct"
        ? {
            label: "Import crew",
            title: "Import a crew — a .octocrew.json file or pasted JSON. You review it before anything is saved.",
            icon: FileUp,
            tour: tourId("bar-import-crew"),
            onClick: () => useCrewImportStore.getState().show(),
          }
        : null;

  return (
    <div className="flex flex-col h-screen w-screen bg-octo-bg text-octo-ivory">
      {/* THE WINDOW BAR (#1352) — identity, modes, the mode's one action. It
          spans the window, so the switcher sits at its centre; the identity
          cluster and the switcher are gated on an active workspace (with none,
          the empty-project layer covers the canvas, and a live control must
          never point at it). */}
      <WindowBar
        railCollapsed={isRailCollapsed}
        onToggleRail={() => setIsRailCollapsed((v) => !v)}
        identity={
          activeWorkspace ? (
            <ContextHeader
              workspaceName={activeWorkspace.name}
              branch={activeWorkspace.branch}
              gitStatus={gitStatus}
              pr={openPrByWs[activeWorkspace.id] ?? null}
              onOpenPr={(url) => ipc.openFileInSystem(url)}
              onFixChecks={handleFixChecks}
              workspace={activeWorkspace}
              projectName={activeProject?.name ?? project?.name ?? null}
              issueTrackerConfigured={issueTrackerConfigured}
              jiraProjectKey={activeProject?.jiraProjectKey ?? null}
              missionIntent={activeMissionIntent}
              missionId={activeMissionId}
              missionExecIsolation={activeMissionExecIsolation}
              missionGitIsolation={activeMissionGitIsolation}
            />
          ) : null
        }
        mode={activeWorkspace ? activeMode : null}
        onModeChange={setMode}
        workspaceId={activeWorkspaceId ?? undefined}
        tail={modeMeta}
        tailTitle={modeMetaText}
        action={modeAction}
        onOpenMissionControl={() => setMissionControlOpen(true)}
        onToggleScratchpad={toggleScratchpad}
        companionOpen={!companionFold.collapsed}
        companionFoldedForPanes={companionFold.folded}
        onToggleCompanion={toggleCompanion}
      />
      {/* The body row paints the well (the surface ladder, owner 2026-12-01):
          the rail and the Companion paint their own grounds over it, so the
          well is the canvas and the gutters beside it. */}
      <div className="flex min-h-0 flex-1 bg-octo-well">
      <WorkspaceRail
        projects={projectGroups}
        activeWorkspaceId={activeWorkspaceId}
        onSelect={handleSelectWorkspace}
        onCustomize={(id) => setCustomizingWorkspaceId(id)}
        onContextMenu={(workspaceId, x, y, fromKeyboard) => setContextMenu({ workspaceId, x, y, fromKeyboard })}
        onNewWorkspaceForProject={(projectId) => {
          setCreatorProjectId(projectId);
          setCreatorGroupId(null);
          setShowCreator(true);
        }}
        onNewWorkspaceInGroup={(projectId, groupId) => {
          setCreatorProjectId(projectId);
          setCreatorGroupId(groupId);
          setShowCreator(true);
        }}
        onAddProject={() => setShowAddProject(true)}
        onProjectContextMenu={handleProjectContextMenu}
        closedProjects={closedProjects}
        onReopenProject={handleReopenProject}
        gitSummaryByWs={gitSummaryByWs}
        prByWs={prByWs}
        runningByWs={runningByWs}
        isCollapsed={isRailCollapsed}
        onOpenSettings={() => setSettingsTab("general")}
        onReorderProjects={(ids) => void setProjectOrderAction(ids)}
        shortcutByWs={shortcutByWs}
        onArchiveMerged={(workspaceId) => {
          const ws = Object.values(workspacesByProjectId).flat().find((w) => w.id === workspaceId);
          const path = ws
            ? (recentProjects.find((p) => p.id === ws.projectId)?.path ??
              (project?.id === ws.projectId ? project.path : undefined))
            : undefined;
          if (!ws || !path) return;
          // Undo can't bring local files back, so those are confirmed first.
          const localFiles = useWorkspaceStore.getState().localFilesByWs[ws.id] ?? [];
          if (localFiles.length > 0) {
            setArchivingMerged({ projectId: ws.projectId, path, missions: [ws], localFiles: { [ws.id]: localFiles } });
          } else void archiveMergedMissions(ws.projectId, path, [ws]);
        }}
      />

      <main className="mx-[var(--shell-gutter)] flex min-w-0 flex-1 flex-col overflow-hidden">
        {/* CONTENT ROW — the canvas column. The workspace's identity and the
            modes live in the window bar above (#1352). */}
        <div className="flex min-w-0 flex-1 overflow-hidden">
        {/* LEFT COLUMN — always mounted so the canvas (and the TerminalPanes
            inside the Run mode panel) survive any moment when there's no
            active workspace, e.g. just after creating a fresh project that
            has zero workspaces yet. Previously a top-level
            {activeWorkspace ? <shell> : <EmptyState>} conditional was
            unmounting every running PTY whenever the user crossed that
            boundary. */}
        {/* The stack applies once (#1352): the air between the window bar and
            the canvas. */}
        <div className="relative flex min-w-0 flex-1 flex-col overflow-hidden pt-[var(--shell-stack)] pb-[var(--shell-foot)]">
          <CanvasSplit>
            <div className="relative w-full h-full min-w-0 flex-1 overflow-hidden">
              {/* Talk panel — chat for the active workspace. */}
              <ModeOverlay active={!!activeWorkspace && activeMode === "talk"}>
                {/* Each mode canvas has its own error boundary: a crash in one
                    shows an inline "Try again" card, and the others keep working. */}
                <ErrorBoundary surface="Talk" resetKey={activeWorkspaceId}>
                {activeWorkspace && (
                  <TalkSeat
                    workspaceId={activeWorkspace.id}
                    onToggle={() => void shortcutCtx.toggleTalkSeat()}
                    onPick={() => setSessionSwitcher("talk")}
                  >
                    <ChatView
                      workspaceId={activeChatId!}
                      workspacePath={activeWorkspace.worktreePath || project.path}
                      active={activeMode === "talk"}
                      onOpenSettings={() => setSettingsTab("general")}
                      onOpenBudgets={openBudgetsSettings}
                      onOpenInEditor={(p) => navigateToFile(p, "editor")}
                      onRunInTerminal={handleRunInTerminal}
                    />
                  </TalkSeat>
                )}
                {/* One-shot first-run invite — floats over the Talk canvas
                    (where every new user lands); eligibility gated inside. */}
                {activeWorkspace && <FirstRunInvite onSendCrew={() => void handleSendFirstCrew()} onOpenReadiness={() => setSettingsTab("general")} />}
                </ErrorBoundary>
              </ModeOverlay>

              {/* Run panel — one terminal card (#1352, spec §3.11): the
                  session tabs in its head, the slots the sessions'
                  panes are drawn over in its body. The panes themselves live
                  in the TerminalHost below, so they survive project switches,
                  new-project creation and a crash here. Switching session
                  lives in the card's head, not in the Companion: collapsing
                  the Companion must never remove the only way to change
                  session. */}
              <ModeOverlay active={!!activeWorkspace && activeMode === "run"}>
                <ErrorBoundary surface="Run">
                {activeWorkspace && activeWorkspaceId && terminals.length > 0 && (
                  <RunCard
                    workspaceId={activeWorkspaceId}
                    onOpenSwitcher={() => setSessionSwitcher("switch")}
                    onOpenBeside={openBeside}
                  />
                )}
                {activeWorkspace && terminals.length === 0 && (
                  <RunEmptyState
                    onStart={() => {
                      createTerminal(activeWorkspaceId!, "Main").catch(console.error);
                    }}
                  />
                )}
                </ErrorBoundary>
              </ModeOverlay>

              {/* Review panel — only meaningful with an active workspace. The
                  navigator and the canvas sit 12px apart on the ground (#1352). */}
              <ModeOverlay active={!!activeWorkspace && activeMode === "review"}>
                <ErrorBoundary surface="Review" resetKey={activeWorkspaceId}>
                {activeWorkspace && (
                  <div className="flex h-full min-h-0 gap-3">
                    {/* Left: unified, collapsible Changes + Files navigator */}
                    <ReviewSidebar
                      changedCount={gitStatus?.changedFiles.length ?? 0}
                      projectPath={activeWorkspace.worktreePath || project.path}
                      workspaceId={activeWorkspaceId!}
                      diff={gitDiff}
                      onChangesFileClick={(filePath) => {
                        toWorkingTree();
                        navigateToFile(filePath, "diff");
                      }}
                      registerFocusCommit={registerFocusCommit}
                      fileTree={fileTreeProps ?? {
                        rootPath: activeWorkspace.worktreePath || project.path,
                        rootLabel: activeWorkspace.name,
                        changedPaths: new Set(),
                      }}
                      onChangesChange={() => {
                        // Refetch diff + status after commit / push so the
                        // canvas catches up immediately — unless the user has
                        // switched workspace meanwhile (#908).
                        const path = activeWorkspace.worktreePath || project.path;
                        const wsId = activeWorkspaceId!;
                        const readIgnoreWs = ignoreWs;
                        refetchForWorkspace(
                          wsId,
                          () =>
                            Promise.all([
                              ipc.getGitStatus(path),
                              ipc.getGitDiff(path, readIgnoreWs).catch(() => ""),
                              ipc.getCommittedDiff(wsId, readIgnoreWs).catch(() => null),
                            ]),
                          () => useWorkspaceStore.getState().activeId,
                          ([s, d, c]) => {
                            setGitStatus(s);
                            setGitDiff(d);
                            setGitDiffWs(wsId);
                            setGitDiffIgnoreWs(readIgnoreWs);
                            useReviewSource.getState().setCommitted(wsId, c);
                          },
                        ).catch(() => {});
                      }}
                    />

                    {/* Centre: ReviewCanvas with Diff/Editor toggle */}
                    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                      <ReviewCanvas
                        // ModeOverlay keeps its children mounted, so the canvas
                        // has to be told when it is the mode on screen — its
                        // window-level shortcuts must not fire from TALK/RUN.
                        active={activeMode === "review"}
                        workspaceId={activeWorkspaceId!}
                        workspacePath={activeWorkspace.worktreePath || project.path}
                        gitStatus={gitStatus}
                        gitDiff={reviewDiff}
                        diffWorkspaceId={gitDiffWs}
                        diffIgnoreWhitespace={gitDiffIgnoreWs}
                        source={reviewSource}
                        commitsAhead={committed?.commits ?? 0}
                        base={committed?.base ?? null}
                        mergeBase={committed?.mergeBase ?? null}
                        turn={reviewTurn}
                        turnRead={turnRead}
                        onSourceChange={(src) => useReviewSource.getState().pick(activeWorkspaceId!, src)}
                        viewMode={reviewViewMode}
                        onViewModeChange={setReviewViewMode}
                        onOpenFileAtLine={(p, line) => navigateToFile(p, "editor", line)}
                        onDiffChange={() => {
                          // Re-fetch git status + diff after a hunk action,
                          // for the workspace it was taken in (#908).
                          const path = activeWorkspace.worktreePath || project.path;
                          const wsId = activeWorkspaceId!;
                          const readIgnoreWs = ignoreWs;
                          refetchForWorkspace(
                            wsId,
                            () =>
                              Promise.all([
                                ipc.getGitStatus(path),
                                ipc.getGitDiff(path, readIgnoreWs).catch(() => ""),
                              ]),
                            () => useWorkspaceStore.getState().activeId,
                            ([s, d]) => {
                              setGitStatus(s);
                              setGitDiff(d);
                              setGitDiffWs(wsId);
                              setGitDiffIgnoreWs(readIgnoreWs);
                            },
                          ).catch(() => {});
                        }}
                        initialTestCommand={activeWorkspace.testCommand ?? null}
                        onFocusCommit={() => focusCommitFn.current?.()}
                        diffError={reviewDiffError}
                        onRetryDiff={() => {
                          // Reading again shows the loading card until it lands.
                          setReviewDiffError(null);
                          setGitDiffWs(null);
                          setReviewRetry((n) => n + 1);
                        }}
                      >
                        {/* Editor mode content */}
                        <EditorTabs workspaceId={activeWorkspaceId!} />
                        <EditorBreadcrumb
                          path={editorActivePath}
                          rootPath={activeWorkspace.worktreePath || project.path}
                          onReveal={(p) => locateInTreeFn.current?.(p)}
                        />
                        <EditorWithPreview
                          workspaceId={activeWorkspaceId!}
                          workspacePath={activeWorkspace.worktreePath || project.path}
                          diffText={gitDiff}
                        />
                      </ReviewCanvas>
                    </div>
                  </div>
                )}
                </ErrorBoundary>
              </ModeOverlay>

              {/* Direct mode overlay */}
              <ModeOverlay active={!!activeWorkspace && activeMode === "direct"}>
                <ErrorBoundary surface="Direct" resetKey={activeWorkspaceId}>
                {activeWorkspace && (
                  <DirectCanvas
                    key={activeWorkspace.id}
                    active={activeMode === "direct"}
                    workspaceId={activeWorkspace.id}
                    defaultTask={activeWorkspace.task || ""}
                    linkedIssueKey={activeWorkspace.linkedIssueKey ?? null}
                    workspacePath={activeWorkspace.worktreePath || project.path}
                    onOpenFile={(p) => navigateToFile(p, "editor")}
                  />
                )}
                </ErrorBoundary>
              </ModeOverlay>

              {/* Every TerminalPane, for ALL (workspace, terminal) pairs, mounted
                  unconditionally and drawn over its slot in the active mode.
                  Never gated by activeWorkspace, so PTYs and scrollback
                  survive project switches and new-project creation. The host
                  holds its own Run error boundary: a crash there unmounts the
                  panes, but their PTYs live in the daemon and reattach when
                  Try again remounts them. */}
              <TerminalHost
                mode={
                  !activeWorkspace
                    ? null
                    : activeMode === "run"
                      ? "run"
                      : activeMode === "talk" && (talkSeatOpen || talkSlotShown)
                        ? "talk"
                        : null
                }
                terminalIds={allTerminalIds}
                onPaneFocus={(id) => {
                  // Focus in Talk's seat is Talk's own: never `activeByWs`.
                  const t = allTerminalRefs.get(id);
                  if (!t) return;
                  if (activeMode === "talk") {
                    useTerminalLayoutStore.getState().setTalkFocused(t.workspaceId, true);
                    return;
                  }
                  setActiveTerminal(t.workspaceId, id);
                }}
                renderPane={(id, shown) => {
                  const t = allTerminalRefs.get(id);
                  if (!t) return null;
                  const ws = workspaces.find((w) => w.id === t.workspaceId);
                  return (
                    <TerminalPane
                      terminalId={t.id}
                      workspaceId={t.workspaceId}
                      workspacePath={ws?.worktreePath || project.path}
                      workspaceName={ws?.name}
                      label={t.label}
                      shown={shown}
                      focused={shown && (activeMode === "talk" ? talkSeatFocused : t.id === activeTerminalId)}
                      layoutVersion={layoutVersion}
                      onSpawn={() => markRunning(t.workspaceId, t.id, true)}
                      onSpawnError={() => markFailed(t.workspaceId, t.id, true)}
                      onFirstOutput={() => markStarted(t.workspaceId, t.id)}
                      onExit={() => markRunning(t.workspaceId, t.id, false)}
                      onReattach={() => {
                        // Mark as running (it already was, but be explicit).
                        markRunning(t.workspaceId, t.id, true);
                      }}
                      onOpenFile={(p, line, col) => navigateToFile(p, "editor", line, col)}
                    />
                  );
                }}
              />
            </div>
          </CanvasSplit>

            {/* Workspace creator overlay (from the rail "+" button or project header). */}
            {showCreator && (() => {
              const targetProjectId = creatorProjectId || project.id;
              const targetProject = getProjectById(targetProjectId);
              return targetProject ? (
                <ErrorBoundary
                  surface="New mission"
                  variant="overlay"
                  onDismiss={() => {
                    setShowCreator(false);
                    setCreatorProjectId(null);
                    setCreatorGroupId(null);
                  }}
                >
                {/* A sheet over the window (#1352): it brings its own scrim. */}
                <MissionCreator
                  projectId={targetProject.id}
                  projectPath={targetProject.path}
                  projectJiraKey={targetProject.jiraProjectKey}
                  groupId={creatorGroupId}
                  onCreated={() => {
                    setShowCreator(false);
                    setCreatorProjectId(null);
                    setCreatorGroupId(null);
                  }}
                  onCancel={() => {
                    setShowCreator(false);
                    setCreatorProjectId(null);
                    setCreatorGroupId(null);
                  }}
                />
                </ErrorBoundary>
              ) : null;
            })()}

            {/* Empty-project layer — overlays the canvas when the project is
                genuinely empty. The LEFT COLUMN div (immediately above,
                `relative flex min-w-0 flex-1 ...`) is this layer's nearest
                positioned ancestor, so `absolute inset-0` is scoped to that
                column only — WorkspaceRail and PerfMonitorBar are siblings
                further up the tree (outside LEFT COLUMN entirely) and stay
                mounted/interactive underneath it. The shell underneath also
                stays mounted so any running terminals from other projects
                keep their PTYs and scrollback intact. While
                `hasStaleActiveState` is true (a workspace exists but
                `activeId` doesn't resolve to it yet) this deliberately
                renders nothing — the effect above self-heals and the next
                render picks up `activeWorkspace`, so the screen never lies
                about a project having no workspaces. */}
            {!activeWorkspace && !hasStaleActiveState && (
              <div className="absolute inset-0 z-40 bg-octo-well octo-fade-in">
                <ErrorBoundary surface="New mission">
                <EmptyProjectState
                  projectName={project.name}
                  onCreateWorkspace={() => setShowInlineCreator(true)}
                  onDismiss={dismissTarget ? handleDismissEmptyState : undefined}
                  dismissWorkspaceName={dismissTarget?.workspace.name}
                />
                {/* The New mission sheet opens over the empty state (#1352). */}
                {showInlineCreator && (
                  <MissionCreator
                    projectId={project.id}
                    projectPath={project.path}
                    onCreated={() => setShowInlineCreator(false)}
                    onCancel={() => setShowInlineCreator(false)}
                  />
                )}
                </ErrorBoundary>
              </div>
            )}
        </div>
        </div>
      </main>

      {/* RIGHT RAIL — the Companion, always mounted. When there's no active
          workspace the panel just shows empty/default data; the structure is
          preserved. The mode switcher and the Companion's toggle live in the
          window bar. The dock (`CompanionDock`) holds its place, its resize
          handle, its fold to no width and its float over split panes. */}
      <CompanionDock
        ref={companionRef}
        folded={companionFold.collapsed}
        width={companionStrip ? COMPANION_COLLAPSED_WIDTH : companionWidth}
        over={companionFold.over}
        floatWidth={companionWidth}
        resizable={!isCompanionCollapsed && !panesFold}
        resizing={companionResizing}
        onResizeStart={startCompanionResize}
        onResetWidth={resetCompanionWidth}
        onGlideEnd={onCompanionGlideEnd}
      >
          {/* No compact form: folded, the Companion takes no width and its
              dock clips and goes inert, so an error card from before the fold
              can neither spill into the canvas nor take focus (#1352). */}
          <ErrorBoundary surface="Companion" resetKey={activeWorkspaceId}>
          <Companion
            mode={activeMode}
            workspaceId={activeWorkspaceId}
            contextProps={companionContextProps}
            historyProps={companionHistoryProps}
            workspace={activeWorkspace ?? null}
            project={activeProject ?? null}
            issueTrackerConfigured={issueTrackerConfigured}
            onBacklogTicketContextMenu={handleBacklogTicketContextMenu}
            reviewProps={
              activeWorkspace
                ? {
                    gitStatus,
                    workspacePath: activeWorkspace.worktreePath || activeProject?.path || "",
                  }
                : null
            }
            runProps={activeWorkspace ? { gitStatus, changeStats: runChangeStats, ahead: runAhead } : null}
            onJumpToFile={handleJumpToFile}
            onOpenReview={() => setMode("review")}
            collapsed={companionFold.collapsed}
            onOpenLogbook={() => setLogbookOpen(true)}
            onMakeProject={activeProject?.sketch ? handleMakeProject : undefined}
        />
          </ErrorBoundary>
      </CompanionDock>
      </div>
      <PerfMonitorBar
        workspacePath={activeWorkspace?.worktreePath ?? project?.path}
        projectName={activeProject?.name ?? project?.name ?? null}
      />

      {/* Palettes and dialogs: a crash shows the error card in a ModalShell,
          where Try again remounts the surface and Close dismisses it. */}
      {customizingWorkspace && (
        <ErrorBoundary surface="Customize workspace" variant="overlay" onDismiss={() => setCustomizingWorkspaceId(null)}>
        <div
          className="absolute inset-0 z-30 flex items-start justify-start bg-black/30 p-2 octo-overlay-enter"
          onClick={() => setCustomizingWorkspaceId(null)}
          role="dialog"
          aria-modal="true"
        >
          <div onClick={(e) => e.stopPropagation()} className="ml-14 mt-12 octo-modal-enter">
            <WorkspaceCustomizeMenu
              initialGlyph={customizingWorkspace.glyph}
              initialTint={customizingWorkspace.tint}
              defaultGlyph={resolveMonogram({ ...customizingWorkspace, glyph: null, tint: null }).glyph}
              onSubmit={handleCustomizeSubmit}
              onCancel={() => setCustomizingWorkspaceId(null)}
            />
          </div>
        </div>
        </ErrorBoundary>
      )}

      {renamingWorkspace && (
        <ErrorBoundary surface="Rename workspace" variant="overlay" onDismiss={() => setRenamingWorkspace(null)}>
        <ModalShell onClose={() => setRenamingWorkspace(null)} ariaLabel="Rename workspace">
          <RenameDialog
            title="Rename workspace"
            label="Name"
            initialValue={renamingWorkspace.name}
            onSubmit={(name) => {
              void useWorkspaceStore.getState().rename(renamingWorkspace.id, name);
              setRenamingWorkspace(null);
            }}
            onCancel={() => setRenamingWorkspace(null)}
          />
        </ModalShell>
        </ErrorBoundary>
      )}

      {(() => {
        const list = startsAfterFor ? Object.values(workspacesByProjectId).find((l) => l.some((w) => w.id === startsAfterFor)) : undefined;
        const waiting = list?.find((w) => w.id === startsAfterFor);
        const close = () => setStartsAfterFor(null);
        return list && waiting ? (
          <ErrorBoundary surface="Start after" variant="overlay" onDismiss={close}>
          <ModalShell onClose={close} ariaLabel="Start after">
            <StartsAfterDialog workspace={waiting} candidates={list.filter((w) => w !== waiting)} onClose={close} />
          </ModalShell>
          </ErrorBoundary>
        ) : null;
      })()}

      {/* Session switcher (⌘⌥K / the session tabs). Available with zero
          sessions too — its last row opens one, which is exactly what an empty
          workspace needs. */}
      {sessionSwitcher && activeWorkspaceId && (
        <ErrorBoundary surface="Session switcher" variant="overlay" onDismiss={() => setSessionSwitcher(null)}>
        <SessionSwitcher
          workspaceId={activeWorkspaceId}
          pairing={sessionSwitcher !== "switch"}
          talk={sessionSwitcher === "talk"}
          onClose={() => setSessionSwitcher(null)}
        />
        </ErrorBoundary>
      )}

      {conversationSwitcher && activeWorkspaceId && activeMode === "talk" && (
        <ErrorBoundary surface="Conversation switcher" variant="overlay" onDismiss={() => setConversationSwitcher(false)}>
        <ConversationSwitcher
          chats={companionHistoryProps.chats}
          activeChatId={companionHistoryProps.activeChatId}
          streamingChatIds={companionHistoryProps.streamingChatIds}
          onSelect={handleSelectChat}
          onNew={handleNewChat}
          onClose={() => setConversationSwitcher(false)}
        />
        </ErrorBoundary>
      )}

      <ErrorBoundary surface="Command palette" variant="overlay" onDismiss={() => setShowPalette(false)}>
      <CommandPalette
        open={showPalette}
        onClose={() => setShowPalette(false)}
        onNewSession={() => {
          setShowPalette(false);
          setShowCreator(true);
        }}
        onToggleTokens={() => setSettingsTab("usage")}
        onOpenPullRequest={
          activeWorkspaceId ? () => usePrStore.getState().openComposer(activeWorkspaceId) : undefined
        }
        onOpenIt={activeWorkspaceId ? () => useRunRecipeStore.getState().open(activeWorkspaceId) : undefined}
        served={
          activeWorkspace && servedListeners.length
            ? { workspace: activeWorkspace.name, ports: servedListeners.map((l) => l.port), onOpen: (port) => openServed(port) }
            : undefined
        }
        onOpenBudgets={openBudgetsSettings}
        runSessions={
          activeWorkspaceId
            ? {
                // The session already in focus in Run has nothing to switch to.
                sessions: terminals.filter((t) => !(activeMode === "run" && t.id === activeTerminalId)),
                onSwitch: (id) => {
                  setMode("run");
                  setActiveTerminal(activeWorkspaceId, id);
                },
              }
            : undefined
        }
        talkModel={{ current: activeModel, onSet: (id) => useChatStore.getState().setModel(id) }}
        talk={
          activeWorkspaceId
            ? {
                onNew: () => {
                  setMode("talk");
                  handleNewChat();
                },
                onSwitch: () => {
                  setMode("talk");
                  setConversationSwitcher(true);
                },
                onCopy: companionHistoryProps.activeChatId
                  ? () => handleExportChat(companionHistoryProps.activeChatId!)
                  : undefined,
                // A frame later: the palette hands the focus back to its
                // opener as it closes, and Talk has to be on screen.
                onFocusApproval: approvalWaiting
                  ? () => {
                      setMode("talk");
                      requestAnimationFrame(() => void focusOldestCard());
                    }
                  : undefined,
                mode:
                  activeThreadId && threadMode && !threadMode.forced
                    ? {
                        current: threadMode.effective,
                        onSet: (m: PermissionMode) => void usePermissionModeStore.getState().set(activeThreadId, m),
                      }
                    : undefined,
              }
            : undefined
        }
        projects={projectGroups}
        runningByWs={runningByWs}
        onSelectWorkspace={handleSelectWorkspace}
        onRevealGroup={(groupId) => {
          // The slim rail draws no group names: open it to show the one asked for.
          setIsRailCollapsed(false);
          revealGroup(groupId);
        }}
      />
      </ErrorBoundary>

      {(() => {
        const ws = prComposerFor ? workspaces.find((w) => w.id === prComposerFor) : undefined;
        const path = ws?.worktreePath ?? project?.path;
        if (!ws || !path) return null;
        return (
          <ErrorBoundary surface="Pull request" variant="overlay" onDismiss={() => usePrStore.getState().closeComposer()}>
          <PrComposer
            key={ws.id}
            workspace={ws}
            workspacePath={path}
            onClose={() => usePrStore.getState().closeComposer()}
          />
          </ErrorBoundary>
        );
      })()}

      {activeWorkspace && (
        <ErrorBoundary surface="Search" variant="overlay" onDismiss={() => setShowSearch(false)}>
        <WorkspaceSearchPalette
          open={showSearch}
          initialMode={searchMode}
          workspacePath={activeWorkspace.worktreePath || project!.path}
          onClose={() => setShowSearch(false)}
          onOpenFile={(relativePath, line, col) =>
            navigateToFile(relativePath, "editor", line, col)
          }
        />
        </ErrorBoundary>
      )}

      <ErrorBoundary surface="Settings" variant="overlay" onDismiss={() => setSettingsTab(null)}>
      <Settings
        open={settingsTab !== null}
        initialTab={settingsTab ?? "general"}
        focus={settingsTab === "usage" ? settingsFocus : null}
        onClose={() => {
          setSettingsTab(null);
          setSettingsFocus(null);
        }}
        onIssueTrackerConfigSaved={refreshIssueTrackerConfigured}
        onOpenFile={activeWorkspace ? (p) => navigateToFile(p, "editor") : undefined}
      />
      </ErrorBoundary>

      {/* Project context menu (right-click on project header) */}
      {projectContextMenu && (() => {
        const proj =
          recentProjects.find((p) => p.id === projectContextMenu.projectId) ??
          (project?.id === projectContextMenu.projectId ? project : null);
        if (!proj) return null;
        const projPath = proj.path;
        const copyPath = async () => {
          setProjectContextMenu(null);
          await copyToClipboard(projPath, "Path copied");
        };
        // The rail's top level as it is drawn, so "Move up" and "Move down"
        // step the way the eye expects: among a group's projects for a
        // project in one, over a whole group for a loose project.
        const railLayout = layoutProjects(projectGroups, projectScopeGroups);
        const stepUp = stepInRail(railLayout, proj.id, -1);
        const stepDown = stepInRail(railLayout, proj.id, 1);
        const projGroupId = projectScopeGroups.some((g) => g.id === proj.groupId) ? (proj.groupId ?? null) : null;
        // Exactly the rows that say "merged · archive?" (#963).
        const mergedMissions = archivableMissions(
          workspacesByProjectId[proj.id] ?? [],
          runStateByWs,
          runningByWs,
          mergedPrByWs,
          prByWs,
          gitSummaryByWs,
        );
        const dismissProjectMenu = () => {
          const closing = projectContextMenu;
          setProjectContextMenu(null);
          // A menu the keyboard opened gives the focus back to its project
          // line, so Escape does not drop the keyboard out of the rail.
          // Held, not only set: "Move to group" renders the line under another
          // parent, and the focus has to follow it there.
          if (closing.fromKeyboard) holdProjectLineFocus(closing.projectId);
        };
        return (
          <ErrorBoundary surface="Project menu" variant="overlay" onDismiss={() => setProjectContextMenu(null)}>
          <ProjectContextMenu
            projectId={projectContextMenu.projectId}
            projectName={proj.name}
            x={projectContextMenu.x}
            y={projectContextMenu.y}
            onRevealInFinder={() => {
              setProjectContextMenu(null);
              void ipc.revealInFinder(projPath).catch((err) =>
                pushToast({ level: "error", title: "Reveal failed", body: String(err) }),
              );
            }}
            onCopyPath={() => void copyPath()}
            onOpenInEditor={() => {
              setProjectContextMenu(null);
              void ipc.openInEditor(projPath).catch((err) =>
                pushToast({ level: "error", title: "Open in editor failed", body: String(err) }),
              );
            }}
            onOpenInTerminal={() => {
              setProjectContextMenu(null);
              void ipc.openInTerminal(projPath).catch((err) =>
                pushToast({ level: "error", title: "Open in terminal failed", body: String(err) }),
              );
            }}
            onRename={() => handleRenameProject(projectContextMenu.projectId)}
            onChangeTint={() => {
              setCustomizingProjectId(projectContextMenu.projectId);
              setShowProjectCustomizer(true);
              setProjectContextMenu(null);
            }}
            onSetJiraProjectKey={() => {
              const id = projectContextMenu.projectId;
              void useIssuesStore.getState().loadTracker(id);
              void ipc.getEpikuConfig().then(setEpikuSettings).catch(() => setEpikuSettings(null));
              setJiraProjectKeyEditorOpen({ projectId: id });
              setProjectContextMenu(null);
            }}
            onViewArchived={() => {
              setArchivedForProject({ id: proj.id, name: proj.name, path: proj.path });
              setProjectContextMenu(null);
            }}
            mergedCount={mergedMissions.length}
            onArchiveMerged={() => {
              const files = useWorkspaceStore.getState().localFilesByWs;
              const localFiles = Object.fromEntries(mergedMissions.map((w) => [w.id, files[w.id] ?? []]));
              setArchivingMerged({ projectId: proj.id, path: proj.path, missions: mergedMissions, localFiles });
              setProjectContextMenu(null);
            }}
            onNewGroup={() => void createMissionGroup(proj.id)}
            projectGroups={projectScopeGroups}
            projectGroupId={projGroupId}
            onMoveToGroup={(groupId) => void moveProjectToGroup(proj.id, groupId)}
            onNewProjectGroup={() => void createProjectGroup(proj.id)}
            onRemoveFromGroup={() => void moveProjectToGroup(proj.id, null)}
            pinned={proj.pinned}
            canMoveUp={stepUp !== null}
            canMoveDown={stepDown !== null}
            onTogglePin={() => {
              void setProjectPinnedAction(projectContextMenu.projectId, !proj.pinned);
              setProjectContextMenu(null);
            }}
            onMoveUp={() => {
              if (stepUp) void setProjectOrderAction(stepUp);
              setProjectContextMenu(null);
            }}
            onMoveDown={() => {
              if (stepDown) void setProjectOrderAction(stepDown);
              setProjectContextMenu(null);
            }}
            onClose={() => handleCloseProject(projectContextMenu.projectId)}
            onDelete={() => handleDeleteProject(projectContextMenu.projectId)}
            onDismiss={dismissProjectMenu}
          />
          </ErrorBoundary>
        );
      })()}

      {archivedForProject && (
        <ErrorBoundary surface="Archived workspaces" variant="overlay" onDismiss={() => setArchivedForProject(null)}>
        <ModalShell onClose={() => setArchivedForProject(null)} ariaLabel="Archived workspaces">
          <ArchivedWorkspacesModal
            projectId={archivedForProject.id}
            projectName={archivedForProject.name}
            projectPath={archivedForProject.path}
            onRestored={(pid) => {
              void loadAllWorkspaces([pid]);
              void useGroupsStore.getState().load();
              void loadGitSummaries(pid);
              const p = recentProjects.find((x) => x.id === pid)?.path ?? (project?.id === pid ? project.path : undefined);
              if (p) void loadProjectPrs(pid, p);
            }}
            onClose={() => setArchivedForProject(null)}
          />
        </ModalShell>
        </ErrorBoundary>
      )}

      {archivingMerged && (
        <ErrorBoundary surface="Archive merged missions" variant="overlay" onDismiss={() => setArchivingMerged(null)}>
          <ConfirmDialog
            title={
              archivingMerged.missions.length === 1
                ? "Archive this merged mission?"
                : `Archive ${archivingMerged.missions.length} merged missions?`
            }
            body={archiveMergedBody(
              archivingMerged.missions.map((w) => ({
                name: w.name || w.branch || "Mission",
                localFiles: archivingMerged.localFiles[w.id] ?? [],
              })),
            )}
            destructiveLabel={archivingMerged.missions.length === 1 ? "Archive it" : "Archive them"}
            onConfirm={() => {
              const { projectId, path, missions, localFiles } = archivingMerged;
              setArchivingMerged(null);
              // Exactly the paths this confirm named: any other stops that mission.
              void archiveMergedMissions(projectId, path, missions, localFiles);
            }}
            onCancel={() => setArchivingMerged(null)}
          />
        </ErrorBoundary>
      )}

      {/* Project customization menu */}
      {showProjectCustomizer && customizingProjectId && (() => {
        const proj = recentProjects.find(p => p.id === customizingProjectId);
        if (!proj) return null;

        const customizations = JSON.parse(localStorage.getItem("projectCustomizations") || "{}");
        const customized = customizations[customizingProjectId] || {};

        return (
          <ErrorBoundary surface="Customize project" variant="overlay" onDismiss={() => setShowProjectCustomizer(false)}>
          <div
            className="absolute inset-0 z-30 flex items-start justify-start bg-black/30 p-2 octo-overlay-enter"
            onClick={() => setShowProjectCustomizer(false)}
            role="dialog"
            aria-modal="true"
          >
            <div onClick={(e) => e.stopPropagation()} className="ml-14 mt-12 octo-modal-enter">
              <ProjectCustomizeMenu
                currentName={customized.name || proj.name}
                // The project's stored tint (the backend's, else the legacy
                // localStorage one), or null: no default hue, so saving only a
                // rename never tints an untinted project (#1352).
                currentTint={storedTint(proj.tint, customized.tint)}
                onCustomized={(name, tint) => handleProjectCustomized(name, tint)}
                onCancel={() => setShowProjectCustomizer(false)}
              />
            </div>
          </div>
          </ErrorBoundary>
        );
      })()}

      {makingProject && makingOf && (
        <ErrorBoundary surface="Make it a project" variant="overlay" onDismiss={() => setMakingProject(null)}>
          <MakeProjectDialog
            sketch={makingOf}
            workspaceId={makingProject.workspaceId}
            main={makingProject.main}
            onKeep={(name) => keepSketch(makingOf, name)}
            onBegin={async (name, brief) => {
              await keepSketch(makingOf, name);
              // The project is kept by now, and the dialog gone with the sketch.
              const why = await stageGreenfield(makingProject.workspaceId, brief, null, null)
                .then((staged) => (staged ? null : "The crews couldn't be read."))
                .catch(errorText);
              if (why) pushToast({ level: "error", title: "The crew isn't ready", body: `${name} is a project, and its conversation is in Talk. ${why}` });
            }}
            onStartFresh={async (name, idea, brief) => {
              await handleGenesis(idea, name, "~/Octopush", null, null, { kind: "gated", budgetUsd: null, brief });
              const { error } = useProjectStore.getState();
              if (error) {
                useProjectStore.setState({ error: null });
                throw error;
              }
              setMakingProject(null);
            }}
            onClose={() => setMakingProject(null)}
          />
        </ErrorBoundary>
      )}

      {/* Project delete confirmation dialog */}
      {deletingProjectId && (() => {
        const proj = recentProjects.find(p => p.id === deletingProjectId);
        if (!proj) return null;

        return (
          <ErrorBoundary surface="Delete project" variant="overlay" onDismiss={() => setDeletingProjectId(null)}>
          <DeleteProjectDialog
            project={proj}
            onConfirm={() => handleConfirmDeleteProject(deletingProjectId!)}
            onCancel={() => setDeletingProjectId(null)}
          />
          </ErrorBoundary>
        );
      })()}

      {/* Workspace context menu (right-click on monogram) */}
      {contextMenu && (() => {
        let ws = null;
        for (const projectWs of Object.values(workspacesByProjectId)) {
          ws = projectWs.find((w) => w.id === contextMenu.workspaceId);
          if (ws) break;
        }
        if (!ws) return null;
        const workspace = ws;
        const wsBranch = workspace.branch ?? "";
        const proj =
          recentProjects.find((p) => p.id === workspace.projectId) ??
          (project?.id === workspace.projectId ? project : null);
        const manualKey = workspace.linkedIssueKey ?? null;
        const wsTracker = trackerByProject[workspace.projectId]?.active ?? null;
        // Under Epiku a branch's dotted id links only when it is a story of
        // the loaded list (the active project's) or one getIssue read.
        const issuesNow = useIssuesStore.getState();
        const detectedKey = detectTrackerKey(
          wsBranch,
          wsTracker,
          proj?.jiraProjectKey ?? null,
          (key) => issuesNow.projectId === workspace.projectId && isKnownStory(issuesNow, key),
        );
        const ticketKey = manualKey ?? detectedKey;
        const wsLinkageKind: "linked" | "unlinked" = ticketKey ? "linked" : "unlinked";
        const wsPath = workspace.worktreePath ?? proj?.path ?? "";
        // Main worktree detection. The backend stores the main workspace's
        // worktree_path equal to the project root (never null), so the second
        // clause normally decides this; the null check is a defensive fallback.
        // Note: this is a raw string compare — the backend canonicalizes paths,
        // so a symlinked/non-canonical project path could in theory miss here.
        const isMain = !workspace.worktreePath || (!!proj && workspace.worktreePath === proj.path);
        const copy = async (text: string, label: string) => {
          setContextMenu(null);
          await copyToClipboard(text, label);
        };
        const wsGroups = contextMenuGroups;
        return (
          <ErrorBoundary surface="Workspace menu" variant="overlay" onDismiss={() => setContextMenu(null)}>
          <WorkspaceContextMenu
            x={contextMenu.x}
            y={contextMenu.y}
            workspaceName={workspace.name}
            ticketKey={ticketKey}
            isMain={isMain}
            onRevealInFinder={() => {
              setContextMenu(null);
              void ipc.revealInFinder(wsPath).catch((err) =>
                pushToast({ level: "error", title: "Reveal failed", body: String(err) }),
              );
            }}
            onCopyPath={() => void copy(wsPath, "Path copied")}
            onCopyBranch={() => void copy(wsBranch, "Branch copied")}
            onOpenInEditor={() => {
              setContextMenu(null);
              void ipc.openInEditor(wsPath).catch((err) =>
                pushToast({ level: "error", title: "Open in editor failed", body: String(err) }),
              );
            }}
            onOpenInTerminal={() => {
              setContextMenu(null);
              void ipc.openInTerminal(wsPath).catch((err) =>
                pushToast({ level: "error", title: "Open in terminal failed", body: String(err) }),
              );
            }}
            onCustomize={() => {
              setContextMenu(null);
              setCustomizingWorkspaceId(contextMenu.workspaceId);
            }}
            onRename={() => {
              setRenamingWorkspace({ id: workspace.id, name: workspace.name });
              setContextMenu(null);
            }}
            onArchive={() => {
              setContextMenu(null);
              void useWorkspaceStore.getState()
                .archive(workspace.id, proj?.path ?? "", workspace.branch ?? "", workspace.worktreePath ?? null)
                .then(() => pushToast({ level: "success", title: "Workspace archived", body: "The branch is kept." }))
                .catch((err) => pushToast({ level: "error", title: "Archive failed", body: String(err) }));
            }}
            onDelete={() => {
              setContextMenu(null);
              setDeletingWorkspaceId(contextMenu.workspaceId);
            }}
            onClose={() => setContextMenu(null)}
            linkageKind={wsLinkageKind}
            ticketNoun={ticketNoun(wsTracker)}
            onLinkJira={() => {
              setJiraTicketPickerOpen({ workspaceId: contextMenu.workspaceId, mode: "link" });
              setContextMenu(null);
            }}
            onChangeJira={() => {
              setJiraTicketPickerOpen({ workspaceId: contextMenu.workspaceId, mode: "change" });
              setContextMenu(null);
            }}
            onUnlinkJira={async () => {
              await ipc.updateWorkspaceLink(contextMenu.workspaceId, null);
              await useWorkspaceStore.getState().load(workspace.projectId);
              setContextMenu(null);
            }}
            groups={wsGroups}
            groupId={wsGroups.some((g) => g.id === workspace.groupId) ? workspace.groupId : null}
            onMoveToGroup={(groupId) => void moveMissionToGroup(workspace.id, groupId)}
            onNewGroup={() => void createMissionGroup(workspace.projectId, workspace.id)}
            onRemoveFromGroup={() => void moveMissionToGroup(workspace.id, null)}
            onStartAfter={isMain ? undefined : () => setStartsAfterFor(workspace.id)}
          />
          </ErrorBoundary>
        );
      })()}

      {/* Large-file confirmation dialog */}
      {largeFile && (
        <ErrorBoundary surface="Large file" variant="overlay" onDismiss={() => resolveLargeFile(false)}>
        <ConfirmDialog
          title="Large file"
          body={`${largeFile.path.split("/").pop()} is ${formatBytes(largeFile.size)}. Opening large files can make the editor slow. Open anyway?`}
          destructiveLabel="Open anyway"
          cancelLabel="Cancel"
          onConfirm={() => resolveLargeFile(true)}
          onCancel={() => resolveLargeFile(false)}
        />
        </ErrorBoundary>
      )}

      {/* Delete confirmation modal */}
      {deletingWorkspaceId && (() => {
        // Search across all workspaces from all projects
        let ws = null;
        for (const projectWs of Object.values(workspacesByProjectId)) {
          ws = projectWs.find((w) => w.id === deletingWorkspaceId);
          if (ws) break;
        }
        return ws ? (
          <ErrorBoundary surface="Delete workspace" variant="overlay" onDismiss={() => setDeletingWorkspaceId(null)}>
          <ConfirmDialog
            title={`Delete "${ws.name}"?`}
            body={`This will remove the worktree and branch from disk. This cannot be undone.`}
            destructiveLabel="Delete workspace"
            onConfirm={handleDeleteWorkspace}
            onCancel={() => setDeletingWorkspaceId(null)}
          />
          </ErrorBoundary>
        ) : null;
      })()}

      {/* Project switcher sheet — overlaid without unmounting the canvas */}
      {showAddProject && (
        <ErrorBoundary surface="Add project" variant="overlay" onDismiss={() => setShowAddProject(false)}>
        <div className="absolute inset-0 z-50 bg-octo-bg octo-fade-in">
          <NewProjectFlow
            onBack={() => setShowAddProject(false)}
            onGenesis={handleGenesis}
            onSketch={handleSketch}
          />
        </div>
        </ErrorBoundary>
      )}

      {/* Jira ticket picker modal (link / change from workspace context menu) */}
      {jiraTicketPickerOpen && (() => {
        const { issues: allIssues } = useIssuesStore.getState();
        // Find the workspace to get projectKey context
        let pickerWs = null;
        for (const projectWs of Object.values(workspacesByProjectId)) {
          pickerWs = projectWs.find((w) => w.id === jiraTicketPickerOpen.workspaceId);
          if (pickerWs) break;
        }
        const pickerProject = pickerWs
          ? recentProjects.find((p) => p.id === pickerWs!.projectId) ?? (project?.id === pickerWs.projectId ? project : null)
          : null;
        const pickerTracker = pickerProject ? trackerByProject[pickerProject.id]?.active ?? null : null;
        const pickerProjectKey = pickerTracker === "epiku" ? null : pickerProject?.jiraProjectKey ?? null;
        const noun = ticketNoun(pickerTracker);
        return (
          <ErrorBoundary surface="Ticket picker" variant="overlay" onDismiss={() => setJiraTicketPickerOpen(null)}>
          <JiraTicketPickerModal
            candidates={pickerCandidates(allIssues, useIssuesStore.getState(), {
              projectId: pickerProject?.id ?? null,
              tracker: pickerTracker,
            })}
            projectKey={pickerProjectKey}
            projectId={pickerProject?.id ?? null}
            tracker={pickerTracker}
            title={jiraTicketPickerOpen.mode === "link" ? `Link ${noun}` : `Change ${noun}`}
            onPick={async (key) => {
              await ipc.updateWorkspaceLink(jiraTicketPickerOpen.workspaceId, key);
              await useWorkspaceStore.getState().load(pickerWs!.projectId);
              void useIssuesStore.getState().load();
              setJiraTicketPickerOpen(null);
            }}
            onClose={() => setJiraTicketPickerOpen(null)}
          />
          </ErrorBoundary>
        );
      })()}

      {/* Jira project key editor modal (set project key from project context menu) */}
      {jiraProjectKeyEditorOpen && (() => {
        const proj = recentProjects.find((p) => p.id === jiraProjectKeyEditorOpen.projectId)
          ?? (project?.id === jiraProjectKeyEditorOpen.projectId ? project : null);
        if (!proj) return null;
        return (
          <ErrorBoundary surface="Issue tracking" variant="overlay" onDismiss={() => setJiraProjectKeyEditorOpen(null)}>
          <JiraProjectKeyModal
            initialValue={proj.jiraProjectKey ?? ""}
            projectName={proj.name}
            projectId={proj.id}
            tracker={{
              choice: trackerByProject[proj.id]?.choice ?? null,
              epikuProject: trackerByProject[proj.id]?.epikuProject ?? null,
              receiveHandoffs: trackerByProject[proj.id]?.epikuHandoffs ?? false,
              epikuDefault: epikuSettings?.project ?? null,
              epikuConnected: !!epikuSettings?.hasToken,
            }}
            onSave={async (value, tracker) => {
              try {
                await ipc.updateProjectJiraKey(proj.id, value);
                if (tracker) await ipc.setProjectIssueTracker(proj.id, tracker.choice, tracker.epikuProject);
                // Hand-offs from Epiku (#1698): only a change is written.
                if (tracker && tracker.receiveHandoffs !== (trackerByProject[proj.id]?.epikuHandoffs ?? false)) {
                  await ipc.setProjectEpikuHandoffs(proj.id, tracker.receiveHandoffs);
                }
              } catch (e) {
                pushToast({ level: "error", title: "Issue tracking wasn't saved", body: String(e).replace(/^other: /, "") });
                return;
              }
              await loadRecentProjects();
              await useIssuesStore.getState().loadTracker(proj.id);
              await refreshIssueTrackerConfigured();
              // Which projects receive hand-offs from Epiku may have changed.
              void useHandoffStore.getState().load();
              setJiraProjectKeyEditorOpen(null);
            }}
            onClose={() => setJiraProjectKeyEditorOpen(null)}
          />
          </ErrorBoundary>
        );
      })()}

      {/* Backlog ticket context menu */}
      {backlogTicketMenu && (
        <ErrorBoundary surface="Ticket menu" variant="overlay" onDismiss={() => setBacklogTicketMenu(null)}>
        <BacklogRowContextMenu
          x={backlogTicketMenu.x}
          y={backlogTicketMenu.y}
          onCreateWorkspace={() => void startCreateForTicket(backlogTicketMenu.issue)}
          // Testing works on its own `test/<KEY>` branch, so a workspace the
          // ticket already has is no reason to stop. An Epiku story opens on
          // the active project, whose backlog listed it; a Jira ticket on the
          // project its key's prefix names.
          onTestTicket={() => {
            const { issue } = backlogTicketMenu;
            const epiku = epikuTicketTarget(issue, activeTracker, activeProject, "test");
            if (epiku) setCreatorForTicket(epiku);
            else void continueCreateForTicket(issue.key, issue.summary, "test");
          }}
          onClose={() => setBacklogTicketMenu(null)}
        />
        </ErrorBoundary>
      )}

      {/* Existing workspace alert modal */}
      {existingWsAlert && (
        <ErrorBoundary surface="Existing workspace" variant="overlay" onDismiss={() => setExistingWsAlert(null)}>
        <ExistingWorkspaceAlertModal
          ticketKey={existingWsAlert.ticketKey}
          workspaceName={existingWsAlert.existingName}
          onContinue={() => {
            const { ticketKey, summary, epiku } = existingWsAlert;
            setExistingWsAlert(null);
            void continueCreateForTicket(ticketKey, summary, undefined, epiku);
          }}
          onCancel={() => setExistingWsAlert(null)}
        />
        </ErrorBoundary>
      )}

      {/* Project picker modal (multiple projects match the Jira prefix) */}
      {projectPickerForTicket && (
        <ErrorBoundary surface="Project picker" variant="overlay" onDismiss={() => setProjectPickerForTicket(null)}>
        <ProjectPickerModal
          candidates={projectPickerForTicket.candidates}
          title="Select Octopush Project"
          onPick={(projectId) => {
            const picked = recentProjects.find((p) => p.id === projectId);
            if (!picked) return;
            setProjectPickerForTicket(null);
            setCreatorForTicket({
              projectId: picked.id,
              projectPath: picked.path,
              initialTask: projectPickerForTicket.summary,
              linkIssueKeyOnCreate: projectPickerForTicket.ticketKey,
              initialIntent: projectPickerForTicket.initialIntent,
            });
          }}
          onClose={() => setProjectPickerForTicket(null)}
        />
        </ErrorBoundary>
      )}

      {/* Ticket-driven workspace creator (overlay, does not unmount canvas) */}
      {creatorForTicket && (() => {
        const targetProject = getProjectById(creatorForTicket.projectId);
        return targetProject ? (
          <ErrorBoundary surface="New mission" variant="overlay" onDismiss={() => setCreatorForTicket(null)}>
          {/* The `key` forces a remount when the ticket-driven creator
           *  opens for a different ticket — `useState(initialTask)` only
           *  reads at mount, so without this prop a back-to-back flow on
           *  two tickets would keep the first ticket's pre-fill. A sheet
           *  over the window (#1352): it brings its own scrim. */}
          <MissionCreator
            key={creatorForTicket.linkIssueKeyOnCreate}
            projectId={targetProject.id}
            projectPath={targetProject.path}
            projectJiraKey={targetProject.jiraProjectKey}
            initialTask={creatorForTicket.initialTask}
            linkIssueKeyOnCreate={creatorForTicket.linkIssueKeyOnCreate}
            initialIntent={creatorForTicket.initialIntent}
            onCreated={() => setCreatorForTicket(null)}
            onCancel={() => setCreatorForTicket(null)}
          />
          </ErrorBoundary>
        ) : null;
      })()}

      <ToastContainer />
      <UpdateNotifier />
      <ErrorBoundary surface="What's new" variant="overlay" onDismiss={() => useWhatsNewStore.getState().close()}>
        <WhatsNewHost />
      </ErrorBoundary>
      <ErrorBoundary surface="Upgrade" variant="overlay" onDismiss={() => useUpgradeStore.getState().hide()}>
        <UpgradeSheet />
      </ErrorBoundary>
      <ErrorBoundary surface="Crew import" variant="overlay" onDismiss={() => useCrewImportStore.getState().close()}>
        <CrewImportHost />
      </ErrorBoundary>
      <ErrorBoundary surface="Open it" variant="overlay" onDismiss={() => useRunRecipeStore.getState().close()}>
        <OpenItHost />
      </ErrorBoundary>
      <ErrorBoundary surface="Run history" variant="overlay" onDismiss={() => useHistoryStore.getState().close()}>
        <HistorySheet />
      </ErrorBoundary>
      {/* Mounted only while open — the room subscribes to the whole runs
          board, so an always-mounted instance would churn on every stage
          event for nothing. OverlayRoom's fade-in covers the entrance. */}
      {missionControlOpen && (
        <ErrorBoundary surface="Mission Control" variant="overlay" onDismiss={() => setMissionControlOpen(false)}>
        <MissionControl
          open
          onClose={() => setMissionControlOpen(false)}
          onJumpToRun={handleJumpToRun}
          onJumpToAttention={handleJumpToAttention}
          onDispatch={handleDispatchCrew}
          onOpenHandoff={(item) => void handleOpenHandoff(item)}
          onOpenEpikuHandoff={handleOpenEpikuHandoff}
        />
        </ErrorBoundary>
      )}
      {logbookOpen && (
        <ErrorBoundary surface="Logbook" variant="overlay" onDismiss={() => setLogbookOpen(false)}>
        <LogbookRoom open onClose={() => setLogbookOpen(false)} project={project} />
        </ErrorBoundary>
      )}
    </div>
  );
}

export default App;
