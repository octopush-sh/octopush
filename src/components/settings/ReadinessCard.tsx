// Settings › General — "Is this Mac ready for a crew?". One row per local
// check, run when the pane opens and on "Check again". The result slot always
// answers: not checked yet, checking, the rows, or that no checks came back.
import { useEffect, useState } from "react";
import { AlertTriangle, ArrowRight, CheckCircle, Circle, Clock, Copy, Loader2, RotateCw, XCircle } from "lucide-react";
import { ipc, type ProjectAutoMemory, type ReadinessCheck } from "../../lib/ipc";
import { copyToClipboard } from "../../lib/clipboard";
import { useReadinessStore } from "../../stores/readinessStore";
import { usePipelineStore } from "../../stores/pipelineStore";
import { useRoutinesStore } from "../../stores/routinesStore";
import { useTerminalsStore } from "../../stores/terminalsStore";
import { useModelRetirements } from "../../hooks/useModelRetirements";
import { useUnapprovedRepoHooks } from "../../hooks/useUnapprovedRepoHooks";
import { repoHooksApproves } from "../../lib/repoHooks";
import { RepoHooksNote } from "../RepoHooksNote";
import { libraryModels, readinessRetirementCheck } from "../../lib/modelRetirement";
import { claudeRecommendedNote } from "../../lib/claudeCli";
import { tourId } from "../../lib/tour/ids";
import { StatusLine } from "../StatusLine";
import { reportTime, statusReport } from "../../lib/statusReport";
import { FOCUS_RING, ICON_BUTTON_CLASS, buttonClass } from "../controls/Button";
import { ROW_PAD, ROW_TITLE, SectionTitle, SettingsCard, formatRelative } from "./shared";

type StatusStyle = { word: string; tone: string; Icon: typeof CheckCircle };

const STATUS: Record<ReadinessCheck["status"], StatusStyle> = {
  ok: { word: "Ready", tone: "text-octo-verdigris", Icon: CheckCircle },
  warn: { word: "Warning", tone: "text-octo-warning", Icon: AlertTriangle },
  fail: { word: "Failed", tone: "text-octo-rouge", Icon: XCircle },
};

/** A status this build doesn't know (an older or newer backend): mute, never a verdict. */
const PENDING: StatusStyle = { word: "Unknown", tone: "text-octo-mute", Icon: Circle };

/** The rows a tour can point at. */
const ROW_TOUR: Partial<Record<ReadinessCheck["id"], string>> = {
  "claude-settings": tourId("settings-readiness-claude-settings"),
  disk: tourId("settings-readiness-disk"),
  codex: tourId("settings-readiness-codex"),
  models: tourId("settings-readiness-models"),
};

/** `onShowCaches` closes Settings and opens the footer's Workspace Caches;
 *  the disk row links to it when space runs low. `onOpenFile` opens a path in
 *  Review's editor (an auto memory row's "Open MEMORY.md"). */
