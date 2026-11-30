// The Welcome desk (#1341): the genesis block's three ways to begin and the
// copy each one sets. Pure; the block itself is `components/GenesisPrompt.tsx`.
import type { ActiveConnection, ConnectionId, Connections } from "./ipc";
import { CLI_LABEL, connectionName, isCli, PROVIDER_LABEL, STEP_BY_STEP_TITLE } from "./connections";
import { shortModel } from "./modelLabel";
import type { PromiseKind } from "./promise";

/** How to begin: a crew that builds on its own (a First build), a crew that
 *  stops at each gate, or one model to talk it over with first. */
export type GenesisMode = "own" | "gates" | "talk";

/** The modes, in the order the radiogroup shows them. */
export const GENESIS_MODES: readonly GenesisMode[] = ["own", "gates", "talk"];

/** The radiogroup's accessible name. */
export const MODES_LABEL = "How to begin";

export const MODE_LABEL: Record<GenesisMode, string> = {
  own: "A crew, on its own",
  gates: "Step by step",
  talk: "Think it through",
};

/** The CTA's phrase in each mode. */
export const MODE_CTA: Record<GenesisMode, string> = {
  own: "Set a crew on it",
  gates: "Begin step by step",
  talk: "Think it through",
};

/** The prompt's placeholder in each mode (a template's question replaces it). */
export const MODE_PLACEHOLDER: Record<GenesisMode, string> = {
  own: "What shall we build?",
  gates: "What shall we build, step by step?",
  talk: "What do you want to think through?",
};

/** The helper line under the modes. */
export const HINT_OWN = "A crew builds a first working slice on its own. You decide at the end.";
/** The same, once a template says how it ends (the chip carries its end). */
export const HINT_OWN_TEMPLATE = "A crew builds it on its own. You decide at the end.";
export const HINT_GATES = "The crew stops at each step for your word.";
export const HINT_TALK = "Talk it over with one model before anything is built.";
/** With nothing connected. */
export const HINT_CONNECT = "Connect a model to begin.";
/** Why a CLI sign-in goes step by step; **Add an API key** sits beside it. */
export const HINT_CLI = "With a CLI sign-in, the crew stops at each step for your word.";
/** The action beside `HINT_CLI`: opens the connect panel. */
export const ADD_AN_API_KEY = "Add an API key";

/** Why "A crew, on its own" can't be chosen on this connection. */
export const OWN_NEEDS_PRICES = "Needs models Octopush can price, to hold a budget";
export const OWN_NO_CREW = "This version's crews build step by step";
/** Why "Think it through" can't be chosen on a CLI sign-in. */
export const TALK_NEEDS_API = "Needs an API key or a local model";

/** Why the mode `mode` is off for the promise `kind` on `active`, or null
 *  when it can be chosen. With nothing connected every mode can be chosen:
 *  what this Mac can do isn't known yet, and the click only connects. */
export function modeOff(mode: GenesisMode, active: ActiveConnection | null, kind: PromiseKind | null): string | null {
  if (!active) return null;
  if (mode === "own" && kind !== "first_build") {
    return kind === "cli" ? STEP_BY_STEP_TITLE : kind === "unpriced" ? OWN_NEEDS_PRICES : OWN_NO_CREW;
  }
  if (mode === "talk" && isCli(active.id)) return TALK_NEEDS_API;
  return null;
}

/** The mode in effect: the chosen one, or step by step when this connection
 *  can't do it. */
export function effectiveMode(mode: GenesisMode, active: ActiveConnection | null, kind: PromiseKind | null): GenesisMode {
  return modeOff(mode, active, kind) ? "gates" : mode;
}

/** A connection as the **Runs on** popover lists it. */
export function connectionOption(id: ConnectionId, active: ActiveConnection | null, report: Connections | null): string {
  if (isCli(id)) return `${CLI_LABEL[id]} · your sign-in`;
  if (id === "anthropic-key") return `${PROVIDER_LABEL.anthropic} · API key`;
  if (id === "openai-key") return `${PROVIDER_LABEL.openai} · API key`;
  if (id === "deepseek-key") return `${PROVIDER_LABEL.deepseek} · API key`;
  return active && active.id === id ? connectionName(active, report) : id === "ollama" ? "Ollama, on this Mac" : "your provider";
}

/** What a connection can do, under its name in the popover. */
export function connectionAbility(unattendedCapable: boolean): string {
  return unattendedCapable ? "Can build on its own." : "Step by step, at each gate.";
}

/** The **Runs on** fact's value: the CLI, the model picked, or the key. */
export function runsOnValue(active: ActiveConnection, report: Connections | null, model: string | null): string {
  if (isCli(active.id)) return CLI_LABEL[active.id];
  if (model) return shortModel(model);
  if (active.id === "anthropic-key") return `${PROVIDER_LABEL.anthropic} key`;
  if (active.id === "openai-key") return `${PROVIDER_LABEL.openai} key`;
  if (active.id === "deepseek-key") return `${PROVIDER_LABEL.deepseek} key`;
  return connectionName(active, report);
}

/** The budget slider's range and step, in dollars. A typed amount may be
 *  larger; the slider then rests at its end. */
export const BUDGET_SLIDER = { min: 0.25, max: 5, step: 0.25 } as const;
