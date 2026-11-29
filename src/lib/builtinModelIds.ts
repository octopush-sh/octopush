// Builtin model ids a provider of the user's may not take (#1337). The
// backend ranks a builtin provider first for its own ids
// (`ProviderRouter::shadowed_by`) unless the user sends one through their
// provider (`routesBuiltinIds`), and refuses a new entry under one on save
// (`refuse_new_builtin_duplicates`); these mirror both for Settings › Models.
import type { ProviderConfig } from "./types";

/** Every id a builtin other than `provider` ships, lowercased, to the
 *  builtin's name: the ids Settings refuses to add to `provider`. */
export function reservedModelIds(defaults: ProviderConfig[], provider: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const d of [...defaults].sort((a, b) => a.name.localeCompare(b.name))) {
    if (d.name === provider) continue;
    for (const m of d.models) {
      const id = m.id.trim().toLowerCase();
      if (!(id in out)) out[id] = d.name;
    }
  }
  return out;
}

/** How a builtin's id stands on `provider`'s entry under it: set aside for
 *  the builtin that ships it (`routed: false`), or sent through `provider`
 *  by the user's choice (`routed: true`). `null` when no other builtin that
 *  is on lists that exact id. */
export function builtinRival(
  providers: ProviderConfig[],
  defaults: ProviderConfig[],
  provider: string,
  modelId: string,
): { owner: string; routed: boolean } | null {
  const owner = defaults.find((d) => d.name !== provider && d.models.some((m) => m.id === modelId));
  if (!owner) return null;
  const live = providers.find((p) => p.name === owner.name);
  if (!live?.enabled || !live.models.some((m) => m.id === modelId)) return null;
  const self = providers.find((p) => p.name === provider);
  return { owner: owner.name, routed: self?.routesBuiltinIds?.includes(modelId) ?? false };
}

/** `p` with `modelId` sent through it (`on`) or given back to the builtin;
 *  the field is dropped once empty, as the backend writes it. */
export function withRoute(p: ProviderConfig, modelId: string, on: boolean): ProviderConfig {
  const rest = (p.routesBuiltinIds ?? []).filter((x) => x !== modelId);
  const next = on ? [...rest, modelId] : rest;
  const base = { ...p };
  delete base.routesBuiltinIds;
  return next.length ? { ...base, routesBuiltinIds: next } : base;
}

/** Why `id` can't be added: the same words the backend and the connect panel use. */
export function modelTakenLine(id: string, owner: string): string {
  return `Octopush already has a model named ${id}, from ${owner}, and a second by that name would take its calls.`;
}
