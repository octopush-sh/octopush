import { useCallback, useEffect, useRef, useState } from "react";
import {
  ChevronLeft,
  ClipboardCheck,
  Copy,
  Eye,
  FlaskConical,
  FolderGit2,
  Gauge,
  GitPullRequest,
  Hammer,
  Lock,
  PackageX,
  Shield,
  Ticket,
  Wrench,
  X,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { BaseBranchPicker } from "./BaseBranchPicker";
import { PrPicker } from "./PrPicker";
import { ModalShell } from "./ModalShell";
import { Button, FOCUS_RING, IconAction } from "./controls/Button";
import { Chip } from "./controls/Chip";
import { OptionList, type OptionItem } from "./controls/OptionList";
import { Fact } from "./genesis/Fact";
import { Switch } from "./settings/shared";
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
import { useProjectStore } from "../stores/projectStore";
import { tourId } from "../lib/tour/ids";
import { errorText } from "../lib/statusReport";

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
/** Code intents (build/fix) write to a worktree; non-code intents (review,
 *  probe — shown as Spike — and perf) never deliver: read-only by default (a
 *  `readonly` git-isolation enforced by the seatbelt sandbox), or a throwaway
 *  checkout that runs locally and ships nothing (`ephemeral`). */
export type Intent = "build" | "fix" | "review" | "probe" | "perf" | "test";
/** Intents that don't deliver code — the wizard offers them Read-only (the
 *  default) or Runs locally, ships nothing, never a writer isolation. `perf`
 *  is a specialized probe (chase a regression). */
const NO_SHIP_INTENTS: Intent[] = ["review", "probe", "perf"];
/** Card order for keyboard navigation. */
const INTENT_ORDER: Intent[] = ["build", "fix", "review", "probe", "perf", "test"];
/** The manual git-isolation choices. `pr` is derived (picking a PR), never a
 *  Listbox option — one state, two entry points. */
type GitIsolation = "worktree" | "ephemeral";
/** The Git choice of a review, spike or perf mission. */
type NoShipGit = "readonly" | "ephemeral";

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
  review: { icon: Eye, title: "Review the work", desc: "Read the code and judge it." },
  probe: { icon: FlaskConical, title: "Spike a question", desc: "Investigate, and prototype if it helps. Ships nothing." },
  perf: { icon: Gauge, title: "Chase a regression", desc: "Profile it and find what got slow." },
  test: { icon: ClipboardCheck, title: "Test a ticket", desc: "Build it, run it, ship nothing." },
};

/** The step index in the sheet's header (spec §3.6). */
const STEPS: { step: Step; label: string }[] = [
  { step: 1, label: "Intent" },
  { step: 2, label: "Task & branch" },
  { step: 3, label: "Setup" },
];

/** Git: the manual isolation of a writing mission (spec §4.6, a fact). */
const GIT_OPTIONS: OptionItem<GitIsolation>[] = [
  { value: "worktree", label: "Own worktree", help: "A branch and a folder of its own. The default." },
  { value: "ephemeral", label: "Ephemeral", help: "A throwaway worktree, archived when the mission is done." },
];

/** Runs in: the execution isolation (spec §4.6, a fact). */
const EXEC_OPTIONS: OptionItem<ExecIsolation>[] = [
  { value: "sandbox", label: "a sandbox", help: "Confines the agent's file writes to this workspace. Reads and network stay open. Free." },
  { value: "none", label: "this Mac", help: "The agent runs with your normal permissions. The default." },
];

/** What a "Test a ticket" mission may do, in full (the Ships nothing fact's
 *  popover). */
