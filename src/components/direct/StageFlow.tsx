import { useEffect, useRef, useState } from "react";
import { ArrowUp, Pencil, Unplug } from "lucide-react";
import type { PipelineStage } from "../../lib/ipc";
import { TOOLS } from "../builder/graph";
import { iconForRole } from "../../lib/roleIcons";
import { shortModel } from "../../lib/modelLabel";
import { stageTitle } from "../../lib/stageMeta";
import { crewClaudeModels, effortApplies, loadClaudeCliVersion } from "../../lib/claudeCli";
import { effectiveClaudeEffort, managedEffortBinds, managedEffortNote, useManagedClaudeEffort } from "../../lib/managedEffort";
import {
  claudeDefaultEffort, claudeDefaultEffortNote, escalatedClaudeDefaultEffort, escalatedDefaultEffortNote, pinEffortTitle, usePinFocus,
} from "../../lib/claudeDefaultEffort";
import type { Effort, ManagedClaudeEffort } from "../../lib/ipc";
import { ModelPicker } from "../ModelPicker";
import { Reveal } from "../primitives/Reveal";
import { Button, FOCUS_RING, IconAction } from "../controls/Button";
import { tourId } from "../../lib/tour/ids";

interface Props {
  /** The stages as they will run (a connection's substrates applied, #1319). */
  stages: PipelineStage[];
  /** position → overridden model id (the crew override map). */
  overrides: Record<number, string>;
  onOverride: (position: number, model: string) => void;
  /** How the crew is saved, and the save of `level` as one stage's own effort
   *  (#1895), true once it is. Offered only where the saved stage itself
   *  leaves its level to Claude Code: a model picked for this run says nothing
   *  about the crew. Absent = no pin offered. */
  pin?: { savedStages: PipelineStage[]; save: (stage: PipelineStage, level: Effort) => Promise<boolean> };
  /** The line saying which MCP servers a stage running `model` goes without
   *  (a read-only Claude Code stage, #2044), or null. Absent = none said. */
  mcpWithheld?: (stage: PipelineStage, model: string) => string | null;
}

/** The escalation-policy label for a stage running `model`: the escalate model
 *  (short), or the escalate effort when only that is set and effort reaches the
 *  agent (the API, or a Claude Code or Codex CLI stage). null = no policy. */
function escalationLabel(s: PipelineStage, model: string): string | null {
  if (s.escalateModel) return shortModel(s.escalateModel);
  if (s.escalateEffort && effortApplies(s.substrate, model)) return s.escalateEffort;
  return null;
}

/** The effort a stage running `model` really runs at, and the note saying an
 *  organization set it (#1502; Claude Code CLI stages only), or no effort
 *  where effort doesn't reach the agent. */
function stageEffort(s: PipelineStage, model: string, managed: ManagedClaudeEffort | null): { effort: Effort | null; note: string | null } {
  if (!effortApplies(s.substrate, model)) return { effort: null, note: null };
  const binding = managedEffortBinds(s.substrate, model) ? managed : null;
  const own = s.effort ?? null;
  return { effort: effectiveClaudeEffort(binding, own), note: managedEffortNote(binding, own) };
}

/** The selected crew at two altitudes (Atelier, refined, #1352 PR 7: the
 *  stage line is a card, spec §4.4). At rest: ONE quiet line —
 *  role icon + name (+ the overridden model in mute), hairline connectors, the
 *  ⟜ gate mark on the stage that pauses for approval, ⟲ ×N on a looping
 *  review. The pencil unfolds the crew editor (Reveal): wrapping stage cards
 *  whose ModelPicker overrides that stage in place. Progressive disclosure
 *  over a standing table (§9); nothing lost, one click away. */
