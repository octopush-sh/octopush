import { useEffect, useId, useRef, useState, type ReactNode, type Ref, type RefObject } from "react";
import {
  AlertTriangle,
  ChevronDown,
  ChevronLeft,
  ClipboardCheck,
  Copy,
  Eye,
  FlaskConical,
  Gauge,
  Hammer,
  Pencil,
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
import type { OptionItem } from "./controls/OptionList";
import { Selector } from "./controls/Selector";
import { Switch } from "./controls/Switch";
import { factTriggerClass } from "./genesis/Fact";
import type { BranchPr, PickedPr, PrInfo, ShareSpec } from "../lib/types";
import { FadeSwap } from "./primitives/FadeSwap";
import { Reveal } from "./primitives/Reveal";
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
import { prefersReducedMotion } from "../lib/motion";
import { scriptSummary } from "../lib/setupSummary";
import { headName, remoteCopies, ticketBranch } from "../lib/ticketBranch";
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
  /** The purpose, when whoever opens the creator has already chosen it (the
   *  backlog's "Test this ticket"): it opens on the second step. */
  initialIntent?: Intent;
}

type Step = 1 | 2;
/** What the mission is for: a preset, never a permission (#2155). It picks
 *  the crew the launcher starts on, a ticket's test brief and branch, and
 *  whether Talk is offered a report at the end. `probe` shows as Spike. */
export type Intent = "build" | "fix" | "review" | "probe" | "perf" | "test";
/** Card order for keyboard navigation. */
const INTENT_ORDER: Intent[] = ["build", "fix", "review", "probe", "perf", "test"];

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
  probe: { icon: FlaskConical, title: "Spike a question", desc: "Investigate, and prototype if it helps." },
  perf: { icon: Gauge, title: "Chase a regression", desc: "Profile it and find what got slow." },
  test: { icon: ClipboardCheck, title: "Test a ticket", desc: "Build it, run it, report what you found." },
};

/** Runs in: the execution isolation. */
const EXEC_OPTIONS: OptionItem<ExecIsolation>[] = [
  { value: "sandbox", label: "a sandbox", help: "Confines the agent's file writes to this workspace. Reads and network stay open. Free." },
  { value: "none", label: "this Mac", help: "The agent runs with your normal permissions. The default." },
];

interface TicketsBranch {
  branch: string | null;
  pr: BranchPr | null;
  stale: boolean;
  apart: string | null;
}

/** How long Begin does nothing once something that took it back is on screen:
 *  longer than a double click. */
const READ_MOMENT_MS = 1000;

/** The sheet's text field (spec §3.6): 34px, the control edge, the ground. */
const FIELD =
  "h-[34px] w-full rounded-control border border-octo-border-strong bg-octo-onyx px-2.5 text-[13px] text-octo-ivory outline-none transition-colors duration-[var(--dur-quick)] placeholder:font-sans placeholder:text-octo-mute focus:border-octo-brass";