export function ReadinessCard({
  onShowCaches,
  onOpenFile,
}: { onShowCaches?: () => void; onOpenFile?: (path: string) => void } = {}) {
  const checks = useReadinessStore((s) => s.checks);
  const checkedAt = useReadinessStore((s) => s.checkedAt);
  const loading = useReadinessStore((s) => s.loading);
  const error = useReadinessStore((s) => s.error);
  const check = useReadinessStore((s) => s.check);

  // Once per pane open.
  useEffect(() => {
    void check();
  }, [check]);

  // Keep "Checked 2m ago" honest while the pane stays open.
  const [, setTick] = useState(0);
  useEffect(() => {
    if (checkedAt === null) return;
    const id = setInterval(() => setTick((t) => t + 1), 30_000);
    return () => clearInterval(id);
  }, [checkedAt]);

  // Saved crews and Routines on a model that retires: a row of its own,
  // built here from the library (the backend only knows the table).
  const pipelines = usePipelineStore((s) => s.pipelines);
  const pipelinesLoaded = usePipelineStore((s) => s.loaded);
  const loadPipelines = usePipelineStore((s) => s.load);
  const routines = useRoutinesStore((s) => s.routines);
  const routinesLoaded = useRoutinesStore((s) => s.loaded);
  const loadRoutines = useRoutinesStore((s) => s.load);
  useEffect(() => {
    if (!pipelinesLoaded) void loadPipelines();
    if (!routinesLoaded) void loadRoutines();
  }, [pipelinesLoaded, loadPipelines, routinesLoaded, loadRoutines]);
  const retirements = useModelRetirements(libraryModels(pipelines, routines));
  const modelsRow = readinessRetirementCheck(pipelines, routines, retirements, new Date());
  const rows = checks && checks.length > 0 && modelsRow ? [...checks, modelsRow] : checks;

  // One row per open project, or Routine's project (#1620), whose repo hooks
  // aren't approved (#1596), read again on every check.
  const unapprovedHooks = useUnapprovedRepoHooks(null, checkedAt);

  // One row per open project whose repo's Claude Code auto memory is past
  // what Claude Code loads (#2009), read again on every check. The backend
  // answers only while a saved crew or Routine has a Claude Code CLI stage.
  const [memories, setMemories] = useState<ProjectAutoMemory[]>([]);
  useEffect(() => {
    if (checkedAt === null) return;
    let alive = true;
    Promise.resolve()
      .then(() => ipc.autoMemoryOverLimit())
      .then((m) => { if (alive) setMemories(m ?? []); })
      .catch(() => {});
    return () => { alive = false; };
  }, [checkedAt, checks]);

  // The Claude Code row's recommended note (#1002, #1065): a `run` fix
  // (interactive sessions share worktrees) shows only while a Run-mode
  // session runs Claude Code; an `any` fix also while a crew or Routine has
  // a Claude Code CLI stage.
  const claudeInRun = useTerminalsStore((s) =>
    Object.values(s.terminalsByWs).some((ts) => ts.some((t) => t.running && t.agentCli === "claude")),
  );

  const neverChecked = !checks && !loading && !error;

  return (
    <section>
      <SectionTitle help="The things a crew needs in its first minute, checked with local commands, each given 3 seconds.">
        Is this Mac ready for a crew?
      </SectionTitle>
      <SettingsCard tour={tourId("settings-readiness-card")} testId="readiness-card">
        {error && (
          <div className={`octo-pop-in ${ROW_PAD}`}>
            <StatusLine
              text={`Couldn't run the checks: ${error}`}
              lines={3}
              copy={() => statusReport(`Couldn't run the checks: ${error}`, [["Where", "Readiness"], ["Time", reportTime(Date.now())]])}
              className="text-[12px] leading-[1.5] text-octo-rouge"
            />
          </div>
        )}

        {neverChecked && (
          <p data-testid="readiness-unchecked" className={`octo-fade-in ${ROW_PAD} text-[12px] text-octo-mute`}>
            Not checked yet.
          </p>
        )}

        {!checks && loading && (
          <div
            data-testid="readiness-loading"
            className={`octo-fade-in flex items-center gap-2 ${ROW_PAD} text-[12px] text-octo-mute`}
          >
            <Loader2 size={12} className="animate-spin" aria-hidden />
            Checking this Mac…
          </div>
        )}

        {checks && checks.length === 0 && (
          <p data-testid="readiness-empty" className={`octo-fade-in ${ROW_PAD} text-[12px] text-octo-mute`}>
            No checks came back from this Mac. Check again, or update Octopush if it keeps happening.
          </p>
        )}

        {rows && rows.length > 0 && (
          <ul className="divide-y divide-octo-hairline-soft">
            {rows.map((c, i) => (
              <ReadinessRow
                key={c.id ?? i}
                check={c}
                checkedAt={checkedAt}
                index={i}
                note={
                  c.id === "claude" ? claudeRecommendedNote(c.recommended, { inRun: claudeInRun }) : null
                }
                onShowCaches={c.id === "disk" ? onShowCaches : undefined}
              />
            ))}
            {unapprovedHooks.list.map((u, i) => (
              <li
                key={`${u.projectId}:${repoHooksApproves(u)}`}
                data-tour={i === 0 ? tourId("settings-readiness-repo-hooks") : undefined}
                data-testid="readiness-row-repo-hooks"
                data-status="warn"
                className={`octo-rise-in ${ROW_PAD}`}
                style={{ animationDelay: `${(rows.length + i) * 40}ms` }}
              >
                <div className="flex items-center gap-3">
                  <span className="shrink-0 text-octo-warning" title="Repo hooks: not approved">
                    <AlertTriangle size={14} strokeWidth={1.75} aria-hidden />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className={`truncate ${ROW_TITLE}`}>Repo hooks</div>
                    <div className="mt-0.5 truncate font-mono text-[11px] text-octo-sage">{u.projectName}</div>
                  </div>
                  <span className="shrink-0 text-right text-[12px] font-medium text-octo-warning">
                    {u.changedSinceAck ? "Changed" : "Not approved"}
                  </span>
                </div>
                <div className="pl-[26px]">
                  <RepoHooksNote
                    notice={u}
                    onApprove={() => unapprovedHooks.approve(u)}
                    facts={() => [["Check", "Repo hooks"], ["Repo", u.projectName], ["Time", reportTime(checkedAt)]]}
                  />
                </div>
              </li>
            ))}
            {memories.map((m, i) => (
              <li
                key={m.path}
                data-tour={i === 0 ? tourId("settings-readiness-auto-memory") : undefined}
                data-testid="readiness-row-auto-memory"
                data-status="warn"
                className={`octo-rise-in ${ROW_PAD}`}
                style={{ animationDelay: `${(rows.length + unapprovedHooks.list.length + i) * 40}ms` }}
              >
                <div className="flex items-center gap-3">
                  <span className="shrink-0 text-octo-warning" title="Claude Code memory: past its load limit">
                    <AlertTriangle size={14} strokeWidth={1.75} aria-hidden />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className={`truncate ${ROW_TITLE}`}>Claude Code memory</div>
                    <div className="mt-0.5 truncate font-mono text-[11px] text-octo-sage">{m.projectName}</div>
                  </div>
                  <span className="octo-tabular shrink-0 text-right font-mono text-[11px] text-octo-warning">
                    {m.lines} lines
                  </span>
                </div>
                <div className="mt-2 pl-[26px]">
                  <p className="octo-selectable text-[12px] leading-[1.5] text-octo-sage">
                    {m.line} A sandboxed stage doesn't load it.
                  </p>
                  {onOpenFile && (
                    <button
                      type="button"
                      onClick={() => onOpenFile(m.path)}
                      title={`Open ${m.path} in Review's editor to trim it`}
                      className={`group mt-1.5 inline-flex items-center gap-1.5 rounded-control text-[12.5px] font-medium text-octo-ivory ${FOCUS_RING}`}
                    >
                      Open MEMORY.md
                      <ArrowRight
                        size={13}
                        aria-hidden
                        className="text-octo-mute transition-[color,transform] duration-[var(--dur-quick)] ease-[var(--ease-octo)] group-hover:translate-x-0.5 group-hover:text-octo-brass"
                      />
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}

        {/* The foot: when it last answered, and the one action. */}
        <div className={`flex items-center gap-3 ${ROW_PAD}`}>
          {checks && checkedAt !== null && (
            <span
              data-tour="settings-readiness-checked"
              data-testid="readiness-checked"
              className="octo-fade-in text-[11px] text-octo-mute"
              title={new Date(checkedAt).toLocaleString()}
            >
              Checked {formatRelative(checkedAt)}
            </span>
          )}
          <button
            type="button"
            data-tour="settings-readiness-again"
            onClick={() => void check({ explicit: true })}
            disabled={loading}
            className={`ml-auto ${buttonClass("ghost", loading)}`}
          >
            {/* One spinner at a time: the first run's "Checking this Mac…" row
                has its own, so the button's icon turns only on a re-check. */}
            <RotateCw size={13} aria-hidden className={loading && checks ? "animate-spin" : undefined} />
            {loading ? "Checking…" : neverChecked ? "Run the check" : "Check again"}
          </button>
        </div>
      </SettingsCard>
    </section>
  );
}

function ReadinessRow({
  check,
  checkedAt,
  index,
  note,
  onShowCaches,
}: {
  check: ReadinessCheck;
  checkedAt: number | null;
  index: number;
  /** Shown under the row whatever its status; never a verdict. */
  note?: string | null;
  onShowCaches?: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const { word, tone, Icon: StatusIcon } = STATUS[check.status] ?? PENDING;
  const Icon = check.timedOut ? Clock : StatusIcon;
  const statusWord = check.timedOut ? "Timed out" : word;

  async function copy(command: string) {
    if (await copyToClipboard(command)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }
  }

  return (
    <li
      data-tour={ROW_TOUR[check.id]}
      data-testid={`readiness-row-${check.id}`}
      data-status={check.status}
      className={`octo-rise-in ${ROW_PAD}`}
      style={{ animationDelay: `${index * 40}ms` }}
    >
      <div className="flex items-center gap-3">
        <span className={`shrink-0 ${tone}`} title={`${check.label}: ${statusWord}`}>
          <Icon size={14} strokeWidth={1.75} aria-hidden />
        </span>
        <div className="min-w-0 flex-1">
          <div className={`truncate ${ROW_TITLE}`}>{check.label}</div>
          <StatusLine
            text={check.value}
            testId="readiness-value"
            copy={
              check.status === "ok"
                ? undefined
                : () =>
                    statusReport(check.value, [
                      ["Check", check.label],
                      ["Status", statusWord],
                      ["Fix", check.fix],
                      ["Command", check.command],
                      ["Time", reportTime(checkedAt)],
                    ])
            }
            copyLabel="Copy this result"
            box="mt-0.5"
            className="octo-tabular font-mono text-[11px] leading-[1.5] text-octo-sage"
          />
        </div>
        <span className={`shrink-0 text-right text-[12px] font-medium ${tone}`}>{statusWord}</span>
      </div>
      {check.status !== "ok" && check.fix && (
        <div className="mt-2 pl-[26px]">
          <p className="octo-selectable text-[12px] leading-[1.5] text-octo-sage">{check.fix}</p>
          {check.command && (
            <div className="mt-1.5 flex items-center gap-1.5">
              <code className="octo-selectable min-w-0 break-words rounded-control bg-octo-panel-2 px-[7px] py-[3px] font-mono text-[11px] text-octo-ivory">
                {check.command}
              </code>
              <button
                type="button"
                onClick={() => void copy(check.command!)}
                title={copied ? "Copied" : "Copy command"}
                aria-label={`Copy ${check.command}`}
                className={ICON_BUTTON_CLASS}
              >
                <Copy size={12} aria-hidden />
              </button>
            </div>
          )}
          {onShowCaches && (
            <button
              type="button"
              onClick={onShowCaches}
              className={`group mt-1.5 inline-flex items-center gap-1.5 rounded-control text-[12.5px] font-medium text-octo-ivory ${FOCUS_RING}`}
            >
              See what this workspace caches
              <ArrowRight
                size={13}
                aria-hidden
                className="text-octo-mute transition-[color,transform] duration-[var(--dur-quick)] ease-[var(--ease-octo)] group-hover:translate-x-0.5 group-hover:text-octo-brass"
              />
            </button>
          )}
        </div>
      )}
      {note && (
        <p
          data-tour="settings-readiness-claude-note"
          data-testid="readiness-note"
          className="octo-fade-in octo-selectable mt-1.5 pl-[26px] text-[12px] leading-[1.5] text-octo-sage"
        >
          {note}
        </p>
      )}
      {check.notice && (
        <p
          data-tour={check.id === "claude" ? tourId("settings-readiness-home-instructions") : undefined}
          data-testid="readiness-notice"
          className="octo-fade-in octo-selectable mt-1.5 pl-[26px] text-[12px] leading-[1.5] text-octo-sage"
        >
          {check.notice}
        </p>
      )}
      {check.hooksNotice && (
        <p
          data-tour={check.id === "claude" ? tourId("settings-readiness-hooks-off") : undefined}
          data-testid="readiness-hooks-notice"
          className="octo-fade-in mt-1.5 pl-[26px] text-[12px] leading-[1.5] text-octo-sage"
        >
          {check.hooksNotice}
        </p>
      )}
      {check.gatewayNotice && (
        <p
          data-tour={check.id === "claude" ? tourId("settings-readiness-gateway-key") : undefined}
          data-testid="readiness-gateway-notice"
          className="octo-fade-in octo-selectable mt-1.5 pl-[26px] text-[12px] leading-[1.5] text-octo-warning"
        >
          {check.gatewayNotice}
        </p>
      )}
      {check.thinkingNotice && (
        <p
          data-tour={check.id === "claude" ? tourId("settings-readiness-sonnet-thinking") : undefined}
          data-testid="readiness-thinking-notice"
          className="octo-fade-in octo-selectable mt-1.5 pl-[26px] text-[12px] leading-[1.5] text-octo-warning"
        >
          {check.thinkingNotice}
        </p>
      )}
    </li>
  );
}