const SHIPS_NOTHING =
  "This workspace is thrown away when the mission is done. Talk's agents can build, run and edit config here. Octopush refuses the git pushes, pull requests, publishes, deploys, image pushes, cluster changes and remote shells their commands ask for. Talk runs plain commands only here, in a shell without your profile's aliases and functions: no shell expansions, nested shells or wrappers like sudo, env or xargs. Programs this workspace starts find git, gh and the publish and deploy tools on PATH behind the same check, in Talk, in crews and in zsh, bash, sh and dash terminals. In a fish terminal in Run, or one whose shell the barrier doesn't wrap, only git push is refused once the shell's startup files have run. Programs start without publish or deploy tokens or saved git credentials, so a private remote over https can't be fetched here. Package scripts under npm, pnpm and Yarn 1 meet the check too, and terminals already open restart behind it. Crews run here, without Codex stages or the pull request, merge and release roles; their API and Claude Code stages meet the same check. A program run by its full path, a script under Bun or a later Yarn, or a program that opens its own connection, isn't caught.";

/** Git: the choice of a mission that never delivers (review, spike, perf). */
const NO_SHIP_GIT_OPTIONS: OptionItem<NoShipGit>[] = [
  { value: "readonly", label: "Read-only", help: "Its agents read the code and never modify it: enforced by the sandbox rather than asked of the agent. The default." },
  { value: "ephemeral", label: "Runs locally, ships nothing", help: SHIPS_NOTHING },
];

