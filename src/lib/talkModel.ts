// Talk's starting model (#2042): one the person can run. Talk calls a
// provider's API itself, so it runs on a provider with a key saved in
// Octopush, Ollama on this Mac, or a server the person added; a Claude Code
// or Codex sign-in runs crews, not Talk. Pure, so the choice is tested.
import type { ConnectionCandidate, ConnectionId, Connections } from "./ipc";
import type { ProviderConfig } from "./types";
import { PROVIDER_DEFAULT_MODEL } from "./helperModelIds";
import { AUTO_MODEL } from "./policy";

/** localStorage: the model the person last picked for Talk. */
export const TALK_MODEL_KEY = "octopush.talk.model";

export function loadTalkPick(): string | null {
  try {
    return localStorage.getItem(TALK_MODEL_KEY)?.trim() || null;
  } catch {
    return null;
  }
}

export function saveTalkPick(model: string): void {
  try {
    localStorage.setItem(TALK_MODEL_KEY, model);
  } catch {
    // No storage: the pick lasts until the app closes.
  }
}

/** The provider each builtin key connection stores a key for. */
const KEY_PROVIDER: Partial<Record<ConnectionId, string>> = {
  "anthropic-key": "anthropic",
  "openai-key": "openai",
  "deepseek-key": "deepseek",
};

/** The provider a connection runs on, for the active one's turn first. */
const CONNECTION_PROVIDER: Partial<Record<ConnectionId, string>> = {
  ...KEY_PROVIDER,
  "claude-code": "anthropic",
  codex: "openai",
  ollama: "ollama",
};

const PROVIDER_ORDER = ["anthropic", "openai", "deepseek", "ollama"];

function candidate(report: Connections, id: ConnectionId): ConnectionCandidate | undefined {
  for (const row of report.providers) {
    const c = row.candidates.find((x) => x.id === id);
    if (c) return c;
  }
  return undefined;
}

/** The providers Talk can run on, each with the models it can run there, in
 *  the catalog's order. Empty: nothing Talk can use is connected. `chosen`:
 *  models the person chose (the conversation's, their pick), which count on
 *  an Ollama detection couldn't read when the catalog knows their base. */
export function talkProviders(
  report: Connections,
  providers: ProviderConfig[],
  chosen: readonly (string | null)[] = [],
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const catalog = (name: string) => providers.find((p) => p.name === name && p.enabled)?.models ?? [];
  const add = (name: string, models: string[]) => {
    if (models.length > 0) out.set(name, models);
  };
  for (const [id, name] of Object.entries(KEY_PROVIDER)) {
    if (candidate(report, id as ConnectionId)?.state === "ready") add(name, catalog(name).map((m) => m.id));
  }
  const ollama = candidate(report, "ollama");
  const ollamaIds = catalog("ollama").map((m) => m.id);
  if (ollama?.state === "detected" || ollama?.state === "ready") {
    // Only what Ollama has pulled, when it said; a model it lacks can't answer.
    add("ollama", ollama.models ? pulledInCatalog(ollama.models, ollamaIds) : ollamaIds);
  } else if (ollama && (ollama.timedOut || ollama.foundBy === null)) {
    // Not read: `/api/tags` didn't answer in time, or Ollama is never asked
    // (its URL isn't on this Mac). Talk runs it with no key, so it may well
    // answer: every model the catalog lists counts, and a tagged one chosen.
    const active = report.active?.id === "ollama" ? report.active.model : null;
    const tagged = [active, ...chosen].filter(
      (m): m is string => !!m && m.includes(":") && ollamaIds.includes(m.slice(0, m.indexOf(":"))),
    );
    add("ollama", [...new Set([...ollamaIds, ...tagged])]);
  }
  // Detection names one server the person added (the chosen model's, else the
  // first by name), but each enabled one with a key or on this Mac runs, and
  // the report doesn't say which have a key: with one that runs, every
  // enabled added server counts, the named one first.
  const compatible = candidate(report, "compatible");
  if (compatible?.state === "ready" && compatible.detail) {
    const named = compatible.detail;
    add(named, catalog(named).map((m) => m.id));
    for (const p of providers) {
      if (p.enabled && p.name !== named && !PROVIDER_ORDER.includes(p.name)) add(p.name, p.models.map((m) => m.id));
    }
  }
  return out;
}

