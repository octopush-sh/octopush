import { useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, ClipboardCheck, Hammer, Wrench, Eye, FlaskConical, Gauge, X } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { BaseBranchPicker } from "./BaseBranchPicker";
import { PrPicker } from "./PrPicker";
import { Reveal } from "./primitives/Reveal";
import { Listbox } from "./controls/Listbox";
import { TogglePill } from "./controls/TogglePill";
import type { PrInfo, ShareSpec } from "../lib/types";
import { FadeSwap } from "./primitives/FadeSwap";
import { useWorkspaceStore } from "../stores/workspaceStore";
import { moveMissionToGroup } from "../lib/groupActions";
import { useMissionsStore } from "../stores/missionsStore";
import { BRANCH_NAME_MAX, branchFromTask, shortenSlug, uniqueBranch, worktreeSlugMax } from "../lib/branchName";
import { useCompanionPrefs } from "../stores/companionPrefsStore";
import { useIssuesStore } from "../stores/issuesStore";
import { ticketNoun } from "../lib/issueTrackerSelectors";
import { ipc } from "../lib/ipc";
import { copyToClipboard } from "../lib/clipboard";
import { pushToast } from "./Toasts";
import { SETUP_FIELD_ROWS, conductorSourceLine, wantsConductorPrefill } from "../lib/conductorSetup";
import { type ShareRow, sameSpec, setupInstallWarning, shareRows, specFromRows } from "../lib/shareWithMissions";
import { ticketBranch } from "../lib/ticketBranch";
import { testBrief } from "../lib/testBrief";
import { useChatStore } from "../stores/chatStore";
import { tourId } from "../lib/tour/ids";

interface Props {
  projectId: string;
  projectPath: string;
  onCreated: () => void;
  onCancel: () => void;
  /** Pre-fill the task input with this value. */
  initialTask?: string;
  /** After successful creation, link this issue key to the new workspace. */
  linkIssueKeyOnCreate?: string | null;
  /** The project's Jira key: only a ticket of this project found in the task
   *  text leads the suggested branch (a bare `UTF-8` is never a ticket). */
  projectJiraKey?: string | null;
  /** A mission group of this project the new mission joins (the creator was
   *  opened from that group's "+" in the rail). */
  groupId?: string | null;
  /** The intent the creator opens on (the backlog's "Test this ticket"). */
  initialIntent?: Intent;
}

type Step = 1 | 2 | 3;
/** Code intents (build/fix) write to a worktree; non-code intents (review/probe)
 *  are read-only-by-construction — their agents read the checkout but can't
 *  modify it (a `readonly` git-isolation enforced by the seatbelt sandbox). */
export type Intent = "build" | "fix" | "review" | "probe" | "perf" | "test";
/** Intents that don't write code — the wizard forces `readonly` git isolation
 *  and hides the writer isolation controls for them. `perf` is a specialized
 *  read-only probe (chase a regression). */
const READONLY_INTENTS: Intent[] = ["review", "probe", "perf"];
/** Card order for keyboard navigation. */
const INTENT_ORDER: Intent[] = ["build", "fix", "review", "probe", "perf", "test"];
/** The manual git-isolation choices. `pr` is derived (picking a PR), never a
 *  Listbox option — one state, two entry points. */
type GitIsolation = "worktree" | "ephemeral";

/** The execution-isolation choices offered in the wizard. `container`/`cloud`
 *  arrive with later movements — zero dead options until they're real. */
type ExecIsolation = "none" | "sandbox";

/** Flatten a branch to the single-component directory name the backend uses for
 *  the worktree (mirrors `git_ops::slot_name_for`): keep ASCII word chars, `.`;
 *  turn everything else (slashes, spaces, …) into `-`; collapse; trim. So
 *  `feat/Foo` lives at `.octopus-worktrees/feat-Foo`, not a nested `feat/Foo`. */
function worktreeDirName(branch: string): string {
  let out = "";
  let prevDash = false;
  for (const ch of branch) {
    if (/[A-Za-z0-9_.]/.test(ch)) {
      out += ch;
      prevDash = false;
    } else if (!prevDash) {
      out += "-";
      prevDash = true;
    }
  }
  out = out.replace(/^-+|-+$/g, "").replace(/^\.+/, "");
  return out || "workspace";
}

function worktreeDisplayPath(projectPath: string, branch: string): string {
  const parent = projectPath.replace(/\/[^/]+\/?$/, "");
  // The backend appends a short per-workspace id (`-<id>`) so two workspaces can
  // never share a directory, whatever their branch names look like. It's assigned
  // at creation time, so preview it as a placeholder suffix rather than a lie.
  // The branch part is capped the way the backend caps it, deep paths included.
  const worktrees = `${parent}/.octopus-worktrees`;
  return `${worktrees}/${shortenSlug(worktreeDirName(branch), worktreeSlugMax(worktrees))}-<id>`;
}

