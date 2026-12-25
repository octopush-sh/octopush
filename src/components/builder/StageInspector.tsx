import { useEffect, useRef, useState } from "react";
import { ChevronRight, X } from "lucide-react";
import { ModelPicker } from "../ModelPicker";
import { Listbox } from "../controls/Listbox";
import { SegmentedControl } from "../controls/SegmentedControl";
import { Switch } from "../settings/shared";
import { Button, FOCUS_RING, IconAction } from "../controls/Button";
import { Stepper } from "../controls/Stepper";
import { Reveal } from "../primitives/Reveal";
import { TrackRecord, type StageRecord } from "./TrackRecord";
import { StageMcpServers } from "./StageMcpServers";
import { archetypes, archetypeFor, MAX_LOOP_ITERATIONS, stageLabel, TOOLS, type StageNode, type StageNodeData } from "./graph";
import { iconForRole } from "../../lib/roleIcons";
import { useRolesStore } from "../../stores/rolesStore";
import {
  cliTooOldForEffort,
  codexClampTitle,
  codexEffortLevel,
  codexEffortLevels,
  effortApplies,
  loadClaudeCliVersion,
  runsOnClaudeCode,
} from "../../lib/claudeCli";
import { apiEffortOffTitle, EFFORT_OFF_TITLE } from "../../lib/apiEffort";
import { managedEffortNote, useManagedClaudeEffort } from "../../lib/managedEffort";
import { claudeDefaultEffort, claudeDefaultEffortNote, pinEffortTitle, usePinFocus } from "../../lib/claudeDefaultEffort";
import type { ClaudeCliVersion, Effort, ManagedClaudeEffort } from "../../lib/ipc";
import { CHOICE_CHIP, CHOICE_CHIP_OFF, CHOICE_CHIP_ON, DIRECT_FIELD, DISCLOSURE_CLASS, gateMarkClass } from "../../lib/directStyles";

/** A field's name, in the label voice (Atelier, refined, #1352). */
const FIELD_LABEL = "octo-label";
/** A quiet hint under a field: sans, mute. */
const HINT = "text-[12px] leading-snug text-octo-mute";

const SIDE_BY_SIDE_TITLE =
  "You say that this stage and the ones beside it won't touch the same files, so they can work at the same time. If two do change the same file, the run says so and nothing ships until you look (it can't tell what a command changed). None of them can be discarded on its own afterwards. When a review sends work back, the stages beside the one it goes to keep what they did.";
const SHIPS_ALONE_TITLE = "This role commits or ships, so it never runs while another stage is writing.";

const SUBSTRATE_OPTIONS = [
  { value: "api" as const, label: "API", activeClass: "bg-[var(--state-blue-ghost)] text-octo-state-blue" },
  { value: "cli" as const, label: "CLI", activeClass: "bg-[var(--state-purple-ghost)] text-octo-state-purple" },
];
const MODE_OPTIONS = [
  { value: "gated" as const, label: "Gated" },
  { value: "auto" as const, label: "Auto" },
];
/** Reasoning-effort segments. `off` is the null state (no thinking; on GPT-6
 *  see `apiEffortOptions`). Labels are compact so all six fit the inspector's
 *  full-width track. */
const EFFORT_OPTIONS = [
  { value: "off" as const, label: "Off", title: EFFORT_OFF_TITLE },
  { value: "low" as const, label: "Low", title: "A little reasoning before answering" },
  { value: "medium" as const, label: "Med", title: "Moderate reasoning" },
  { value: "high" as const, label: "High", title: "Deep reasoning (slower, pricier)" },
  { value: "xhigh" as const, label: "XHi", title: "Very deep reasoning" },
  { value: "max" as const, label: "Max", title: "Maximum reasoning depth" },
];
/** On a Claude Code stage no effort means the CLI's own per-model default, not
 *  "no thinking" — so the null segment reads Auto there. */
const CLI_EFFORT_OPTIONS = [
  { value: "off" as const, label: "Auto", title: "Claude Code's own default effort for this model" },
  ...EFFORT_OPTIONS.slice(1),
];
/** On a Codex stage no effort means Codex's own default (its config file's
 *  `model_reasoning_effort`), and a level the model doesn't list in Codex's
 *  catalog runs as the one `clampToListedLevels` picks. A model without known
 *  levels gets no effort at all (the control is disabled), and the control
 *  says why (`codexEffortOffTitle`). */
