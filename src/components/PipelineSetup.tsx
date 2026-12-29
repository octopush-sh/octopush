import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ipc, type AutoMemoryOverLimit, type ClaudeCliVersion, type ClaudeModelFloorNote, type CodexTrustNote, type Effort, type HooksOff, type PipelineStage, type PipelineWithStages, type RepoCrew, type RepoHooksNotice, type RunEstimate, type StageSubstrate } from "../lib/ipc";
import {
  REPO_HOOKS_CHANGED_LINE, RUN_WITH_THESE, repoHooksApproval, repoHooksApprovedLine, repoHooksApproves, repoHooksCutLine, repoHooksIncompleteLine,
  repoHooksKeptOff, repoHooksLine, repoHooksOffLine, repoHooksOffRows, repoHooksOffTitle, repoHooksRows, runWithTheseTitle, SKILL_SHELL_OFF_LABEL, SKILL_SHELL_OFF_NOTE, WONT_LOAD_LINE,
} from "../lib/repoHooks";
import { RepoHookRows } from "./RepoHookRows";
import { Switch } from "./settings/shared";
import { dragHasFiles, openDroppedCrew } from "../lib/crew";
import { useCrewImportStore } from "../stores/crewImportStore";
import {
  CLAUDE_UPDATE_REASON, claudeSecurityLabel, claudeUpdateLabel, codexCommitNote, codexReadOnlySandboxNote, crewClaudeModels, missionRunsSandboxed, crewUsesClaudeCode, crewUsesCodex, loadClaudeCliVersion, modelFloorLabel,
  withheldMcpLine,
} from "../lib/claudeCli";
import { usePipelineStore } from "../stores/pipelineStore";
import { useRolesStore } from "../stores/rolesStore";
import { prefilledTask, useRunsStore } from "../stores/runsStore";
import { usePerfStore } from "../stores/perfStore";
import { lowDiskLine } from "../lib/diskSpace";
import { beaconAnchor } from "../lib/beacon";
import { launchablePipelines } from "../lib/firstBuild";
import { PLAN_RESUME_LABEL, PLAN_RESUME_OFF_NOTE, PLAN_RESUME_ON_NOTE } from "../lib/planWait";
import { useEntitlement } from "../hooks/useEntitlement";
import { PipelineTicket } from "./direct/PipelineTicket";
import { StageFlow } from "./direct/StageFlow";
import { SupersededModelLine } from "./direct/SupersededModelLine";
import { RetiringModelLine } from "./direct/RetiringModelLine";
import { blockingRetirement, crewModels, crewRetirements, platformName } from "../lib/modelRetirement";
import { useModelRetirements } from "../hooks/useModelRetirements";
import { CrewSuggestionLine } from "./direct/CrewSuggestionLine";
import { pinEffortDraft } from "../lib/claudeDefaultEffort";
import { crewChangedLine, saveCrewEdit } from "../lib/crewEdit";
import { GithubIssuePicker } from "./GithubIssuePicker";
import { composeIssueTask } from "../lib/shipIssue";
import { pushToast } from "./Toasts";
import { AlertTriangle, ChevronRight, CircleDollarSign, CircleDot, FileUp, Info, Plus, WifiOff } from "lucide-react";
import { Button, FOCUS_RING } from "./controls/Button";
import { Chip } from "./controls/Chip";
import { Fact } from "./genesis/Fact";
import { Reveal } from "./primitives/Reveal";
import { useOnline } from "../hooks/useOnline";
import { useProvidersStore } from "../stores/providersStore";
import { tourId } from "../lib/tour/ids";
import { UnattendedReadiness, type LaunchFact } from "./UnattendedReadiness";
import { RichPromptTextarea } from "./direct/RichPromptTextarea";
import { StatusLine } from "./StatusLine";
import { statusReport } from "../lib/statusReport";
import { useMissionsStore } from "../stores/missionsStore";
import {
  budgetUnenforceableNote,
  estimateBreakdownTitle,
  estimateRangeText,
  estimateSavingsText,
  formatUsd,
  unpricedTitle,
} from "../lib/cost";

/** Builtin pipelines a mission's intent should default-select in the launcher
 *  (a `perf` mission lands on the Perf probe crew). */
const INTENT_PIPELINE: Record<string, string> = { perf: "Perf probe" };

interface Props {
  /** The workspace whose launcher this is — guards prefill consumption. */
  workspaceId: string;
  /** Worktree path — the "Ship an issue" picker runs `gh` here. */
  workspacePath: string;
  defaultTask: string;
  linkedIssueKey?: string | null;
  /** Whether Direct is on screen: its canvas stays mounted behind the other modes. */
  active?: boolean;
  onBegin: (
    pipelineId: string,
    task: string,
    stageOverrides: [number, string][],
    budgetUsd: number | null,
    /** Per-position substrates a connection's lineup gave the crew (#1319),
     *  only where they differ from the crew's own; absent when none do. */
    stageSubstrates?: [number, StageSubstrate][],
    /** What the launcher said won't run in this crew (#1822); absent when
     *  it said so of nothing. */
    hooksOff?: HooksOff,
  ) => void;
  executingRun: boolean;
  onEditPipeline: (pipelineId: string | null) => void;
  /** Open an absolute path in Review's editor ("Open MEMORY.md", #2009). */
  onOpenFile?: (path: string) => void;
}

/** A budget is a positive finite dollar amount; anything else means "no budget". */
function parseBudget(text: string): number | null {
  const v = Number.parseFloat(text);
  return Number.isFinite(v) && v > 0 ? v : null;
}

/** Tint for the runs-left fragment: sage while comfortable, amber past 80% of
 *  a cap, rouge at the cap. Uncapped stays mute. (Folded in from the retired
 *  DirectRunsMeter — the count now lives inside the ledger line.) */
function runsTone(used: number, limit: number | null): string {
  if (limit == null) return "text-octo-mute";
  if (used >= limit) return "text-octo-rouge";
  if (limit > 0 && used / limit >= 0.8) return "text-octo-warning";
  return "text-octo-sage";
}

/**
 * The Direct launcher — "The Commission". One composition surface, not a
 * wizard (the roman step framing is retired): the brief composed in serif on
 * panel, the ensemble tickets under depth-of-field optics, the crew as a
 * quiet line, and a run-grammar ledger foot. The single brass beacon (Law 2)
 * lands on "Begin the run" only when brief + ensemble + quota + concurrency
 * are all satisfied; until then the CTA is a ghost.
 */