export function StageFlow({ stages, overrides, onOverride, pin, mcpWithheld }: Props) {
  const sorted = [...stages].sort((a, b) => a.position - b.position);
  const [editing, setEditing] = useState(false);
  // The crew editor mounts lazily on first open, then stays mounted so later
  // closes still get Reveal's collapse animation — but at rest, before the
  // pencil is ever touched, no CrewCard/ModelPicker exists in the DOM at all
  // (the quiet line is the only crew content until the user asks for more).
  const [everOpened, setEverOpened] = useState(false);
  const hasCli = stages.some((s) => s.substrate === "cli");
  // An organization's lock or cap on Claude Code's effort (#1502).
  const managed = useManagedClaudeEffort(hasCli);
  // The installed Claude Code, only for a crew with a Claude Code stage: its
  // default effort on 5.6 models moved (#1895).
  const usesClaude = crewClaudeModels(stages, overrides).length > 0;
  const [cliVersion, setCliVersion] = useState<string | null>(null);
  useEffect(() => {
    if (!usesClaude) return;
    let alive = true;
    void loadClaudeCliVersion().then((v) => { if (alive) setCliVersion(v?.version ?? null); });
    return () => { alive = false; };
  }, [usesClaude]);
  const defaultEffort = (s: PipelineStage, model: string) => claudeDefaultEffort(s.substrate, model, s.effort, managed, cliVersion);
  const pinFor = (position: number) => {
    const saved = pin?.savedStages.find((s) => s.position === position);
    return pin && saved && defaultEffort(saved, saved.agentModel) ? (level: Effort) => pin.save(saved, level) : undefined;
  };

  return (
    <div>
      <div
        data-tour="direct-launcher-stage-line"
        className="flex items-center gap-2 rounded-card border border-octo-card-edge bg-octo-card py-2 pl-3.5 pr-2 shadow-[var(--lift-card)]"
      >
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-y-2">
          {sorted.map((s, i) => {
            const Icon = iconForRole(s.role);
            const override = overrides[s.position];
            const model = override ?? s.agentModel;
            const escLabel = escalationLabel(s, model);
            const looping = s.loopTargetPosition !== null;
            const { effort, note } = stageEffort(s, model, managed);
            const byDefault = defaultEffort(s, model);
            // Said in the tooltip and on the card: on the line a mark more cuts
            // the stage's name in a 960px window.
            const escDefault = escalatedClaudeDefaultEffort(s, model, managed, cliVersion);
            const withheld = mcpWithheld?.(s, model) ?? null;
            return (
              <span key={s.id} className="flex items-center">
                {i > 0 && <span className="mx-2.5 h-px w-[22px] shrink-0 bg-octo-hairline" aria-hidden="true" />}
                {s.checkpoint && (
                  <span className="mr-1 font-mono text-[12px] text-octo-brass" title="Pauses for your approval">
                    ⟜
                  </span>
                )}
                <span className="text-octo-mute" title={s.role.replace(/_/g, " ")}>
                  <Icon size={14} strokeWidth={1.75} aria-hidden />
                </span>
                <span className="ml-1.5 max-w-[32ch] truncate text-[12.5px] text-octo-ivory" title={stageTitle(s)}>
                  {stageTitle(s)}
                </span>
                {override && (
                  <span className="ml-1.5 font-mono text-[10px] text-octo-mute" title="Model override for this run">
                    · {override}
                  </span>
                )}
                {effort && (
                  <span className="ml-1.5 font-mono text-[10px] text-octo-mute" title={note ?? "Reasoning effort for this stage"}>
                    · {effort}
                  </span>
                )}
                {byDefault && (
                  <span className="ml-1.5 font-mono text-[10px] text-octo-mute" title={claudeDefaultEffortNote(byDefault)}>
                    · auto
                  </span>
                )}
                {escLabel && (
                  <span
                    className="ml-1.5 font-mono text-[10px] text-octo-mute"
                    title={`Escalates to ${s.escalateModel ?? "higher effort"} if this stage fails${escDefault ? `. ${escalatedDefaultEffortNote(escDefault)}` : ""}`}
                  >
                    · <ArrowUp size={10} aria-hidden className="inline align-[-1px]" /> {escLabel}
                  </span>
                )}
                {looping && (
                  <span
                    className="ml-1.5 font-mono text-[10px] text-octo-brass"
                    title={`Loops back up to ×${s.loopMaxIterations}`}
                  >
                    ⟲ ×{s.loopMaxIterations}
                  </span>
                )}
                {withheld && (
                  <span
                    className="octo-fade-in ml-1.5 text-octo-mute"
                    title={withheld}
                    role="img"
                    aria-label={withheld}
                    data-tour="direct-launcher-mcp-withheld"
                    data-testid="launcher-mcp-withheld"
                  >
                    <Unplug size={11} strokeWidth={1.75} aria-hidden className="inline align-[-1px]" />
                  </span>
                )}
              </span>
            );
          })}
        </div>
        <IconAction
          icon={Pencil}
          label={editing ? "Close the crew editor" : "Edit the crew"}
          aria-expanded={editing}
          onClick={() => {
            const next = !editing;
            setEditing(next);
            if (next) setEverOpened(true);
          }}
        />
      </div>

      {everOpened && (
        // 4px of room around the cards, for the ring of a focused one.
        <Reveal open={editing} className="-mx-1">
          <div className="flex flex-wrap gap-3 px-1 pb-1 pt-3">
            {sorted.map((s, i) => (
              // By position: every save gives the stages new ids, and the card
              // a pin was pressed on has to stay to keep the focus.
              <CrewCard
                key={s.position}
                stage={s}
                index={i}
                model={overrides[s.position] ?? s.agentModel}
                managed={managed}
                byDefault={defaultEffort(s, overrides[s.position] ?? s.agentModel)}
                escalatedByDefault={escalatedClaudeDefaultEffort(s, overrides[s.position] ?? s.agentModel, managed, cliVersion)}
                mcpWithheld={mcpWithheld?.(s, overrides[s.position] ?? s.agentModel) ?? null}
                onModel={(m) => onOverride(s.position, m)}
                onPin={pinFor(s.position)}
              />
            ))}
          </div>
        </Reveal>
      )}
    </div>
  );
}