const CODEX_LEVEL_LABELS: Record<string, string> = { low: "Low", medium: "Med", high: "High", xhigh: "XHi", max: "Max" };
const codexLevelLabel = (level: string) => CODEX_LEVEL_LABELS[level] ?? level;
function codexEffortOffTitle(model: string): string | null {
  if (codexEffortLevel(model, "low") !== null) return null;
  return codexEffortLevels(model)
    ? "Codex's catalog lists no reasoning levels for this model, so it runs at Codex's own default"
    : "This model isn't in Octopush's copy of Codex's model catalog, so it runs at Codex's own default";
}
function codexEffortOptions(model: string) {
  const listed = codexEffortLevels(model) ?? [];
  return [
    { value: "off" as const, label: "Auto", title: codexEffortOffTitle(model) ?? "Codex's own default effort for this model" },
    ...EFFORT_OPTIONS.slice(1).map((o) => {
      const title = codexClampTitle(listed, o.value, codexLevelLabel);
      return title ? { ...o, title } : o;
    }),
  ];
}

/** On an API stage, Off says what it does on this model (GPT-6 has no "no
 *  reasoning" on every model; see `apiEffortOffTitle`). */
function apiEffortOptions(model: string) {
  const [off, ...levels] = EFFORT_OPTIONS;
  return [{ ...off, title: apiEffortOffTitle(model) }, ...levels];
}

/** One effort segment (base or escalation). API: the full track. Claude Code
 *  CLI: the same levels, passed as `--effort`, hidden on a CLI older than the
 *  tested floor (it would not get the flag). Codex: the same levels, passed as
 *  `-c model_reasoning_effort`. */
function EffortControl({
  substrate,
  model,
  cli,
  managed,
  value,
  onChange,
  ariaLabel,
  noteTourId,
  byDefault = null,
}: {
  substrate: "api" | "cli";
  model: string;
  cli: ClaudeCliVersion | null;
  /** An organization's lock or cap on Claude Code's effort (#1502). */
  managed: ManagedClaudeEffort | null;
  value: Effort | null;
  onChange: (v: Effort | null) => void;
  ariaLabel: string;
  /** The managed-effort note's tour id; only the control that shows the note has one. */
  noteTourId?: string;
  /** The level Claude Code starts this stage at when it states none, when
   *  worth saying (#1895); only the stage's own control has one. */
  byDefault?: Effort | null;
}) {
  const isCli = substrate === "cli";
  // Auto on the CLI, where the null state is the CLI's own default.
  const claudeCli = isCli && runsOnClaudeCode(model);
  const tooOld = claudeCli && cliTooOldForEffort(cli);
  // A lock decides the level: the control shows it and can't change it.
  const binding = claudeCli ? managed : null;
  const locked = binding?.locked ?? null;
  const note = managedEffortNote(binding, value);
  const applies = effortApplies(substrate, model) && !locked;
  // After a pin the focus goes to the level it chose, just above.
  const track = useRef<HTMLDivElement>(null);
  const pinned = usePinFocus(byDefault, () => track.current?.querySelector<HTMLElement>('[tabindex="0"]'));
  const options = !isCli ? apiEffortOptions(model) : claudeCli ? CLI_EFFORT_OPTIONS : codexEffortOptions(model);
  return (
    <>
      <Reveal open={!tooOld}>
        {/* A disabled button may fire no mouse events in WebKit, so the
            reason rides this wrapper, and the pointer passes through the
            disabled control to it. */}
        <div
          ref={track}
          title={note ?? (!applies ? (codexEffortOffTitle(model) ?? undefined) : undefined)}
          className={!applies ? "cursor-not-allowed *:pointer-events-none" : undefined}
        >
          <SegmentedControl
            fill
            disabled={!applies}
            options={options}
            value={locked ?? value ?? "off"}
            onChange={(v) => onChange(v === "off" ? null : v)}
            ariaLabel={ariaLabel}
          />
        </div>
      </Reveal>
      {/* Said once, under the stage's own effort; the escalation control
          carries it in its tooltip. */}
      {noteTourId && (
        <Reveal open={!tooOld && note !== null}>
          <span className={HINT} data-tour={noteTourId}>
            {note}
          </span>
        </Reveal>
      )}
      {noteTourId && (
        <Reveal open={!tooOld && byDefault !== null}>
          <div className="flex flex-col items-start gap-0.5" data-tour="builder-stage-default-effort">
            <span className={HINT}>{claudeDefaultEffortNote(byDefault ?? "medium")}</span>
            <Button
              variant="quiet"
              size="sm"
              title={pinEffortTitle(byDefault ?? "medium")}
              onClick={() => {
                if (!byDefault) return;
                pinned.current = true;
                onChange(byDefault);
              }}
              className="-ml-2"
            >
              Pin {byDefault ?? "medium"}
            </Button>
          </div>
        </Reveal>
      )}
      <Reveal open={tooOld}>
        <span className={HINT}>
          Update Claude Code ({cli?.floor} or newer) to set reasoning on this stage.
        </span>
      </Reveal>
    </>
  );
}

