import { ipc } from "./ipc";
import { useProvidersStore } from "../stores/providersStore";

/**
 * Persist a provider's API key + enable the provider, via the SAME path
 * Settings·Models uses (`save_providers` + `save_settings` read-modify-write) —
 * one source of truth for provider keys, no second writer. Used by the genesis
 * surface's inline key capture (G4) so a cold user never has to leave the flow,
 * and by first-run setup's key fields (#1319).
 *
 * Enables `provider` (adding it from the default catalog if the user's list
 * doesn't have it yet) and merges the key into `providerKeys` without
 * clobbering the rest of settings. An environment key is copied by the backend
 * instead (`connect_env_key`), into the same two places, so its value doesn't
 * pass through the webview on the way in.
 */
export async function saveProviderKey(provider: string, key: string): Promise<void> {
  const trimmed = key.trim();
  if (!trimmed) throw new Error("empty key");

  const providers = await ipc.listProviders();
  let next = providers;
  if (providers.some((p) => p.name === provider)) {
    // Enable it in place.
    next = providers.map((p) => (p.name === provider ? { ...p, enabled: true } : p));
  } else {
    // The user's catalog somehow lacks it — graft it from the defaults.
    const defaults = await ipc.getDefaultProviders();
    const def = defaults.find((p) => p.name === provider);
    if (!def) throw new Error(`no ${provider} provider available`);
    next = [...providers, { ...def, enabled: true }];
  }
  // Catalog first (validates server-side), then merge the key into settings.
  await ipc.saveProviders(next);
  const current = await ipc.getSettings();
  await ipc.saveSettings({
    ...current,
    providerKeys: { ...current.providerKeys, [provider]: trimmed },
  });
  await useProvidersStore.getState().refresh();
}

/** `saveProviderKey` for Anthropic: the genesis block's inline key field. */
export function saveAnthropicKey(key: string): Promise<void> {
  return saveProviderKey("anthropic", key);
}
