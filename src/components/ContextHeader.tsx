import { useEffect, useRef, useState } from "react";
import { CircleCheck, CircleDashed, CircleX, Copy, EthernetPort, GitBranch, GitPullRequest, GitPullRequestArrow, Hammer, PackageX, Ticket, Wrench } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { INTENT_ICON, intentLabel, shipsNothing } from "../lib/missionIntent";
import { checksTitle } from "../lib/prChecks";
import type { ChecksState, GitStatus, Issue, Pr, PrState, StatusCategory, Workspace } from "../lib/types";
import { useParentIssuesStore } from "../stores/parentIssuesStore";
import { useActiveIssue } from "../hooks/useActiveIssue";
import { ipc } from "../lib/ipc";
import { issueTypeToken } from "../lib/issueTrackerSelectors";
import { detectIssueKeys, detectTrackerKey } from "../lib/detectIssueKey";
import { isKnownStory as isKnownStoryIn, useIssuesStore, useKnownStory } from "../stores/issuesStore";
import { copyToClipboard } from "../lib/clipboard";
import { MidTruncate, seatEllipsis } from "./primitives/MidTruncate";
import { HeaderSandbox } from "./HeaderSandbox";
import { portRange, useWorkspacePorts } from "../hooks/useWorkspacePorts";
import { openServed, portUrl } from "../lib/served";
import { selectListeners, useWorkspaceListenersStore } from "../stores/workspaceListenersStore";
import { tourId } from "../lib/tour/ids";
import { FOCUS_RING } from "./controls/Button";
import { useStartedFromStore } from "../stores/startedFromStore";
import { useStackStore } from "../stores/stackStore";
import { usePrStore } from "../stores/prStore";
import { retargetTo } from "../lib/stack";
import { pushToast } from "./Toasts";

const STATUS_TOKEN: Record<StatusCategory, string> = {
  inProgress: "text-state-blue",
  todo: "text-octo-mute",
  done: "text-octo-verdigris",
  unknown: "text-octo-sage",
};

/** The PR chip's state ink, on its icon and its number. */
const PR_STATE_STYLE: Record<PrState, { color: string }> = {
  open: { color: "text-octo-brass" },
  draft: { color: "text-octo-mute" },
  merged: { color: "text-state-purple" },
  closed: { color: "text-octo-rouge" },
};

/** The PR chip's CI checks glyph: sage passing, amber pending, rouge failing. */
const CHECKS_STYLE: Record<ChecksState, { color: string; Icon: LucideIcon }> = {
  passing: { color: "text-octo-sage", Icon: CircleCheck },
  pending: { color: "text-octo-warning", Icon: CircleDashed },
  failing: { color: "text-octo-rouge", Icon: CircleX },
};

/** The ships-nothing glyph's tooltip: what the barrier holds, and where
 *  only git push is refused (#1786; bash, sh and dash terminals joined zsh
 *  in #1788). Talk's own shell is a bash that holds it, so it says
 *  "terminal". */
export const SHIPS_NOTHING_TITLE =
  "Runs locally, ships nothing: the pushes, pull requests, publishes and deploys an agent's commands ask for are refused. " +
  "In Talk, in crews and in zsh, bash, sh and dash terminals, git, gh and the publish and deploy tools found on PATH are checked too; " +
  "in a fish terminal, or one whose shell the barrier doesn't wrap, only git push is. A program that opens its own connection, or a tool called by its full path, isn't.";

/** Mute `·` between atoms. Never a connector glyph — `⟶` is retired. */
function Sep() {
  return (
    <span className="flex-none text-octo-mute" aria-hidden>
      ·
    </span>
  );
}

/** One clickable ticket key, type-tinted, opening that issue in the tracker.
 *  In the bar it is a chip before the name: a ticket icon and the key, which
 *  is a rung of the bar's ladder (≤ 1599px the chip is its icon; the key
 *  stays in its name and its title). In the mission popover the ancestors
 *  are plain keys. */