/** The sheet's text field (spec §3.6): 34px, the control edge, the ground. */
const FIELD =
  "h-[34px] w-full rounded-control border border-octo-border-strong bg-octo-onyx px-2.5 text-[13px] text-octo-ivory outline-none transition-colors duration-[var(--dur-quick)] placeholder:font-sans placeholder:text-octo-mute focus:border-octo-brass";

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
  /** A review, spike or perf mission's Git choice: read-only unless chosen. */
  const [noShipGit, setNoShipGit] = useState<NoShipGit>("readonly");
  /** Execution isolation — free security: sandbox confines the agent's writes. */
  const [execIsolation, setExecIsolation] = useState<ExecIsolation>("none");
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

  // Step-1 (Intent) keyboard: 1–6 choose-and-advance, the arrows move the
  // choice (and the focus, when it is on a card: the cards are one radiogroup
  // with one tab stop), Enter continues with the current choice. Only active
  // on step 1 so it never competes with the task input's own Enter on step 2.
  const cardRefs = useRef<Partial<Record<Intent, HTMLButtonElement | null>>>({});
  useEffect(() => {
    if (step !== 1) return;
    function onKey(e: KeyboardEvent) {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const idx = INTENT_ORDER.indexOf(intent);
      let next: Intent | null = null;
      if (/^[1-6]$/.test(e.key)) {
        const picked = INTENT_ORDER[parseInt(e.key, 10) - 1];
        if (picked) { setIntent(picked); setStep(2); }
      } else if (e.key === "ArrowLeft") {
        next = INTENT_ORDER[Math.max(0, idx - 1)];
      } else if (e.key === "ArrowRight") {
        next = INTENT_ORDER[Math.min(INTENT_ORDER.length - 1, idx + 1)];
      } else if (e.key === "ArrowUp") {
        next = INTENT_ORDER[Math.max(0, idx - 2)];
      } else if (e.key === "ArrowDown") {
        next = INTENT_ORDER[Math.min(INTENT_ORDER.length - 1, idx + 2)];
      } else if (e.key === "Enter") {
        setStep(2);
      }
      if (next) {
        e.preventDefault();
        setIntent(next);
        const onCard = Object.values(cardRefs.current).some((el) => el && el === document.activeElement);
        if (onCard) cardRefs.current[next]?.focus();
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

  // One create at a time: `creating` is state, so a second ⌘↵ or click that
  // lands before the re-render would still read it false. The ref is set
  // the moment a create starts.
  const creatingRef = useRef(false);
  async function handleCreate() {
    if (!taskValid || creatingRef.current) return;
    creatingRef.current = true;
    try {
      await createMission();
    } finally {
      creatingRef.current = false;
    }
  }

  async function createMission() {
    setCreating(true);
    setError(null);
    // Picking a PR overrides the manual isolation choice — one effective value.
    // Review, spike and perf missions never get a writer isolation (enforced
    // in UI and backend): read-only, or a throwaway checkout that ships
    // nothing. Testing a ticket is always a throwaway checkout. Either
    // throwaway checkout of a PR starts from its head (the base).
    const gitIso: string = NO_SHIP_INTENTS.includes(intent)
      ? noShipGit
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
        // A read-only mission is sandboxed by its git isolation; a Runs in
        // left over from the local choice doesn't apply.
        gitIso === "readonly" ? "none" : execIsolation,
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
          body: `The mission was created, but a Routine's fresh workspace keeps the previous script: ${errorText(e)}`,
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
        // A brief to read before sending: the composer opens it at its
        // start (#1714).
        useChatStore.getState().seedComposer(newWs.id, brief, { brief: true });
      }
    }
    setCreating(false);
    onCreated();
  }

  // ⌘↵ begins the mission from step 3 (spec §4.6), the setup field included.
  const createRef = useRef(handleCreate);
  createRef.current = handleCreate;
  useEffect(() => {
    if (step !== 3) return;
    function onKey(e: KeyboardEvent) {
      if (e.key !== "Enter" || !(e.metaKey || e.ctrlKey) || e.defaultPrevented) return;
      e.preventDefault();
      // A held key repeats; a create already under way takes no second one.
      if (e.repeat || creatingRef.current) return;
      void createRef.current();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [step]);

  // Changing step swaps the body (FadeSwap) and the footer's buttons: the
  // focused control goes away with them. Hold the focus on the sheet until
  // the step's first field takes it on mount (the chosen intent card, the
  // Task field, the setup script), so Tab never leaves the sheet.
  const sheetRef = useRef<HTMLDivElement>(null);
  const firstStep = useRef(true);
  useEffect(() => {
    if (firstStep.current) {
      firstStep.current = false;
      return;
    }
    const sheet = sheetRef.current;
    const at = document.activeElement;
    if (sheet && (!at || at === document.body || !sheet.contains(at))) sheet.focus({ preventScroll: true });
  }, [step]);

  // One fact's popover open at a time.
  const [openFact, setOpenFact] = useState<"git" | "exec" | "ships" | null>(null);
  const closeFact = useCallback(() => setOpenFact(null), []);
  useEffect(() => setOpenFact(null), [step]);

  const projectName =
    useProjectStore((s) => s.recent.find((p) => p.id === projectId)?.name) ??
    (projectPath.replace(/\/+$/, "").split("/").pop() || projectPath);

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

  const noShip = NO_SHIP_INTENTS.includes(intent);
  const readOnly = noShip && noShipGit === "readonly";
  const cancel = () => {
    if (!creating) onCancel();
  };

  return (
    // The wizard sheet (Atelier, refined, #1352, spec §3.6): ModalShell over
    // the scrim, 620px. Like a macOS sheet it never closes on an outside
    // click; Escape and Close do, unless an inner menu took the Escape.
    <ModalShell onClose={cancel} closeOnBackdrop={false} yieldEscape ariaLabel="A new mission" panelClassName="w-[620px] max-w-full">
      <div
        ref={sheetRef}
        tabIndex={-1}
        data-testid="mission-sheet"
        className="flex max-h-[calc(100vh-48px)] flex-col overflow-hidden rounded-sheet border border-octo-hairline bg-octo-panel shadow-[var(--lift-float)] outline-none"
      >
        {/* Header: the project, the step index, Close. */}
        <header className="flex h-[52px] shrink-0 items-center gap-3 border-b border-octo-hairline-soft pl-5 pr-3">
          <Chip title={projectPath} className="min-w-0 max-w-[160px]">
            <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full bg-octo-verdigris" />
            <span className="min-w-0 truncate">{projectName}</span>
          </Chip>
          <nav aria-label="Steps" className="flex min-w-0 items-center gap-2.5">
            {STEPS.map(({ step: n, label }) => (
              <StepIndex
                key={n}
                n={n}
                label={label}
                current={step === n}
                done={step > n}
                onClick={() => {
                  if (n === 3 && !taskValid) return;
                  setStep(n);
                }}
                disabledReason={n === 3 && !taskValid && step !== 3 ? "Name the task first" : null}
              />
            ))}
          </nav>
          <span className="flex-1" />
          <IconAction icon={X} label="Close · Esc" onClick={cancel} disabledReason={creating ? "Beginning the mission…" : null} />
        </header>

        {/* Body: one serif headline, one sans line, then the step. */}
        <div className="min-h-[250px] flex-1 overflow-y-auto px-5 pb-5 pt-[22px]">
          <FadeSwap swapKey={String(step)}>
            {step === 1 ? (
              <>
                <Headline title="What is this mission about?" sub="The intent decides how its worktree is isolated." />
                <div role="radiogroup" aria-label="Intent" className="grid grid-cols-2 gap-2">
                  {INTENT_ORDER.map((key, i) => (
                    <IntentCard
                      key={key}
                      ref={(el) => {
                        cardRefs.current[key] = el;
                      }}
                      tour={key === "test" ? tourId("mission-intent-test") : undefined}
                      index={i}
                      meta={INTENT_META[key]}
                      shortcut={String(i + 1)}
                      selected={intent === key}
                      autoFocus={intent === key}
                      onSelect={() => chooseIntent(key)}
                    />
                  ))}
                </div>
              </>
            ) : step === 2 ? (
              <>
                <Headline title="Name the task and its branch" sub="Octopush gives this mission its own Git worktree." />
                <label className="block">
                  <FieldLabel>Task</FieldLabel>
                  <input
                    autoFocus
                    value={task}
                    onChange={(e) => setTask(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.metaKey && !e.ctrlKey && taskValid) setStep(3);
                    }}
                    placeholder="What should this mission accomplish?"
                    className={FIELD}
                  />
                </label>
                <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1">
                  {linkIssueKeyOnCreate && (
                    <Chip icon={Ticket} title={`The mission links ${linkIssueKeyOnCreate} when it is made`}>
                      {linkIssueKeyOnCreate}
                    </Chip>
                  )}
                  <PrPicker projectPath={projectPath} onPick={handlePickPr} />
                  {fromPr && (
                    <span className="octo-rise-in inline-flex items-center gap-1 rounded-control bg-octo-panel-2 py-[2px] pl-[7px] pr-0.5 font-mono text-[11px] text-octo-sage">
                      from PR #{fromPr.number}
                      <button
                        type="button"
                        title="Clear pull request base"
                        aria-label="Clear pull request base"
                        onClick={clearPr}
                        className={`inline-flex h-4 w-4 items-center justify-center rounded-[4px] text-octo-mute transition-colors duration-[var(--dur-quick)] hover:text-octo-ivory ${FOCUS_RING}`}
                      >
                        <X size={11} aria-hidden />
                      </button>
                    </span>
                  )}
                </div>
                {prError && (
                  <p role="alert" className="octo-rise-in m-0 mt-1.5 text-[12px] text-octo-rouge">
                    Could not fetch the pull request branch: {prError}
                  </p>
                )}

                <label className="mt-4 block">
                  <FieldLabel>Branch</FieldLabel>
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
                    spellCheck={false}
                    className={`${FIELD} font-mono text-[12px]`}
                  />
                </label>
                <p className="m-0 mt-1.5 truncate font-mono text-[11px] text-octo-mute" data-testid="mission-branch-preview" title={worktreeDisplayPath(projectPath, branch)}>
                  from {base ?? "the default branch"} · {worktreeDisplayPath(projectPath, branch)}
                </p>
                {branchCollides && (
                  <p className="octo-rise-in m-0 mt-1.5 text-[12px] text-octo-rouge">
                    Branch exists — the workspace will reuse it
                  </p>
                )}

                {/* The facts that replace the Isolation disclosure: readable at
                    rest, changed in a popover. */}
                <div className="-ml-2 mt-4 flex flex-wrap items-start gap-1" data-testid="mission-facts">
                  <BaseBranchPicker
                    variant="fact"
                    branches={branches}
                    remoteBranches={remoteBranches}
                    value={base}
                    onSelect={setBase}
                  />
                  {noShip ? (
                    // Review, spike, perf: read-only (the default), or a
                    // throwaway checkout that runs locally and ships nothing;
                    // from a PR, either starts from its head.
                    <SheetSelector
                      icon={readOnly ? Lock : PackageX}
                      label="Git"
                      listLabel="Git: read-only or runs locally"
                      value={noShipGit}
                      options={NO_SHIP_GIT_OPTIONS}
                      title={
                        readOnly
                          ? "Read-only: its agents read the code and never modify it, enforced by the sandbox rather than asked of the agent"
                          : "Runs locally, ships nothing: a throwaway checkout its agents can build and run in"
                      }
                      tour={tourId("mission-git-local")}
                      wide
                      open={openFact === "git"}
                      onToggle={() => setOpenFact((f) => (f === "git" ? null : "git"))}
                      onClose={closeFact}
                      onChoose={setNoShipGit}
                    />
                  ) : intent === "test" ? (
                    <Fact
                      icon={Lock}
                      label="Git"
                      value="Ships nothing"
                      title="Runs locally, ships nothing. What that allows"
                      popLabel="Runs locally, ships nothing"
                      tour={tourId("mission-ships-nothing")}
                      wide
                      open={openFact === "ships"}
                      onToggle={() => setOpenFact((f) => (f === "ships" ? null : "ships"))}
                      onClose={closeFact}
                    >
                      {/* A scrolling region the keyboard can reach: Tab lands on
                          it, and the arrows scroll it. */}
                      <div
                        role="region"
                        aria-label="What a mission that ships nothing allows"
                        tabIndex={0}
                        className={`max-h-[176px] overflow-y-auto rounded-control pr-1 text-[12px] leading-[1.5] text-octo-sage ${FOCUS_RING}`}
                      >
                        <p className="m-0">{SHIPS_NOTHING}</p>
                      </div>
                    </Fact>
                  ) : fromPr ? (
                    <Fact
                      icon={GitPullRequest}
                      label="Git"
                      value={`PR #${fromPr.number} head`}
                      title={`Starting from PR #${fromPr.number}: this mission uses the pull request's head as its checkout`}
                      popLabel="Git"
                      open={false}
                      onToggle={() => {}}
                      onClose={() => {}}
                    />
                  ) : (
                    <SheetSelector
                      icon={FolderGit2}
                      label="Git"
                      listLabel="Git isolation"
                      value={gitIsolation}
                      options={GIT_OPTIONS}
                      title="Git: the worktree this mission works in"
                      open={openFact === "git"}
                      onToggle={() => setOpenFact((f) => (f === "git" ? null : "git"))}
                      onClose={closeFact}
                      onChoose={setGitIsolation}
                    />
                  )}
                  {!readOnly && (
                    <SheetSelector
                      icon={Shield}
                      label="Runs in"
                      listLabel="Execution isolation"
                      value={execIsolation}
                      options={EXEC_OPTIONS}
                      title="Runs in: where the agent's commands run"
                      open={openFact === "exec"}
                      onToggle={() => setOpenFact((f) => (f === "exec" ? null : "exec"))}
                      onClose={closeFact}
                      onChoose={setExecIsolation}
                    />
                  )}
                </div>
              </>
            ) : (
              <>
                <Headline title="Set it up" sub="Runs once in the new worktree. Remembered for this project." />
                <label className="block">
                  <FieldLabel>
                    Setup script <span className="font-normal text-octo-mute">(optional)</span>
                  </FieldLabel>
                  <textarea
                    autoFocus
                    data-tour="mission-setup-script"
                    value={setupScript}
                    onChange={(e) => {
                      setupEditedRef.current = true;
                      setSetupScript(e.target.value);
                    }}
                    placeholder="npm install"
                    rows={SETUP_FIELD_ROWS}
                    className="block w-full resize-y rounded-control border border-octo-border-strong bg-octo-onyx px-2.5 py-2 font-mono text-[12px] leading-[1.6] text-octo-ivory outline-none transition-colors duration-[var(--dur-quick)] placeholder:font-sans placeholder:text-octo-mute focus:border-octo-brass"
                  />
                </label>

                {conductorScript !== null && setupScript === conductorScript && (
                  <p data-tour="mission-setup-conductor" className="octo-rise-in m-0 mt-1.5 text-[12px] text-octo-mute">
                    {conductorSourceLine(setupScript)}
                  </p>
                )}

                <p className="m-0 mt-1.5 text-[12px] leading-[1.5] text-octo-mute">
                  {branchCollides ? (
                    // The branch already exists — creation may reuse (or adopt) an
                    // existing workspace or checkout, and those never re-run setup.
                    <>Reuses the existing <span className="font-mono text-[11.5px] text-octo-sage">{branch}</span> branch. The setup script runs only if this makes a new worktree, never in a workspace it reuses.</>
                  ) : (
                    <>Runs in a setup terminal inside the new worktree at <span className="font-mono text-[11.5px] text-octo-sage">{worktreeDisplayPath(projectPath, branch)}</span>. The mission opens either way; leave it empty to skip.</>
                  )}
                </p>
                <p data-tour="mission-setup-template" className="m-0 mt-1 text-[12px] leading-[1.5] text-octo-mute">
                  Saved as this project&apos;s setup script: new missions start from it, and a Routine&apos;s fresh workspace runs it before its crew.
                </p>

                {shareList.length > 0 && (
                  <div data-tour="mission-share" className="octo-rise-in mt-5">
                    <p className="octo-label m-0 mb-2">Share with new missions</p>
                    <ul className="m-0 list-none overflow-hidden rounded-card border border-octo-hairline-soft p-0">
                      {shareList.map((row, i) => {
                        const verb = row.kind === "link" ? "Link" : "Copy";
                        return (
                          <li
                            key={`${row.kind}:${row.name}`}
                            className={`flex items-center gap-3 px-3.5 py-2.5 ${i > 0 ? "border-t border-octo-hairline-soft" : ""}`}
                          >
                            <span className="min-w-0 flex-1">
                              <span className="block truncate font-mono text-[12px] text-octo-ivory">{row.name}</span>
                              <span className="block text-[12px] text-octo-sage">
                                {row.kind === "link"
                                  ? "Linked: the main checkout's own folder."
                                  : "Copied into the worktree, readable by the mission's agents."}
                              </span>
                            </span>
                            <Switch
                              checked={row.checked}
                              ariaLabel={`${verb} ${row.name} into new missions`}
                              title={`${verb} ${row.name} into new missions`}
                              onChange={(on) =>
                                setShareList((cur) =>
                                  cur.map((r) => (r.kind === row.kind && r.name === row.name ? { ...r, checked: on } : r)),
                                )
                              }
                            />
                          </li>
                        );
                      })}
                    </ul>
                    <p className="m-0 mt-2 text-[12px] leading-[1.5] text-octo-mute">
                      Applied to a new worktree before its setup script, and saved for this project. A linked folder is the main checkout&apos;s own folder, not a copy: an install or a clean run inside a mission changes it for the main checkout and for every other mission. A copied env file is a plain file in the mission&apos;s worktree, so agents in the mission can read it. Copies stay git-ignored, so they never stage. To keep a link out of commits, Octopush adds its name to this repo&apos;s local .git/info/exclude, where it stays. Routines and workspaces created over MCP don&apos;t share.
                    </p>
                    {shareInstallWarning && (
                      <p data-tour="mission-share-install" className="octo-rise-in m-0 mt-1.5 text-[12px] leading-[1.5] text-octo-warning">
                        {shareInstallWarning}
                      </p>
                    )}
                    {execIsolation === "sandbox" && shareList.some((r) => r.checked) && (
                      <p data-tour="mission-share-sandbox" className="octo-rise-in m-0 mt-1.5 text-[12px] leading-[1.5] text-octo-warning">
                        A sandboxed mission gets neither the links nor the env files: nothing points its agents outside the worktree, and no env file is placed inside it. Turning the sandbox on later removes a mission&apos;s links and its unchanged env copies.
                      </p>
                    )}
                  </div>
                )}
              </>
            )}
          </FadeSwap>
        </div>

        {/* A failed create keeps the sheet and says why, above the footer. */}
        {error && (
          <div
            role="alert"
            className="octo-rise-in mx-5 mb-3 flex shrink-0 items-start gap-2 rounded-control border border-octo-hairline-soft border-l-2 border-l-octo-rouge bg-octo-panel py-2 pl-3 pr-1.5 text-[12.5px] text-octo-rouge"
          >
            <span className="octo-selectable min-w-0 flex-1 select-text">{error}</span>
            <IconAction icon={Copy} label="Copy the error" onClick={() => void copyToClipboard(error, "Error copied")} />
          </div>
        )}

        {/* Footer on the ground: key hints, Back, then the one primary. */}
        <footer className="flex shrink-0 items-center gap-2.5 border-t border-octo-hairline-soft bg-octo-onyx px-5 py-3">
          {step === 1 ? (
            <>
              <span className="font-mono text-[10.5px] text-octo-mute">1–6 to choose · Esc to cancel</span>
              <span className="flex-1" />
              <Button variant="ink" kbd="↵" onClick={() => setStep(2)}>
                Continue
              </Button>
            </>
          ) : step === 2 ? (
            <>
              <Button variant="quiet" icon={ChevronLeft} onClick={() => setStep(1)}>
                Back
              </Button>
              <span className="flex-1" />
              {!taskValid && <span className="text-[12px] text-octo-mute">Name the task to go on.</span>}
              <Button variant="ink" kbd="↵" onClick={() => setStep(3)} disabledReason={taskValid ? null : "Name the task first"}>
                Continue
              </Button>
            </>
          ) : (
            <>
              <Button variant="quiet" icon={ChevronLeft} onClick={() => setStep(2)}>
                Back
              </Button>
              <span className="flex-1" />
              <Button
                variant="ceremonial"
                kbd="⌘↵"
                onClick={handleCreate}
                disabledReason={creating ? "Beginning the mission…" : taskValid ? null : "Name the task first"}
              >
                {creating ? "Beginning…" : "Begin the mission"}
              </Button>
            </>
          )}
        </footer>
      </div>
    </ModalShell>
  );
}

/** One serif headline (24px) and one sans line (spec §3.6). */
function Headline({ title, sub }: { title: string; sub: string }) {
  return (
    <>
      <h2 className="m-0 font-serif text-[24px] font-medium leading-[1.2] tracking-[-0.01em] text-octo-ivory">{title}</h2>
      <p className="m-0 mb-4 mt-1 text-[13px] leading-[1.5] text-octo-sage">{sub}</p>
    </>
  );
}

function FieldLabel({ children }: { children: React.ReactNode }) {
  return <span className="mb-1.5 block text-[12.5px] font-medium text-octo-ivory">{children}</span>;
}

/** A choice card (spec §3.7): a radio on the sheet's ground, its icon and
 *  title in sans, one line of help, its key in the corner. Chosen: a
 *  brass-dim edge on brass-ghost, the icon in brass. A click chooses and
 *  goes on to the next step, as 1–6 do. */
const IntentCard = ({
  ref,
  tour,
  index,
  meta,
  shortcut,
  selected,
  autoFocus,
  onSelect,
}: {
  ref: (el: HTMLButtonElement | null) => void;
  tour?: string;
  index: number;
  meta: { icon: LucideIcon; title: string; desc: string };
  shortcut: string;
  selected: boolean;
  /** The step's first field: the chosen card takes the focus on mount. */
  autoFocus: boolean;
  onSelect: () => void;
}) => {
  const Icon = meta.icon;
  return (
    <button
      ref={ref}
      type="button"
      role="radio"
      aria-checked={selected}
      tabIndex={selected ? 0 : -1}
      autoFocus={autoFocus}
      data-tour={tour}
      onClick={onSelect}
      style={{ animationDelay: `calc(${index} * var(--stagger-step))` }}
      className={`octo-rise-in relative flex flex-col items-start rounded-pop border px-3.5 py-3 text-left transition-colors duration-[var(--dur-quick)] ${FOCUS_RING} ${
        selected
          ? "border-[var(--brass-dim)] bg-[var(--brass-ghost)]"
          : "border-octo-hairline-soft bg-octo-onyx hover:border-octo-border-strong"
      }`}
    >
      <span className="flex items-center gap-2 pr-6 text-[13.5px] font-semibold text-octo-ivory">
        <Icon size={15} aria-hidden className={`shrink-0 transition-colors duration-[var(--dur-quick)] ${selected ? "text-octo-brass" : "text-octo-mute"}`} />
        {meta.title}
      </span>
      <span className="mt-[3px] block text-[12.5px] leading-[1.45] text-octo-sage">{meta.desc}</span>
      <kbd className="absolute right-2.5 top-2.5 rounded-[4px] bg-octo-panel-2 px-[5px] py-px font-mono text-[10px] text-octo-mute">{shortcut}</kbd>
    </button>
  );
};

/** One step in the sheet's header: its number in mono, its name in sans;
 *  ivory while current, sage once done, mute ahead. */
function StepIndex({
  n,
  label,
  current,
  done,
  onClick,
  disabledReason,
}: {
  n: Step;
  label: string;
  current: boolean;
  done: boolean;
  onClick: () => void;
  disabledReason: string | null;
}) {
  return (
    <button
      type="button"
      onClick={disabledReason ? undefined : onClick}
      aria-current={current ? "step" : undefined}
      aria-disabled={disabledReason ? true : undefined}
      title={disabledReason ?? `Step ${n}: ${label}`}
      className={`flex items-baseline gap-[5px] whitespace-nowrap rounded-control text-[12.5px] transition-colors duration-[var(--dur-quick)] ${FOCUS_RING} ${
        current ? "font-medium text-octo-ivory" : done ? "text-octo-sage hover:text-octo-ivory" : "text-octo-mute"
      } ${disabledReason ? "cursor-not-allowed" : ""}`}
    >
      <span className="font-mono text-[11px]">{n}</span>
      {label}
    </button>
  );
}

/** A keyed fact with a chevron whose popover is a list of options (spec
 *  §3.2): the value readable at rest, the options one click away. Choosing
 *  closes it and returns the focus to the fact. */
function SheetSelector<T extends string>({
  icon,
  label,
  listLabel,
  value,
  options,
  title,
  tour,
  wide,
  open,
  onToggle,
  onClose,
  onChoose,
}: {
  icon: LucideIcon;
  label: string;
  listLabel: string;
  value: T;
  options: readonly OptionItem<T>[];
  title: string;
  tour?: string;
  /** An option's help is a paragraph: the wider popover. */
  wide?: boolean;
  open: boolean;
  onToggle: () => void;
  onClose: () => void;
  onChoose: (value: T) => void;
}) {
  const wrap = useRef<HTMLDivElement>(null);
  const current = options.find((o) => o.value === value);
  return (
    <div ref={wrap} className="contents">
      <Fact
        icon={icon}
        label={label}
        caret
        value={current?.label ?? value}
        title={title}
        popLabel={label}
        tour={tour}
        wide={wide}
        open={open}
        onToggle={onToggle}
        onClose={onClose}
      >
        <div className={wide ? "max-h-[232px] overflow-y-auto pr-1" : undefined}>
          <OptionList
            options={options}
            value={value}
            ariaLabel={listLabel}
            onChoose={(v) => {
              onClose();
              onChoose(v);
              wrap.current?.querySelector<HTMLElement>('[aria-haspopup="dialog"]')?.focus();
            }}
          />
        </div>
      </Fact>
    </div>
  );
}
