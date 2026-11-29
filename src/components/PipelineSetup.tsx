import { useEffect, useMemo, useRef, useState } from "react";
import { ipc, type ClaudeCliVersion, type ClaudeModelFloorNote, type CodexTrustNote, type PipelineWithStages, type RepoCrew, type RepoHooksNotice, type RunEstimate, type StageSubstrate } from "../lib/ipc";
import { repoHooksItems, repoHooksLine, SKILL_SHELL_OFF_LABEL, SKILL_SHELL_OFF_NOTE } from "../lib/repoHooks";
import { Switch } from "./settings/shared";
import { dragHasFiles, openDroppedCrew } from "../lib/crew";
import { useCrewImportStore } from "../stores/crewImportStore";
import {
  CLAUDE_UPDATE_REASON, claudeSecurityLabel, claudeUpdateLabel, codexCommitNote, codexReadOnlySandboxNote, crewClaudeModels, crewUsesClaudeCode, crewUsesCodex, loadClaudeCliVersion, modelFloorLabel,
} from "../lib/claudeCli";
import { usePipelineStore } from "../stores/pipelineStore";
import { useRolesStore } from "../stores/rolesStore";
import { prefilledTask, useRunsStore } from "../stores/runsStore";
import { usePerfStore } from "../stores/perfStore";
import { lowDiskLine } from "../lib/diskSpace";
import { beaconAnchor } from "../lib/beacon";
import { launchablePipelines } from "../lib/firstBuild";
import { useEntitlement } from "../hooks/useEntitlement";
import { PipelineTicket } from "./direct/PipelineTicket";
import { StageFlow } from "./direct/StageFlow";
import { SupersededModelLine } from "./direct/SupersededModelLine";
import { RetiringModelLine } from "./direct/RetiringModelLine";
import { CrewSuggestionLine } from "./direct/CrewSuggestionLine";
import { GithubIssuePicker } from "./GithubIssuePicker";
import { composeIssueTask } from "../lib/shipIssue";
import { pushToast } from "./Toasts";
import { CircleDot, FileUp } from "lucide-react";
import { UnattendedReadiness } from "./UnattendedReadiness";
import { RichPromptTextarea } from "./direct/RichPromptTextarea";
import { useMissionsStore } from "../stores/missionsStore";
import {
  budgetUnenforceableNote,
  estimateBreakdownTitle,
  estimateRangeText,
  estimateSavingsText,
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
  onBegin: (
    pipelineId: string,
    task: string,
    stageOverrides: [number, string][],
    budgetUsd: number | null,
    /** Per-position substrates a connection's lineup gave the crew (#1319),
     *  only where they differ from the crew's own; absent when none do. */
    stageSubstrates?: [number, StageSubstrate][],
  ) => void;
  executingRun: boolean;
  onEditPipeline: (pipelineId: string | null) => void;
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
export function PipelineSetup({ workspaceId, workspacePath, defaultTask, linkedIssueKey = null, onBegin, executingRun, onEditPipeline }: Props) {
  // The First build crew runs only as a new project's first build (#1318).
  const allPipelines = usePipelineStore((s) => s.pipelines);
  const pipelines = useMemo(() => launchablePipelines(allPipelines), [allPipelines]);
  const loaded = usePipelineStore((s) => s.loaded);
  const load = usePipelineStore((s) => s.load);
  const error = usePipelineStore((s) => s.error);
  const { usage } = useEntitlement();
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
    ipc.repoHooksNotice(workspacePath)
      .then((n) => { if (alive) setRepoHooks(n); })
      .catch(() => {});
    return () => { alive = false; };
  }, [usesClaudeCode, workspacePath]);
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
  const skillShellOpt = usesClaudeCode && (skillShellOff || (repoHooks?.skillShells.length ?? 0) > 0);
  const sandboxed = execIsolation === "sandbox" || gitIsolation === "readonly";
  // An Action stage on Codex outside a sandboxed mission can't commit.
  const codexCommitLine = selected ? codexCommitNote(effectiveStages, overrides, roles, execIsolation) : null;
  // A read-only Codex stage in a sandboxed (or readonly) mission is refused
  // at launch: Codex's own read-only sandbox can't run inside Octopush's.
  const codexReadOnlyLine = selected
    ? codexReadOnlySandboxNote(effectiveStages, overrides, roles, execIsolation, gitIsolation)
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

  // Law 2 — the launcher is ready when brief + ensemble + concurrency + quota
  // all hold; only then does the beacon land on the CTA.
  const quotaExhausted = !!usage && usage.limit != null && usage.used >= usage.limit;
  const ready = !!selected && task.trim().length > 0 && !executingRun && !quotaExhausted;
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
    if (subs.length > 0) onBegin(selected.pipeline.id, task.trim(), overrideTuples(), parseBudget(budgetText), subs);
    else onBegin(selected.pipeline.id, task.trim(), overrideTuples(), parseBudget(budgetText));
  };

  return (
    <div
      className="min-h-0 flex-1 overflow-auto px-8 py-7 octo-fade-in"
      onDragOver={(e) => { if (dragHasFiles(e)) e.preventDefault(); }}
      onDrop={(e) => { openDroppedCrew(e); }}
    >
      <div className="mx-auto max-w-[940px]">
        {/* Ceremony — serif title + one sans line. No eyebrow, no rule. */}
        <h1 className="m-0 font-serif text-[22px] tracking-[-0.005em] text-octo-ivory">Direct the work</h1>
        <p className="mb-7 mt-1 text-[12px] text-octo-sage">A crew of agents, your brief, one run.</p>

        {/* The brief — the noblest object: serif on panel. ⌘⏎ begins. */}
        <div data-tour="direct-launcher-brief" className="mb-8 rounded-lg border border-octo-hairline bg-octo-panel px-4 py-3 transition-colors duration-[180ms] focus-within:border-[var(--brass-dim)]">
          {/* `@file` points the crew at code; `/skill` is resolved when the
              stage runs, so the role that needs it gets its instructions. */}
          <RichPromptTextarea
            value={task}
            onChange={setTask}
            workspacePath={workspacePath}
            onSubmit={beginNow}
            placeholder="What should the ensemble take on?  @file · /skill"
            aria-label="The brief"
            className="h-20 w-full resize-none bg-transparent font-serif text-[15px] leading-[1.5] text-octo-ivory outline-none placeholder:font-serif placeholder:text-octo-mute"
          />
          <div className="mt-2 flex h-5 items-center gap-2">
            {linkedIssueKey && (
              <span
                className="rounded-[5px] border border-octo-hairline px-1.5 py-px font-mono text-[9px] text-octo-mute"
                title="Linked issue — attached to this run"
              >
                {linkedIssueKey}
              </span>
            )}
            <button
              type="button"
              onClick={() => setShowIssuePicker(true)}
              aria-label="Ship a GitHub issue"
              title="Ship a GitHub issue — the crew plans, builds, reviews, tests, and opens the PR"
              className="ml-auto flex items-center gap-1 rounded p-1 font-mono text-[9px] uppercase tracking-[0.15em] text-octo-mute transition hover:bg-[var(--brass-ghost)] hover:text-octo-brass focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-octo-brass"
            >
              <CircleDot size={11} aria-hidden />
              ship an issue
            </button>
            <span className="font-mono text-[9px] text-octo-mute">⌘⏎ to begin</span>
          </div>
        </div>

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

        {/* The ensemble. */}
        <div className="mb-3 flex items-center">
          <p className="m-0 font-mono text-[9px] uppercase tracking-[0.3em] text-octo-mute">ensemble</p>
          <button
            type="button"
            data-tour="direct-launcher-import-crew"
            onClick={() => useCrewImportStore.getState().show()}
            title="Import a crew — a .octocrew.json file or pasted JSON. You review it before anything is saved; you can also drop a file here."
            className="ml-auto flex items-center gap-1 rounded p-1 font-mono text-[9px] uppercase tracking-[0.15em] text-octo-mute transition hover:bg-[var(--brass-ghost)] hover:text-octo-brass focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-octo-brass"
          >
            <FileUp size={11} aria-hidden />
            import a crew
          </button>
        </div>
        {!loaded ? (
          <div className="mb-10 flex gap-2">
            {[0, 1, 2].map((i) => (
              <div key={i} className="octo-fade-in h-24 w-[184px] shrink-0 rounded-md border border-octo-hairline bg-octo-panel-2" />
            ))}
          </div>
        ) : pipelines.length === 0 ? (
          error ? (
            <div className="mb-10 rounded-lg border border-octo-hairline bg-octo-panel-2 px-4 py-5 text-center">
              <p className="mb-3 font-mono text-xs text-octo-rouge">Couldn't load pipelines: {error}</p>
              <button type="button" onClick={() => void load()}
                className="rounded-md border border-octo-brass px-3 py-1.5 font-mono text-xs text-octo-brass">
                Retry
              </button>
            </div>
          ) : (
            <button type="button" onClick={() => onEditPipeline(null)}
              className="mb-10 block w-full rounded-lg border border-octo-hairline bg-octo-panel-2 px-4 py-7 text-center font-serif text-sm text-octo-brass transition-colors duration-[180ms] hover:border-[var(--brass-dim)]">
              No ensembles yet — compose your first
            </button>
          )
        ) : (
          <div className="mb-6">
            {/* Selector rail — depth of field: the chosen ticket at full ink,
                the rest receding (the tickets own their selected styling; the
                rail dims the unselected ones). */}
            <div className="flex gap-2 overflow-x-auto pb-2">
              {pipelines.map((p) => (
                <div
                  key={p.pipeline.id}
                  className={
                    p.pipeline.id === selectedId
                      ? undefined
                      : "opacity-[0.38] transition-opacity duration-[180ms] focus-within:opacity-70 hover:opacity-70"
                  }
                >
                  <PipelineTicket
                    pipeline={p}
                    selected={p.pipeline.id === selectedId}
                    onSelect={() => { setSelectedId(p.pipeline.id); setOverrides({}); setSubstrates({}); }}
                    onEdit={() => onEditPipeline(p.pipeline.id)}
                  />
                </div>
              ))}
              {/* Compose ticket — the way into the builder. */}
              <button
                type="button"
                onClick={() => onEditPipeline(null)}
                className="flex w-[184px] shrink-0 flex-col items-center justify-center gap-1 rounded-md border border-dashed border-octo-hairline px-3.5 py-3 font-serif text-[13px] text-octo-brass opacity-[0.38] transition-opacity duration-[180ms] hover:opacity-100 focus-visible:opacity-100"
              >
                <span className="font-mono text-base">＋</span>
                Compose a new one
              </button>
            </div>

            {selected && (
              <div className="mt-5">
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
                  <p className="mb-3 font-serif text-[13px] text-octo-sage">{selected.pipeline.description}</p>
                )}
                <StageFlow
                  key={selected.pipeline.id}
                  stages={effectiveStages}
                  overrides={overrides}
                  onOverride={(position, model) => setOverrides((prev) => ({ ...prev, [position]: model }))}
                />
                {connectionLine && (
                  <p className="octo-fade-in mt-2 font-mono text-[11px] text-octo-mute" data-tour="direct-launcher-connection">
                    {connectionLine}
                  </p>
                )}
              </div>
            )}
          </div>
        )}

        {/* Crews committed in the repo: read-only until forked. */}
        {repoCrews.length > 0 && (
          <div className="octo-fade-in mb-6" data-tour="direct-launcher-repo-crews">
            <p className="mb-2 font-mono text-[9px] uppercase tracking-[0.3em] text-octo-mute">from this repo</p>
            <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
              {repoCrews.map((c) => (
                <li key={c.file} data-testid="repo-crew" className="flex min-w-0 items-baseline gap-2">
                  <span className="min-w-0 truncate font-serif text-[13px] text-octo-ivory">{c.name}</span>
                  <span className="shrink-0 font-mono text-[10px] text-octo-mute" title={`.octopush/crews/${c.file}`}>
                    {c.problem ? c.file : `${c.stageCount} ${c.stageCount === 1 ? "stage" : "stages"}`}
                  </span>
                  {c.problem ? (
                    <span className="min-w-0 truncate font-mono text-[10px] text-octo-rouge" title={c.problem}>{c.problem}</span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => void forkRepoCrew(c.file)}
                      className="ml-auto shrink-0 font-serif text-[12px] text-octo-brass transition-opacity duration-[180ms] hover:opacity-80"
                    >
                      Fork into my library
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* The foot — the same ledger grammar as the run's strip. */}
        {selected && (
          <>
            <div className="my-6 h-px bg-octo-hairline" />
            <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
              <div className="flex h-5 min-w-0 items-center gap-2 font-mono text-[11px]">
                {estimate ? (
                  <>
                    {/* p25–p75 from this Mac's runs, re-priced at the chosen
                        models; the per-stage breakdown is the tooltip. */}
                    <span
                      data-tour="direct-launcher-estimate"
                      data-testid="estimate-range"
                      className="octo-tabular cursor-default text-octo-mute"
                      title={estimateBreakdown || undefined}
                    >
                      est.{" "}
                      <span className={estimateRange === "unpriced" ? "text-octo-mute" : "text-octo-brass"}>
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
                    {parseBudget(budgetText) != null && (estimate.unpricedStages ?? 0) > 0 && (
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
                {usage && (
                  <span className={`octo-tabular ${runsTone(usage.used, usage.limit)}`} title="Direct runs this month">
                    · {usage.limit != null
                      ? `${Math.max(0, usage.limit - usage.used)} runs left`
                      : `${usage.used} run${usage.used === 1 ? "" : "s"} this month`}
                  </span>
                )}
              </div>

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

              <div className="flex shrink-0 items-center gap-2">
                <label htmlFor="run-budget" className="font-mono text-[10px] uppercase tracking-[0.25em] text-octo-mute">
                  budget
                </label>
                <div className="flex h-8 items-center gap-1 rounded-md border border-octo-hairline bg-octo-onyx px-2 transition-colors duration-[180ms] focus-within:border-[var(--brass-dim)]">
                  <span className="font-mono text-xs text-octo-mute">$</span>
                  <input
                    id="run-budget"
                    type="text"
                    inputMode="decimal"
                    value={budgetText}
                    onChange={(e) => setBudgetText(e.target.value)}
                    placeholder="no budget"
                    className="octo-tabular w-20 bg-transparent font-mono text-xs text-octo-ivory outline-none placeholder:font-serif placeholder:text-octo-mute"
                  />
                </div>
              </div>

              {workspaceId && <UnattendedReadiness workspaceId={workspaceId} />}

              <div className="ml-auto flex flex-col items-end gap-1.5">
                {lowDisk && (
                  <p
                    data-tour="direct-launcher-low-disk"
                    data-testid="launcher-low-disk"
                    title="Each crew gets its own worktree, and its setup script may install dependencies into it. The run can still begin."
                    className="octo-pop-in octo-tabular m-0 font-mono text-[10px] text-octo-warning"
                  >
                    {lowDisk}
                  </p>
                )}
                <button
                  type="button"
                  data-tour="direct-launcher-begin"
                  disabled={!ready}
                  onClick={beginNow}
                  className={`rounded-lg border px-6 py-2.5 font-serif text-base transition-[color,background-color,border-color,opacity] duration-[180ms] ${
                    beacon
                      ? "octo-stage-pulse border-octo-brass bg-octo-brass text-octo-onyx hover:bg-octo-brass-hi"
                      : "border-octo-hairline bg-transparent text-octo-sage opacity-60"
                  }`}
                >
                  Begin the run
                </button>
                <p className="m-0 h-4 font-mono text-[10px] text-octo-mute">
                  {executingRun
                    ? "A run is in progress — finish or abort it before starting another."
                    : quotaExhausted
                      ? "Monthly Direct runs are used up."
                      : ""}
                </p>
              </div>
            </div>
            {repoHooks && (
              <div data-tour="direct-launcher-repo-hooks" data-testid="launcher-repo-hooks" className="octo-rise-in mt-3">
                <p className="m-0 text-[11px] leading-[1.55] text-octo-sage">{repoHooksLine(repoHooks, sandboxed)}</p>
                <ul className="m-0 mt-0.5 list-none p-0">
                  {repoHooksItems(repoHooks).map((item, i) => (
                    <li key={i} title={item} className="truncate font-mono text-[10px] text-octo-mute">{item}</li>
                  ))}
                </ul>
              </div>
            )}
            {skillShellOpt && (
              <div data-tour="direct-launcher-skill-shell-off" className="octo-rise-in mt-2 flex items-start gap-2.5">
                <Switch
                  checked={skillShellOff}
                  onChange={changeSkillShellOff}
                  testId="launcher-skill-shell-off"
                  ariaLabel={SKILL_SHELL_OFF_LABEL}
                />
                <div className="min-w-0">
                  <p className="m-0 text-[11px] leading-[1.55] text-octo-sage">{SKILL_SHELL_OFF_LABEL}</p>
                  <p className="m-0 text-[10px] leading-[1.55] text-octo-mute">{SKILL_SHELL_OFF_NOTE}</p>
                </div>
              </div>
            )}
            {cliNote && cli?.version && (
              <div
                data-tour="direct-launcher-cli-version"
                data-testid="launcher-claude-cli-update"
                className="octo-rise-in mt-4 rounded-md border-l-2 border-octo-warning bg-[var(--warning-ghost)] px-3 py-2"
              >
                <div className="font-mono text-[11px] text-octo-warning">
                  {cliNote} · installed <span className="octo-tabular">{cli.version}</span>
                </div>
                <p className="m-0 mt-0.5 text-[11px] leading-[1.55] text-octo-sage">
                  {cliUpdate ? `${CLAUDE_UPDATE_REASON} ` : ""}The run can still begin.
                </p>
              </div>
            )}
            {modelFloorLine && (
              <p
                data-tour="direct-launcher-model-floor"
                data-testid="launcher-claude-model-floor"
                title="A stage on this model may not run until Claude Code is updated. The run can still begin."
                className="octo-rise-in octo-tabular m-0 mt-3 font-mono text-[11px] text-octo-warning"
              >
                {modelFloorLine}
              </p>
            )}
            {knownBadLine && (
              <p
                data-tour="direct-launcher-known-bad"
                data-testid="launcher-claude-known-bad"
                title="Only this one release is affected. The run can still begin."
                className="octo-rise-in octo-tabular m-0 mt-3 font-mono text-[11px] text-octo-warning"
              >
                {knownBadLine}
              </p>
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
              <div data-tour="direct-launcher-codex-trust" data-testid="launcher-codex-trust" className="octo-rise-in mt-3">
                <p className="m-0 font-mono text-[11px] text-octo-warning">{codexTrust.line}</p>
                <p className="m-0 mt-0.5 text-[11px] leading-[1.55] text-octo-sage">{codexTrust.how} The run can still begin.</p>
              </div>
            )}
            {codexCommitLine && (
              <p
                data-tour="direct-launcher-codex-commit"
                data-testid="launcher-codex-commit"
                title="Codex keeps the worktree's git data read-only in its own sandbox. The run can still begin."
                className="octo-rise-in m-0 mt-3 font-mono text-[11px] text-octo-warning"
              >
                {codexCommitLine}
              </p>
            )}
            {codexReadOnlyLine && (
              <p
                data-tour="direct-launcher-codex-read-only"
                data-testid="launcher-codex-read-only"
                title="Codex's own read-only sandbox can't run inside Octopush's sandbox, so this stage would fail when it starts. The run can still begin."
                className="octo-rise-in m-0 mt-3 font-mono text-[11px] text-octo-warning"
              >
                {codexReadOnlyLine}
              </p>
            )}
          </>
        )}
      </div>
    </div>
  );
}