function IssueKey({ issue, chip = false }: { issue: Issue; chip?: boolean }) {
  const tracker = useIssuesStore((s) => (s.tracker === "epiku" ? "Epiku" : "Jira"));
  return (
    <button
      type="button"
      aria-label={`Open ${issue.key} in ${tracker}`}
      title={
        `${issue.key} · ${issue.issueType.toUpperCase()}` +
        (issue.priority ? ` · ${issue.priority.toUpperCase()}` : "") +
        ` — ${issue.summary}`
      }
      onClick={() => {
        void ipc.openFileInSystem(issue.url).catch(() => {});
      }}
      className={`flex-none font-mono text-[11px] ${issueTypeToken(issue)} transition-colors duration-[var(--dur-quick)] ${FOCUS_RING} ${
        chip
          ? "inline-flex h-[22px] items-center gap-1 rounded-control bg-octo-panel-2 px-[7px] hover:text-octo-ivory"
          : "-mx-0.5 rounded px-0.5 hover:bg-octo-panel-2"
      }`}
    >
      {chip ? (
        <>
          <Ticket size={12} aria-hidden className="shrink-0" />
          <span data-bar-optional="ticket" className="octo-bar-rung octo-bar-ticket-key">
            {issue.key}
          </span>
        </>
      ) : (
        issue.key
      )}
    </button>
  );
}

interface Props {
  workspaceName: string;
  branch: string;
  gitStatus: GitStatus | null;
  pr?: Pr | null;
  /** Called with the PR's html_url when the chip is clicked. Typically
   *  routes through `ipc.openFileInSystem` to launch the browser. */
  onOpenPr?: (url: string) => void;
  /** "Fix failing checks…": shown on the chip only while the PR's checks
   *  fail. Seeds the Direct launcher; nothing starts until the user presses
   *  Start. While the returned promise is pending the button is busy and
   *  ignores further clicks. */
  onFixChecks?: (pr: Pr) => void | Promise<void>;
  /** The active workspace. A manually linked ticket (linkedIssueKey) wins;
   *  otherwise a branch-detected key gated on the project's Jira key
   *  (detectIssueKeyForProject), or under Epiku a dotted id that is one of
   *  the project's stories (detectTrackerKey). */
  workspace?: Workspace | null;
  /** The active workspace's project, before the name: `project / name`. */
  projectName?: string | null;
  /** Whether the issue tracker is configured. When false, no ticket is
   *  shown even if a key is present, and the name falls back to the
   *  workspace's own. */
  issueTrackerConfigured?: boolean;
  /** The active project's configured Jira key. A branch-DETECTED key must
   *  match this prefix to surface a ticket (C5); a manual link still wins
   *  regardless. */
  jiraProjectKey?: string | null;
  /** The active mission's intent (build/fix/…): a mute glyph before the
   *  name, and the first row of the mission popover. */
  missionIntent?: string | null;
  /** The active mission, whose sandbox the Shield toggles (#1230). */
  missionId?: string | null;
  /** The active mission's Execution axis: `sandbox` or `none`. */
  missionExecIsolation?: string | null;
  /** The active mission's Git axis: `readonly` forces the sandbox on. With
   *  the intent, it says whether the mission ships nothing, which adds a mute
   *  PackageX glyph beside the Shield. */
  missionGitIsolation?: string | null;
}

/** The name keeps this many characters before it truncates (#1354 review). */
const NAME_FLOOR_CH = 12;
/** The branch value's pinned tail: the characters that tell
 *  `…-per-shard-copy` from `…-per-shard-guard`. */
const BRANCH_TAIL = 12;
/** The branch value shows only while it can keep this many characters (or
 *  its whole self, when shorter); under that the fact is its icon. */
export const BRANCH_FLOOR_CH = 8;

/** How many characters the branch value needs to be readable. A branch that
 *  MidTruncate splits (longer than its tail + 4) needs its pinned tail, then
 *  one character of its head and the ellipsis (`f…tial-backoff`): with less,
 *  the tail itself is cut, or the ellipsis is. A shorter one renders whole
 *  with an end ellipsis, so 8ch of it reads. */
export function branchFloorChars(branch: string): number {
  return branch.length > BRANCH_TAIL + 4 ? BRANCH_TAIL + 2 : Math.min(branch.length, BRANCH_FLOOR_CH);
}

/** Re-cuts the branch value once its collapse has run. MidTruncate re-cuts
 *  when the cluster resizes, but a value coming back (a rung left, or the
 *  bar's room kept it) grows inside a cluster that keeps its width, so the
 *  cut taken as it started to open would stay: the head held at a glyph, or
 *  less. */
function recutBranch(e: React.TransitionEvent<HTMLSpanElement>) {
  if (e.target !== e.currentTarget || e.propertyName !== "max-width") return;
  const box = e.currentTarget.querySelector<HTMLElement>(".octo-midtrunc");
  const head = box?.querySelector<HTMLElement>(".octo-midtrunc-head");
  if (box && head) seatEllipsis(box, head);
}