/** The models Ollama has pulled that the catalog knows, as Talk names them,
 *  in the catalog's order. Ollama lists tagged names (`llama3.3:latest`,
 *  `qwen2.5-coder:7b`); the backend resolves a tagged name to its untagged
 *  catalog entry (`normalize_model_id`) and sends the name as given, so a
 *  `:latest` pull runs as the catalog id and any other tag keeps its own. */
export function pulledInCatalog(pulled: string[], catalogIds: string[]): string[] {
  const out: string[] = [];
  for (const id of catalogIds) {
    for (const name of pulled) {
      const colon = name.indexOf(":");
      if ((colon < 0 ? name : name.slice(0, colon)) !== id) continue;
      const tag = colon < 0 ? "latest" : name.slice(colon + 1);
      const asTalk = tag === "latest" ? id : name;
      if (!out.includes(asTalk)) out.push(asTalk);
    }
  }
  return out;
}

/** Whether Talk can run `model` on what is connected. */
export function canRunInTalk(model: string, runnable: Map<string, string[]>): boolean {
  if (model === AUTO_MODEL) return runnable.size > 0;
  for (const models of runnable.values()) if (models.includes(model)) return true;
  return false;
}

export interface TalkStart {
  /** The model the shown conversation's last turn ran on, if it has one. */
  conversation: string | null;
  /** The model the person last picked for Talk. */
  picked: string | null;
  /** Talk's own default (the review tier). */
  fallback: string;
  report: Connections;
  providers: ProviderConfig[];
}

/**
 * The model Talk starts on: the conversation's own, else the one the person
 * picked last, else Talk's default, each only when it can run; else the
 * default of a connected provider, the active connection's first. Null when
 * nothing Talk can run on is connected. A conversation keeps its model while
 * that can run; one the person runs on Auto stays on Auto.
 */
export function talkStartModel(s: TalkStart): string | null {
  const runnable = talkProviders(s.report, s.providers, [s.conversation, s.picked]);
  if (runnable.size === 0) return null;
  if (s.picked === AUTO_MODEL) return AUTO_MODEL;
  for (const m of [s.conversation, s.picked, s.fallback]) if (m && canRunInTalk(m, runnable)) return m;
  const active = s.report.active;
  const activeProvider = active
    ? active.id === "compatible"
      ? candidate(s.report, "compatible")?.detail ?? null
      : CONNECTION_PROVIDER[active.id] ?? null
    : null;
  const order = [activeProvider, ...PROVIDER_ORDER, ...runnable.keys()].filter((p): p is string => !!p);
  for (const name of order) {
    const models = runnable.get(name);
    if (!models) continue;
    // A single-model connection (Ollama, a server the person added) runs the
    // model they chose for it.
    if (name === activeProvider && active?.model && models.includes(active.model)) return active.model;
    const preferred = PROVIDER_DEFAULT_MODEL[name];
    if (preferred && models.includes(preferred)) return preferred;
    const withTools = s.providers.find((p) => p.name === name)?.models.find((m) => m.supportsTools && models.includes(m.id));
    return withTools?.id ?? models[0];
  }
  return null;
}

/** What Talk says with nothing to run on: what to connect. A CLI sign-in is
 *  named, since it can look like enough; so is a running Ollama, with why
 *  none of its models can answer. */
export function connectHint(report: Connections | null): string {
  const ollama = report ? candidate(report, "ollama") : undefined;
  if (ollama?.state === "detected" || ollama?.state === "ready") {
    return ollama.models?.length
      ? "Ollama is running, but none of the models it has pulled is one Talk knows. Pull one listed in Settings › Models, or add yours there."
      : "Ollama is running with no model pulled. Pull one listed in Settings › Models, or add an Anthropic, OpenAI or DeepSeek key.";
  }
  const cli = report?.active?.id === "claude-code" ? "Claude Code" : report?.active?.id === "codex" ? "Codex" : null;
  const what = "Add an Anthropic, OpenAI or DeepSeek key, or run a model in Ollama.";
  return cli
    ? `Talk calls a model's API itself, so your ${cli} sign-in can't run it. ${what}`
    : `Nothing Talk can run on is connected. ${what}`;
}