<<<<<<< HEAD
export function PipelineSetup({ workspaceId, workspacePath, defaultTask, linkedIssueKey = null, onBegin, executingRun, onEditPipeline, onOpenFile }: Props) {
||||||| 8ef23cbd
export function PipelineSetup({ workspaceId, workspacePath, defaultTask, linkedIssueKey = null, onBegin, executingRun, onEditPipeline }: Props) {
=======
export function PipelineSetup({ workspaceId, workspacePath, defaultTask, linkedIssueKey = null, active = true, onBegin, executingRun, onEditPipeline }: Props) {
>>>>>>> origin/main
  // The First build crew runs only as a new project's first build (#1318).
  const allPipelines = usePipelineStore((s) => s.pipelines);
  const pipelines = useMemo(() => launchablePipelines(allPipelines), [allPipelines]);
  const loaded = usePipelineStore((s) => s.loaded);
  const load = usePipelineStore((s) => s.load);
  const error = usePipelineStore((s) => s.error);
  const { usage, plan } = useEntitlement();
  // The footer's reading (polled every 2 s); warns, never blocks.
  const lowDisk = usePerfStore((s) => lowDiskLine(s.stats?.disk));

  const [task, setTask] = useState(defaultTask);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [overrides, setOverrides] = useState<Record<number, string>>({});
  // A connection's lineup (#1319), from the genesis/first-run prefill: the
  // substrate each stage runs on. Reset with the overrides.
  const [substrates, setSubstrates] = useState<Record<number, StageSubstrate>>({});
  const [budgetText, setBudgetText] = useState("");
  const [showIssuePicker, setShowIssuePicker] = useState(false);
  const [estimate, setEstimate] = useState<RunEstimate | null>(null);
  const [estimateFailed, setEstimateFailed] = useState(false);
  const estimatedFor = useRef<string | null>(null);

  // The active mission's intent — a `perf` mission default-selects Perf probe.
  const missionIntent = useMissionsStore((s) =>
    workspaceId ? s.missionByWorkspaceId[workspaceId]?.intent ?? null : null,
  );
  const execIsolation = useMissionsStore((s) =>
    workspaceId ? s.missionByWorkspaceId[workspaceId]?.execIsolation ?? null : null,
  );
  const gitIsolation = useMissionsStore((s) =>
    workspaceId ? s.missionByWorkspaceId[workspaceId]?.gitIsolation ?? null : null,
  );
  const roles = useRolesStore((s) => s.roles);
  const rolesLoaded = useRolesStore((s) => s.loaded);
  useEffect(() => {
    if (!rolesLoaded) void useRolesStore.getState().load().catch(() => {});
  }, [rolesLoaded]);

  useEffect(() => { if (!loaded) void load(); }, [loaded, load]);
  useEffect(() => {
    const exists = selectedId && pipelines.some((p) => p.pipeline.id === selectedId);
    if (!exists && pipelines.length > 0) {
      // Prefer the pipeline the mission's intent implies (perf → Perf probe),
      // else the first builtin.
      const preferredName = missionIntent ? INTENT_PIPELINE[missionIntent] : undefined;
      const preferred = preferredName
        ? pipelines.find((p) => p.pipeline.isBuiltin && p.pipeline.name === preferredName)
        : undefined;
      setSelectedId((preferred ?? pipelines[0]).pipeline.id);
      // The selection is being REPLACED (first load, or the selected pipeline
      // was deleted externally) — position-keyed overrides must not carry
      // onto a different pipeline's stages.
      setOverrides({}); setSubstrates({});
    }
  }, [pipelines, selectedId, missionIntent]);
  // "Run it again" (R3): consume the one-shot launcher prefill once the pipeline
  // list is in, so the existence check is meaningful. The task always applies;
  // pipeline + crew only when that pipeline still exists.
  const briefRef = useRef<HTMLDivElement | null>(null);
  const consumeLauncherPrefill = useRunsStore((s) => s.consumeLauncherPrefill);
  const pendingPrefill = useRunsStore((s) => s.launcherPrefill);
  useEffect(() => {
    // REACTIVE consume: the launcher is often already mounted (hidden under
    // the mode overlay) when a prefill is set — e.g. the first-run invite —
    // so waiting for a mount would strand the prefill to leak into whichever
    // launcher mounts NEXT. Also workspace-guarded: a prefill addressed to
    // another workspace stays parked until ITS launcher looks.
    if (!loaded || !pendingPrefill) return;
    if (pendingPrefill.workspaceId && pendingPrefill.workspaceId !== workspaceId) return;
    const prefill = consumeLauncherPrefill();
    if (!prefill) return;
    setTask((current) => prefilledTask(current, prefill));
    // A genesis promise's budget (#1318) carries into the field.
    if (prefill.budgetUsd != null && prefill.budgetUsd > 0) setBudgetText(prefill.budgetUsd.toFixed(2));
    if (pipelines.some((p) => p.pipeline.id === prefill.pipelineId)) {
      setSelectedId(prefill.pipelineId);
      setOverrides(Object.fromEntries(prefill.overrides));
      setSubstrates(Object.fromEntries(prefill.substrates ?? []));
    }
    if (prefill.focus) {
      // A frame later: the launcher may still be under the mode it came from.
      requestAnimationFrame(() => {
        const brief = briefRef.current?.querySelector("textarea");
        brief?.focus({ preventScroll: true });
        brief?.setSelectionRange(0, 0);
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- consume exactly once per prefill
  }, [loaded, pendingPrefill]);
  useEffect(() => {
    if (!selectedId) return;
    // A different crew clears the figure; a model change on the same crew
    // keeps it until the re-estimate lands, so the line updates in place.
    if (estimatedFor.current !== selectedId) setEstimate(null);
    estimatedFor.current = selectedId;
    setEstimateFailed(false);
    const tuples: [number, string][] = Object.entries(overrides)
      .map(([pos, model]) => [Number(pos), model] as [number, string]);
    const subs: [number, StageSubstrate][] = Object.entries(substrates)
      .map(([pos, sub]) => [Number(pos), sub] as [number, StageSubstrate]);
    let cancelled = false;
    const estimating = subs.length > 0
      ? ipc.estimateRunCost(selectedId, tuples.length > 0 ? tuples : undefined, subs)
      : ipc.estimateRunCost(selectedId, tuples.length > 0 ? tuples : undefined);
    estimating
      .then((e) => { if (!cancelled) setEstimate(e); })
      // The kept figure priced the previous models — never leave it standing.
      .catch(() => {
        if (cancelled) return;
        setEstimate(null);
        setEstimateFailed(true);
      });
    return () => { cancelled = true; };
  }, [selectedId, overrides, substrates]);

  const selected: PipelineWithStages | undefined = pipelines.find((p) => p.pipeline.id === selectedId);
  // The stages as they will run: a connection's substrate in place of the crew's own.
  const effectiveStages = useMemo(
    () => (selected?.stages ?? []).map((s) => (substrates[s.position] ? { ...s, substrate: substrates[s.position] } : s)),
    [selected, substrates],
  );

  // Pin the level Claude Code starts a stage at (#1895): saved like a
  // builder edit; a builtin is forked and the launcher follows the fork.
  // `saveCrewEdit` writes nothing over a crew saved elsewhere meanwhile.
  // The crew editor stays open on the copy, on the stage that was pinned.
  const [pinnedCopy, setPinnedCopy] = useState<{ id: string; of: string } | null>(null);
  const pinStageEffort = async (stage: PipelineStage, level: Effort): Promise<boolean> => {
    const crewId = stage.pipelineId;
    const words = { title: "Couldn't pin this stage's effort", again: "pin again" };
    const loadedCrew = allPipelines.find((p) => p.pipeline.id === crewId);
    if (!loadedCrew?.stages.some((s) => s.id === stage.id)) {
      pushToast({ level: "error", title: words.title, body: crewChangedLine(words.again) });
      return false;
    }
    const saved = await saveCrewEdit(loadedCrew, (crew) => pinEffortDraft(crew, stage.position, level), words);
    if (saved === null) return false;
    if (saved !== crewId) setPinnedCopy({ id: saved, of: crewId });
    setSelectedId((current) => (current === crewId ? saved : current));
    return true;
  };

  // Crews committed under .octopush/crews/, re-read each time the launcher opens.
  const [repoCrews, setRepoCrews] = useState<RepoCrew[]>([]);
  useEffect(() => {
    if (!workspacePath) return;
    let alive = true;
    Promise.resolve()
      .then(() => ipc.listRepoCrews(workspacePath))
      .then((c) => { if (alive) setRepoCrews(c ?? []); })
      .catch(() => { if (alive) setRepoCrews([]); });
    return () => { alive = false; };
  }, [workspacePath]);

  // Fork reads the file's text only now, through the backend's safe reader.
  const forkRepoCrew = async (file: string) => {
    if (!workspacePath) return;
    try {
      const text = await ipc.readRepoCrew(workspacePath, file);
      useCrewImportStore.getState().show(text, `.octopush/crews/${file}`);
    } catch (e) {
      pushToast({
        level: "error",
        title: "Couldn't read that crew",
        body: (e instanceof Error ? e.message : String(e)).replace(/^other: /, ""),
      });
    }
  };

  // Model overrides are keyed by stage POSITION. If the selected pipeline is
  // restructured under us — e.g. octopush-mcp's `update_pipeline` while the
  // window was unfocused, surfaced by the focus refresh — a kept override
  // would silently retarget onto whatever stage now sits at that position.
  // Reset overrides when the SAME selection's stage structure changes; a
  // selection change keeps its own existing semantics (incl. prefill).
  const stageSig = selected
    ? selected.stages.map((s) => `${s.position}:${s.role}`).join("|")
    : null;
  const prevSig = useRef<{ id: string | null; sig: string | null }>({ id: null, sig: null });
  useEffect(() => {
    const prev = prevSig.current;
    if (prev.id === selectedId && prev.sig !== null && stageSig !== null && prev.sig !== stageSig) {
      setOverrides({}); setSubstrates({});
    }
    prevSig.current = { id: selectedId, sig: stageSig };
  }, [selectedId, stageSig]);
  // Preflight: a crew with a Claude Code CLI stage on an old CLI gets an
  // amber note under the foot. Informational only — it never gates Begin.
  const usesClaudeCode = !!selected && crewUsesClaudeCode(effectiveStages, overrides);
  // Every model that will run on Claude Code, escalations included — a Codex
  // stage escalating to a Claude model still needs the version read below.
  const claudeModels = selected ? crewClaudeModels(effectiveStages, overrides) : [];
  const claudeModelsKey = claudeModels.join("\n");
  const needsCliVersion = usesClaudeCode || claudeModels.length > 0;
  const [cli, setCli] = useState<ClaudeCliVersion | null>(null);
  useEffect(() => {
    if (!needsCliVersion) return;
    let alive = true;
    void loadClaudeCliVersion().then((v) => { if (alive) setCli(v); });
    return () => { alive = false; };
  }, [needsCliVersion]);
  const cliUpdate = usesClaudeCode ? claudeUpdateLabel(cli) : null;
  const cliSecurity = usesClaudeCode ? claudeSecurityLabel(cli) : null;
  const cliNote = cliUpdate ?? cliSecurity;
  // A CLI stage (or its escalation) on a model this CLI is too old to launch
  // — e.g. Fable 5.2 before 2.1.321. Once the version is known, the backend
  // checks against its cached copy; an unknown version never warns.
  const [floorNote, setFloorNote] = useState<ClaudeModelFloorNote | null>(null);
  useEffect(() => {
    setFloorNote(null);
    if (!cli?.version || !claudeModelsKey) return;
    let alive = true;
    ipc.claudeModelFloorNote(claudeModelsKey.split("\n"))
      .then((n) => { if (alive) setFloorNote(n); })
      .catch(() => {});
    return () => { alive = false; };
  }, [cli?.version, claudeModelsKey]);
  const modelFloorLine = cli?.version ? modelFloorLabel(floorNote) : null;
  // A Claude Code release to skip (2.1.329) when a CLI stage runs a gateway
  // model; the backend decides which models are gateway ones.
  const [knownBadLine, setKnownBadLine] = useState<string | null>(null);
  const knownBad = cli?.knownBad?.version ?? null;
  useEffect(() => {
    setKnownBadLine(null);
    if (!knownBad || !claudeModelsKey) return;
    let alive = true;
    ipc.claudeKnownBadNote(claudeModelsKey.split("\n"))
      .then((n) => { if (alive) setKnownBadLine(n); })
      .catch(() => {});
    return () => { alive = false; };
  }, [knownBad, claudeModelsKey]);
  // Claude Code 2.1.347+ with the user's CLAUDE_CONFIG_DIR skips ~/.claude's
  // instructions (#1693): a quiet note, since the crew still runs.
  const [homeInstructionsLine, setHomeInstructionsLine] = useState<string | null>(null);
  useEffect(() => {
    setHomeInstructionsLine(null);
    if (!usesClaudeCode || !cli?.version) return;
    let alive = true;
    ipc.claudeHomeInstructionsNote()
      .then((n) => { if (alive) setHomeInstructionsLine(n); })
      .catch(() => {});
    return () => { alive = false; };
  }, [usesClaudeCode, cli?.version]);
<<<<<<< HEAD
  // The repo's Claude Code auto memory, shared by every worktree and crew of
  // it, past the 200 lines / 25 KB Claude Code loads (#2009). A sandboxed
  // stage runs with auto memory off, so only an unsandboxed one hears of it.
  const memorySandboxed = missionRunsSandboxed(execIsolation, gitIsolation);
  const [autoMemory, setAutoMemory] = useState<AutoMemoryOverLimit | null>(null);
  useEffect(() => {
    setAutoMemory(null);
    if (!usesClaudeCode || memorySandboxed || !workspacePath) return;
    let alive = true;
    ipc.autoMemoryNote(workspacePath)
      .then((n) => { if (alive) setAutoMemory(n); })
      .catch(() => {});
    return () => { alive = false; };
  }, [usesClaudeCode, memorySandboxed, workspacePath]);
||||||| 8ef23cbd
=======
  // The user's own ~/.claude/settings.json that a crew stage's claude -p
  // would skip without a word (#1937): amber, since its rules and hooks are
  // gone, but the run can still begin. The file is fixed outside Octopush, so
  // it is read again each time the launcher is shown or the window gets the
  // focus; the line stays as it is until the answer comes.
  const [userSettingsLine, setUserSettingsLine] = useState<string | null>(null);
  useEffect(() => {
    if (!usesClaudeCode) setUserSettingsLine(null);
    if (!usesClaudeCode || !active) return;
    let asked = 0;
    const read = () => {
      const mine = ++asked;
      ipc.claudeUserSettingsNote()
        .then((n) => { if (mine === asked) setUserSettingsLine(n); })
        .catch(() => {});
    };
    read();
    window.addEventListener("focus", read);
    return () => {
      asked = -1;
      window.removeEventListener("focus", read);
    };
  }, [usesClaudeCode, active]);
>>>>>>> origin/main
  // A Codex stage in a repo whose .codex/ config Codex will skip, because the
  // project isn't trusted in Codex. Octopush never trusts it for the user.
  const usesCodex = !!selected && crewUsesCodex(effectiveStages, overrides);
  const [codexTrust, setCodexTrust] = useState<CodexTrustNote | null>(null);
  useEffect(() => {
    setCodexTrust(null);
    if (!usesCodex || !workspacePath) return;
    let alive = true;
    ipc.codexTrustNote(workspacePath)
      .then((n) => { if (alive) setCodexTrust(n); })
      .catch(() => {});
    return () => { alive = false; };
  }, [usesCodex, workspacePath]);
  // What the repo's own committed Claude Code config (hooks, status line,
  // .mcp.json servers) runs in a Claude Code stage. Read-only, calm.
  const [repoHooks, setRepoHooks] = useState<RepoHooksNotice | null>(null);
  useEffect(() => {
    setRepoHooks(null);
    if (!usesClaudeCode || !workspacePath) return;
    let alive = true;
    ipc.repoHooksNotice(workspacePath, workspaceId)
      .then((n) => { if (alive) setRepoHooks(n); })
      .catch(() => {});
    return () => { alive = false; };
    // Its mission can turn hooks on (one that ships nothing, #1822).
  }, [usesClaudeCode, workspacePath, workspaceId, missionIntent, gitIsolation]);
  // The MCP servers a read-only Claude Code stage goes without (#2044).
  const [mcpServers, setMcpServers] = useState<string[]>([]);
  useEffect(() => {
    setMcpServers([]);
    if (!usesClaudeCode || !workspacePath) return;
    let alive = true;
    Promise.resolve()
      .then(() => ipc.claudeWithheldMcpServers(workspacePath))
      .then((s) => { if (alive) setMcpServers(s ?? []); })
      .catch(() => {});
    return () => { alive = false; };
  }, [usesClaudeCode, workspacePath]);
  // "Run with these" (#1596): approving this version quiets the note to one
  // line until the hooks change. Begin the run never waits on it.
  const hooksApproval = repoHooks ? repoHooksApproval(repoHooks) : "none";
  const [hooksOpen, setHooksOpen] = useState(false);
  const [approvingHooks, setApprovingHooks] = useState(false);
  const approveRepoHooks = () => {
    if (!repoHooks?.projectId) return;
    const { projectId } = repoHooks;
    const approved = repoHooksApproves(repoHooks);
    setApprovingHooks(true);
    ipc.acknowledgeRepoHooks(projectId, approved)
      .then(() => setRepoHooks((n) => (n && repoHooksApproves(n) === approved ? { ...n, acknowledged: true, changedSinceAck: false } : n)))
      .catch(() => pushToast({ level: "error", title: "Couldn't approve this repo's hooks" }))
      .finally(() => setApprovingHooks(false));
  };
  // The project's "Don't run skill shell commands in crews": offered when the
  // repo's skills run some, and kept in view while it is on.
  const [skillShellOff, setSkillShellOff] = useState(false);
  useEffect(() => {
    setSkillShellOff(false);
    if (!usesClaudeCode || !workspaceId) return;
    let alive = true;
    ipc.skillShellOff(workspaceId)
      .then((v) => { if (alive) setSkillShellOff(v); })
      .catch(() => {});
    return () => { alive = false; };
  }, [usesClaudeCode, workspaceId]);
  const changeSkillShellOff = (off: boolean) => {
    setSkillShellOff(off);
    ipc.setSkillShellOff(workspaceId, off).catch(() => setSkillShellOff(!off));
  };
  const skillShellOpt =
    usesClaudeCode && (skillShellOff || (!repoHooks?.skillShellsOff && (repoHooks?.skillShells.length ?? 0) > 0));
  // "Resume after a plan limit" (#831): only a Claude Code stage meets a
  // plan limit. The crew's own choice, else Settings › General's default.
  const setPlanAutoResume = usePipelineStore((s) => s.setPlanAutoResume);
  const [planResumeDefault, setPlanResumeDefault] = useState(true);
  useEffect(() => {
    if (!usesClaudeCode) return;
    let alive = true;
    ipc.planAutoResumeDefault()
      .then((v) => { if (alive) setPlanResumeDefault(v); })
      .catch(() => {});
    return () => { alive = false; };
  }, [usesClaudeCode]);
  const planResume = selected?.pipeline.planAutoResume ?? planResumeDefault;
  const changePlanResume = (on: boolean) => {
    if (!selected) return;
    setPlanAutoResume(selected.pipeline.id, on).catch(() => {});
  };
  const sandboxed = missionRunsSandboxed(execIsolation);
  const hooksLine = repoHooks ? repoHooksLine(repoHooks, sandboxed) : "";
  const hooksCut = repoHooks && repoHooksCutLine(repoHooks) ? (
    <p data-testid="launcher-repo-hooks-cut" className="m-0 mt-1 break-words text-[12.5px] leading-[1.5] text-octo-warning">
      {repoHooksCutLine(repoHooks)}
    </p>
  ) : null;
  // An Action stage on Codex outside a sandboxed mission can't commit.
  const codexCommitLine = selected ? codexCommitNote(effectiveStages, overrides, roles, execIsolation) : null;
  // A read-only Codex stage in a sandboxed (or readonly) mission is refused
  // at launch: Codex's own read-only sandbox can't run inside Octopush's.
  const codexReadOnlyLine = selected
    ? codexReadOnlySandboxNote(effectiveStages, overrides, roles, execIsolation)
    : null;

  const estimateRange = estimate ? estimateRangeText(estimate) : "";
  const estimateSavings = estimate ? estimateSavingsText(estimate) : "";
  const estimateBreakdown = estimate ? estimateBreakdownTitle(estimate) : "";

  const overrideTuples = (): [number, string][] =>
    selected
      ? selected.stages
          .filter((s) => overrides[s.position] && overrides[s.position] !== s.agentModel)
          .map((s) => [s.position, overrides[s.position]] as [number, string])
      : [];

  // Offline (spec §4.4): a crew whose stages call a cloud model over the API
  // can't start; one on Claude Code or a local model can, so Begin is held
  // back only for the first. A stage's escalation model counts too: the
  // stage may need it mid-run.
  const online = useOnline();
  const providers = useProvidersStore((s) => s.providers);
  const refreshCatalog = useProvidersStore((s) => s.refresh);
  useEffect(() => {
    if (!online) void refreshCatalog();
  }, [online, refreshCatalog]);
  const needsNetwork = useMemo(() => {
    if (!selected) return false;
    const local = new Set(providers.filter((p) => p.local).flatMap((p) => p.models.map((m) => m.id)));
    return effectiveStages.some(
      (st) =>
        st.substrate !== "cli" &&
        [overrides[st.position] ?? st.agentModel, st.escalateModel].some((m) => !!m && !local.has(m)),
    );
  }, [selected, effectiveStages, overrides, providers]);
  const offlineBlocks = !online && needsNetwork;
  // A stage on a Bedrock or Vertex model past that platform's retirement date
  // would only be refused there: Begin waits until the crew moves off it.
  const retirementTable = useModelRetirements(selected ? crewModels(selected.stages, overrides) : []);
  const retiredBlock = selected
    ? blockingRetirement(crewRetirements(selected.stages, retirementTable, new Date(), overrides))
    : null;

  // Law 2 — the launcher is ready when brief + ensemble + concurrency + quota
  // (+ the network, offline) all hold; only then does the beacon land on the
  // CTA. Not ready, ⌘⏎ does nothing either (`beginNow`).
  const quotaExhausted = !!usage && usage.limit != null && usage.used >= usage.limit;
  const ready = !!selected && task.trim().length > 0 && !executingRun && !quotaExhausted && !offlineBlocks && !retiredBlock;
  const beacon =
    beaconAnchor({ run: null, blockedStage: null, runningStage: null, launcherReady: ready })?.kind === "launcher";

  // A connection's lineup changed where stages run: say so under the crew.
  const changedSubstrates = selected
    ? selected.stages.filter((s) => substrates[s.position] && substrates[s.position] !== s.substrate).length
    : 0;
  const connectionLine = !selected || changedSubstrates === 0
    ? null
    : effectiveStages.every((s) => s.substrate === "cli")
      ? "every stage runs on the CLI, as your connection does"
      : `${changedSubstrates} of ${selected.stages.length} stages run as your connection does`;

  const substrateTuples = (): [number, StageSubstrate][] =>
    selected
      ? selected.stages
          .filter((s) => substrates[s.position] && substrates[s.position] !== s.substrate)
          .map((s) => [s.position, substrates[s.position]] as [number, StageSubstrate])
      : [];

  const beginNow = () => {
    if (!ready || !selected) return;
    const subs = substrateTuples();
    const keptOff = repoHooksKeptOff(repoHooks);
    if (keptOff) onBegin(selected.pipeline.id, task.trim(), overrideTuples(), parseBudget(budgetText), subs, keptOff);
    else if (subs.length > 0) onBegin(selected.pipeline.id, task.trim(), overrideTuples(), parseBudget(budgetText), subs);
    else onBegin(selected.pipeline.id, task.trim(), overrideTuples(), parseBudget(budgetText));
  };



  // The crew rail is a radiogroup with one tab stop: the chosen ticket, or the
  // last one the arrows reached. The arrows move; Space, Enter or a click
  // chooses (choosing a crew drops its model picks, so a keypress that is only
  // looking never does it).
  const ticketRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const [ticketStop, setTicketStop] = useState<number | null>(null);
  const selectedIndex = Math.max(0, pipelines.findIndex((p) => p.pipeline.id === selectedId));
  const stopAt = ticketStop !== null && ticketStop < pipelines.length ? ticketStop : selectedIndex;
  const onTicketKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const n = pipelines.length;
    if (n < 2) return;
    // Only a ticket's own keys: a ticket's context menu (its events bubble
    // out of the portal) and its pencil keep theirs.
    const from = ticketRefs.current.findIndex((el) => el === e.target);
    if (from < 0) return;
    const base = from;
    let next = -1;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") next = (base + 1) % n;
    else if (e.key === "ArrowLeft" || e.key === "ArrowUp") next = (base - 1 + n) % n;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = n - 1;
    if (next < 0) return;
    e.preventDefault();
    setTicketStop(next);
    ticketRefs.current[next]?.focus();
  };

  // The brief bar's facts open one at a time: the host holds which one is
  // open (as the Welcome desk does). The budget's value reads at rest, its
  // input one click away.
  const [openFact, setOpenFact] = useState<LauncherFact | null>(null);
  const budgetOpen = openFact === "budget";
  const closeFact = useCallback(() => setOpenFact(null), []);
  const budget = parseBudget(budgetText);

  const beginReason = executingRun
    ? "A run is in progress — finish or abort it before starting another."
    : quotaExhausted
      ? "Monthly Direct runs are used up."
      : offlineBlocks
        ? "Offline: pick a crew that runs on Claude Code or a local model"
        : retiredBlock
          ? `${retiredBlock.retirement.label} retired on ${platformName(retiredBlock.retirement)}: pick another model there for its stages`
          : !loaded
            ? "Reading the crews…"
            : !selected
              ? "Choose a crew first"
              : !task.trim()
                ? "Write the brief first"
                : null;
  // The reason sits beside the CTA too, whatever it is (spec §3.8).
  const reasonLine = beginReason;
  const runsLeft = usage
    ? usage.limit != null
      ? `${Math.max(0, usage.limit - usage.used)} ${usage.limit - usage.used === 1 ? "run" : "runs"} left this month${plan === "free" ? " · Free" : ""}`
      : `${usage.used} run${usage.used === 1 ? "" : "s"} this month`
    : null;

  return (
    <div
      className="min-h-0 flex-1 overflow-auto px-6 py-8 octo-fade-in"
      onDragOver={(e) => { if (dragHasFiles(e)) e.preventDefault(); }}
      onDrop={(e) => { openDroppedCrew(e); }}
    >
      <div className="mx-auto max-w-[760px]">
        {/* The headline and one sans line (spec §4.4). */}
        <h1 className="m-0 font-serif text-[28px] font-medium leading-[1.2] tracking-[-0.01em] text-octo-ivory">Direct the work</h1>
        <p className="mb-4 mt-1 text-[13.5px] text-octo-sage">A crew of agents, your brief, one run.</p>

        {/* Offline: what still works, under the headline. */}
        <Reveal open={!online}>
          <p role="status" data-tour="direct-launcher-offline" className="m-0 flex items-center gap-2 px-1 pb-3 text-[12.5px] text-octo-sage">
            <WifiOff size={14} aria-hidden className="shrink-0 text-octo-warning" />
            You're offline. A crew on cloud models can't start; one on Claude Code or a local model can.
          </p>
        </Reveal>

        {/* The brief card (spec §3.1): the brief in serif 17px, then its bar —
            Ship an issue, At most, Runs in, unattended, and the ceremonial
            CTA at the right edge. ⌘⏎ begins. */}
        <div
          ref={briefRef}
          data-tour="direct-launcher-brief"
          className="rounded-card border border-octo-card-edge bg-octo-card shadow-[var(--lift-card)] transition-colors duration-[var(--dur-quick)] focus-within:border-octo-border-strong"
        >
          {/* `@file` points the crew at code; `/skill` is resolved when the
              stage runs, so the role that needs it gets its instructions. */}
          <RichPromptTextarea
            value={task}
            onChange={setTask}
            workspacePath={workspacePath}
            onSubmit={beginNow}
            placeholder={"What should the crew take on?  @ file · / skill"}
            aria-label="The brief"
            className="block min-h-[92px] w-full resize-none bg-transparent px-5 pb-2 pt-[18px] font-serif text-[17px] leading-[1.5] text-octo-ivory outline-none placeholder:text-octo-mute"
          />
          <div className="flex flex-wrap items-center gap-x-0.5 gap-y-1.5 border-t border-octo-hairline-soft px-2.5 py-2">
            {linkedIssueKey && (
              <Chip title="Linked issue — attached to this run" className="mr-1">
                {linkedIssueKey}
              </Chip>
            )}
            <Button
              variant="quiet"
              icon={CircleDot}
              onClick={() => setShowIssuePicker(true)}
              aria-label="Ship a GitHub issue"
              title="Ship a GitHub issue — the crew plans, builds, reviews, tests, and opens the PR"
              tour={tourId("direct-launcher-ship-issue")}
            >
              Ship an issue
            </Button>
            <Fact
              icon={CircleDollarSign}
              label="At most"
              value={budget != null ? formatUsd(budget) : "no budget"}
              mono={budget != null}
              title={budget != null ? "The most this run may cost" : "No budget: set the most this run may cost"}
              popLabel="At most"
              tour={tourId("direct-launcher-budget")}
              open={budgetOpen}
              onToggle={() => setOpenFact((f) => (f === "budget" ? null : "budget"))}
              onClose={closeFact}
            >
              <div className="flex items-center gap-2">
                <label
                  htmlFor="run-budget"
                  className="flex h-7 items-center gap-1 rounded-control border border-octo-border-strong bg-octo-panel-2 px-2 transition-colors duration-[var(--dur-quick)] focus-within:border-[var(--brass-dim)]"
                >
                  <span className="font-mono text-[12px] text-octo-mute">$</span>
                  <input
                    id="run-budget"
                    type="text"
                    inputMode="decimal"
                    autoFocus
                    aria-label="Budget in dollars"
                    value={budgetText}
                    onChange={(e) => setBudgetText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        setOpenFact(null);
                      }
                    }}
                    placeholder="no budget"
                    className="octo-tabular w-20 bg-transparent font-mono text-[12px] text-octo-ivory outline-none placeholder:font-sans placeholder:text-octo-mute"
                  />
                </label>
                {estimate && estimateRange && (
                  <span className="octo-tabular truncate font-mono text-[11px] text-octo-mute">
                    est. {estimateRange}
                    {estimate.confidence === "rough" && estimateRange !== "unpriced" ? " · rough" : ""}
                  </span>
                )}
              </div>
              <p className="m-0 mt-2 text-[12.5px] leading-[1.5] text-octo-sage">The crew stops and asks when it reaches this.</p>
            </Fact>
            {workspaceId && <UnattendedReadiness workspaceId={workspaceId} openFact={openFact} onOpenFact={setOpenFact} />}
            <span className="flex-1" />
            <Button
              variant="ceremonial"
              kbd="⌘↵"
              tour={tourId("direct-launcher-begin")}
              disabledReason={beginReason}
              onClick={beginNow}
              title="Begin the run  ⌘↵"
              aria-label="Begin the run"
              className={`ml-auto ${beacon ? "octo-stage-pulse" : ""}`}
            >
              Begin the run
            </Button>
          </div>
        </div>
        <p className="m-0 mt-1.5 min-h-4 px-1 text-[12px] leading-4 text-octo-mute" aria-live="polite">
          {reasonLine ?? ""}
        </p>

        {showIssuePicker && (
          <GithubIssuePicker
            workspacePath={workspacePath}
            onClose={() => setShowIssuePicker(false)}
            onPick={(issue) => {
              setShowIssuePicker(false);
              setTask(composeIssueTask(issue));
              void (async () => {
                // Prefer the flagship shipping crew — the only one ending in
                // the pull_request stage that actually opens the PR. Load on
                // demand if the list hasn't arrived yet; if it's genuinely
                // absent, say so — a silently wrong crew would finish the
                // build and never open the PR the task promises.
                let list = usePipelineStore.getState().pipelines;
                if (list.length === 0) {
                  await usePipelineStore.getState().load();
                  list = usePipelineStore.getState().pipelines;
                }
                const shipIt = list.find(
                  (p) => p.pipeline.isBuiltin && p.pipeline.name === "Ship it",
                );
                if (shipIt) {
                  setSelectedId(shipIt.pipeline.id);
                  // A selection change keeps overrides by design (stageSig
                  // effect skips it) — but a stale position-keyed override
                  // from the PREVIOUS crew must not retarget onto this one.
                  setOverrides({}); setSubstrates({});
                } else {
                  pushToast({
                    level: "warning",
                    title: "Pick a crew that opens the PR",
                    body: "The 'Ship it' pipeline isn't available — choose one ending in a pull request stage.",
                  });
                }
              })();
            }}
          />
        )}

        {/* The notes (spec §4.4): preflight lines between the brief card and
            Crew. Each says what is wrong and that the run can still begin;
            none blocks, but a stage on a Bedrock or Vertex model past its
            retirement date (the retiring-model line, rouge). */}
        {selected && (
          <div className="flex flex-col gap-2">
            {lowDisk && (
              <p
                data-tour="direct-launcher-low-disk"
                data-testid="launcher-low-disk"
                title="Each crew gets its own worktree, and its setup script may install dependencies into it. The run can still begin."
                className={`octo-pop-in octo-tabular ${NOTE} text-octo-warning`}
              >
                <AlertTriangle size={14} aria-hidden className="mt-px shrink-0" />
                {lowDisk}
              </p>
            )}
            {cliNote && cli?.version && (
              <div
                data-tour="direct-launcher-cli-version"
                data-testid="launcher-claude-cli-update"
                className="octo-rise-in flex items-start gap-2 px-1"
              >
                <AlertTriangle size={14} aria-hidden className="mt-0.5 shrink-0 text-octo-warning" />
                <div className="min-w-0">
                  <div className="text-[12.5px] leading-[1.5] text-octo-warning">
                    {cliNote} · installed <span className="octo-tabular font-mono text-[11.5px]">{cli.version}</span>
                  </div>
                  <p className="m-0 text-[12px] leading-[1.5] text-octo-sage">
                    {cliUpdate ? `${CLAUDE_UPDATE_REASON} ` : ""}The run can still begin.
                  </p>
                </div>
              </div>
            )}
            {modelFloorLine && (
              <p
                data-tour="direct-launcher-model-floor"
                data-testid="launcher-claude-model-floor"
                title="A stage on this model may not run until Claude Code is updated. The run can still begin."
                className={`octo-rise-in octo-tabular ${NOTE} text-octo-warning`}
              >
                <AlertTriangle size={14} aria-hidden className="mt-px shrink-0" />
                {modelFloorLine}
              </p>
            )}
            {knownBadLine && (
              <p
                data-tour="direct-launcher-known-bad"
                data-testid="launcher-claude-known-bad"
                title="Only this one release is affected. The run can still begin."
                className={`octo-rise-in octo-tabular ${NOTE} text-octo-warning`}
              >
                <AlertTriangle size={14} aria-hidden className="mt-px shrink-0" />
                {knownBadLine}
              </p>
            )}
            {homeInstructionsLine && (
              <p
                data-tour="direct-launcher-home-instructions"
                data-testid="launcher-claude-home-instructions"
                title="Your personal Claude Code instructions won't reach this crew's Claude Code stages. The run can still begin."
                className={`octo-rise-in ${NOTE} text-octo-sage`}
              >
                <Info size={14} aria-hidden className="mt-px shrink-0 text-octo-mute" />
                <span className="min-w-0 break-words">{homeInstructionsLine}</span>
              </p>
            )}
<<<<<<< HEAD
            {autoMemory && (
              <div data-tour="direct-launcher-auto-memory" data-testid="launcher-auto-memory" className="octo-rise-in flex items-start gap-2 px-1">
                <AlertTriangle size={14} aria-hidden className="mt-0.5 shrink-0 text-octo-warning" />
                <div className="min-w-0">
                  <p className="m-0 octo-tabular text-[12.5px] leading-[1.5] text-octo-warning">{autoMemory.line}</p>
                  <p className="m-0 text-[12px] leading-[1.5] text-octo-sage">
                    Every workspace and crew of this repo adds to it. Octopush only measures it. The run can still begin.
                  </p>
                  {onOpenFile && (
                    <Button
                      variant="quiet"
                      size="sm"
                      tour={tourId("direct-launcher-auto-memory-open")}
                      title={`Open ${autoMemory.path} in Review's editor to trim it`}
                      onClick={() => onOpenFile(autoMemory.path)}
                      className="-ml-2 mt-0.5"
                    >
                      Open MEMORY.md
                    </Button>
                  )}
                </div>
              </div>
||||||| 8ef23cbd
=======
            {userSettingsLine && (
              <p
                data-tour="direct-launcher-user-settings"
                data-testid="launcher-claude-user-settings"
                title="This crew's Claude Code stages may run without your own Claude Code settings. The run can still begin."
                className={`octo-rise-in ${NOTE} text-octo-warning`}
              >
                <AlertTriangle size={14} aria-hidden className="mt-px shrink-0" />
                <span className="min-w-0 break-words">{userSettingsLine}</span>
              </p>
>>>>>>> origin/main
            )}
            <RetiringModelLine
              key={`retiring-${selected.pipeline.id}`}
              pipeline={selected}
              overrides={overrides}
              onSwitched={(id, fromIds) => {
                // As with a superseded model: follow a builtin's fork, and drop
                // launcher picks of the retiring model.
                setSelectedId(id);
                setOverrides((prev) => Object.fromEntries(Object.entries(prev).filter(([, m]) => !fromIds.includes(m))));
              }}
            />
            {codexTrust && (
              <div data-tour="direct-launcher-codex-trust" data-testid="launcher-codex-trust" className="octo-rise-in flex items-start gap-2 px-1">
                <AlertTriangle size={14} aria-hidden className="mt-0.5 shrink-0 text-octo-warning" />
                <div className="min-w-0">
                  <p className="m-0 text-[12.5px] leading-[1.5] text-octo-warning">{codexTrust.line}</p>
                  <p className="m-0 text-[12px] leading-[1.5] text-octo-sage">{codexTrust.how} The run can still begin.</p>
                </div>
              </div>
            )}
            {codexCommitLine && (
              <p
                data-tour="direct-launcher-codex-commit"
                data-testid="launcher-codex-commit"
                title="Codex keeps the worktree's git data read-only in its own sandbox. The run can still begin."
                className={`octo-rise-in ${NOTE} text-octo-warning`}
              >
                <AlertTriangle size={14} aria-hidden className="mt-px shrink-0" />
                {codexCommitLine}
              </p>
            )}
            {codexReadOnlyLine && (
              <p
                data-tour="direct-launcher-codex-read-only"
                data-testid="launcher-codex-read-only"
                title={codexReadOnlyLine.title}
                className={`octo-rise-in ${NOTE} text-octo-warning`}
              >
                <AlertTriangle size={14} aria-hidden className="mt-px shrink-0" />
                {codexReadOnlyLine.text}
              </p>
            )}
            {repoHooks && (
              <div
                data-tour="direct-launcher-repo-hooks"
                data-testid="launcher-repo-hooks"
                data-approval={hooksApproval}
                className="octo-rise-in flex items-start gap-2 px-1"
              >
                {hooksApproval === "changed" ? (
                  <AlertTriangle size={14} aria-hidden className="mt-0.5 shrink-0 text-octo-warning" />
                ) : (
                  <Info size={14} aria-hidden className="mt-0.5 shrink-0 text-octo-mute" />
                )}
                <div className="min-w-0 flex-1">
                  {hooksApproval === "approved" ? (
                    <>
                      <button
                        type="button"
                        aria-expanded={hooksOpen}
                        aria-controls="launcher-repo-hooks-list"
                        onClick={() => setHooksOpen((o) => !o)}
                        className={`flex items-center gap-1 rounded-control text-left text-[12.5px] leading-[1.5] text-octo-mute hover:text-octo-sage ${FOCUS_RING}`}
                      >
                        {repoHooksApprovedLine(repoHooks)}
                        <ChevronRight
                          size={12}
                          aria-hidden
                          className={`shrink-0 transition-transform duration-[var(--dur-quick)] ease-[var(--ease-octo)] ${hooksOpen ? "rotate-90" : ""}`}
                        />
                      </button>
                      <Reveal open={hooksOpen} id="launcher-repo-hooks-list">
                        <RepoHookRows rows={repoHooksRows(repoHooks)} />
                      </Reveal>
                      {hooksCut}
                    </>
                  ) : (
                    <>
                      {hooksApproval === "changed" && (
                        <p data-testid="launcher-repo-hooks-changed" className="m-0 text-[12.5px] leading-[1.5] text-octo-warning">
                          {REPO_HOOKS_CHANGED_LINE}
                        </p>
                      )}
                      {hooksLine && <p className="m-0 text-[12.5px] leading-[1.5] text-octo-sage">{hooksLine}</p>}
                      <RepoHookRows rows={repoHooksRows(repoHooks)} />
                      {hooksCut}
                      {hooksApproval !== "none" && repoHooks.projectId && (
                        <Button
                          variant="quiet"
                          size="sm"
                          tour={tourId("direct-launcher-repo-hooks-ack")}
                          title={runWithTheseTitle(repoHooks)}
                          disabledReason={approvingHooks ? "Approving…" : null}
                          onClick={approveRepoHooks}
                          className="-ml-2 mt-1"
                        >
                          {RUN_WITH_THESE}
                        </Button>
                      )}
                    </>
                  )}
                  {repoHooksOffLine(repoHooks) && (
                    <div
                      data-tour="direct-launcher-repo-hooks-off"
                      data-testid="launcher-repo-hooks-off"
                      title={repoHooksOffTitle(repoHooks)}
                      className="mt-1"
                    >
                      <p className="m-0 text-[12px] leading-[1.5] text-octo-mute">{repoHooksOffLine(repoHooks)}</p>
                      <RepoHookRows rows={repoHooksOffRows(repoHooks)} />
                    </div>
                  )}
                  {repoHooks.incomplete && (
                    <p data-testid="launcher-repo-hooks-incomplete" className="m-0 mt-1 text-[12.5px] leading-[1.5] text-octo-warning">
                      {repoHooksIncompleteLine(repoHooks)}
                    </p>
                  )}
                  {repoHooks.wontLoad.length > 0 && (
                    <div data-tour="direct-launcher-wont-load" data-testid="launcher-wont-load" className="mt-1">
                      <p className="m-0 text-[12px] leading-[1.5] text-octo-mute">{WONT_LOAD_LINE}</p>
                      <ul className="m-0 mt-0.5 list-none p-0">
                        {repoHooks.wontLoad.map((path) => (
                          <li key={path} title={path} className="truncate font-mono text-[11px] text-octo-mute">{path}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              </div>
            )}
            {skillShellOpt && (
              <div data-tour="direct-launcher-skill-shell-off" className="octo-rise-in flex items-start gap-2.5 px-1">
                <Switch
                  checked={skillShellOff}
                  onChange={changeSkillShellOff}
                  testId="launcher-skill-shell-off"
                  ariaLabel={SKILL_SHELL_OFF_LABEL}
                />
                <div className="min-w-0">
                  <p className="m-0 text-[12.5px] leading-[1.5] text-octo-sage">{SKILL_SHELL_OFF_LABEL}</p>
                  <p className="m-0 text-[12px] leading-[1.5] text-octo-mute">{SKILL_SHELL_OFF_NOTE}</p>
                </div>
              </div>
            )}
          </div>
        )}

        {/* Crew: the label, the estimate (from this Mac's runs, re-priced at
            the chosen models; the per-stage breakdown is its tooltip), the
            ticket rail, the chosen crew's stage line and the runs left. */}
        <div className="mx-0.5 mb-2 mt-[22px] flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="octo-label">Crew</span>
          <span className="flex-1" />
          {selected && (
            <div className="flex min-w-0 flex-wrap items-center justify-end gap-x-1.5 whitespace-nowrap font-mono text-[11px]">
              {estimate ? (
                <>
                  <span
                    data-tour="direct-launcher-estimate"
                    data-testid="estimate-range"
                    className="octo-tabular cursor-default text-octo-mute"
                    title={estimateBreakdown || undefined}
                  >
                    est.{" "}
                    <span className={estimateRange === "unpriced" ? "text-octo-mute" : "text-octo-sage"}>
                      {estimateRange}
                    </span>
                  </span>
                  {estimate.confidence === "rough" && estimateRange !== "unpriced" && (
                    <span
                      className="octo-tabular text-octo-mute"
                      title="Fewer than 3 past runs of a stage's role and effort on this Mac — its figure is a built-in guess."
                      data-testid="estimate-rough"
                    >
                      · rough
                    </span>
                  )}
                  {estimateSavings && (
                    <span className="octo-tabular text-octo-verdigris" data-testid="estimate-savings">
                      · {estimateSavings}
                    </span>
                  )}
                  {(estimate.unpricedModels?.length ?? 0) > 0 && (
                    <span
                      className="octo-tabular truncate text-octo-mute"
                      title={unpricedTitle(estimate.unpricedModels ?? [])}
                      data-testid="estimate-unpriced"
                    >
                      · {(estimate.unpricedModels ?? []).join(", ")} unpriced
                    </span>
                  )}
                  {budget != null && (estimate.unpricedStages ?? 0) > 0 && (
                    <span
                      className="octo-tabular truncate text-octo-rouge"
                      title="The budget pauses the run on billed cost; unpriced stages bill $0, so it cannot stop their spend."
                      data-testid="estimate-budget-unenforceable"
                    >
                      · {budgetUnenforceableNote(estimate.unpricedStages ?? 0)}
                    </span>
                  )}
                </>
              ) : estimateFailed ? (
                <span className="text-octo-mute" data-testid="estimate-unavailable">est. unavailable</span>
              ) : (
                <span className="text-octo-mute">estimating…</span>
              )}
            </div>
          )}
          <Button
            variant="quiet"
            icon={FileUp}
            tour={tourId("direct-launcher-import-crew")}
            onClick={() => useCrewImportStore.getState().show()}
            title="Import a crew — a .octocrew.json file or pasted JSON. You review it before anything is saved; you can also drop a file here."
            className="-mr-2"
          >
            Import a crew
          </Button>
        </div>
        {!loaded ? (
          <div className="mb-8 flex gap-2" aria-busy="true">
            {[0, 1, 2].map((i) => (
              <div key={i} className="octo-fade-in flex h-24 w-[150px] shrink-0 flex-col gap-3 rounded-pop border border-octo-hairline-soft bg-octo-panel p-3">
                <div className="h-2.5 w-[70%] rounded-[5px] bg-octo-panel-2" />
                <div className="h-2.5 w-[40%] rounded-[5px] bg-octo-panel-2" />
              </div>
            ))}
          </div>
        ) : pipelines.length === 0 ? (
          error ? (
            <div className="mb-8 rounded-card border border-octo-hairline-soft bg-octo-panel px-4 py-5 text-center">
              <p className="mb-3 text-[12.5px] text-octo-rouge">Couldn't load pipelines: {error}</p>
              <Button variant="ghost" onClick={() => void load()}>
                Retry
              </Button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => onEditPipeline(null)}
              className={`mb-8 block w-full rounded-card border border-dashed border-octo-border-strong bg-transparent px-4 py-7 text-center text-[13px] text-octo-sage transition-colors duration-[var(--dur-quick)] hover:text-octo-ivory ${FOCUS_RING}`}
            >
              No crews yet. Compose your first.
            </button>
          )
        ) : (
          <div className="mb-6">
            {/* The ticket rail: a radiogroup, every crew at full ink, the
                chosen one marked by its edge; the last card composes. */}
            <div className="flex gap-2 overflow-x-auto px-0.5 pb-2 pt-0.5">
              <div role="radiogroup" aria-label="Crew" className="flex gap-2" onKeyDown={onTicketKey}>
                {pipelines.map((p, i) => (
                  <PipelineTicket
                    key={p.pipeline.id}
                    pipeline={p}
                    selected={p.pipeline.id === selectedId}
                    tabIndex={i === stopAt ? 0 : -1}
                    ticketRef={(el) => {
                      ticketRefs.current[i] = el;
                    }}
                    onFocus={() => setTicketStop(i)}
                    onSelect={() => { setSelectedId(p.pipeline.id); setOverrides({}); setSubstrates({}); }}
                    onEdit={() => onEditPipeline(p.pipeline.id)}
                  />
                ))}
              </div>
              {/* Compose ticket — the way into the builder. */}
              <button
                type="button"
                onClick={() => onEditPipeline(null)}
                title="Compose a new crew in the builder"
                className={`flex w-[150px] shrink-0 items-center justify-center gap-1 rounded-pop border border-dashed border-octo-hairline px-2 py-2.5 text-[12px] text-octo-sage transition-colors duration-[var(--dur-quick)] hover:border-octo-border-strong hover:text-octo-ivory ${FOCUS_RING}`}
              >
                <Plus size={14} aria-hidden />
                Compose a new one
              </button>
            </div>

            {selected && (
              <div className="mt-2.5">
                <SupersededModelLine
                  key={`superseded-${selected.pipeline.id}`}
                  pipeline={selected}
                  onSwitched={(id, fromId) => {
                    // A builtin forks into a new crew with the same stages;
                    // a launcher pick of the old model would undo the switch.
                    setSelectedId(id);
                    setOverrides((prev) => Object.fromEntries(Object.entries(prev).filter(([, m]) => m !== fromId)));
                  }}
                />
                {selected.pipeline.description && (
                  <p className="mb-2.5 text-[12.5px] leading-[1.5] text-octo-sage">{selected.pipeline.description}</p>
                )}
                <StageFlow
                  key={pinnedCopy?.id === selected.pipeline.id ? pinnedCopy.of : selected.pipeline.id}
                  stages={effectiveStages}
                  overrides={overrides}
                  onOverride={(position, model) => setOverrides((prev) => ({ ...prev, [position]: model }))}
                  pin={{ savedStages: selected.stages, save: pinStageEffort }}
                  mcpWithheld={(s, model) => withheldMcpLine(s, model, roles, mcpServers)}
                />
                {connectionLine && (
                  <p className="octo-fade-in m-0 mt-2 px-0.5 font-mono text-[11px] text-octo-mute" data-tour="direct-launcher-connection">
                    {connectionLine}
                  </p>
                )}
                {runsLeft && (
                  <p
                    data-tour="direct-launcher-runs-left"
                    className={`octo-tabular m-0 mt-2.5 px-0.5 font-mono text-[11px] ${usage ? runsTone(usage.used, usage.limit) : "text-octo-mute"}`}
                    title="Direct runs this month"
                  >
                    {runsLeft}
                  </p>
                )}
                {usesClaudeCode && (
                  <div data-tour="direct-launcher-plan-resume" className="octo-fade-in mt-2.5 flex items-start gap-2.5 px-0.5">
                    <Switch
                      checked={planResume}
                      onChange={changePlanResume}
                      testId="launcher-plan-resume"
                      ariaLabel={PLAN_RESUME_LABEL}
                    />
                    <div className="min-w-0">
                      <p className="m-0 text-[12.5px] leading-[1.5] text-octo-sage">{PLAN_RESUME_LABEL}</p>
                      <p className="m-0 text-[12px] leading-[1.5] text-octo-mute">
                        {planResume ? PLAN_RESUME_ON_NOTE : PLAN_RESUME_OFF_NOTE}
                      </p>
                    </div>
                  </div>
                )}
                <div className="mt-2.5">
                  <CrewSuggestionLine
                    key={`suggest-${selected.pipeline.id}`}
                    pipeline={selected}
                    onApplied={(id, position) => {
                      // A builtin's edit lands as its fork: follow it. A launcher
                      // pick on the changed stage would hide the change: drop it.
                      setSelectedId(id);
                      setOverrides((prev) => Object.fromEntries(Object.entries(prev).filter(([pos]) => Number(pos) !== position)));
                    }}
                    onOpenBuilder={(id) => onEditPipeline(id)}
                  />
                </div>
              </div>
            )}
          </div>
        )}

        {/* Crews committed in the repo: read-only until forked. */}
        {repoCrews.length > 0 && (
          <div className="octo-fade-in mb-6" data-tour="direct-launcher-repo-crews">
            <p className="octo-label mx-0.5 mb-2">From this repo</p>
            <ul className="m-0 flex list-none flex-col gap-1 p-0">
              {repoCrews.map((c) => (
                <li key={c.file} data-testid="repo-crew" className="flex min-w-0 items-center gap-2 px-0.5">
                  <span className="min-w-0 truncate text-[13px] text-octo-ivory">{c.name}</span>
                  <span className="shrink-0 font-mono text-[11px] text-octo-mute" title={`.octopush/crews/${c.file}`}>
                    {c.problem ? c.file : `${c.stageCount} ${c.stageCount === 1 ? "stage" : "stages"}`}
                  </span>
                  {c.problem ? (
                    <StatusLine
                      text={c.problem}
                      copy={() => statusReport(c.problem!, [["Crew", c.name], ["File", `.octopush/crews/${c.file}`]])}
                      box="flex-1"
                      className="font-mono text-[11px] text-octo-rouge"
                    />
                  ) : (
                    <Button variant="quiet" onClick={() => void forkRepoCrew(c.file)} className="ml-auto">
                      Fork into my library
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}

/** The facts of the brief bar, of which the host keeps one open at a time. */
type LauncherFact = "budget" | LaunchFact;

/** A note line between the brief card and Crew: an icon, then one sentence. */
const NOTE = "m-0 flex items-start gap-2 px-1 text-[12.5px] leading-[1.5]";