export interface LoopState {
  target: string | null;
  max: number;
  mode: "gated" | "auto";
}

interface Props {
  node: StageNode;
  /** Valid loop targets (this node's flow-ancestors), for the "Return to" list. */
  ancestors: { value: string; label: string }[];
  loop: LoopState;
  /** This stage's first validation error / caution, surfaced inline so the
   *  amber/rouge ring on the node always has a stated reason. */
  issue?: { error?: string; warning?: string; turn?: string };
  /** This stage's track record on a saved pipeline; absent on a new stage. */
  record?: StageRecord | null;
  onPatch: (partial: Partial<StageNodeData>) => void;
  onSetLoop: (next: LoopState) => void;
  onClose: () => void;
}

/** The Companion: edits the selected stage as an agent — archetype, model,
 *  substrate, tools, MCP servers, gate, turn budget, free-form instructions, and (for review
 *  archetypes) the loop. The archetype is the operability anchor; everything
 *  else is the author's to shape.
 *
 *  Atelier, refined (#1352 PR 8): the inspector reads like the Companion. It
 *  stands on the window's ground; its groups are split by space, never rules;
 *  field names are in the label voice; fields rest on `border-strong`; the
 *  gate is a switch beside the ⟜ mark; tool and server choices are 6px chips. */
export function StageInspector({ node, ancestors, loop, issue, record, onPatch, onSetLoop, onClose }: Props) {
  const data = node.data;
  // Subscribe to roles store so the Listbox re-renders when roles load late.
  // archetypes() reads the module-level cache populated by setArchetypes() —
  // subscribing to `loaded` here guarantees a re-render after the initial load.
  useRolesStore((s) => s.loaded);
  const a = archetypeFor(data.role);
  const roleOptions = archetypes().map((arch) => ({ value: arch.role, label: arch.label, description: arch.description }));
  const isCli = data.substrate === "cli";
  const grantedSet = new Set(data.tools ?? TOOLS.map((t) => t.id));

  // The installed Claude Code's version, only once a CLI stage is open: an
  // old CLI gets no `--effort`, so its effort controls hide.
  const [cli, setCli] = useState<ClaudeCliVersion | null>(null);
  useEffect(() => {
    if (!isCli) return;
    let alive = true;
    void loadClaudeCliVersion().then((v) => { if (alive) setCli(v); });
    return () => { alive = false; };
  }, [isCli]);
  // An organization's lock or cap on Claude Code's effort, once a CLI stage is open.
  const managed = useManagedClaudeEffort(isCli);

  // Escalate on failure — collapsed until configured; ~180px of controls that
  // most stages never touch stay out of the scroll path.
  const [escalateOpen, setEscalateOpen] = useState(
    data.escalateModel !== null || data.escalateEffort !== null,
  );

  // Remember the last real loop config so toggling "don't loop" and back
  // doesn't silently reset the cap/mode to the defaults.
  const lastLoop = useRef<{ max: number; mode: "gated" | "auto" }>({ max: loop.max, mode: loop.mode });
  const applyLoop = (next: LoopState) => {
    if (next.target !== null) lastLoop.current = { max: next.max, mode: next.mode };
    onSetLoop(next);
  };

  const toggleTool = (toolId: string) => {
    const next = new Set(grantedSet);
    if (next.has(toolId)) {
      if (next.size === 1) return; // never strip the last tool — the stage must be able to act
      next.delete(toolId);
    } else {
      next.add(toolId);
    }
    onPatch({ tools: TOOLS.filter((t) => next.has(t.id)).map((t) => t.id) });
  };

  const HeaderIcon = iconForRole(data.role);
  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* Fixed header — role icon, the stage's name, its archetype, close. */}
      <div className="flex items-center gap-2 py-2.5 pl-4 pr-2.5">
        <span className="shrink-0 text-octo-brass" title={a.label}>
          <HeaderIcon size={14} strokeWidth={1.75} aria-hidden />
        </span>
        <div className="flex min-w-0 flex-1 items-baseline gap-2">
          <p className="m-0 min-w-0 truncate text-[13px] font-semibold text-octo-ivory" title={stageLabel(data)}>
            {stageLabel(data)}
          </p>
          {/* The archetype, said beside the name only when the name is the author's own. */}
          {stageLabel(data).toLowerCase() !== a.label.toLowerCase() && <span className="octo-label shrink-0">{a.label}</span>}
        </div>
        <IconAction icon={X} label="Close inspector" onClick={onClose} />
      </div>

      {/* Scrollable body — groups split by space (the Companion's grammar). */}
      <div className="flex min-h-0 flex-1 flex-col gap-[22px] overflow-y-auto px-4 pb-5 pt-1">
        {/* Why this stage is flagged — the cause behind the node's ring/icon. */}
        {issue?.error ? (
          <div className="rounded-control border-l-2 border-l-octo-rouge bg-[var(--rouge-ghost)] px-3 py-2 text-[12.5px] leading-relaxed text-octo-rouge">
            {issue.error}
          </div>
        ) : issue?.warning || issue?.turn ? (
          <div className="flex flex-col gap-2">
            {[issue.warning, issue.turn].map((text) => text && (
              <div key={text} className="whitespace-pre-line rounded-control border-l-2 border-l-octo-warning bg-[var(--warning-ghost)] px-3 py-2 text-[12.5px] leading-relaxed text-octo-warning">
                {text}
              </div>
            ))}
          </div>
        ) : null}

        {/* Identity: name and archetype. */}
        <div className="flex flex-col gap-3">
          <label className="flex flex-col gap-1.5">
            <span className={FIELD_LABEL}>Name</span>
            <input
              value={data.customName ?? ""}
              onChange={(e) => onPatch({ customName: e.target.value })}
              placeholder={a.label}
              aria-label="Stage name"
              className={`${DIRECT_FIELD} h-8 w-full px-2.5 text-[13px]`}
            />
          </label>
          <label className="flex flex-col gap-1.5">
            <span className={FIELD_LABEL}>Archetype</span>
            <Listbox value={data.role} options={roleOptions} onChange={(r) => onPatch({ role: r })} ariaLabel="Stage archetype" className="w-full" />
          </label>
        </div>

        {/* Engine group: model, reasoning, escalation. */}
        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-1.5">
            <span className={FIELD_LABEL}>Model</span>
            <ModelPicker
              activeModel={data.agentModel}
              onSelectModel={(m) => onPatch({ agentModel: m })}
              allowedProviders={isCli ? ["anthropic", "openai"] : undefined}
            />
          </div>

          {/* Reasoning effort — how hard the model thinks per turn. API: Off =
              no thinking (GPT-6: `none` or the model's default). CLI: passed as Claude Code's `--effort` or Codex's
              `model_reasoning_effort`, Auto = the CLI's default. */}
          <div className="flex flex-col gap-1.5" data-tour="builder-stage-reasoning">
            <span
              className={FIELD_LABEL}
              title={
                isCli
                  ? "How hard the model thinks on this stage — the cost/quality lever. Claude Code gets it as --effort, Codex as model_reasoning_effort; Auto keeps the CLI's default for the model."
                  : `How hard the model thinks on this stage — the cost/quality lever. Off: ${apiEffortOffTitle(data.agentModel)}.`
              }
            >
              Reasoning
            </span>
            <EffortControl
              substrate={data.substrate}
              model={data.agentModel}
              cli={cli}
              managed={managed}
              value={data.effort}
              onChange={(v) => onPatch({ effort: v })}
              ariaLabel="Reasoning effort"
              noteTourId="builder-stage-managed-effort"
              byDefault={claudeDefaultEffort(data.substrate, data.agentModel, data.effort, managed, cli?.version)}
            />
          </div>

          {/* Escalate on failure — retry ONCE at a stronger tier before halting.
              The model swap applies to both substrates (the CLI runner reads the
              model too); the effort bump follows the base effort's rules, judged
              on the model the stage escalates to.
              The entire escalation block — model picker, effort segment, and
              CLI hint — is collapsed until configured: it's ~180px of controls
              most stages never touch, so none of it belongs in the default
              scroll path. */}
          <div className="flex flex-col gap-2">
            <button
              type="button"
              aria-expanded={escalateOpen}
              onClick={() => setEscalateOpen((v) => !v)}
              title="If this stage fails, retry once with this model/effort before halting."
              className={DISCLOSURE_CLASS}
            >
              <ChevronRight
                size={12}
                strokeWidth={1.75}
                aria-hidden
                className={`transition-transform duration-[var(--dur-quick)] ease-[var(--ease-octo)] ${escalateOpen ? "rotate-90" : ""}`}
              />
              <span className="octo-label text-current">Escalate on failure</span>
              {(data.escalateModel || data.escalateEffort) && (
                <span className="h-1 w-1 rounded-full bg-octo-brass" aria-label="Escalation configured" />
              )}
            </button>
            <Reveal open={escalateOpen}>
              <div className="flex flex-col gap-2">
                <div className="flex items-center gap-2">
                  <ModelPicker
                    activeModel={data.escalateModel ?? ""}
                    onSelectModel={(m) => onPatch({ escalateModel: m })}
                    allowedProviders={isCli ? ["anthropic", "openai"] : undefined}
                  />
                  {data.escalateModel ? (
                    <button
                      type="button"
                      aria-label="Clear escalation model"
                      title="No escalation model"
                      onClick={() => onPatch({ escalateModel: null })}
                      className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-control text-octo-mute transition-colors duration-[var(--dur-quick)] hover:bg-octo-panel-2 hover:text-octo-ivory ${FOCUS_RING}`}
                    >
                      <X size={13} aria-hidden />
                    </button>
                  ) : (
                    <span className={HINT}>None</span>
                  )}
                </div>
                <EffortControl
                  substrate={data.substrate}
                  model={data.escalateModel || data.agentModel}
                  cli={cli}
                  managed={managed}
                  value={data.escalateEffort}
                  onChange={(v) => onPatch({ escalateEffort: v })}
                  ariaLabel="Escalation effort"
                />
              </div>
            </Reveal>
          </div>
        </div>

        {/* How this stage did in this Mac's runs, and what that suggests. */}
        {record && <TrackRecord record={record} onPatch={onPatch} />}

        {/* Execution group: substrate, approval, tools, max turns. */}
        <div className="flex flex-col gap-3">
          {/* Substrate + gate */}
          <div className="flex items-end justify-between gap-2">
            <div className="flex flex-col gap-1.5">
              <span className={FIELD_LABEL}>Substrate</span>
              <SegmentedControl size="sm" options={SUBSTRATE_OPTIONS} value={data.substrate} onChange={(v) => onPatch({ substrate: v })} ariaLabel="Execution substrate" />
            </div>
            <div className="flex flex-col items-end gap-1.5">
              <span className={FIELD_LABEL}>Approval</span>
              <label className="flex h-[26px] cursor-pointer items-center gap-1.5 text-[12.5px] text-octo-sage" title="Pauses for your approval before the hand-off">
                <span className={gateMarkClass(data.checkpoint)} aria-hidden>
                  ⟜
                </span>
                Gate
                <Switch checked={data.checkpoint} onChange={(v) => onPatch({ checkpoint: v })} ariaLabel="Approval gate" />
              </label>
            </div>
          </div>

          {/* Tools */}
          <div className="flex flex-col gap-1.5">
            <span className={FIELD_LABEL}>Tools</span>
            <div className="flex flex-wrap gap-1.5" aria-disabled={isCli}>
              {TOOLS.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  role="switch"
                  aria-checked={grantedSet.has(t.id)}
                  disabled={isCli}
                  title={t.hint}
                  onClick={() => toggleTool(t.id)}
                  className={`${CHOICE_CHIP} ${grantedSet.has(t.id) ? CHOICE_CHIP_ON : CHOICE_CHIP_OFF}`}
                >
                  {t.label}
                </button>
              ))}
            </div>
            {isCli && <span className={HINT}>The CLI agent manages its own tools.</span>}
          </div>

          {/* MCP servers — opt-in per stage, API substrate only for now. */}
          <StageMcpServers
            substrate={data.substrate}
            model={data.agentModel}
            chosen={data.mcpServers}
            onChange={(next) => onPatch({ mcpServers: next })}
          />

          {/* Side by side (#1944) — the author's word on what it writes. */}
          <div className="flex items-center justify-between gap-2">
            <span className={FIELD_LABEL}>Side by side</span>
            {/* A disabled button may fire no mouse events in WebKit, so the
                wrapper carries the reason too. */}
            <span title={a.ships ? SHIPS_ALONE_TITLE : undefined} className={`flex ${a.ships ? "cursor-not-allowed *:pointer-events-none" : ""}`}>
              <Switch
                checked={!!data.parallelSafe && !a.ships}
                disabled={a.ships}
                onChange={(v) => onPatch({ parallelSafe: v })}
                ariaLabel="Run side by side with other writers"
                title={a.ships ? SHIPS_ALONE_TITLE : SIDE_BY_SIDE_TITLE}
              />
            </span>
          </div>

          {/* Max turns */}
          <label className="flex items-center justify-between gap-2">
            <span className={FIELD_LABEL}>Max turns</span>
            <Stepper value={data.maxIterations} min={1} max={100} onChange={(v) => onPatch({ maxIterations: v })} ariaLabel="Max turns" />
          </label>
        </div>

        {/* Instructions */}
        <label className="flex flex-col gap-1.5">
          <span className={FIELD_LABEL}>Instructions</span>
          <textarea
            value={data.instructions ?? ""}
            onChange={(e) => onPatch({ instructions: e.target.value })}
            placeholder="Shape this stage in your own words…"
            aria-label="Stage instructions"
            rows={3}
            className={`${DIRECT_FIELD} w-full resize-y px-2.5 py-2 text-[12.5px] leading-relaxed`}
          />
        </label>

        {/* Loop — review archetypes only */}
        <Reveal open={a.canLoop}>
          <div className="flex flex-col gap-2">
            <span className="flex items-center gap-1.5">
              <span className="font-mono text-[12px] leading-none text-octo-brass" aria-hidden>
                ⟲
              </span>
              <span className={FIELD_LABEL}>Loop</span>
            </span>
            <label className="flex flex-col gap-1.5">
              <span className="text-[12px] text-octo-sage">Return to</span>
              <Listbox
                value={loop.target ?? ""}
                options={[{ value: "", label: "Don't loop" }, ...ancestors]}
                onChange={(v) =>
                  applyLoop(
                    v
                      ? { target: v, max: lastLoop.current.max, mode: lastLoop.current.mode }
                      : { ...loop, target: null },
                  )
                }
                placeholder="Don't loop"
                ariaLabel="Loop target"
                className="w-full"
              />
            </label>
            <Reveal open={loop.target !== null}>
              <div className="flex items-center justify-between gap-2 pt-1">
                <label className="flex items-center gap-2 text-[12px] text-octo-sage">
                  Up to ×
                  <Stepper value={loop.max} min={1} max={MAX_LOOP_ITERATIONS} onChange={(v) => applyLoop({ ...loop, max: v })} ariaLabel="Max loop-backs" />
                </label>
                <SegmentedControl size="sm" options={MODE_OPTIONS} value={loop.mode} onChange={(v) => applyLoop({ ...loop, mode: v })} ariaLabel="Loop mode" />
              </div>
            </Reveal>
          </div>
        </Reveal>
      </div>
    </div>
  );
}