function CrewCard({
  stage,
  index,
  model,
  managed,
  byDefault,
  escalatedByDefault,
  mcpWithheld,
  onModel,
  onPin,
}: {
  stage: PipelineStage;
  index: number;
  model: string;
  managed: ManagedClaudeEffort | null;
  /** The level Claude Code starts this stage at when it states none, when worth
   *  saying (#1895). */
  byDefault: Effort | null;
  /** The same for its retry, when only that is left to Claude Code. */
  escalatedByDefault: Effort | null;
  /** The MCP servers this stage goes without, as a line (#2044), or null. */
  mcpWithheld: string | null;
  onModel: (m: string) => void;
  onPin?: (level: Effort) => Promise<boolean>;
}) {
  const [pinning, setPinning] = useState(false);
  // After a pin the focus goes to the card; its next control is the model.
  const card = useRef<HTMLDivElement>(null);
  const pinned = usePinFocus(byDefault, () => card.current);
  const Icon = iconForRole(stage.role);
  const cliManaged = stage.substrate === "cli";
  // `!stage.tools` covers both null (archetype default = all) and a legacy row
  // that never carried the column.
  const granted = (toolId: string) => cliManaged || !stage.tools || stage.tools.includes(toolId);
  const looping = stage.loopTargetPosition !== null;
  const escLabel = escalationLabel(stage, model);
  const { effort, note } = stageEffort(stage, model, managed);

  return (
    <div
      ref={card}
      role="group"
      aria-label={stageTitle(stage)}
      tabIndex={-1}
      className={`octo-rise-in flex w-[210px] shrink-0 flex-col gap-2.5 rounded-pop border border-octo-hairline-soft bg-octo-panel px-3.5 py-3 shadow-[var(--lift-soft)] ${FOCUS_RING}`}
      style={{ animationDelay: `calc(${Math.min(index, 8)} * var(--stagger-step))` }}
    >
      <div className="flex items-center gap-2">
        <span className="text-octo-mute" title={stage.role.replace(/_/g, " ")}>
          <Icon size={14} strokeWidth={1.75} aria-hidden />
        </span>
        <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-octo-ivory" title={stageTitle(stage)}>
          {stageTitle(stage)}
        </span>
        <span className="font-mono text-[10px] text-octo-mute">{index + 1}</span>
      </div>

      {/* Model chip — clicking it tunes the crew right on the pipeline.
          CLI stages accept Anthropic (Claude Code) AND OpenAI (Codex CLI)
          models — the model selects the CLI dialect (B6). */}
      <ModelPicker
        activeModel={model}
        onSelectModel={onModel}
        allowedProviders={cliManaged ? ["anthropic", "openai"] : undefined}
      />

      <div className="flex items-center gap-2">
        <span
          className={`rounded-control px-1.5 py-0.5 font-mono text-[10.5px] ${
            cliManaged
              ? "bg-[var(--state-purple-ghost)] text-octo-state-purple"
              : "bg-[var(--state-blue-ghost)] text-octo-state-blue"
          }`}
        >
          {stage.substrate}
        </span>
        {effort && (
          <span
            className="rounded-control bg-octo-panel-2 px-1.5 py-0.5 font-mono text-[10.5px] text-octo-sage"
            title={note ?? "Reasoning effort for this stage"}
          >
            {effort}
          </span>
        )}
        {escLabel && (
          <span
            className="rounded-control bg-octo-panel-2 px-1.5 py-0.5 font-mono text-[10.5px] text-octo-sage"
            title={`Escalates to ${stage.escalateModel ?? "higher effort"} if this stage fails`}
          >
            <ArrowUp size={10} aria-hidden className="inline align-[-1px]" /> {escLabel}
          </span>
        )}
        <span
          className="flex items-center gap-1"
          title={cliManaged ? "Managed by the CLI agent" : `Tools: ${TOOLS.filter((t) => granted(t.id)).map((t) => t.label).join(" · ") || "none"}`}
        >
          {TOOLS.map((t) => (
            <span
              key={t.id}
              className={`h-1.5 w-1.5 rounded-full ${granted(t.id) ? "bg-octo-sage" : "border border-octo-hairline"}`}
            />
          ))}
        </span>
        <span className="ml-auto flex items-center gap-2 font-mono text-[10.5px]">
          {stage.checkpoint && (
            <span className="text-octo-brass" title="Pauses for your approval">⟜ gate</span>
          )}
          {looping && (
            <span className="text-octo-brass" title={`Loops back up to ×${stage.loopMaxIterations}`}>
              ⟲ ×{stage.loopMaxIterations}
            </span>
          )}
        </span>
      </div>

      {note && (
        <span className="octo-fade-in text-[12px] leading-snug text-octo-mute" data-tour="direct-launcher-managed-effort">
          {note}
        </span>
      )}
      {byDefault && (
        <div className="octo-fade-in flex flex-col items-start gap-0.5" data-tour="direct-launcher-default-effort">
          <span className="text-[12px] leading-snug text-octo-mute">{claudeDefaultEffortNote(byDefault)}</span>
          {onPin && (
            <Button
              variant="quiet"
              size="sm"
              tour={tourId("direct-launcher-pin-effort")}
              title={pinEffortTitle(byDefault)}
              disabledReason={pinning ? "Saving…" : null}
              onClick={() => {
                setPinning(true);
                pinned.current = true;
                void onPin(byDefault).then((saved) => {
                  if (!saved) pinned.current = false;
                  setPinning(false);
                });
              }}
              className="-ml-2"
            >
              Pin {byDefault}
            </Button>
          )}
        </div>
      )}
      {escalatedByDefault && (
        <span
          className="octo-fade-in text-[12px] leading-snug text-octo-mute"
          title="Set it in the builder, under Escalate on failure"
        >
          {escalatedDefaultEffortNote(escalatedByDefault)}
        </span>
      )}
      {mcpWithheld && (
        <span className="octo-fade-in text-[12px] leading-snug text-octo-mute" data-testid="crew-card-mcp-withheld">
          {mcpWithheld}
        </span>
      )}
    </div>
  );
}
