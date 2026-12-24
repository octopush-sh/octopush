import { memo } from "react";
import { Handle, Position, type NodeProps } from "@xyflow/react";
import { X, AlertTriangle, ArrowUp, Columns2 } from "lucide-react";
import { archetypeFor, stageLabel, TOOLS, type StageNode as StageNodeT } from "./graph";
import { iconForRole } from "../../lib/roleIcons";
import { shortModel } from "../../lib/modelLabel";
import { effortApplies } from "../../lib/claudeCli";
import { useBuilder } from "./BuilderContext";

const BESIDE_TITLE = "Side by side: may run while another stage writes";

/** A stage on the builder's canvas (Atelier, refined, #1352 PR 8): a small
 *  `panel` card (10px) with the soft lift, its name in sans, its meta in
 *  mono. The selected node takes the brass-dim edge and its icon turns brass:
 *  there is no beacon in an editor, brass marks the chosen thing only. */
function StageNodeImpl({ id, data, selected }: NodeProps<StageNodeT>) {
  const a = archetypeFor(data.role);
  const Icon = iconForRole(data.role);
  const { validation, onRemove, canRemove } = useBuilder();
  const issue = validation[id];
  const caution = [issue?.warning, issue?.turn].filter(Boolean).join("\n");

  // Ring priority: error > selected > warning > resting.
  const ring = issue?.error
    ? "border-octo-rouge shadow-[var(--lift-soft)]"
    : selected
      ? "border-[var(--brass-dim)] shadow-[0_0_0_3px_var(--brass-ghost)]"
      : caution
        ? "border-octo-warning shadow-[var(--lift-soft)]"
        : "border-octo-hairline-soft shadow-[var(--lift-soft)]";

  // The CLI agent manages its own tools, so the allowlist doesn't apply there —
  // show it as "managed" rather than implying a restriction we don't enforce.
  const cliManaged = data.substrate === "cli";
  // Effort reaches the API and both CLIs (Claude Code `--effort`, Codex `-c`).
  const showEffort = effortApplies(data.substrate, data.agentModel);
  // Escalation policy hint: the model swap applies to both substrates; the
  // effort-only bump follows the same rule as the base effort pill.
  const escLabel = data.escalateModel
    ? shortModel(data.escalateModel)
    : showEffort && data.escalateEffort
      ? data.escalateEffort
      : null;
  const granted = (toolId: string) => cliManaged || data.tools === null || data.tools.includes(toolId);
  const toolSummary = cliManaged
    ? "Managed by the CLI agent"
    : data.tools === null
      ? "All tools"
      : TOOLS.filter((t) => granted(t.id)).map((t) => t.label).join(" · ") || "No tools";

  return (
    <div
      className={`group octo-rise-in relative w-[228px] rounded-pop border bg-octo-panel px-3 py-2.5 transition-[border-color,box-shadow] duration-[var(--dur-quick)] ease-[var(--ease-octo)] ${ring}`}
    >
      {/* Inputs arrive at the top; the stage's output leaves from the bottom. */}
      <Handle type="target" position={Position.Top} className="octo-flow-handle" title="Inputs from upstream stages" />
      <Handle type="source" position={Position.Bottom} className="octo-flow-handle" title="Feeds downstream stages" />

      <div className="flex items-start gap-2">
        {data.checkpoint && (
          <span className="mt-0.5 shrink-0 font-mono text-[12px] leading-none text-octo-brass" title="Pauses for your approval">
            ⟜
          </span>
        )}
        <span className={`mt-0.5 transition-colors duration-[var(--dur-quick)] ${selected ? "text-octo-brass" : "text-octo-mute"}`} title={a.label}>
          <Icon size={14} strokeWidth={1.75} />
        </span>
        <div className="min-w-0 flex-1">
          <p className="m-0 truncate text-[13px] font-semibold leading-tight text-octo-ivory" title={stageLabel(data)}>
            {stageLabel(data)}
          </p>
          <p className="m-0 mt-1 truncate font-mono text-[10.5px] text-octo-mute">
            {a.label.toLowerCase()} · {shortModel(data.agentModel)}
            {data.effort && showEffort && <span className="text-octo-sage"> · {data.effort}</span>}
            {escLabel && (
              <span
                className="text-octo-sage"
                title={`Escalates to ${data.escalateModel ?? "higher effort"} on failure`}
              >
                {" · "}
                <ArrowUp size={10} strokeWidth={1.75} aria-hidden className="inline align-[-1px]" /> {escLabel}
              </span>
            )}
          </p>
        </div>
        {canRemove && (
          <button
            type="button"
            aria-label={`Remove ${stageLabel(data)}`}
            title="Remove stage"
            // nodrag keeps a click on the X from starting a node drag.
            className="nodrag pointer-events-auto -mr-1.5 -mt-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-control text-octo-mute opacity-0 transition-[color,opacity,background-color] duration-[var(--dur-quick)] hover:bg-octo-panel-2 hover:text-octo-rouge focus:opacity-100 focus-visible:outline-[1.5px] focus-visible:outline-offset-[-1.5px] focus-visible:outline-octo-brass group-hover:opacity-100"
            onClick={(e) => {
              e.stopPropagation();
              onRemove(id);
            }}
          >
            <X size={13} aria-hidden />
          </button>
        )}
      </div>

      <div className="mt-2 flex items-center gap-2">
        {/* The substrate: plain mono in its state ink, no pill (#1352). */}
        <span
          className={`font-mono text-[10.5px] ${data.substrate === "cli" ? "text-octo-state-purple" : "text-octo-state-blue"}`}
          title={data.substrate === "cli" ? "Runs on a CLI agent in the worktree" : "Runs on the API"}
        >
          {data.substrate}
        </span>
        {/* Tool dots */}
        <span className="flex items-center gap-1" title={`Tools: ${toolSummary}`}>
          {TOOLS.map((t) => (
            <span
              key={t.id}
              className={`h-1.5 w-1.5 rounded-full ${granted(t.id) ? "bg-octo-sage" : "border border-octo-hairline"}`}
            />
          ))}
        </span>
        {/* The author's word that it may run beside another writer (#1944). */}
        {data.parallelSafe && !a.ships && (
          <span className="text-octo-mute" role="img" title={BESIDE_TITLE} aria-label={BESIDE_TITLE}>
            <Columns2 size={11} strokeWidth={1.75} aria-hidden />
          </span>
        )}
        {/* Right cluster — the validation marker; the gate mark lives in the
            header now. The icon's tooltip names the cause; selecting the node
            shows it in full in the inspector. */}
        <span className="ml-auto flex items-center gap-2">
          {issue?.error ? (
            <span className="text-octo-rouge" title={issue.error} aria-label={issue.error}>
              <AlertTriangle size={11} strokeWidth={1.75} />
            </span>
          ) : caution ? (
            <span className="text-octo-warning" title={caution} aria-label={caution}>
              <AlertTriangle size={11} strokeWidth={1.75} />
            </span>
          ) : null}
        </span>
      </div>
    </div>
  );
}

export const StageNode = memo(StageNodeImpl);