/** The Ports row's warning for listeners outside the block: "Serving on
 *  :3000 and :8080, outside this workspace's ports 40020–40029. Another
 *  workspace may collide." */
export function outsideLine(ports: number[], range: string): string {
  const named = ports.map((p) => `:${p}`);
  const list = named.length > 1 ? `${named.slice(0, -1).join(", ")} and ${named[named.length - 1]}` : named[0];
  return `Serving on ${list}, outside this workspace's ports ${range}. Another workspace may collide.`;
}

/** A row of the mission popover: its key in the label voice, its value. */
function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      <dt className="octo-label leading-[18px]">{label}</dt>
      <dd className="m-0 flex min-w-0 items-start gap-1.5 text-[12px] leading-[18px] text-octo-ivory">{children}</dd>
    </>
  );
}

/**
 * The identity cluster of the window bar (Atelier, refined, #1352, spec §4.1):
 * what you are standing in, on one line.
 *
 *   intent · project / [KEY] name · Shield · branch · ● 2 unstaged · #128 ✓
 *
 * The name is the ticket's summary when a ticket resolves (its key is a chip
 * before it), otherwise the workspace's own name; it is the cluster's first
 * elastic atom and truncates, its whole text in its `title`. The branch is
 * the second: a fact (icon + mono value, middle-truncated, `<MidTruncate>`)
 * whose popover is the mission card — intent, the full branch with Copy, the
 * base, the ports, the worktree, the ticket chain and its status — opened by
 * hover, a click or Tab, as the provenance popover it replaces was.
 *
 * The bar's ladder (`.octo-bar` in styles.css) sheds what this cluster can
 * spare as the window narrows: the project and the ticket key (≤ 1599px),
 * the word "unstaged" and the PR number (≤ 1439px), the branch value
 * (≤ 1340px). The window bar also measures the cluster (`lib/barFloor.ts`)
 * and sheds earlier when the room left can't hold them, in the same order
 * (`OPTIONAL_ORDER`, last kept first shed): the project, then the ticket key,
 * then "unstaged" with the PR number, then the branch value. The name (12ch),
 * the Shield, the branch icon, the tree count and the PR and CI glyphs are
 * the floor.
 */