export function MissionCreator({ projectId, projectPath, onCreated, onCancel, initialTask, linkIssueKeyOnCreate, projectJiraKey, groupId, initialIntent }: Props) {
  const [step, setStep] = useState<Step>(initialIntent ? 2 : 1);
  const [intent, setIntent] = useState<Intent>(initialIntent ?? "build");
  const [task, setTask] = useState(initialTask ?? "");
  // Setup starts from the project's last-used script (saved back on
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
  /** The Setup row, opened in place to edit what it shows. */
  const [setupOpen, setSetupOpen] = useState(false);
  const [inScript, setInScript] = useState(false);
  /** "Share with new missions": the main checkout's dependency folders and
   *  env files, checked where the project shares them (opt-in). */
  const [shareList, setShareList] = useState<ShareRow[]>([]);
  const savedShareRef = useRef<ShareSpec>({ link: [], copy: [] });
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [branches, setBranches] = useState<string[]>([]);
  const [remoteBranches, setRemoteBranches] = useState<string[]>([]);
  /** The base the person chose. null = the one the mission starts from by
   *  itself (`base`, below). */
  const [pickedBase, setPickedBase] = useState<string | null>(null);
  /** Explicit branch name typed by the user. null = follow the task slug. */
  const [branchOverride, setBranchOverride] = useState<string | null>(null);
  /** The pull request this mission starts from, if any, and the branch that
   *  has its head: the base. */
  const [fromPr, setFromPr] = useState<{ pr: PrInfo; head: string } | null>(null);
  /** The pull request whose head is being fetched. */
  const [fetchingPr, setFetchingPr] = useState<PrInfo | null>(null);
  /** The pull request that couldn't be fetched, to try again, and why. */
  const [prError, setPrError] = useState<{ pr: PrInfo; asLastRead: boolean; why: string } | null>(null);
  /** The linked ticket's branch on this Mac, and the open pull request that
   *  has it or newer commits, as the rail's last read left them. `stale`:
   *  what is here is missing commits of that pull request. `apart`: the
   *  remote's copy, when each has commits the other doesn't. */
  const [ticketsBranch, setTicketsBranch] = useState<TicketsBranch>({ branch: null, pr: null, stale: false, apart: null });
  /** That pull request turned out not to be open any more. */
  const [gonePr, setGonePr] = useState<string | null>(null);
  /** Execution isolation — free security: sandbox confines the agent's writes. */
  const [execIsolation, setExecIsolation] = useState<ExecIsolation>("none");

  /** What the sheet still has to read before a mission can begin on what it
   *  shows: the branches (the base) and the repo's own setup script. */
  const [branchesRead, setBranchesRead] = useState<"reading" | "read" | "failed">("reading");
  const [setupRead, setSetupRead] = useState(
    () => !wantsConductorPrefill(useCompanionPrefs.getState().setupScriptByProject[projectId]),
  );
  const ready = branchesRead !== "reading" && setupRead && fetchingPr === null;
  /** Begin was pressed before all of it was read: it begins once it is, if
   *  nothing on the sheet has changed since (`edit`). */
  const [waiting, setWaiting] = useState(false);
  /** What came in while it waited that the person hasn't seen, and that takes
   *  a Begin of its own: the repo's setup script, or a pull request that
   *  couldn't be fetched. */
  const heldRef = useRef<"script" | "pr" | null>(null);
  /** Begin was pressed before the branches were read, so a line under Branch
   *  or From that comes with them is news. */
  const pressedUnreadRef = useRef(false);
  /** Begin was held for the repo's script, which then takes the focus. */
  const [heldForScript, setHeldForScript] = useState(false);
  /** Begin does nothing, and looks it, from when the repo's script comes in
   *  until it is on screen (`unshown`), and for a moment after it or a line
   *  under Branch or From takes a Begin back, so the second press of a double
   *  click never passes what it has just said. */
  const [settling, setSettling] = useState<"unshown" | "script" | "Branch" | "From" | null>(null);
  useEffect(() => {
    if (settling === "unshown" || settling === null) return;
    const id = setTimeout(() => setSettling(null), READ_MOMENT_MS);
    return () => clearTimeout(id);
  }, [settling]);
  /** A Begin that waits was for what the sheet said when it was pressed: any
   *  change by the person takes it back, going back to the purpose included. */
  const edit =
    <A extends unknown[]>(change: (...args: A) => void) =>
    (...args: A) => {
      setWaiting(false);
      setHeldForScript(false);
      change(...args);
    };
  const goTo = edit(setStep);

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
        // It came with the repo, and the person may never have read it: it is
        // shown, not summed up, before it can run.
        setSetupOpen(true);
        heldRef.current = "script";
        setSettling("unshown");
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setSetupRead(true);
      });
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

  /** The fetch the From row waits for; a base chosen meanwhile drops it. */
  const prFetchRef = useRef(0);
  async function handlePickPr(pr: PrInfo, asLastRead = false) {
    const fetch = ++prFetchRef.current;
    setWaiting(false);
    setPrError(null);
    setGonePr(null);
    setFetchingPr(pr);
    let picked: PickedPr;
    try {
      // The rail's last read may be old: a pull request that was open then is
      // asked for again.
      picked = await ipc.ensurePrBranch(projectPath, pr.number, pr.headRefName, pr.url ?? null, asLastRead);
    } catch (e) {
      if (fetch !== prFetchRef.current) return;
      setFetchingPr(null);
      setPrError({ pr, asLastRead, why: errorText(e) });
      heldRef.current = "pr";
      return;
    }
    if (fetch !== prFetchRef.current) return;
    setFetchingPr(null);
    const { state, branch: head } = picked;
    if (head === null) {
      setGonePr(state === "missing" ? `PR #${pr.number} isn't there any more` : `PR #${pr.number} is ${state} now`);
      heldRef.current = "pr";
      return;
    }
    // The branch is here now — offer it in the picker too.
    const add = (cur: string[]) => (cur.includes(head) ? cur : [...cur, head]);
    const onRemote = head !== pr.headRefName && head.endsWith(`/${pr.headRefName}`);
    (onRemote ? setRemoteBranches : setBranches)(add);
    if (pr.number === ticketsBranch.pr?.pr.number) setTicketsBranch({ branch: head, pr: null, stale: false, apart: null });
    setTask((cur) => (cur.trim() ? cur : pr.title));
    setFromPr({ pr, head });
  }

  // Load local branches for the base picker. The repo default comes first.
  // On failure the picker degrades to a static label and creation still
  // works: an empty base lets the backend resolve the repo default.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const b = await ipc.listBranches(projectPath);
        const ticket = linkIssueKeyOnCreate ? await readTicketsBranch(linkIssueKeyOnCreate, b.local, b.remote) : null;
        if (cancelled) return;
        setBranches(b.local);
        setRemoteBranches(b.remote);
        if (ticket) setTicketsBranch(ticket);
        setBranchesRead("read");
      } catch {
        if (!cancelled) setBranchesRead("failed");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [projectPath]);

  /** The branch a ticket's work is on, from what this Mac already has: where
   *  it is both here and on the remote, the one with the other's commits and
   *  more, or the one here when each has its own. Nothing is asked of the
   *  network. */
  async function readTicketsBranch(key: string, local: string[], remote: string[]): Promise<TicketsBranch> {
    const prs = useWorkspaceStore.getState().openPrsByProject[projectId] ?? [];
    const branch = ticketBranch(local, remote, key);
    const wanted = branch ? headName(branch, local) : ticketBranch(prs.map((p) => p.branch), [], key);
    const pr = prs.find((p) => p.branch === wanted) ?? null;
    const asIs = { branch, pr, stale: false, apart: null };
    if (!branch) return asIs;
    const copies = remoteCopies(branch, local, remote);
    if (copies.length === 0 && !pr?.head) return asIs;
    const fresh = await ipc.freshestBranch(projectPath, [branch, ...copies], pr?.head ?? null).catch(() => null);
    if (!fresh) return asIs;
    const stale = fresh.hasCommit === false && !fresh.apart?.hasCommit;
    return { branch: fresh.branch, pr, stale, apart: fresh.apart?.branch ?? null };
  }

  // Where the new branch starts: a pull request's head, else what the person
  // chose, else the ticket's own branch when testing it (a new branch is cut
  // from it, so it never moves), else the repo default.
  const testing = intent === "test" ? linkIssueKeyOnCreate ?? null : null;
  const testBase = testing ? ticketsBranch.branch : null;
  const base = fromPr?.head ?? pickedBase ?? testBase ?? branches[0] ?? null;

  // Step 1's keyboard: 1–6 choose and go on, the arrows move the choice (and
  // the focus, when it is on a card: the cards are one radiogroup with one
  // tab stop), Return goes on with the current one. A key held down goes on
  // once, and never types into the field the next step focuses.
  const cardRefs = useRef<Partial<Record<Intent, HTMLButtonElement | null>>>({});
  useEffect(() => {
    if (step !== 1) return;
    function onKey(e: KeyboardEvent) {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const onCard = Object.values(cardRefs.current).some((el) => el && el === document.activeElement);
      const idx = INTENT_ORDER.indexOf(intent);
      let next: Intent | null = null;
      if (/^[1-6]$/.test(e.key)) {
        e.preventDefault();
        if (!e.repeat) chooseIntent(INTENT_ORDER[parseInt(e.key, 10) - 1]);
      } else if (e.key === "ArrowLeft") {
        next = INTENT_ORDER[Math.max(0, idx - 1)];
      } else if (e.key === "ArrowRight") {
        next = INTENT_ORDER[Math.min(INTENT_ORDER.length - 1, idx + 1)];
      } else if (e.key === "ArrowUp") {
        next = INTENT_ORDER[Math.max(0, idx - 2)];
      } else if (e.key === "ArrowDown") {
        next = INTENT_ORDER[Math.min(INTENT_ORDER.length - 1, idx + 2)];
      } else if (e.key === "Enter") {
        // Return on Close or on a step is that button's own.
        if (!onCard && e.target instanceof Element && e.target.closest("button")) return;
        e.preventDefault();
        if (!e.repeat) setStep(2);
      }
      if (next) {
        e.preventDefault();
        setIntent(next);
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
  // What the field shows, and the name it stands for: Return begins from the
  // field itself, before a blur has trimmed or cleared it.
  const branchField = branchOverride ?? uniqueBranch(suggested, (b) => branches.includes(b));
  const branch = branchField.trim() || uniqueBranch(suggested, (b) => branches.includes(b));
  const workspaceName = branch;
  const taskValid = task.trim().length > 0;
  const branchCollides = branches.includes(branch);

  function chooseIntent(v: Intent) {
    setIntent(v);
    setStep(2);
  }

  // What a tester wouldn't expect of where it starts, in one line under From.
  // `pick`: what settles it, a click away. The button goes away with the
  // click: the sheet keeps the focus, where Return begins.
  const fromNote: { text: string; pick?: PickAction } | null = (() => {
    if (branchesRead === "failed") return { text: `Couldn't read this repo's branches. If ${branch} exists, the mission reuses it.` };
    if (!testing || branchesRead !== "read" || fromPr || pickedBase || branchCollides || base === null) return null;
    if (gonePr) return { text: `${gonePr}, so it still starts from ${base}.` };
    const { pr: named, stale, apart } = ticketsBranch;
    const pick = named ? { label: `Pick PR #${named.pr.number}`, run: () => pickNamedPr(named) } : undefined;
    if (testBase && stale && named) return { text: `${testBase} is missing commits of PR #${named.pr.number}.`, pick };
    if (testBase && apart)
      return {
        text: `${testBase} has diverged from the remote's.`,
        pick: { label: "Pick the remote's", title: `Start from ${apart}`, run: () => pickBase(apart) },
      };
    if (testBase) return null;
    if (pick) return { text: `${testing}'s branch isn't fetched, so it starts from ${base}.`, pick };
    return { text: `No branch named for ${testing} here, so it starts from ${base}.` };
  })();
  const fromNoteRef = useRef<HTMLDivElement>(null);
  const branchNoteRef = useRef<HTMLDivElement>(null);
  // Testing again: the last test keeps its branch and folder, and this one's
  // name, on the row above, is the next.
  const again = testing && branchOverride === null && branch !== suggested ? Number(branch.slice(suggested.length + 1)) : 0;
  const lastTest = again === 2 ? suggested : again > 2 ? `${suggested}-${again - 1}` : null;

  // One create at a time: `creating` is state, so a second Return or click
  // that lands before the re-render would still read it false. The ref is set
  // the moment a create starts.
  const creatingRef = useRef(false);
  async function handleCreate() {
    if (!taskValid || creatingRef.current || settling) return;
    heldRef.current = null;
    pressedUnreadRef.current = branchesRead === "reading";
    setHeldForScript(false);
    // One click begins it, so it can come before the branches are read: the
    // mission would start from the wrong one. It begins once they are.
    if (!ready) {
      setWaiting(true);
      return;
    }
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
    // Whatever it is for, a mission works on a branch and in a folder of its
    // own; from a PR too (its head is the base), so the PR's branch never moves.
    const gitIso = fromPr ? "pr" : "worktree";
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
    // The Setup row says so; a change is confirmed, and a failed write is reported.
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

  const createRef = useRef(handleCreate);
  createRef.current = handleCreate;
  useEffect(() => {
    if (!waiting) return;
    const news = pressedUnreadRef.current && (branchCollides || fromNote !== null);
    if (heldRef.current || news) {
      pressedUnreadRef.current = false;
      setWaiting(false);
      if (heldRef.current === "script") {
        setHeldForScript(true);
        return;
      }
      const [row, note] = news && branchCollides ? (["Branch", branchNoteRef] as const) : (["From", fromNoteRef] as const);
      setSettling(row);
      requestAnimationFrame(() => note.current?.scrollIntoView?.({ block: "nearest", behavior: prefersReducedMotion() ? "auto" : "smooth" }));
      return;
    }
    if (!ready) return;
    setWaiting(false);
    void createRef.current();
  }, [waiting, ready, conductorScript, prError, gonePr, branchCollides, fromNote?.text]);

  /** The pull request the line under From names. */
  function pickNamedPr({ branch: headRefName, pr }: BranchPr) {
    void handlePickPr({ number: pr.number, title: pr.title, headRefName, author: null, url: pr.url }, true);
  }

  const pickBase = edit((b: string) => {
    prFetchRef.current++;
    setFetchingPr(null);
    setPrError(null);
    setGonePr(null);
    setPickedBase(b);
    setFromPr(null);
  });

  // Return begins the mission from the Task and Branch fields, or with no
  // control focused; ⌘↵ from anywhere on the step, the setup script included.
  // A key held down (from the step before, or the menu that opened the sheet)
  // never begins it, nor does the Return that ends an input method's word.
  // Pressed twice, the second Return may land in the script that Begin was
  // held for: it is no new line there.
  useEffect(() => {
    if (step !== 2) return;
    function onKey(e: KeyboardEvent) {
      if (e.key !== "Enter" || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      const begins = e.metaKey || e.ctrlKey || (!e.altKey && !e.shiftKey && returnBegins(e.target));
      const intoTheScript = e.target instanceof HTMLTextAreaElement && settling !== null;
      if (!begins && !intoTheScript) return;
      e.preventDefault();
      if (e.repeat || creatingRef.current) return;
      void createRef.current();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [step, settling]);

  // Changing step swaps the body (FadeSwap) and the footer's buttons: the
  // focused control goes away with them. Hold the focus on the sheet until
  // the step's first field takes it on mount (the chosen card, the Task
  // field), so Tab never leaves the sheet.
  const sheetRef = useRef<HTMLDivElement>(null);
  /** The field the sheet opens on. A dialog that opened it (the project
   *  picker, the existing-workspace alert) hands its focus back as it goes. */
  const firstFieldRef = useRef<HTMLElement | null>(null);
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

  const projectName =
    useProjectStore((s) => s.recent.find((p) => p.id === projectId)?.name) ??
    (projectPath.replace(/\/+$/, "").split("/").pop() || projectPath);

  const beginning = creating || waiting;
  const cancel = () => {
    if (!creating) onCancel();
  };

  return (
    // The wizard sheet (Atelier, refined, #1352, spec §3.6): ModalShell over
    // the scrim, 620px. Like a macOS sheet it never closes on an outside
    // click; Escape and Close do, unless an inner menu took the Escape.
    <ModalShell onClose={cancel} closeOnBackdrop={false} yieldEscape initialFocus={firstFieldRef} ariaLabel="A new mission" panelClassName="w-[620px] max-w-full">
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
            {/* Once chosen, the purpose is what step 1 says: a mission begun
                from a ticket's "Test this ticket" opens past it. */}
            <StepIndex
              n={1}
              label={step === 1 ? "Purpose" : INTENT_META[intent].title}
              name={step === 1 ? "Purpose" : `Purpose: ${INTENT_META[intent].title}`}
              current={step === 1}
              tour={step === 2 ? tourId("mission-purpose") : undefined}
              onClick={() => goTo(1)}
            />
            <StepIndex n={2} label="Task & branch" name="Task & branch" current={step === 2} onClick={() => goTo(2)} />
          </nav>
          <span className="flex-1" />
          <IconAction icon={X} label="Close · Esc" onClick={cancel} disabledReason={creating ? "Beginning the mission…" : null} />
        </header>

        {/* Body: one serif headline, one sans line, then the step. */}
        <div className="min-h-[250px] flex-1 overflow-y-auto px-5 pb-5 pt-[22px]">
          <FadeSwap swapKey={String(step)}>
            {step === 1 ? (
              <>
                <Headline title="What is this mission about?" sub="It picks the brief, the crew and the branch you start with. You can change all three." />
                <div role="radiogroup" aria-label="Purpose" className="grid grid-cols-2 gap-2">
                  {INTENT_ORDER.map((key, i) => (
                    <IntentCard
                      key={key}
                      ref={(el) => {
                        cardRefs.current[key] = el;
                        if (el && intent === key) firstFieldRef.current = el;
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
            ) : (
              <>
                <Headline
                  title="Name the task"
                  sub={`${branchCollides || branchesRead === "failed" ? "" : "It gets its own branch and folder. "}The rest is filled in.`}
                />
                <input
                  autoFocus
                  ref={(el) => {
                    if (el) firstFieldRef.current = el;
                  }}
                  data-return-begins
                  aria-label="Task"
                  value={task}
                  onChange={(e) => edit(setTask)(e.target.value)}
                  placeholder="What should this mission accomplish?"
                  className={FIELD}
                />

                {/* What the mission starts with, filled in: readable at rest,
                    each changed where it stands. */}
                <div className="mt-3 divide-y divide-octo-hairline-soft" data-testid="mission-rows">
                  {linkIssueKeyOnCreate && (
                    <Row label="Ticket">
                      <span className="flex min-w-0 items-center gap-2 pl-[9px] text-[12.5px] text-octo-sage">
                        <Chip icon={Ticket} title={`The mission links ${linkIssueKeyOnCreate} when it is made`}>
                          {linkIssueKeyOnCreate}
                        </Chip>
                        {intent === "test" && <span className="min-w-0 truncate">Its brief waits in Talk until you send it.</span>}
                      </span>
                    </Row>
                  )}
                  <Row
                    label="Branch"
                    below={
                      <>
                        <SaidNote ref={branchNoteRef} className="text-octo-rouge">
                          {branchCollides && "Branch exists — the workspace will reuse it"}
                        </SaidNote>
                        {lastTest && !branchCollides && (
                          <p className={`octo-rise-in ${ROW_NOTE} text-octo-mute`}>The last test stays on {lastTest}, as it was.</p>
                        )}
                      </>
                    }
                  >
                    <label className="group/branch flex min-w-0 cursor-text items-center">
                      <input
                        data-return-begins
                        value={branchField}
                        onChange={(e) => edit(setBranchOverride)(e.target.value)}
                        onBlur={() => {
                          if (branchOverride === null) return;
                          // An explicit branch is used verbatim (just trimmed) — mixed
                          // case and slashes like JIRA-123 or feat/Foo are valid git
                          // branches. Only the auto-suggested name (from the task) is
                          // slugified, as octopush-mcp does it.
                          setBranchOverride(branchOverride.trim() || null);
                        }}
                        maxLength={Math.max(BRANCH_NAME_MAX, branchOverride === null ? branchField.length : 0)}
                        title={`Edit it to set an exact name (e.g. feat/Foo). A new worktree goes to ${worktreeDisplayPath(projectPath, branch)}`}
                        aria-label="Branch name"
                        spellCheck={false}
                        // As wide as its name (mono), so the pencil sits beside it,
                        // where the other rows have a chevron.
                        style={{ width: `calc(${Math.max(branchField.length, 8) + 1}ch + 18px)` }}
                        className={ROW_INPUT}
                      />
                      <Pencil size={12} aria-hidden className="shrink-0 text-octo-mute transition-colors duration-[var(--dur-quick)] group-hover/branch:text-octo-ivory" />
                    </label>
                  </Row>
                  <Row
                    label="From"
                    below={
                      <>
                        {prError && (
                          <div className={`octo-rise-in ${ROW_NOTE}`}>
                            <div className="flex flex-wrap items-center gap-x-4">
                              <span role="alert" className="text-octo-rouge">
                                Couldn't fetch PR #{prError.pr.number}
                                {base !== null && `, so it still starts from ${base}`}.
                              </span>
                              <PickButton label={`Pick PR #${prError.pr.number}`} run={() => void handlePickPr(prError.pr, prError.asLastRead)} sheet={sheetRef} />
                            </div>
                            <p className="octo-selectable m-0 select-text text-octo-mute [overflow-wrap:anywhere]">{prError.why}</p>
                          </div>
                        )}
                        <SaidNote ref={fromNoteRef} className="text-octo-mute">
                          {fromNote && !prError && (
                            <span className="flex flex-wrap items-center gap-x-4">
                              {fromNote.text}
                              {fromNote.pick && !fetchingPr && <PickButton {...fromNote.pick} sheet={sheetRef} />}
                            </span>
                          )}
                        </SaidNote>
                      </>
                    }
                  >
                    <BaseBranchPicker
                      variant="fact"
                      branches={branches}
                      remoteBranches={remoteBranches}
                      value={base}
                      onSelect={pickBase}
                    />
                    {fromPr ? (
                      <span className="octo-rise-in inline-flex items-center gap-1 rounded-control bg-octo-panel-2 py-[2px] pl-[7px] pr-0.5 font-mono text-[11px] text-octo-sage">
                        PR #{fromPr.pr.number}
                        <button
                          type="button"
                          title="Clear pull request base"
                          aria-label="Clear pull request base"
                          onClick={edit(() => setFromPr(null))}
                          className={`inline-flex h-4 w-4 items-center justify-center rounded-[4px] text-octo-mute transition-colors duration-[var(--dur-quick)] hover:text-octo-ivory ${FOCUS_RING}`}
                        >
                          <X size={11} aria-hidden />
                        </button>
                      </span>
                    ) : fetchingPr ? (
                      <span role="status" className="octo-fade-in text-[12.5px] text-octo-mute">
                        Fetching PR #{fetchingPr.number}…
                      </span>
                    ) : (
                      <span className="flex items-center gap-1 text-[12.5px] leading-[1.3] text-octo-mute">
                        or
                        <PrPicker projectPath={projectPath} onPick={handlePickPr} />
                      </span>
                    )}
                  </Row>
                  <Row label="Runs in">
                    <Selector
                      label="Runs in"
                      value={execIsolation}
                      options={EXEC_OPTIONS}
                      title="Runs in: where the agent's commands run"
                      onChoose={edit(setExecIsolation)}
                    />
                  </Row>
                  <SetupRow
                    open={setupOpen}
                    onToggle={() => setSetupOpen((v) => !v)}
                    script={setupScript}
                    onScript={edit((v: string) => {
                      setupEditedRef.current = true;
                      setSettling(null);
                      setSetupScript(v);
                    })}
                    onEditing={setInScript}
                    fromConductor={conductorScript !== null && setupScript === conductorScript}
                    takeFocus={heldForScript}
                    onShown={() => setSettling((s) => (s === "unshown" ? "script" : s))}
                    reusedBranch={branchCollides}
                    share={shareList}
                    onShare={edit(setShareList)}
                    sandboxed={execIsolation === "sandbox"}
                  />
                </div>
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

        {/* Footer on the ground: key hints, Back, then the one primary. A
            card is its own way on, so step 1 has no button. */}
        <footer className="flex min-h-[57px] shrink-0 items-center gap-2.5 border-t border-octo-hairline-soft bg-octo-onyx px-5 py-3">
          {step === 1 ? (
            <span className="font-mono text-[10.5px] text-octo-mute">
              1–6 or <kbd className="font-mono">↵</kbd> to choose · Esc to close
            </span>
          ) : (
            <>
              <Button variant="quiet" icon={ChevronLeft} onClick={() => goTo(1)}>
                Back
              </Button>
              <span className="flex-1" />
              {!taskValid && <span className="text-[12px] text-octo-mute">Name the task to begin.</span>}
              <Button
                variant="ceremonial"
                kbd={inScript ? "⌘↵" : "↵"}
                onClick={handleCreate}
                disabledReason={
                  beginning
                    ? "Beginning the mission…"
                    : !taskValid
                      ? "Name the task first"
                      : settling === "Branch" || settling === "From"
                        ? `Read the line under ${settling} first`
                        : settling
                          ? "Read the setup script first"
                          : null
                }
              >
                {beginning ? "Beginning…" : "Begin the mission"}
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

/** A note under a row, on its value's edge. */
const ROW_NOTE = "m-0 pb-2.5 pl-[73px] text-[12px] leading-[1.5]";

/** A row's text field: its own text at rest, a field under the pointer and
 *  while edited. */
const ROW_INPUT =
  "h-7 min-w-0 rounded-control border border-transparent bg-transparent px-2 font-mono text-[12px] text-octo-ivory outline-none transition-colors duration-[var(--dur-quick)] hover:border-octo-border-strong focus:border-octo-brass focus:bg-octo-onyx";

/** How long a region is on screen before it says anything. */
const SAID_AFTER_MS = 150;

/** A note under a row that is read out when it comes (`role="status"`). The
 *  region is always there, and one that arrives with the step says its words a
 *  beat later: a region that comes with its words in it isn't read out. */
function SaidNote({ children, className, ref }: { children: ReactNode; className: string; ref?: Ref<HTMLDivElement> }) {
  const [speaks, setSpeaks] = useState(false);
  useEffect(() => {
    const id = setTimeout(() => setSpeaks(true), SAID_AFTER_MS);
    return () => clearTimeout(id);
  }, []);
  return (
    <div ref={ref} role="status" className={`scroll-mb-3 pl-[73px] text-[12px] leading-[1.5] ${className}`}>
      {speaks && children && <div className="octo-rise-in pb-2">{children}</div>}
    </div>
  );
}

interface PickAction {
  label: string;
  title?: string;
  run: () => void;
}

/** A line's own way to change where the mission starts, beside its words. It
 *  goes away with the click: the sheet takes the focus, where Return begins. */
function PickButton({ label, title, run, sheet }: PickAction & { sheet: RefObject<HTMLElement | null> }) {
  return (
    <Button
      variant="quiet"
      size="sm"
      className="-my-1 -ml-2.5"
      title={title}
      onClick={() => {
        sheet.current?.focus({ preventScroll: true });
        run();
      }}
    >
      {label}
    </Button>
  );
}

/** One quiet row of what the mission starts with: its key in the label voice,
 *  its value beside it, and what there is to say about it `below`. */
function Row({ label, children, below }: { label: string; children: ReactNode; below?: ReactNode }) {
  return (
    <div>
      <div className="flex min-h-[38px] items-center gap-2">
        <span className="octo-label w-14 shrink-0">{label}</span>
        {children}
      </div>
      {below}
    </div>
  );
}

/** Setup: what the project last used, on one line; opened in place, the
 *  script and what the main checkout shares with new missions (#961). */
function SetupRow({
  open,
  onToggle,
  script,
  onScript,
  onEditing,
  fromConductor,
  takeFocus,
  onShown,
  reusedBranch,
  share,
  onShare,
  sandboxed,
}: {
  open: boolean;
  onToggle: () => void;
  script: string;
  onScript: (script: string) => void;
  /** The script takes or loses the focus: Return is a new line there. */
  onEditing: (editing: boolean) => void;
  /** The field holds exactly what the repo's Conductor file declares. */
  fromConductor: boolean;
  /** Begin was held for that script: the focus goes to it. */
  takeFocus: boolean;
  /** That script is on screen. */
  onShown: () => void;
  reusedBranch: boolean;
  share: ShareRow[];
  onShare: (update: (rows: ShareRow[]) => ShareRow[]) => void;
  /** A sandboxed mission gets neither the links nor the env files. */
  sandboxed: boolean;
}) {
  const id = useId();
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const regionRef = useRef<HTMLDivElement>(null);
  const summary = scriptSummary(script);
  const shared = share.filter((r) => r.checked);
  const sharedNames = sandboxed ? [] : shared.map((r) => r.name);
  // A linked dependency folder is the main checkout's own folder: say so when
  // the script would install into it or clean it.
  const installWarning = sandboxed
    ? null
    : setupInstallWarning(
        script,
        shared.filter((r) => r.kind === "link").map((r) => r.name),
      );
  // Opened by the person, the whole of it comes into view; by the repo's
  // script, that script does, and the task stays as near as it can.
  const reveal = () =>
    (fromConductor ? fieldRef : regionRef).current?.scrollIntoView?.({ block: "nearest", behavior: prefersReducedMotion() ? "auto" : "smooth" });
  const cameWithStep = useRef(fromConductor);
  useEffect(() => {
    if (!fromConductor) {
      cameWithStep.current = false;
      return;
    }
    onShown();
    // Else the row is gliding open, and comes into view as it ends.
    if (!open || !(cameWithStep.current || prefersReducedMotion())) return;
    const id = setTimeout(reveal, SAID_AFTER_MS + 20);
    return () => clearTimeout(id);
  }, [fromConductor]);
  useEffect(() => {
    if (takeFocus) fieldRef.current?.focus({ preventScroll: true });
  }, [takeFocus]);
  const says = summary ? `${summary.first}${summary.more ? ` +${summary.more} ${summary.more === 1 ? "line" : "lines"}` : ""}` : "None";
  const shares = sharedNames.length ? `shares ${sharedNames.join(", ")}` : "";

  return (
    <Row
      label="Setup"
      below={
        <>
          <SaidNote className="text-octo-sage">{fromConductor && "This repo brings its own setup script. Read it, then begin."}</SaidNote>
          {/* What a tour points at is on screen: the fields are named only
              while the row is open. */}
          <Reveal id={id} open={open} onGlideEnd={() => open && reveal()}>
            <div ref={regionRef} className="pb-1 pl-[73px]">
              {/* Over the field, so where the script came from, and how long
                  it is, is read however much of it fits. */}
              {fromConductor && (
                <p data-tour={open ? tourId("mission-setup-conductor") : undefined} className="octo-rise-in m-0 mb-1.5 text-[12px] leading-[1.5] text-octo-mute">
                  {conductorSourceLine(script)}
                </p>
              )}
              <textarea
                ref={fieldRef}
                aria-label="Setup script"
                value={script}
                onChange={(e) => onScript(e.target.value)}
                onFocus={() => onEditing(true)}
                onBlur={() => onEditing(false)}
                placeholder="npm install"
                spellCheck={false}
                rows={Math.min(SETUP_FIELD_ROWS, Math.max(3, script.split("\n").length))}
                className="block w-full scroll-mb-3 resize-y rounded-control border border-octo-border-strong bg-octo-onyx px-2.5 py-2 font-mono text-[12px] leading-[1.6] text-octo-ivory outline-none transition-colors duration-[var(--dur-quick)] placeholder:font-sans placeholder:text-octo-mute focus:border-octo-brass"
              />
              <p className={SETUP_NOTE}>
                {reusedBranch
                  ? "Runs only if this makes a new worktree, never in a workspace it reuses."
                  : "Runs once in the new worktree. Saved for this project and its Routines."}
              </p>

              {share.length > 0 && (
                <div data-tour={open ? tourId("mission-share") : undefined} className="mt-4">
                  <p className="octo-label m-0 mb-1">Share with new missions</p>
                  <ul className="m-0 list-none divide-y divide-octo-hairline-soft p-0">
                    {share.map((row) => {
                      const verb = row.kind === "link" ? "Link" : "Copy";
                      return (
                        <li key={`${row.kind}:${row.name}`} className="flex items-center gap-3 py-2 pr-1">
                          <span className="min-w-0 flex-1">
                            <span className="block truncate font-mono text-[12px] text-octo-ivory">{row.name}</span>
                            <span className="block text-[12px] leading-[1.45] text-octo-sage">
                              {row.kind === "link"
                                ? "The main checkout's own folder: an install here changes it everywhere."
                                : "Copied in, where the mission's agents can read it."}
                            </span>
                          </span>
                          <Switch
                            checked={row.checked}
                            ariaLabel={`${verb} ${row.name} into new missions`}
                            title={`${verb} ${row.name} into new missions`}
                            onChange={(on) =>
                              onShare((cur) => cur.map((r) => (r.kind === row.kind && r.name === row.name ? { ...r, checked: on } : r)))
                            }
                          />
                        </li>
                      );
                    })}
                  </ul>
                  <p className={SETUP_NOTE}>
                    Links are kept out of commits in .git/info/exclude. Routines and MCP don&apos;t share.
                  </p>
                  {installWarning && (
                    <p data-tour={open ? tourId("mission-share-install") : undefined} className={`octo-rise-in ${SETUP_WARNING}`}>
                      {installWarning}
                    </p>
                  )}
                  {sandboxed && shared.length > 0 && (
                    <p data-tour={open ? tourId("mission-share-sandbox") : undefined} className={`octo-rise-in ${SETUP_WARNING}`}>
                      A sandboxed mission gets neither the links nor the env files.
                    </p>
                  )}
                </div>
              )}
            </div>
          </Reveal>
        </>
      }
    >
      <button
        type="button"
        data-tour="mission-setup-script"
        aria-expanded={open}
        aria-controls={id}
        aria-label={`Setup: ${[says, shares].filter(Boolean).join(", ")}`}
        title="Setup: a script that runs once in the new worktree, and what the main checkout shares with it"
        onClick={() => {
          onToggle();
          if (open) return;
          // Opened to be edited: the script takes the focus.
          requestAnimationFrame(() => {
            fieldRef.current?.focus({ preventScroll: true });
            if (prefersReducedMotion()) reveal();
          });
        }}
        className={`${factTriggerClass(open)} min-w-0`}
      >
        <span className={`min-w-0 truncate leading-[1.3] ${summary ? "font-mono text-[12px] text-octo-ivory" : "text-[12.5px] text-octo-ivory"}`}>
          {summary ? summary.first : "None"}
        </span>
        {summary && summary.more > 0 && (
          <span className="shrink-0 text-[12.5px] leading-[1.3] text-octo-mute">
            +{summary.more} {summary.more === 1 ? "line" : "lines"}
          </span>
        )}
        {shares && <span className="min-w-0 truncate text-[12.5px] leading-[1.3] text-octo-mute">· {shares}</span>}
        <ChevronDown
          size={11}
          aria-hidden
          className={`-ml-0.5 shrink-0 text-octo-mute transition-transform duration-[var(--dur-standard)] ease-[var(--ease-octo)] ${open ? "rotate-180" : ""}`}
        />
      </button>
      {installWarning && !open && (
        <span role="img" aria-label={installWarning} title={installWarning} className="octo-pop-in inline-flex shrink-0 text-octo-warning">
          <AlertTriangle size={13} aria-hidden />
        </span>
      )}
    </Row>
  );
}

const SETUP_NOTE = "m-0 mt-1.5 text-[12px] leading-[1.5] text-octo-mute";
const SETUP_WARNING = "m-0 mt-1.5 text-[12px] leading-[1.5] text-octo-warning";

/** Whether Return, pressed on `target`, begins the mission: in the Task or
 *  Branch field, or with no control focused. Any other control keeps it. */
function returnBegins(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return true;
  if (target.matches("input")) return target.hasAttribute("data-return-begins");
  return !target.closest("button, a, textarea, select, [role='menu']");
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
 *  ivory while current, sage otherwise. */
function StepIndex({
  n,
  label,
  name,
  current,
  tour,
  onClick,
}: {
  n: Step;
  label: string;
  /** What the tooltip and the accessible name call it. */
  name: string;
  current: boolean;
  tour?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={current ? "step" : undefined}
      aria-label={`Step ${n}, ${name}`}
      title={`Step ${n}, ${name}`}
      data-tour={tour}
      className={`flex items-baseline gap-[5px] whitespace-nowrap rounded-control text-[12.5px] transition-colors duration-[var(--dur-quick)] ${FOCUS_RING} ${
        current ? "font-medium text-octo-ivory" : "text-octo-sage hover:text-octo-ivory"
      }`}
    >
      <span className="font-mono text-[11px]">{n}</span>
      {label}
    </button>
  );
}
