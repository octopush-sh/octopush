import { describe, expect, it } from "vitest";
import routerRs from "../../src-tauri/src/provider_router.rs?raw";
import type { ActiveConnection, ConnectionCandidate, ConnectionId, Connections } from "./ipc";
import type { ModelInfo, ProviderConfig } from "./types";
import { HELPER_MODEL_FALLBACK, PROVIDER_DEFAULT_MODEL } from "./helperModelIds";
import { connectHint, talkProviders, talkStartModel, type TalkStart } from "./talkModel";

function model(id: string, supportsTools = true): ModelInfo {
  return {
    id,
    displayName: id,
    inputCostPerM: 1,
    outputCostPerM: 1,
    cacheReadCostPerM: 0,
    cacheCreationCostPerM: 0,
    maxContext: 200_000,
    supportsVision: false,
    supportsTools,
  };
}

function provider(name: string, ids: string[], local = false): ProviderConfig {
  return { name, apiBase: "", apiKeyEnv: "", models: ids.map((id) => model(id)), enabled: true, protocol: "openai-compatible", local };
}

const CATALOG: ProviderConfig[] = [
  provider("anthropic", ["claude-fable-5-2", "claude-sonnet-5-5", "claude-haiku-5-5"]),
  provider("openai", ["gpt-6.2-astra", "gpt-6.1-terra", "gpt-4o-mini"]),
  provider("deepseek", ["deepseek-chat", "deepseek-reasoner"]),
  provider("ollama", ["llama3.3", "qwen2.5-coder", "deepseek-r1"], true),
];

type Found = Partial<Record<ConnectionId, Partial<ConnectionCandidate>>>;

/** A detection report: every connection absent but those in `found`. Ollama
 *  was asked and didn't answer, as detection reads it when it isn't running. */
function report(found: Found, active: ActiveConnection | null = null): Connections {
  const c = (id: ConnectionId): ConnectionCandidate => ({
    id,
    state: "absent",
    detail: null,
    source: null,
    foundBy: id === "ollama" ? "GET http://localhost:11434/api/tags" : null,
    unattendedCapable: false,
    updateTo: null,
    timedOut: false,
    models: null,
    ...found[id],
  });
  return {
    providers: [
      { provider: "claude", label: "Claude", other: false, candidates: [c("claude-code"), c("anthropic-key")] },
      { provider: "openai", label: "OpenAI", other: false, candidates: [c("codex"), c("openai-key")] },
      { provider: "ollama", label: "Ollama", other: true, candidates: [c("ollama")] },
      { provider: "deepseek", label: "DeepSeek", other: true, candidates: [c("deepseek-key")] },
      { provider: "compatible", label: "OpenAI-compatible", other: true, candidates: [c("compatible")] },
    ],
    active,
    git: "found",
  };
}

const key = (id: ConnectionId): ActiveConnection => ({ id, model: null, unattendedCapable: true });

function start(r: Connections, over: Partial<TalkStart> = {}): string | null {
  return talkStartModel({
    conversation: null,
    picked: null,
    fallback: HELPER_MODEL_FALLBACK.review,
    report: r,
    providers: CATALOG,
    ...over,
  });
}

