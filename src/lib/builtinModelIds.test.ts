/** The Settings › Models mirror of the backend's rule for builtin ids (#1337). */
import { describe, expect, it } from "vitest";
import { builtinRival, withRoute } from "./builtinModelIds";
import type { ModelInfo, ProviderConfig } from "./types";

const model = (id: string): ModelInfo => ({
  id, displayName: id, inputCostPerM: 1, outputCostPerM: 1, cacheReadCostPerM: 0, cacheCreationCostPerM: 0,
  maxContext: 1000, supportsVision: false, supportsTools: true,
});
const provider = (name: string, ids: string[], extra: Partial<ProviderConfig> = {}): ProviderConfig => ({
  name, apiBase: "https://x", apiKeyEnv: "", enabled: true, protocol: "openai-compatible", local: false, models: ids.map(model), ...extra,
});
const defaults = [provider("openai", ["gpt-4o"])];

describe("builtinRival", () => {
  it("names the builtin that ships the id, and whether the user sends it here", () => {
    const gw = provider("corp-gateway", ["gpt-4o", "house-model"]);
    expect(builtinRival([gw, defaults[0]], defaults, "corp-gateway", "gpt-4o")).toEqual({ owner: "openai", routed: false });
    expect(builtinRival([gw, defaults[0]], defaults, "corp-gateway", "house-model")).toBeNull();
    const routed = withRoute(gw, "gpt-4o", true);
    expect(builtinRival([routed, defaults[0]], defaults, "corp-gateway", "gpt-4o")).toEqual({ owner: "openai", routed: true });
    // The builtin's own entry has no rival; nor does one whose builtin is stored off.
    expect(builtinRival([gw, defaults[0]], defaults, "openai", "gpt-4o")).toBeNull();
    expect(builtinRival([gw, { ...defaults[0], enabled: false }], defaults, "corp-gateway", "gpt-4o")).toBeNull();
  });
});

describe("withRoute", () => {
  it("adds an id once and drops the field when the last one goes", () => {
    const gw = provider("corp-gateway", ["gpt-4o", "gpt-4o-mini"]);
    const one = withRoute(withRoute(gw, "gpt-4o", true), "gpt-4o", true);
    expect(one.routesBuiltinIds).toEqual(["gpt-4o"]);
    const two = withRoute(one, "gpt-4o-mini", true);
    expect(two.routesBuiltinIds).toEqual(["gpt-4o", "gpt-4o-mini"]);
    expect(withRoute(two, "gpt-4o", false).routesBuiltinIds).toEqual(["gpt-4o-mini"]);
    const none = withRoute(one, "gpt-4o", false);
    expect("routesBuiltinIds" in none).toBe(false);
    expect(none.models).toBe(gw.models);
  });
});