export function ContextHeader({
  workspaceName,
  branch,
  gitStatus,
  pr,
  onOpenPr,
  onFixChecks,
  workspace = null,
  projectName = null,
  issueTrackerConfigured = false,
  jiraProjectKey = null,
  missionIntent = null,
  missionId = null,
  missionExecIsolation = null,
  missionGitIsolation = null,
}: Props) {
  const unstaged = gitStatus?.changedFiles.length ?? 0;
  const manualKey = workspace?.linkedIssueKey ?? null;
  const tracker = useIssuesStore((s) => s.tracker);
  const isKnownStory = useKnownStory();
  const detectedKey = detectTrackerKey(branch, tracker, jiraProjectKey ?? null, isKnownStory);
  const resolvedKey = manualKey ?? detectedKey;
  const activeKey = resolvedKey && issueTrackerConfigured ? resolvedKey : null;
  const activeIssue = useActiveIssue(activeKey);

  // Under Epiku a branch's dotted id counts once the tracker confirms it. The
  // open backlog may not be loaded (Companion collapsed) and never holds a
  // done story, so ask `getIssue` for the ids it doesn't hold (#1283); the
  // read lands in `detailByKey`, and a token that isn't a story links nothing.
  const scope = useIssuesStore((s) => s.scope);
  const loadDetail = useIssuesStore((s) => s.loadDetail);
  const storyIds =
    tracker === "epiku" && issueTrackerConfigured && !manualKey
      ? detectIssueKeys(branch).filter((key) => key.includes(".")).join(" ")
      : "";
  useEffect(() => {
    if (!storyIds) return;
    const caches = useIssuesStore.getState();
    for (const key of storyIds.split(" ")) {
      if (!isKnownStoryIn(caches, key)) void loadDetail(key);
    }
  }, [storyIds, scope, loadDetail]);

  const parents = useParentIssuesStore((s) => s.parents);
  const loadAncestors = useParentIssuesStore((s) => s.loadAncestors);
  useEffect(() => {
    if (!activeIssue?.parentKey) return;
    const depth = activeIssue.subtask ? 2 : 1;
    void loadAncestors(activeIssue.parentKey, depth);
  }, [activeIssue?.parentKey, activeIssue?.subtask, loadAncestors]);

  // Active ticket parent chain: [grandparent?, parent?] then activeIssue.
  // Sub-tasks get 2 levels (depth 2); non-sub-tasks 1 level.
  const parentIssue =
    activeIssue?.parentKey ? parents[activeIssue.parentKey] : undefined;
  const grandparentIssue =
    activeIssue?.subtask && parentIssue?.parentKey
      ? parents[parentIssue.parentKey]
      : undefined;

  // A mission started from another's branch (#1595) says so in its Base row.
  const workspaceId = workspace?.id ?? null;
  const startedFrom = useStartedFromStore((s) => (workspaceId ? s.byWs[workspaceId] : null));
  useEffect(() => {
    if (workspaceId) void useStartedFromStore.getState().read(workspaceId);
  }, [workspaceId]);
  const base = startedFrom
    ? `${startedFrom.workspace}'s branch (${startedFrom.sha.slice(0, 7)})`
    : workspace?.fromBranch && workspace.fromBranch !== branch ? workspace.fromBranch : null;
  const baseTitle = startedFrom
    ? `Started from ${startedFrom.workspace}'s branch ${startedFrom.branch} at ${startedFrom.sha.slice(0, 7)}`
    : "Base branch this workspace was created from";
  const IntentIcon = missionIntent ? INTENT_ICON[missionIntent] ?? Hammer : null;
  // The name: the ticket's summary when one resolves, else the workspace's
  // own name. Keyed so a workspace switch re-runs the entrance.
  const name = activeIssue ? activeIssue.summary : workspaceName;
  // The workspace's own ports (#1219), the range its terminals are handed.
  const ports = useWorkspacePorts(workspace?.id ?? null);
  // What it serves (#1599), as the app's one poll last read it.
  const listeners = useWorkspaceListenersStore(selectListeners(workspaceId));
  const inBlock = listeners.filter((l) => l.inBlock);
  const outside = listeners.filter((l) => !l.inBlock);
  const portsTitle = ports
    ? `Ports ${portRange(ports)} for this workspace · terminals, the Talk shell and crew stages get OCTOPUSH_PORT=${ports.base} and OCTOPUSH_PORT_COUNT=${ports.count}`
    : "";
  // What the popover describes: the mission, or the ticket a missionless
  // workspace follows, or the bare workspace.
  const cardLabel = missionId || missionIntent ? "Mission" : activeIssue ? "Ticket" : "Workspace";

  // "Fix failing checks…" reads up to 3 failed logs before the launcher
  // opens, so the button says so and ignores clicks until it is done. The
  // ref guards the clicks that land before React re-renders it disabled.
  const [fixBusy, setFixBusy] = useState(false);
  const fixBusyRef = useRef(false);
  const fixChecks = async (target: Pr) => {
    if (!onFixChecks || fixBusyRef.current) return;
    fixBusyRef.current = true;
    setFixBusy(true);
    try {
      await onFixChecks(target);
    } catch {
      // The handler surfaces its own errors; the button just frees up.
    } finally {
      fixBusyRef.current = false;
      setFixBusy(false);
    }
  };

  // A stacked PR (#1767) whose lower layer merged: offer to move its base to
  // the mission's own. Only the PR's base moves; the app never rebases.
  const stack = useStackStore((s) => (workspaceId ? s.byWs[workspaceId] : null));
  const retarget = retargetTo(stack, pr);
  const [retargeting, setRetargeting] = useState(false);
  const retargetPr = async (target: Pr, onto: string) => {
    const path = workspace?.worktreePath;
    if (!workspace || !path || retargeting) return;
    setRetargeting(true);
    try {
      await ipc.retargetPullRequest(path, target.number, onto);
      usePrStore.getState().setPr(workspace.id, { ...target, base: onto });
      pushToast({ level: "success", title: `#${target.number} now targets ${onto}`, body: "Only its base moved. Nothing was rebased or pushed." });
    } catch (e) {
      pushToast({ level: "error", title: "Couldn't retarget the pull request", body: String(e).replace(/^other: /, "") });
    } finally {
      setRetargeting(false);
    }
  };

  return (
    <div className="octo-header flex h-full min-w-0 flex-1 items-center gap-1">
      {IntentIcon && (
        <span
          role="img"
          aria-label={`Mission intent: ${intentLabel(missionIntent!)}`}
          className="octo-pop-in flex h-7 w-5 flex-none items-center justify-center text-octo-mute"
          title={`Mission intent: ${intentLabel(missionIntent!)}`}
        >
          <IntentIcon size={14} aria-hidden />
        </span>
      )}

      {/* project / [KEY] name — sans 13: the project sage, the name ivory
          600. They are the cluster's own items, not a box of their own, so
          each keeps its own floor. The project is whole or gone: it goes at
          1599px, or earlier when the room the bar measures can't hold it
          (the status bar names it at every width). The name keeps 12ch (or
          its whole self, when shorter), and truncates, whole in its title
          (#1354 review). */}
      {projectName && (
        <span data-bar-optional="project" className="octo-bar-rung octo-bar-project text-[13px] leading-none">
          {/* The slash is inside the project, so it goes with it; the left
              padding is the project's own, so the measured need holds it. */}
          <span className="min-w-0 truncate pl-0.5 font-medium text-octo-sage" title={`Project · ${projectName}`}>
            {projectName}
            <span aria-hidden className="font-normal text-octo-mute">
              {" / "}
            </span>
          </span>
        </span>
      )}
      {activeIssue && <IssueKey issue={activeIssue} chip />}
      <span
        key={activeIssue?.key ?? workspaceName}
        title={name}
        data-testid="bar-name"
        className={`animate-name-in mr-1 truncate text-[13px] font-semibold leading-none text-octo-ivory ${
          name.length > NAME_FLOOR_CH ? "min-w-[12ch]" : "flex-none"
        }`}
      >
        {name}
      </span>

      <HeaderSandbox missionId={missionId} execIsolation={missionExecIsolation} gitIsolation={missionGitIsolation} />

      {shipsNothing(missionIntent, missionGitIsolation) && (
        <span
          data-tour="context-ships-nothing"
          title={SHIPS_NOTHING_TITLE}
          className="octo-pop-in flex h-7 w-5 flex-none items-center justify-center text-octo-mute"
        >
          <PackageX size={14} aria-hidden />
        </span>
      )}

      {/* The branch fact. Its popover is the mission card, one hover, click
          or Tab away. The grown boxes ignore the pointer and draw nothing;
          the wash, edge and focus ring live on the fact itself, so they stay
          the size of what they frame. The card anchors to the cluster, not
          to the fact (see `.octo-prov` in styles.css). */}
      {/* The fact never goes under its icon's box (`min-w-8`): the value
          gives way, never the icon, so nothing after it can cover it. */}
      <span className="octo-prov pointer-events-none shrink">
        <button
          type="button"
          title={branch}
          aria-label={`Branch ${branch}`}
          aria-describedby="octo-branch-provenance"
          data-tour="header-branch"
          className="group pointer-events-none flex min-w-8 items-center focus-visible:outline-none"
        >
          <span className="pointer-events-auto flex h-7 min-w-8 items-center gap-1.5 overflow-hidden rounded-control border border-transparent px-2 text-octo-mute transition-colors duration-[var(--dur-quick)] hover:border-octo-hairline-soft hover:bg-octo-panel-2 group-focus-visible:outline-[1.5px] group-focus-visible:outline-offset-2 group-focus-visible:outline-octo-brass">
            <GitBranch size={14} aria-hidden className="shrink-0" />
            {/* The value: a rung of the bar's ladder (≤ 1340px it goes, the
                icon stays), and shed earlier when the bar's measured room
                can't make it readable (`branchFloorChars`,
                `data-shed-branch`). */}
            <span data-bar-optional="branch" className="octo-bar-branch" onTransitionEnd={recutBranch}>
              <MidTruncate text={branch} tail={BRANCH_TAIL} className="font-mono text-[11.5px] text-octo-ivory" />
            </span>
          </span>
        </button>
        {/* The value's readable minimum in its own face
            (`branchFloorChars`), measured by the bar: never seen, out of
            flow. */}
        <span aria-hidden className="octo-bar-branch-probe font-mono text-[11.5px]">
          {"0".repeat(branchFloorChars(branch))}
        </span>

        <span
          id="octo-branch-provenance"
          role="tooltip"
          // Its text is selectable, so it must never drag the window.
          data-tauri-drag-region="false"
          className="octo-prov-pop pointer-events-auto"
        >
          <span className="octo-label mb-2.5 block leading-none">{cardLabel}</span>
          <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-4 gap-y-1.5">
            {missionIntent && (
              <Row label="Intent">
                <span>{intentLabel(missionIntent)}</span>
              </Row>
            )}
            <Row label="Branch">
              <span className="octo-selectable min-w-0 break-words font-mono text-[11.5px]">{branch}</span>
              <button
                type="button"
                aria-label="Copy branch name"
                title="Copy branch name"
                onClick={() => {
                  void copyToClipboard(branch, "Branch name copied");
                }}
                className={`flex flex-none items-center justify-center rounded-control p-1 text-octo-mute transition-colors hover:bg-octo-panel-2 hover:text-octo-ivory ${FOCUS_RING}`}
              >
                <Copy size={12} aria-hidden />
              </button>
            </Row>
            {base && (
              <Row label="Base">
                <span
                  className="octo-selectable min-w-0 break-words font-mono text-[11.5px]"
                  title={baseTitle}
                >
                  {base}
                </span>
              </Row>
            )}
            {ports && (
              <Row label="Ports">
                <span className="flex min-w-0 flex-col gap-1">
                  <span className="flex min-w-0 flex-wrap items-center gap-x-1.5">
                    <span data-tour="header-ports" title={portsTitle} className="octo-selectable octo-tabular inline-flex items-center gap-1.5 font-mono text-[11.5px]">
                      <EthernetPort size={12} aria-hidden className="text-octo-mute" />
                      {portRange(ports)}
                    </span>
                    {inBlock.length > 0 && (
                      <span data-tour={tourId("header-ports-serving")} className="octo-fade-in inline-flex flex-wrap items-center gap-1">
                        {inBlock.map((l) => (
                          <button
                            key={l.port}
                            type="button"
                            title={`Open ${portUrl(l.port)} in your browser`}
                            aria-label={`Open ${portUrl(l.port)} in your browser`}
                            onClick={() => void openServed(l.port)}
                            className={`octo-tabular -mx-0.5 rounded px-0.5 font-mono text-[11.5px] text-octo-sage transition-colors duration-[var(--dur-quick)] hover:bg-octo-panel-2 hover:text-octo-ivory ${FOCUS_RING}`}
                          >
                            :{l.port}
                          </button>
                        ))}
                      </span>
                    )}
                  </span>
                  {outside.length > 0 && (
                    <span
                      data-tour={inBlock.length > 0 ? undefined : tourId("header-ports-serving")}
                      className="octo-fade-in text-[11.5px] text-octo-warning"
                    >
                      {outsideLine(outside.map((l) => l.port), portRange(ports))}
                    </span>
                  )}
                </span>
              </Row>
            )}
            {workspace?.worktreePath && (
              <Row label="Worktree">
                <span className="octo-selectable min-w-0 break-all font-mono text-[11.5px]" title={workspace.worktreePath}>
                  {workspace.worktreePath}
                </span>
              </Row>
            )}
            {(grandparentIssue || parentIssue) && (
              <Row label="Within">
                <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                  {grandparentIssue && (
                    <>
                      <IssueKey issue={grandparentIssue} />
                      <Sep />
                    </>
                  )}
                  {parentIssue && <IssueKey issue={parentIssue} />}
                </span>
              </Row>
            )}
            {activeIssue && (
              <Row label="Status">
                <span className={STATUS_TOKEN[activeIssue.statusCategory]} title={activeIssue.statusName}>
                  {activeIssue.statusName}
                </span>
              </Row>
            )}
            {/* Deliberately no working-tree row: the count is on the bar a
                few inches away, and a card that repeats what the bar already
                states earns nothing. */}
          </dl>
        </span>
      </span>

      {/* The working tree: a chip, `● 2 unstaged`. The word is a rung (the
          bar's "meta", with the PR number). */}
      {unstaged > 0 ? (
        <span
          title={`${unstaged} files changed in the working tree`}
          className="octo-fade-in inline-flex h-[22px] flex-none items-center gap-1.5 rounded-control bg-octo-panel-2 px-[7px] font-mono text-[11px] text-octo-sage"
        >
          <span aria-hidden className="h-1.5 w-1.5 flex-none rounded-full bg-octo-verdigris" />
          <span className="octo-tabular">{unstaged}</span>
          <span data-bar-optional="meta" className="octo-bar-rung octo-bar-rung-1439 octo-bar-unstaged">
            &nbsp;unstaged
          </span>
        </span>
      ) : (
        <span
          title="Working tree clean"
          aria-hidden
          className="mx-1 inline-block h-1.5 w-1.5 flex-none rounded-full bg-octo-verdigris"
        />
      )}

      {pr && (() => {
        const style = PR_STATE_STYLE[pr.state];
        const stateWord = pr.state.charAt(0).toUpperCase() + pr.state.slice(1);
        return (
          <div className="group flex h-[22px] flex-none items-center gap-0.5 rounded-control bg-octo-panel-2 pl-[7px] pr-0.5">
            <button
              type="button"
              onClick={() => onOpenPr?.(pr.url)}
              aria-label={`Open pull request #${pr.number} (${pr.state}) in the browser`}
              title={`${stateWord} pull request — ${pr.title}. Opens in the browser.`}
              className={`flex items-center gap-1 rounded font-mono text-[11px] transition-colors ${FOCUS_RING}`}
            >
              <GitPullRequest size={12} aria-hidden className={`shrink-0 ${style.color}`} />
              <span data-bar-optional="meta" className={`octo-bar-rung octo-bar-rung-1439 octo-bar-pr-number ${style.color}`}>
                #{pr.number}
              </span>
            </button>
            {pr.checks && (() => {
              const checks = CHECKS_STYLE[pr.checks.state];
              const title = checksTitle(pr.checks);
              return (
                <span
                  key={pr.checks.state}
                  data-tour="pr-chip-checks"
                  role="img"
                  aria-label={title}
                  title={title}
                  className={`octo-pop-in flex items-center px-0.5 ${checks.color}`}
                >
                  <checks.Icon size={12} aria-hidden />
                </span>
              );
            })()}
            {pr.checks?.state === "failing" && onFixChecks && (
              <button
                type="button"
                aria-label="Fix failing checks…"
                title={fixBusy ? "Reading the failed logs…" : "Fix failing checks…"}
                aria-busy={fixBusy}
                disabled={fixBusy}
                onClick={(e) => {
                  e.stopPropagation();
                  void fixChecks(pr);
                }}
                className={`octo-pop-in flex shrink-0 items-center justify-center rounded p-0.5 text-octo-mute transition-colors hover:text-octo-ivory disabled:cursor-default disabled:opacity-50 disabled:hover:text-octo-mute ${FOCUS_RING}`}
              >
                <Wrench size={12} aria-hidden />
              </button>
            )}
            {retarget && workspace?.worktreePath && (
              <button
                type="button"
                data-tour="pr-chip-retarget"
                aria-label={`Retarget to ${retarget}`}
                title={
                  retargeting
                    ? `Moving #${pr.number} onto ${retarget}…`
                    : `Retarget to ${retarget}: ${stack?.startedFrom ?? "the branch below"} merged, so this PR can merge into ${retarget}. Nothing is rebased.`
                }
                aria-busy={retargeting}
                disabled={retargeting}
                onClick={(e) => {
                  e.stopPropagation();
                  void retargetPr(pr, retarget);
                }}
                className={`octo-pop-in flex shrink-0 items-center justify-center rounded p-0.5 text-octo-mute transition-colors hover:text-octo-ivory disabled:cursor-default disabled:opacity-50 disabled:hover:text-octo-mute ${FOCUS_RING}`}
              >
                <GitPullRequestArrow size={12} aria-hidden />
              </button>
            )}
            <button
              type="button"
              aria-label="Copy PR URL"
              title="Copy PR URL"
              onClick={(e) => {
                e.stopPropagation();
                void copyToClipboard(pr.url, "PR URL copied");
              }}
              // No room at rest (it is invisible then): it grows in on the
              // chip's hover or focus. The bar's measured floor reserves its
              // 20px (`w-5`), so the hover never pushes into the switcher.
              data-bar-reserve="20"
              className={`flex w-0 shrink-0 items-center justify-center overflow-hidden rounded text-octo-mute opacity-0 transition-[width,opacity,color] duration-[var(--dur-quick)] group-focus-within:w-5 group-focus-within:opacity-70 group-hover:w-5 group-hover:opacity-70 hover:!text-octo-ivory focus-visible:opacity-100 ${FOCUS_RING}`}
            >
              <Copy size={11} aria-hidden />
            </button>
          </div>
        );
      })()}
    </div>
  );
}