describe("Talk's starting model (#2042)", () => {
  it("only OpenAI: OpenAI's default, never the Claude default", () => {
    expect(start(report({ "openai-key": { state: "ready" } }, key("openai-key")))).toBe("gpt-6.1-terra");
  });

  it("only DeepSeek: DeepSeek's default", () => {
    expect(start(report({ "deepseek-key": { state: "ready" } }, key("deepseek-key")))).toBe("deepseek-chat");
  });

  it("only Ollama: a model it has pulled, the one chosen for the connection first", () => {
    const ollama = { state: "detected" as const, models: ["llama3.3", "deepseek-r1"] };
    // qwen2.5-coder, the table's, isn't pulled: the first pulled one in the catalog.
    expect(start(report({ ollama }))).toBe("llama3.3");
    expect(start(report({ ollama }, { id: "ollama", model: "deepseek-r1", unattendedCapable: true }))).toBe("deepseek-r1");
    expect(start(report({ ollama: { ...ollama, models: ["qwen2.5-coder", "llama3.3"] } }))).toBe("qwen2.5-coder");
  });

  it("only Ollama, with the tagged names /api/tags lists, not the active connection", () => {
    // `:latest` runs as the catalog id; another tag keeps its own name, which
    // the backend resolves to the catalog entry and sends to Ollama as is.
    const latest = report({ ollama: { state: "detected", models: ["llama3.3:latest"] } }, key("openai-key"));
    expect(talkProviders(latest, CATALOG).get("ollama")).toEqual(["llama3.3"]);
    expect(start(latest)).toBe("llama3.3");
    const sized = report({ ollama: { state: "ready", models: ["qwen2.5-coder:7b"] } });
    expect(start(sized)).toBe("qwen2.5-coder:7b");
    // Untagged `qwen2.5-coder` asks Ollama for `:latest`, which isn't pulled.
    expect(start(sized, { picked: "qwen2.5-coder" })).toBe("qwen2.5-coder:7b");
    expect(start(sized, { picked: "qwen2.5-coder:7b" })).toBe("qwen2.5-coder:7b");
    const chosen = { id: "ollama" as const, model: "qwen2.5-coder:7b", unattendedCapable: true };
    expect(start(report({ ollama: { state: "ready", models: ["llama3.3:latest", "qwen2.5-coder:7b"] } }, chosen))).toBe(
      "qwen2.5-coder:7b",
    );
  });

  it("Ollama running with nothing Talk knows: the hint says so, not that nothing is connected", () => {
    const unknown = report({ ollama: { state: "detected", models: ["phi4:latest"] } });
    expect(start(unknown)).toBeNull();
    expect(connectHint(unknown)).toContain("Ollama is running, but none of the models it has pulled");
    const empty = report({ ollama: { state: "ready", models: [] } });
    expect(start(empty)).toBeNull();
    expect(connectHint(empty)).toContain("Ollama is running with no model pulled");
    expect(connectHint(empty)).not.toContain("Nothing Talk can run on");
  });

  it("a Claude plan and no key: nothing Talk can run on", () => {
    const r = report({ "claude-code": { state: "detected" } }, { id: "claude-code", model: null, unattendedCapable: false });
    expect(talkProviders(r, CATALOG).size).toBe(0);
    expect(start(r)).toBeNull();
    expect(connectHint(r)).toContain("your Claude Code sign-in can't run it");
    // A key in the environment, not yet copied in, isn't one Talk can use.
    expect(start(report({ "anthropic-key": { state: "detected" } }))).toBeNull();
  });

  it("two providers, with the default's connected: the default", () => {
    const r = report({ "openai-key": { state: "ready" }, "anthropic-key": { state: "ready" } }, key("openai-key"));
    expect(start(r)).toBe("claude-sonnet-5-5");
  });

  it("two providers, neither the default's: the active connection's", () => {
    const found: Found = { "openai-key": { state: "ready" }, "deepseek-key": { state: "ready" } };
    expect(start(report(found, key("deepseek-key")))).toBe("deepseek-chat");
    expect(start(report(found))).toBe("gpt-6.1-terra");
  });

  it("nothing connected: null, and the hint says what to connect", () => {
    expect(start(report({}))).toBeNull();
    expect(start(report({}), { picked: "gpt-4o-mini", conversation: "claude-sonnet-5-5" })).toBeNull();
    expect(connectHint(report({}))).toBe(
      "Nothing Talk can run on is connected. Add an Anthropic, OpenAI or DeepSeek key, or run a model in Ollama.",
    );
  });

  it("an old conversation keeps its own model, while that can run", () => {
    const r = report({ "openai-key": { state: "ready" } }, key("openai-key"));
    expect(start(r, { conversation: "gpt-6.2-astra", picked: "gpt-4o-mini" })).toBe("gpt-6.2-astra");
    // Its Anthropic key is gone: the pick, else OpenAI's default, not the missing-key error.
    expect(start(r, { conversation: "claude-haiku-5-5", picked: "gpt-4o-mini" })).toBe("gpt-4o-mini");
    expect(start(r, { conversation: "claude-haiku-5-5" })).toBe("gpt-6.1-terra");
  });

  it("an Ollama detection couldn't read is not 'nothing connected'", () => {
    // `/api/tags` timed out, or Ollama's URL isn't on this Mac so it is never asked.
    for (const ollama of [
      { timedOut: true, foundBy: "GET http://localhost:11434/api/tags" },
      { foundBy: null },
    ]) {
      const r = report({ ollama });
      expect(talkProviders(r, CATALOG).get("ollama")).toEqual(["llama3.3", "qwen2.5-coder", "deepseek-r1"]);
      expect(start(r)).toBe("qwen2.5-coder");
      expect(start(r, { picked: "llama3.3" })).toBe("llama3.3");
      // A tagged model the person ran stays: what is pulled isn't known.
      expect(start(r, { conversation: "qwen2.5-coder:14b" })).toBe("qwen2.5-coder:14b");
      const chosen = { id: "ollama" as const, model: "llama3.3:70b", unattendedCapable: true };
      expect(start(report({ ollama }, chosen))).toBe("llama3.3:70b");
    }
    // Off in the catalog: never asked, and nothing Talk can run on.
    const off = CATALOG.map((p) => (p.name === "ollama" ? { ...p, enabled: false } : p));
    expect(start(report({ ollama: { foundBy: null } }), { providers: off })).toBeNull();
  });

  it("the model picked last, when it can run; Auto stays Auto", () => {
    const r = report({ "openai-key": { state: "ready" }, "anthropic-key": { state: "ready" } });
    expect(start(r, { picked: "gpt-4o-mini" })).toBe("gpt-4o-mini");
    expect(start(report({ "openai-key": { state: "ready" } }), { picked: "claude-haiku-5-5" })).toBe("gpt-6.1-terra");
    expect(start(r, { picked: "auto", conversation: "claude-fable-5-2" })).toBe("auto");
  });

  it("a server the person added: the model chosen for it", () => {
    const providers = [...CATALOG, provider("lm-studio", ["qwen3-coder", "phi-5"], true)];
    const r = report({ compatible: { state: "ready", detail: "lm-studio" } }, { id: "compatible", model: "phi-5", unattendedCapable: true });
    expect(start(r, { providers })).toBe("phi-5");
  });

  it("two servers the person added: a pick on either can run", () => {
    // Detection names only the first by name; the pick is on the second.
    const providers = [...CATALOG, provider("lm-studio", ["qwen3-coder"], true), provider("zz-gateway", ["my-model"])];
    const r = report({ compatible: { state: "ready", detail: "lm-studio" } });
    expect(talkProviders(r, providers).get("zz-gateway")).toEqual(["my-model"]);
    expect(start(r, { providers, picked: "my-model" })).toBe("my-model");
    expect(start(r, { providers, conversation: "my-model" })).toBe("my-model");
    // With no pick, the one detection named.
    expect(start(r, { providers })).toBe("qwen3-coder");
    // None of them runs (no key, none on this Mac): none counts.
    expect(start(report({}), { providers, picked: "my-model" })).toBeNull();
  });

  it("each provider's default is one of its builtin models", () => {
    const builtins = routerRs.slice(routerRs.indexOf("fn builtin_providers()"));
    for (const [name, id] of Object.entries(PROVIDER_DEFAULT_MODEL)) {
      // The provider's entry: from its name to the next entry or the fn's end.
      const block = builtins.split(`name: "${name}".into(),`)[1]?.split(/map\.insert\(|\n\}\n/)[0] ?? "";
      expect(block, `${name} → ${id}`).toContain(`id: "${id}".into()`);
    }
  });
});
