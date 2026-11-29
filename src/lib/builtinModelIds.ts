// Builtin model ids a provider of the user's may not take (#1337). The
// backend ranks a builtin provider first for its own ids
// (`ProviderRouter::shadowed_by`) and refuses a new entry under one on save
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

/** The builtin whose model `modelId`, listed by `provider`, would shadow, if
 *  any: another provider that ships that exact id, is on and still lists it.
 *  Its calls and price go to that builtin; the entry stays as stored. */
export function shadowedBy(
  providers: ProviderConfig[],
  defaults: ProviderConfig[],
  provider: string,
  modelId: string,
): string | null {
  const owner = defaults.find((d) => d.name !== provider && d.models.some((m) => m.id === modelId));
  if (!owner) return null;
  const live = providers.find((p) => p.name === owner.name);
  return live?.enabled && live.models.some((m) => m.id === modelId) ? owner.name : null;
}

/** Why `id` can't be added: the same words the backend and the connect panel use. */
export function modelTakenLine(id: string, owner: string): string {
  return `Octopush already has a model named ${id}, from ${owner}, and a second by that name would take its calls.`;
}