const INTENT_META: Record<Intent, { icon: LucideIcon; title: string; desc: string }> = {
  build: { icon: Hammer, title: "Build something new", desc: "A feature, a surface, a capability." },
  fix: { icon: Wrench, title: "Fix something broken", desc: "A bug, a regression, a rough edge." },
  review: { icon: Eye, title: "Review the work", desc: "Read the code, judge it — never touch it." },
  probe: { icon: FlaskConical, title: "Probe a question", desc: "Investigate, read-only. No changes." },
  perf: { icon: Gauge, title: "Chase a regression", desc: "Profile & find what got slow. Read-only." },
  test: { icon: ClipboardCheck, title: "Test a ticket", desc: "Build it, run it, ship nothing." },
};

export function MissionCreator({ projectId, projectPath, onCreated, onCancel, initialTask, linkIssueKeyOnCreate, projectJiraKey, groupId, initialIntent }: Props) {
  const [step, setStep] = useState<Step>(1);
  const [intent, setIntent] = useState<Intent>(initialIntent ?? "build");
  const [task, setTask] = useState(initialTask ?? "");
  // Step 3 prefills with the project's last-used setup script (saved back on
  // successful create — a remembered template, not a live binding).
  const [setupScript, setSetupScript] = useState(
    () => useCompanionPrefs.getState().setupScriptByProject[projectId] ?? "",
  );
  /** The script read from the repo's `.conductor/settings.toml` (asked for
   *  only while the project has no saved template). The provenance line shows
   *  only while the field still holds exactly this. */
  const [conductorScript, setConductorScript] = useState<string | null>(null);
  /** Set once the user types in the field: a late prefill never overwrites it. */
  const setupEditedRef = useRef(false);
  /** "Share with new missions": the main checkout's dependency folders and
   *  env files, checked where the project shares them (opt-in). */
  const [shareList, setShareList] = useState<ShareRow[]>([]);
  const savedShareRef = useRef<ShareSpec>({ link: [], copy: [] });
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [branches, setBranches] = useState<string[]>([]);
  const [remoteBranches, setRemoteBranches] = useState<string[]>([]);
  const [base, setBase] = useState<string | null>(null);
  /** Explicit branch name typed by the user. null = follow the task slug. */
  const [branchOverride, setBranchOverride] = useState<string | null>(null);
  /** The pull request this mission starts from, if any (drives the chip). */
  const [fromPr, setFromPr] = useState<PrInfo | null>(null);
  const [prError, setPrError] = useState<string | null>(null);
  /** Manual git-isolation choice (overridden to `pr` when a PR is picked). */
  const [gitIsolation, setGitIsolation] = useState<GitIsolation>("worktree");
  /** Execution isolation — free security: sandbox confines the agent's writes. */
  const [execIsolation, setExecIsolation] = useState<ExecIsolation>("none");
  const [showIsolation, setShowIsolation] = useState(false);
  /** Base in effect before a PR retargeted it — restored when the chip clears. */
  const prevBaseRef = useRef<string | null>(null);

  const create = useWorkspaceStore((s) => s.create);

  // A Conductor repo already declares its setup: offer it, unrun, when the
  // project has no setup template of its own (the backend also checks
  // `projects.setup_script`). Fails quietly — the field just stays empty.
  useEffect(() => {
    if (!wantsConductorPrefill(useCompanionPrefs.getState().setupScriptByProject[projectId])) return;
    let cancelled = false;
    ipc
      .conductorSetupScript(projectId)
      .then((script) => {
        if (cancelled || !script?.trim() || setupEditedRef.current) return;
        setSetupScript(script);
        setConductorScript(script);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  // What the main checkout could share, and what the project already shares.
  // Fails quietly — the section just doesn't show.
  useEffect(() => {
    let cancelled = false;
    ipc
      .shareWithMissions(projectId)
      .then((opts) => {
        if (cancelled || !opts) return;
        savedShareRef.current = opts.saved;
        setShareList(shareRows(opts));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  async function handlePickPr(pr: PrInfo) {
    setPrError(null);
    try {
      await ipc.ensurePrBranch(projectPath, pr.number, pr.headRefName);
    } catch (e) {
      setPrError(String(e));
      return;
    }
    // Remember the base only on the first pick — switching between PRs
    // should still restore the original (default) base on clear.
    if (fromPr === null) prevBaseRef.current = base;
    setBase(pr.headRefName);
    // The head ref now exists locally — offer it in the picker too.
    setBranches((cur) => (cur.includes(pr.headRefName) ? cur : [...cur, pr.headRefName]));
    setTask((cur) => (cur.trim() ? cur : pr.title));
    setFromPr(pr);
  }

  function clearPr() {
    setFromPr(null);
    setPrError(null);
    setBase(prevBaseRef.current ?? branches[0] ?? null);
  }

  // Load local branches for the base picker. The repo default comes first.
  // On failure the picker degrades to a static label and creation still
  // works: an empty base lets the backend resolve the repo default.
  useEffect(() => {
    ipc
      .listBranches(projectPath)
      .then((b) => {
        setBranches(b.local);
        setRemoteBranches(b.remote);
        setBase((cur) => cur ?? b.local[0] ?? null);
      })
      .catch(() => {});
  }, [projectPath]);

  // Testing a ticket starts from the ticket's own branch when one exists (a
  // new branch is cut from it, so it never moves); otherwise the default.
  const testBase = intent === "test" && linkIssueKeyOnCreate ? ticketBranch(branches, remoteBranches, linkIssueKeyOnCreate) : null;
  useEffect(() => {
    // Only when the ticket's branch resolves, never over a PR's head.
    if (testBase && !fromPr) setBase(testBase);
  }, [testBase]);

  // Escape cancels the whole creator — but only when no inner layer claimed
  // the key first. The BaseBranchPicker's menu chrome calls preventDefault()
  // on its Escape; without the defaultPrevented guard, dismissing the branch
  // menu would also tear down the creator.
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key !== "Escape") return;
      if (e.defaultPrevented) return; // an inner layer (e.g. the base-branch menu) claimed it
      // We own Escape here. Prevent the default so it doesn't reach the OS — in
      // native fullscreen an unhandled Escape exits fullscreen and visibly
      // shrinks the window instead of just closing this view.
      e.preventDefault();
      if (!creating) onCancel();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [creating, onCancel]);

  // Step-1 (Intent) keyboard: 1/2 choose-and-advance, ←/→ move the highlight,
  // Enter continues with the current choice. Only active on step 1 so it never
  // competes with the task input's own Enter handler on step 2.
  useEffect(() => {
    if (step !== 1) return;
    function onKey(e: KeyboardEvent) {
      const idx = INTENT_ORDER.indexOf(intent);
      if (/^[1-6]$/.test(e.key)) {
        const picked = INTENT_ORDER[parseInt(e.key, 10) - 1];
        if (picked) { setIntent(picked); setStep(2); }
      } else if (e.key === "ArrowLeft") {
        setIntent(INTENT_ORDER[Math.max(0, idx - 1)]);
      } else if (e.key === "ArrowRight") {
        setIntent(INTENT_ORDER[Math.min(INTENT_ORDER.length - 1, idx + 1)]);
      } else if (e.key === "ArrowUp") {
        setIntent(INTENT_ORDER[Math.max(0, idx - 2)]);
      } else if (e.key === "ArrowDown") {
        setIntent(INTENT_ORDER[Math.min(INTENT_ORDER.length - 1, idx + 2)]);
      } else if (e.key === "Enter") {
        setStep(2);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [step, intent]);

  // The suggested branch: the ticket key first when there is one, then up to
  // four words of the task, never over the cap — a long branch becomes a long
  // worktree path, which Claude Code's transcripts cannot follow. Two tasks
  // sharing their first words get `-2`, `-3`: never another mission's branch.
  // Testing a ticket works on `test/<KEY>`, never the ticket's own branch.
  const suggested =
    intent === "test" && linkIssueKeyOnCreate
      ? `test/${linkIssueKeyOnCreate}`
      : branchFromTask(task, linkIssueKeyOnCreate, projectJiraKey) || "new-mission";
  const branch = branchOverride ?? uniqueBranch(suggested, (b) => branches.includes(b));
  const workspaceName = branch;
  const taskValid = task.trim().length > 0;
  const branchCollides = branches.includes(branch);

  function chooseIntent(v: Intent) {
    setIntent(v);
    setStep(2);
  }

  async function handleCreate() {
    if (!taskValid) return;
    setCreating(true);
    setError(null);
    // Picking a PR overrides the manual isolation choice — one effective value.
    // Review/probe missions are read-only-by-construction — always `readonly`,
    // never a writer isolation (enforced in UI and backend). Testing a ticket
    // is always a throwaway checkout, a PR's head included.
    const gitIso: string = READONLY_INTENTS.includes(intent)
      ? "readonly"
      : intent === "test"
        ? "ephemeral"
        : fromPr
          ? "pr"
          : gitIsolation;
    // The share list is a project setting the backend applies while it makes
    // the worktree, so it is saved first; a failed save stops here.
    const shareSpec = specFromRows(shareList);
    if (!sameSpec(shareSpec, savedShareRef.current)) {
      try {
        await ipc.setShareWithMissions(projectId, shareSpec);
        savedShareRef.current = shareSpec;
      } catch (e) {
        setError(`Couldn't save what this project shares with new missions: ${String(e)}`);
        setCreating(false);
        return;
      }
    }
    let newWs;
    try {
      newWs = await create(
        projectId,
        projectPath,
        workspaceName,
        task.trim(),
        branch,
        base ?? "",
        setupScript,
        intent,
        gitIso,
        execIsolation,
      );
    } catch (e) {
      setError(String(e));
      setCreating(false);
      return;
    }
    // Started from a mission group's "+": the mission joins that group. A
    // workspace the backend adopted (the branch already had one) that sits in
    // another group is left where it is. A refusal is reported by the store
    // and never fails the creation.
    if (groupId && !newWs.groupId) void moveMissionToGroup(newWs.id, groupId);
    // `create_workspace` creates the mission (intent) server-side as a side
    // effect but its response only carries the workspace — refresh
    // missionsStore so the rail resolves this workspace's intent icon right
    // away instead of waiting for the next mount/focus refresh.
    useMissionsStore.getState().load(projectId).catch(() => {});
    // Remember the script (possibly empty) as this project's template — here
    // for the prefill, and in the backend for a Routine's fresh worktrees.
    // Step 3 says so; a change is confirmed, and a failed write is reported.
    const previousTemplate = useCompanionPrefs.getState().setupScriptByProject[projectId] ?? "";
    useCompanionPrefs.getState().setSetupScriptForProject(projectId, setupScript);
    ipc
      .setProjectSetupScript(projectId, setupScript)
      .then(() => {
        if (setupScript.trim() === previousTemplate.trim()) return;
        pushToast({
          level: "info",
          title: setupScript.trim() ? "Setup script saved for this project" : "Setup script cleared for this project",
          body: setupScript.trim()
            ? "New missions start from it, and a Routine's fresh workspace runs it before its crew."
            : "New missions start with no setup script, and a Routine's fresh workspace runs none.",
        });
      })
      .catch((e) =>
        pushToast({
          level: "error",
          title: "Couldn't save the project's setup script",
          body: `The mission was created, but a Routine's fresh workspace keeps the previous script: ${String(e).split("\n")[0]}`,
        }),
      );
    if (linkIssueKeyOnCreate) {
      try {
        await ipc.updateWorkspaceLink(newWs.id, linkIssueKeyOnCreate);
        await useWorkspaceStore.getState().load(newWs.projectId);
      } catch (e) {
        // Workspace was created OK but the ticket link did not persist. Keep the
        // creator open with a clear, actionable message — the user can dismiss
        // and link the ticket later via the workspace's right-click menu. The
        // ticket is named after the project's tracker (#1283).
        const noun = ticketNoun(useIssuesStore.getState().trackerByProject[projectId]?.active ?? null);
        setError(`Workspace was created but linking the ${noun} failed: ${String(e)}. You can link it later via right-click on the workspace.`);
        setCreating(false);
        return;
      }
      // Testing a ticket opens on its brief, in the composer, unsent. The
      // ticket is read from this project's tracker (Jira or Epiku).
      if (intent === "test") {
        const brief = await ipc
          .getIssue(linkIssueKeyOnCreate, projectId)
          .then((issue) => testBrief(issue))
          .catch(() => testBrief({ key: linkIssueKeyOnCreate, summary: task.trim() }, true));
        useChatStore.getState().seedComposer(newWs.id, brief);
      }
    }
    setCreating(false);
    onCreated();
  }

  // A linked dependency folder is the main checkout's own folder: say so
  // when the setup script would install into it or clean it. A sandboxed
  // mission gets no links, so there is nothing to warn about.
  const shareInstallWarning =
    execIsolation === "sandbox"
      ? null
      : setupInstallWarning(
          setupScript,
          shareList.filter((r) => r.kind === "link" && r.checked).map((r) => r.name),
        );

  return (
    <div
      data-tauri-drag-region
      className="relative flex h-full w-full bg-octo-bg"
      style={{
        background:
          "radial-gradient(ellipse at 30% 25%, var(--brass-faint), transparent 50%), var(--color-octo-onyx)",
      }}
    >
      {/* Always-present exit. A full-screen overlay needs one unmistakable way
          out on every step; Escape does the same (see the key handler above). */}
      <button
        type="button"
        onClick={onCancel}
        title="Close · Esc"
        aria-label="Close"
        className="absolute right-4 top-4 z-10 inline-flex h-7 w-7 items-center justify-center rounded-md text-octo-mute transition-colors duration-[220ms] hover:text-octo-sage focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-octo-brass"
      >
        <X size={15} />
      </button>

      {/* Left index pane */}
      <aside className="w-[220px] shrink-0 border-r border-octo-hairline bg-octo-panel px-6 py-10">
        <div className="font-serif text-[18px] text-octo-ivory">
          A new mission
        </div>

        <div className="mt-6 space-y-1">
          <StepIndex active={step === 1} numeral="1" label="Intent" onClick={() => setStep(1)} />
          <StepIndex
            active={step === 2}
            numeral="2"
            label="Task & branch"
            onClick={() => setStep(2)}
          />
          <StepIndex
            active={step === 3}
            numeral="3"
            label="Setup script"
            onClick={() => taskValid && setStep(3)}
            disabled={!taskValid && step !== 3}
          />
        </div>
      </aside>

      {/* Right content pane */}
      <main className="flex flex-1 flex-col px-14 py-10">
        <FadeSwap swapKey={String(step)} className="flex flex-1 flex-col justify-center">
        {step === 1 ? (
          <>
            <div className="font-mono text-[10px] uppercase tracking-[0.3em] text-octo-brass">
              STEP 1 OF 3
            </div>
            <h1 className="mt-3 font-serif text-[26px] leading-[1.05] tracking-[-0.005em] text-octo-ivory">
              What is this mission about?
            </h1>
            <p className="mt-3 max-w-[48ch] text-[13px] leading-[1.6] text-octo-sage">
              A mission is a thread of intent. What you set out to do shapes how it is isolated.
            </p>

            <div className="mt-8 grid max-w-[560px] grid-cols-2 gap-3">
              {(Object.keys(INTENT_META) as Intent[]).map((key, i) => (
                <IntentCard
                  key={key}
                  tour={key === "test" ? tourId("mission-intent-test") : undefined}
                  index={i}
                  meta={INTENT_META[key]}
                  shortcut={String(i + 1)}
                  selected={intent === key}
                  onSelect={() => chooseIntent(key)}
                />
              ))}
            </div>

            <div className="mt-10 flex items-center gap-3">
              <button
                type="button"
                onClick={() => setStep(2)}
                className="rounded-md border border-[var(--brass-dim)] bg-[var(--brass-ghost)] px-4 py-2 font-serif text-[13px] text-octo-brass transition focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-octo-brass"
              >
                Continue
              </button>
              <div className="ml-auto font-mono text-[9px] uppercase tracking-[0.2em] text-octo-mute">
                <kbd className="rounded border border-octo-hairline px-1.5 py-0.5 font-mono text-[9px] tracking-normal text-octo-mute">Enter</kbd>
                <span className="ml-1">to continue · 1–6 to choose</span>
              </div>
            </div>
          </>
        ) : step === 2 ? (
          <>
            <div className="font-mono text-[10px] uppercase tracking-[0.3em] text-octo-brass">
              STEP 2 OF 3
            </div>
            <h1 className="mt-3 font-serif text-[26px] leading-[1.05] tracking-[-0.005em] text-octo-ivory">
              What are you setting out to do?
            </h1>
            <p className="mt-3 max-w-[48ch] text-[13px] leading-[1.6] text-octo-sage">
              The task name becomes the branch. By default the mission gets its own git worktree.
            </p>

            <div className="mt-8 max-w-[520px]">
              <Field label="TASK">
                <input
                  autoFocus
                  value={task}
                  onChange={(e) => setTask(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && taskValid) setStep(3);
                  }}
                  placeholder="e.g. Add dark mode, Fix checkout bug"
                  className="w-full rounded-md border border-octo-border-strong bg-octo-onyx px-3 py-2 font-sans text-[14px] text-octo-ivory outline-none placeholder:font-serif placeholder:not-italic placeholder:text-octo-mute focus:border-octo-brass"
                />
              </Field>

              {/* Branch preview — the value is quietly editable */}
              <div className="mt-4 flex items-baseline gap-2 font-mono text-[10px] uppercase tracking-[0.2em]">
                <span className="text-octo-mute">BRANCH</span>
                <input
                  value={branch}
                  onChange={(e) => setBranchOverride(e.target.value)}
                  onBlur={() => {
                    if (branchOverride === null) return;
                    // An explicit branch is used verbatim (just trimmed) — mixed
                    // case and slashes like JIRA-123 or feat/Foo are valid git
                    // branches. Only the auto-suggested name (from the task) is
                    // slugified. Matches octopush-mcp's verbatim behaviour.
                    setBranchOverride(branchOverride.trim() || null);
                  }}
                  maxLength={Math.max(BRANCH_NAME_MAX, branchOverride === null ? branch.length : 0)}
                  title="Branch name — edit to set an exact name (e.g. feat/Foo)"
                  aria-label="Branch name"
                  className="rounded-none border-b border-transparent bg-transparent font-mono text-[10px] normal-case tracking-[0.2em] text-octo-brass outline-none transition-colors duration-[220ms] focus:border-octo-brass"
                  style={{
                    width: `calc(${Math.max(branch.length, 4)}ch + ${Math.max(branch.length, 4) * 0.2}em)`,
                  }}
                />
                <span className="text-octo-mute">from</span>
                <BaseBranchPicker
                  branches={branches}
                  remoteBranches={remoteBranches}
                  value={base}
                  onSelect={setBase}
                />
                <PrPicker projectPath={projectPath} onPick={handlePickPr} />
                {fromPr && (
                  <span className="octo-rise-in inline-flex items-center gap-1.5 rounded-sm border border-octo-hairline px-1.5 py-0.5 font-mono text-[9px] normal-case tracking-[0.15em] text-octo-mute">
                    from PR #{fromPr.number}
                    <button
                      type="button"
                      title="Clear pull request base"
                      onClick={clearPr}
                      className="inline-flex items-center rounded-sm transition-colors duration-[220ms] hover:text-octo-sage focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-octo-brass"
                    >
                      <X size={9} />
                    </button>
                  </span>
                )}
              </div>
              {prError && (
                <div className="octo-rise-in mt-2 font-mono text-[10px] tracking-[0.05em] text-octo-rouge">
                  Could not fetch the pull request branch: {prError}
                </div>
              )}
              {branchCollides && (
                <div className="octo-rise-in mt-2 font-mono text-[10px] tracking-[0.05em] text-octo-rouge">
                  Branch exists — the workspace will reuse it
                </div>
              )}

              {/* Isolation disclosure — collapsed by default; brass stays quiet. */}
              <div className="mt-6">
                <button
                  type="button"
                  onClick={() => setShowIsolation((v) => !v)}
                  aria-expanded={showIsolation}
                  className="flex items-center gap-1.5 font-mono text-[9px] uppercase tracking-[0.25em] text-octo-mute transition-colors duration-[220ms] hover:text-octo-sage focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-octo-brass"
                >
                  <ChevronRight
                    size={11}
                    aria-hidden
                    className={`transition-transform duration-[220ms] ${showIsolation ? "rotate-90" : ""}`}
                  />
                  Isolation
                </button>
                <Reveal open={showIsolation} className="mt-3">
                  {READONLY_INTENTS.includes(intent) ? (
                    <div className="max-w-[420px] rounded-md border border-octo-hairline bg-octo-panel px-3 py-2 text-[12px] leading-[1.5] text-octo-sage">
                      <span className="text-octo-brass">Read-only.</span> This mission gets its own worktree — its agents read the code and never modify it, enforced by the sandbox rather than asked of the agent.
                    </div>
                  ) : (
                  <div className="flex flex-col gap-4">
                    <div>
                      <div className="mb-1.5 font-mono text-[9px] uppercase tracking-[0.25em] text-octo-mute">
                        Git state
                      </div>
                      {intent === "test" ? (
                        <div
                          data-tour="mission-ships-nothing"
                          className="max-w-[420px] rounded-md border border-octo-hairline bg-octo-panel px-3 py-2 text-[12px] leading-[1.5] text-octo-sage"
                        >
                          <span className="text-octo-brass">Runs locally, ships nothing.</span> This workspace is thrown away when the mission is done. Talk&apos;s agents can build, run and edit config here. Octopush refuses the git pushes, pull requests, publishes, deploys, image pushes, cluster changes and remote shells their commands ask for. Talk runs plain commands only here, in a shell without your profile&apos;s aliases and functions: no shell expansions, nested shells or wrappers like sudo, env or xargs. Programs this workspace starts find git, gh and the publish and deploy tools on PATH behind the same check, without publish or deploy tokens or saved git credentials, so a private remote over https can&apos;t be fetched here. Package scripts under npm, pnpm and Yarn 1 meet the check too, and terminals already open restart behind it. Crews run here, without Codex stages or the pull request, merge and release roles; their API and Claude Code stages meet the same check. A program run by its full path, a script under Bun or a later Yarn, or a program that opens its own connection, isn&apos;t caught.
                        </div>
                      ) : fromPr ? (
                        <div className="max-w-[420px] rounded-md border border-octo-hairline bg-octo-panel px-3 py-2 text-[12px] leading-[1.5] text-octo-sage">
                          Starting from <span className="text-octo-brass">PR #{fromPr.number}</span> — this mission uses the pull request&apos;s head as its checkout.
                        </div>
                      ) : (
                        <Listbox
                          ariaLabel="Git isolation"
                          className="max-w-[420px]"
                          value={gitIsolation}
                          onChange={(v) => setGitIsolation(v as GitIsolation)}
                          options={[
                            { value: "worktree", label: "Own worktree", description: "The default — a dedicated git worktree for this mission." },
                            { value: "ephemeral", label: "Ephemeral", description: "A throwaway worktree, archived when the mission is done." },
                          ]}
                        />
                      )}
                    </div>
                    <div>
                      <div className="mb-1.5 font-mono text-[9px] uppercase tracking-[0.25em] text-octo-mute">
                        Execution
                      </div>
                      <Listbox
                        ariaLabel="Execution isolation"
                        className="max-w-[420px]"
                        value={execIsolation}
                        onChange={(v) => setExecIsolation(v as ExecIsolation)}
                        options={[
                          { value: "none", label: "None", description: "The default — the agent runs with your normal permissions." },
                          { value: "sandbox", label: "Local sandbox", description: "Confines the agent's file writes to this workspace — reads and network stay open. Free." },
                        ]}
                      />
                    </div>
                  </div>
                  )}
                </Reveal>
              </div>
            </div>

            <div className="mt-10 flex items-center gap-3">
              <button
                type="button"
                onClick={() => setStep(1)}
                className="inline-flex items-center gap-1 rounded-md px-3 py-2 text-[12px] text-octo-mute transition-colors duration-[220ms] hover:text-octo-sage focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-octo-brass"
              >
                <ChevronLeft size={12} />
                Back
              </button>
              <button
                type="button"
                onClick={() => setStep(3)}
                disabled={!taskValid}
                className="rounded-md border border-[var(--brass-dim)] bg-[var(--brass-ghost)] px-4 py-2 font-serif text-[13px] text-octo-brass transition disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-octo-brass"
              >
                Continue
              </button>
              <div className="ml-auto font-mono text-[9px] uppercase tracking-[0.2em] text-octo-mute">
                <kbd className="rounded border border-octo-hairline px-1.5 py-0.5 font-mono text-[9px] tracking-normal text-octo-mute">Enter</kbd>
                <span className="ml-1">to continue</span>
              </div>
            </div>
          </>
        ) : (
          <>
            <div className="font-mono text-[10px] uppercase tracking-[0.3em] text-octo-brass">
              STEP 3 OF 3
            </div>
            <h1 className="mt-3 font-serif text-[26px] leading-[1.05] tracking-[-0.005em] text-octo-ivory">
              How does it start?
            </h1>
            <p className="mt-3 max-w-[48ch] text-[13px] leading-[1.6] text-octo-sage">
              These commands run in a setup terminal when the mission&apos;s worktree is created. The mission opens either way. Leave empty to skip.
            </p>

            <div className="mt-8 max-w-[640px]">
              <Field label="SETUP SCRIPT">
                <textarea
                  data-tour="mission-setup-script"
                  value={setupScript}
                  onChange={(e) => {
                    setupEditedRef.current = true;
                    setSetupScript(e.target.value);
                  }}
                  placeholder="npm install"
                  rows={SETUP_FIELD_ROWS}
                  className="w-full resize-y rounded-md border border-octo-border-strong bg-octo-onyx px-3 py-2 font-mono text-[12px] leading-[1.6] text-octo-ivory outline-none placeholder:font-mono placeholder:not-italic placeholder:text-octo-mute focus:border-octo-brass"
                />
              </Field>

              {conductorScript !== null && setupScript === conductorScript && (
                <div
                  data-tour="mission-setup-conductor"
                  className="octo-rise-in mt-2 font-mono text-[10px] tracking-[0.05em] text-octo-mute"
                >
                  {conductorSourceLine(setupScript)}
                </div>
              )}

              <div className="mt-2 font-mono text-[10px] tracking-[0.05em] text-octo-mute">
                {branchCollides ? (
                  // The branch already exists — creation may reuse (or adopt) an
                  // existing workspace or checkout, and those never re-run setup.
                  <>Reuses the existing <span className="text-octo-sage">{branch}</span> branch. The setup script runs only if this makes a new worktree, never in a workspace it reuses.</>
                ) : (
                  <>Runs in a setup terminal inside the new worktree at <span className="text-octo-sage">{worktreeDisplayPath(projectPath, branch)}</span>.</>
                )}
              </div>
              <div
                data-tour="mission-setup-template"
                className="mt-1 font-mono text-[10px] tracking-[0.05em] text-octo-mute"
              >
                Saved as this project&apos;s setup script: new missions start from it, and a Routine&apos;s fresh workspace runs it before its crew.
              </div>

              {shareList.length > 0 && (
                <div data-tour="mission-share" className="octo-rise-in mt-8">
                  <div className="mb-2 font-mono text-[9px] uppercase tracking-[0.25em] text-octo-mute">
                    SHARE WITH NEW MISSIONS
                  </div>
                  <ul className="m-0 list-none p-0">
                    {shareList.map((row) => (
                      <li key={`${row.kind}:${row.name}`} className="flex items-center gap-3 py-1">
                        <span className="font-mono text-[12px] text-octo-ivory">{row.name}</span>
                        <span className="font-mono text-[10px] text-octo-mute">
                          {row.kind === "link"
                            ? "the main checkout's own folder, linked"
                            : "copied into the worktree, readable by the mission's agents"}
                        </span>
                        <span className="ml-auto">
                          <TogglePill
                            on={row.checked}
                            label={row.kind === "link" ? "Link" : "Copy"}
                            ariaLabel={`${row.kind === "link" ? "Link" : "Copy"} ${row.name} into new missions`}
                            onChange={(on) =>
                              setShareList((cur) =>
                                cur.map((r) => (r.kind === row.kind && r.name === row.name ? { ...r, checked: on } : r)),
                              )
                            }
                          />
                        </span>
                      </li>
                    ))}
                  </ul>
                  <div className="mt-2 font-mono text-[10px] tracking-[0.05em] text-octo-mute">
                    Applied to a new worktree before its setup script, and saved for this project. A linked folder is the main checkout&apos;s own folder, not a copy: an install or a clean run inside a mission changes it for the main checkout and for every other mission. A copied env file is a plain file in the mission&apos;s worktree, so agents in the mission can read it. Copies stay git-ignored, so they never stage. To keep a link out of commits, Octopush adds its name to this repo&apos;s local .git/info/exclude, where it stays. Routines and workspaces created over MCP don&apos;t share.
                  </div>
                  {shareInstallWarning && (
                    <div
                      data-tour="mission-share-install"
                      className="octo-rise-in mt-1 font-mono text-[10px] tracking-[0.05em] text-octo-warning"
                    >
                      {shareInstallWarning}
                    </div>
                  )}
                  {execIsolation === "sandbox" && shareList.some((r) => r.checked) && (
                    <div
                      data-tour="mission-share-sandbox"
                      className="octo-rise-in mt-1 font-mono text-[10px] tracking-[0.05em] text-octo-warning"
                    >
                      A sandboxed mission gets neither the links nor the env files: nothing points its agents outside the worktree, and no env file is placed inside it. Turning the sandbox on later removes a mission&apos;s links and its unchanged env copies.
                    </div>
                  )}
                </div>
              )}
            </div>

            {error && (
              <div
                className="octo-rise-in mt-6 max-w-[520px] rounded-md px-3 py-2 text-[12px] text-octo-rouge"
                style={{
                  borderLeft: "1px solid var(--color-octo-rouge)",
                  background: "var(--rouge-ghost)",
                  userSelect: "text",
                  WebkitUserSelect: "text",
                  cursor: "text",
                }}
              >
                {error}
                <button
                  type="button"
                  onClick={() => {
                    void copyToClipboard(error, "Error copied");
                  }}
                  className="ml-2 inline-flex items-center font-mono text-[10px] uppercase tracking-[0.18em] text-octo-rouge/70 transition-colors hover:text-octo-rouge"
                  title="Copy error to clipboard"
                  style={{ userSelect: "none" }}
                >
                  · copy
                </button>
              </div>
            )}

            <div className="mt-10 flex items-center gap-3">
              <button
                type="button"
                onClick={() => setStep(2)}
                className="inline-flex items-center gap-1 rounded-md px-3 py-2 text-[12px] text-octo-mute transition-colors duration-[220ms] hover:text-octo-sage focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-octo-brass"
              >
                <ChevronLeft size={12} />
                Back
              </button>
              <button
                type="button"
                onClick={handleCreate}
                disabled={!taskValid || creating}
                className="rounded-md border border-[var(--brass-dim)] bg-[var(--brass-ghost)] px-4 py-2 font-serif text-[13px] text-octo-brass transition disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-octo-brass"
              >
                {creating ? "Beginning…" : "Begin the mission"}
              </button>
            </div>
          </>
        )}
        </FadeSwap>
      </main>
    </div>
  );
}

function IntentCard({
  tour,
  index,
  meta,
  shortcut,
  selected,
  onSelect,
}: {
  tour?: string;
  index: number;
  meta: { icon: LucideIcon; title: string; desc: string };
  shortcut: string;
  selected: boolean;
  onSelect: () => void;
}) {
  const Icon = meta.icon;
  return (
    <button
      type="button"
      data-tour={tour}
      onClick={onSelect}
      aria-pressed={selected}
      style={{ animationDelay: `calc(${index} * var(--stagger-step))` }}
      className={`octo-rise-in flex flex-col items-start gap-2 rounded-lg border p-4 text-left transition-colors duration-[220ms] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-octo-brass ${
        selected
          ? "border-[var(--brass-dim)] bg-[var(--brass-ghost)]"
          : "border-octo-hairline bg-octo-panel hover:border-[var(--brass-dim)]"
      }`}
    >
      <div className="flex w-full items-center justify-between">
        <Icon size={18} aria-hidden className={selected ? "text-octo-brass" : "text-octo-sage"} />
        <span className="font-mono text-[9px] text-octo-mute">{shortcut}</span>
      </div>
      <div className="font-serif text-[15px] leading-tight text-octo-ivory">{meta.title}</div>
      <div className="text-[12px] leading-[1.5] text-octo-sage">{meta.desc}</div>
    </button>
  );
}

function StepIndex({
  active,
  numeral,
  label,
  onClick,
  disabled = false,
}: {
  active: boolean;
  numeral: string;
  label: string;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={disabled ? "Add a task first" : undefined}
      className="flex w-full items-baseline gap-3 rounded-sm py-1.5 text-left disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-octo-brass"
    >
      <span
        className={`w-6 font-mono text-[10px] uppercase tracking-[0.2em] transition-colors duration-[220ms] ${
          active ? "text-octo-brass" : "text-octo-mute"
        }`}
      >
        {numeral}
      </span>
      <span
        className={`transition-colors duration-[220ms] ${
          active
            ? "font-serif text-[14px] text-octo-ivory"
            : "font-sans text-[12px] text-octo-mute"
        }`}
      >
        {label}
      </span>
    </button>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <div className="mb-2 font-mono text-[9px] uppercase tracking-[0.25em] text-octo-mute">
        {label}
      </div>
      {children}
    </label>
  );
}
