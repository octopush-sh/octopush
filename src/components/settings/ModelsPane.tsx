// Settings → Models — a master-detail catalog editor. The provider list (master)
// sits beside a detail panel for the selected provider; add/edit happen in
// focused dialogs, and an unsaved-changes bar reveals only when the working copy
// diverges from what's on disk. Backend contract is unchanged: saveProviders
// validates server-side, then keys/base-URLs merge into settings.json.
import { useEffect, useMemo, useState } from "react";
import { Pencil, X, RefreshCw } from "lucide-react";
import { formatContextTokens } from "../../lib/cost";
import { ipc } from "../../lib/ipc";
import { useProvidersStore } from "../../stores/providersStore";
import type { ModelInfo, ProviderConfig } from "../../lib/types";
import { ConfirmDialog } from "../ConfirmDialog";
import { IconButton } from "../controls/IconButton";
import { Reveal } from "../primitives/Reveal";
import { pushToast } from "../Toasts";
import { PaneHeader } from "./shared";
import { ModelDialog } from "./ModelDialog";
import { AddProviderDialog } from "./AddProviderDialog";
import { ModelTiersSection } from "./ModelTiersSection";
import { ConnectRows } from "../connect/ConnectRows";
import { useConnectionStore } from "../../stores/connectionStore";
import type { KeyCheck, KeyProvider } from "../../lib/ipc";
import { builtinRival, reservedModelIds, withRoute } from "../../lib/builtinModelIds";

const BUILTIN_PROVIDER_NAMES = new Set(["anthropic", "openai", "deepseek", "ollama"]);

// The canonical quiet icon button (docs/design-system.md, "One canonical chrome per concept").
const QUIET_ICON_BUTTON =
  "flex items-center justify-center rounded p-1 text-octo-mute transition hover:bg-[var(--brass-ghost)] hover:text-octo-brass focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-octo-brass";

// The phrase on a model row's set-aside line (#1337): quiet serif, ivory on hover.
const ROUTE_BUTTON =
  "ml-2 rounded font-serif text-[12px] text-octo-sage transition-colors hover:text-octo-ivory focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-octo-brass";

type Snapshot = string; // stable serialization of { providers, keys, baseUrls }

function serialize(providers: ProviderConfig[], keys: Record<string, string>, baseUrls: Record<string, string>): Snapshot {
  return JSON.stringify({ providers, keys, baseUrls });
}

type ModelDialogState =
  | { mode: "add" }
  | { mode: "edit"; model: ModelInfo };

export function ModelsPane() {
  const [providers, setProviders] = useState<ProviderConfig[]>([]);
  const [keys, setKeys] = useState<Record<string, string>>({});
  const [baseUrls, setBaseUrls] = useState<Record<string, string>>({});
  const [shown, setShown] = useState<Record<string, boolean>>({});
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<Snapshot>(serialize([], {}, {}));
  const [saving, setSaving] = useState(false);
  const [defaults, setDefaults] = useState<ProviderConfig[] | null>(null);

  const [refreshingPricing, setRefreshingPricing] = useState(false);
  const [lastPricingRefresh, setLastPricingRefresh] = useState<string | null>(null);
  const [pricingMessage, setPricingMessage] = useState<string | null>(null);

  const [showAddProvider, setShowAddProvider] = useState(false);
  const [modelDialog, setModelDialog] = useState<ModelDialogState | null>(null);
  const [confirmRemoveProvider, setConfirmRemoveProvider] = useState<string | null>(null);
  const [confirmRemoveModelId, setConfirmRemoveModelId] = useState<string | null>(null);
  // Re-read the catalog and keys from disk after the connect rows saved one.
  const [reloadKey, setReloadKey] = useState(0);
  const connectionReport = useConnectionStore((s) => s.report);
  const connected = useConnectionStore((s) => s.active !== null);
  const connectedAt = useConnectionStore((s) => s.connectedAt);

  // The same detection the genesis block runs, so the empty state offers the
  // same one-click rows (#1319).
  useEffect(() => {
    void useConnectionStore.getState().detect();
  }, []);

  // The builtin catalog: which ids a provider of the user's may not take
  // (#1337), and which stored entries are set aside for a builtin.
  useEffect(() => {
    ipc.getDefaultProviders().then(setDefaults, () => {});
  }, []);

  useEffect(() => {
    Promise.all([ipc.listProviders(), ipc.getSettings()]).then(([provs, settings]) => {
      const k = settings.providerKeys ?? {};
      const b = settings.providerBaseUrls ?? {};
      setProviders(provs);
      setKeys(k);
      setBaseUrls(b);
      setSnapshot(serialize(provs, k, b));
      setLastPricingRefresh(settings.lastPricingRefresh ?? null);
      setSelectedName((cur) => cur ?? provs[0]?.name ?? null);
    });
  }, [reloadKey]);

  const dirty = useMemo(
    () => serialize(providers, keys, baseUrls) !== snapshot,
    [providers, keys, baseUrls, snapshot],
  );

  // A connect row saved a key or chose a connection: show what is on disk now
  // (the rows only show while nothing here is unsaved).
  useEffect(() => {
    if (connectedAt && !dirty) setReloadKey((k) => k + 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reload once per connect
  }, [connectedAt]);

  // Resolve the selected provider, falling back to the first if the selection
  // was removed (so the detail pane is never blank while providers exist).
  const selected = useMemo(
    () => providers.find((p) => p.name === selectedName) ?? providers[0] ?? null,
    [providers, selectedName],
  );

  async function getDefaults(): Promise<ProviderConfig[]> {
    if (defaults) return defaults;
    const d = await ipc.getDefaultProviders();
    setDefaults(d);
    return d;
  }

  function patchProvider(name: string, updated: ProviderConfig) {
    setProviders((ps) => ps.map((x) => (x.name === name ? updated : x)));
  }

  async function handleSave() {
    setSaving(true);
    try {
      // Save the catalog first — it validates server-side and throws on invalid
      // input, so we don't write settings.json for a rejected catalog.
      await ipc.saveProviders(providers);
      // Read-modify-write: save_settings overwrites the whole file, so we merge
      // onto the existing settings — otherwise we'd wipe gitCredentials,
      // issueTracker, editorCommand, and lastPricingRefresh.
      const current = await ipc.getSettings();
      const filteredKeys = Object.fromEntries(Object.entries(keys).filter(([, v]) => v && v.length > 0));
      const filteredBaseUrls = Object.fromEntries(Object.entries(baseUrls).filter(([, v]) => v && v.length > 0));
      await ipc.saveSettings({ ...current, providerKeys: filteredKeys, providerBaseUrls: filteredBaseUrls });
      // Refresh models so the picker reflects edits.
      await ipc.listModels?.();
      await useProvidersStore.getState().refresh();
      // Align the working copy + snapshot with exactly what was persisted —
      // empty credential entries are dropped on disk, so adopt the filtered set
      // here too, otherwise the in-memory snapshot wouldn't match a fresh load.
      setKeys(filteredKeys);
      setBaseUrls(filteredBaseUrls);
      setSnapshot(serialize(providers, filteredKeys, filteredBaseUrls));
    } catch (e) {
      pushToast({ level: "error", title: "Save failed", body: String(e) });
    } finally {
      setSaving(false);
    }
  }

  function handleDiscard() {
    try {
      const snap = JSON.parse(snapshot) as { providers: ProviderConfig[]; keys: Record<string, string>; baseUrls: Record<string, string> };
      setProviders(snap.providers);
      setKeys(snap.keys);
      setBaseUrls(snap.baseUrls);
    } catch {
      /* snapshot is always valid JSON we wrote — ignore */
    }
  }

  async function handleRefreshPricing() {
    // Pricing refresh replaces the in-memory catalog with the server's freshly
    // priced one. Refuse while there are unsaved edits so we never silently
    // clobber them.
    if (dirty) {
      pushToast({
        level: "error",
        title: "Unsaved changes",
        body: "Save or discard your changes before refreshing pricing.",
      });
      return;
    }
    setRefreshingPricing(true);
    setPricingMessage(null);
    try {
      const result = await ipc.refreshPricing();
      setLastPricingRefresh(result.fetchedAt);
      setPricingMessage(`Updated ${result.modelsUpdated} of ${result.modelsTotal}`);
      const provs = await ipc.listProviders();
      setProviders(provs);
      void useProvidersStore.getState().refresh();
      setSnapshot((s) => {
        // Pricing refresh writes to disk server-side; rebase the snapshot's
        // providers onto the refreshed catalog so it doesn't read as dirty.
        try {
          const parsed = JSON.parse(s);
          return serialize(provs, parsed.keys, parsed.baseUrls);
        } catch {
          return serialize(provs, keys, baseUrls);
        }
      });
    } catch (e) {
      setPricingMessage(`Refresh failed: ${String(e)}`);
    } finally {
      setRefreshingPricing(false);
      setTimeout(() => setPricingMessage(null), 5000);
    }
  }

  function submitModel(m: ModelInfo) {
    if (!selected) return;
    if (modelDialog?.mode === "edit") {
      const prevId = modelDialog.model.id;
      // A renamed entry no longer carries the old id's route.
      const base = prevId === m.id ? selected : withRoute(selected, prevId, false);
      patchProvider(selected.name, {
        ...base,
        models: selected.models.map((x) => (x.id === prevId ? m : x)),
      });
    } else {
      patchProvider(selected.name, { ...selected, models: [...selected.models, m] });
    }
    setModelDialog(null);
  }

  function removeModel(id: string) {
    if (selected) patchProvider(selected.name, { ...withRoute(selected, id, false), models: selected.models.filter((m) => m.id !== id) });
    setConfirmRemoveModelId(null);
  }

  async function resetToDefaults() {
    if (!selected) return;
    const defs = await getDefaults();
    const def = defs.find((d) => d.name === selected.name);
    if (def) {
      patchProvider(selected.name, { ...selected, models: def.models, apiBase: def.apiBase, protocol: def.protocol });
    }
  }

  return (
    <>
      <PaneHeader
        eyebrow="Models & Providers"
        title="Choose where your tokens go."
        subtitle="API keys live on this machine in ~/.octopush/settings.json. They never leave the device except in requests to the providers themselves."
      />

      {/* Nothing connected yet: the genesis block's connect rows, so a CLI
          sign-in or an environment key connects here in one click too. */}
      <Reveal open={!!connectionReport && !connected && !dirty}>
        <div className="mb-6">
          <ConnectSection />
        </div>
      </Reveal>

      <div className="grid grid-cols-[220px_1fr] gap-5">
        {/* ── Master: provider list ── */}
        <div className="flex flex-col gap-1">
          <div className="mb-1 font-mono text-[9px] uppercase tracking-[0.3em] text-octo-mute">Providers</div>
          {providers.map((p) => (
            <ProviderListItem
              key={p.name}
              provider={p}
              active={selected?.name === p.name}
              onSelect={() => setSelectedName(p.name)}
            />
          ))}

          <button
            type="button"
            data-tour="settings-models-add-provider"
            onClick={() => setShowAddProvider(true)}
            className="mt-2 flex items-center rounded-md border border-octo-border-strong px-3 py-2 font-serif text-[13px] text-octo-sage transition-colors hover:text-octo-ivory"
          >
            Connect another provider
          </button>

          {/* Pricing — quiet footer */}
          <div className="mt-3 flex items-center gap-2 border-t border-octo-hairline pt-3">
            <div className="min-w-0 flex-1">
              <div className="font-mono text-[8px] uppercase tracking-[0.25em] text-octo-mute">Pricing</div>
              <div className="octo-tabular mt-0.5 truncate font-mono text-[10px] text-octo-sage" title={pricingMessage ?? undefined}>
                {pricingMessage ?? formatLastRefresh(lastPricingRefresh)}
              </div>
            </div>
            <IconButton label="Refresh pricing" onClick={() => void handleRefreshPricing()} disabled={refreshingPricing}>
              <RefreshCw size={12} className={refreshingPricing ? "animate-spin" : ""} />
            </IconButton>
          </div>
        </div>

        {/* ── Detail: selected provider ── */}
        <div className="min-w-0">
          {selected ? (
            <ProviderDetail
              provider={selected}
              isBuiltin={BUILTIN_PROVIDER_NAMES.has(selected.name)}
              apiKey={keys[selected.name] ?? ""}
              baseUrl={baseUrls[selected.name] ?? ""}
              showKey={shown[selected.name] ?? false}
              onChangeKey={(v) => setKeys((s) => ({ ...s, [selected.name]: v }))}
              onChangeBaseUrl={(v) => setBaseUrls((s) => ({ ...s, [selected.name]: v }))}
              onToggleShowKey={() => setShown((s) => ({ ...s, [selected.name]: !s[selected.name] }))}
              onAddModel={() => setModelDialog({ mode: "add" })}
              onEditModel={(m) => setModelDialog({ mode: "edit", model: m })}
              onRemoveModel={(id) => setConfirmRemoveModelId(id)}
              onResetToDefaults={() => void resetToDefaults()}
              onRemoveProvider={() => setConfirmRemoveProvider(selected.name)}
              rivalOf={(id) => (defaults ? builtinRival(providers, defaults, selected.name, id) : null)}
              onRoute={(id, on) => patchProvider(selected.name, withRoute(selected, id, on))}
            />
          ) : (
            <div className="font-serif text-[13px] text-octo-mute">No providers configured.</div>
          )}
        </div>
      </div>

      <ModelTiersSection />

      {/* ── Unsaved-changes bar ── */}
      <div className="sticky bottom-0 mt-6">
        <Reveal open={dirty}>
          <div
            className="flex items-center gap-3 rounded-lg px-4 py-2.5"
            style={{ background: "var(--color-octo-panel-2)", border: "1px solid var(--brass-dim)" }}
          >
            <span className="font-serif text-[13px] text-octo-ivory">Unsaved changes</span>
            <button
              type="button"
              onClick={() => void handleSave()}
              disabled={saving}
              className="ml-auto min-w-[120px] rounded-md px-4 py-1.5 text-center font-serif text-[13px] text-octo-brass transition-colors disabled:opacity-50"
              style={{ background: "var(--brass-ghost)", border: "1px solid var(--brass-dim)" }}
            >
              {saving ? "Saving…" : "Save changes"}
            </button>
            <button
              type="button"
              onClick={handleDiscard}
              disabled={saving}
              className="text-[12px] text-octo-mute transition hover:text-octo-sage disabled:opacity-50"
            >
              Discard
            </button>
          </div>
        </Reveal>
      </div>

      {/* ── Dialogs ── */}
      {showAddProvider && (
        <AddProviderDialog
          existingNames={providers.map((p) => p.name)}
          onAdd={(p) => {
            setProviders((ps) => [...ps, p]);
            setSelectedName(p.name);
            setShowAddProvider(false);
          }}
          onClose={() => setShowAddProvider(false)}
        />
      )}

      {modelDialog && selected && (
        <ModelDialog
          providerName={displayProviderName(selected.name)}
          initial={modelDialog.mode === "edit" ? modelDialog.model : undefined}
          takenIds={
            modelDialog.mode === "edit"
              ? selected.models.filter((x) => x.id !== modelDialog.model.id).map((x) => x.id)
              : selected.models.map((x) => x.id)
          }
          reservedIds={defaults ? reservedModelIds(defaults, selected.name) : {}}
          onSubmit={submitModel}
          onClose={() => setModelDialog(null)}
        />
      )}

      {confirmRemoveProvider && (
        <ConfirmDialog
          title={`Remove provider "${confirmRemoveProvider}"?`}
          body="The provider and all its models will be removed from the catalog. This cannot be undone without resetting to defaults."
          destructiveLabel="Remove provider"
          onConfirm={() => {
            const removed = confirmRemoveProvider;
            const next = providers.filter((p) => p.name !== removed);
            setProviders(next);
            // Remove is only reachable from the selected provider's detail, so
            // advance the selection to keep selectedName truthful.
            if (selectedName === removed || selected?.name === removed) {
              setSelectedName(next[0]?.name ?? null);
            }
            // Prune orphaned credentials so they aren't re-persisted for a
            // provider that no longer exists in the catalog.
            setKeys((k) => Object.fromEntries(Object.entries(k).filter(([n]) => n !== removed)));
            setBaseUrls((b) => Object.fromEntries(Object.entries(b).filter(([n]) => n !== removed)));
            setConfirmRemoveProvider(null);
          }}
          onCancel={() => setConfirmRemoveProvider(null)}
        />
      )}

      {confirmRemoveModelId && (
        <ConfirmDialog
          title={`Remove model "${confirmRemoveModelId}"?`}
          body="This model will be removed from the provider's catalog."
          destructiveLabel="Remove model"
          onConfirm={() => removeModel(confirmRemoveModelId)}
          onCancel={() => setConfirmRemoveModelId(null)}
        />
      )}
    </>
  );
}

// ─── Provider list item (master) ──────────────────────────────────────

function ProviderListItem({ provider, active, onSelect }: {
  provider: ProviderConfig;
  active: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-pressed={active}
      className="flex items-center gap-2.5 rounded-md px-3 py-2 text-left transition-colors duration-[180ms]"
      style={{
        background: active ? "var(--brass-ghost)" : "transparent",
        border: active ? "1px solid var(--brass-dim)" : "1px solid transparent",
      }}
    >
      <span aria-hidden className="h-2 w-2 shrink-0 rounded-full" style={{ background: providerDot(provider.name) }} />
      <span className={`flex-1 truncate font-serif text-[14px] ${active ? "text-octo-brass" : "text-octo-ivory"}`}>
        {displayProviderName(provider.name)}
      </span>
      <span className="octo-tabular shrink-0 font-mono text-[10px] text-octo-mute">
        {provider.local ? "local" : provider.models.length}
      </span>
    </button>
  );
}

// ─── Provider detail ──────────────────────────────────────────────────

function ProviderDetail({
  provider,
  isBuiltin,
  apiKey,
  baseUrl,
  showKey,
  onChangeKey,
  onChangeBaseUrl,
  onToggleShowKey,
  onAddModel,
  onEditModel,
  onRemoveModel,
  onResetToDefaults,
  onRemoveProvider,
  rivalOf,
  onRoute,
}: {
  provider: ProviderConfig;
  isBuiltin: boolean;
  /** The builtin that also ships a model of this provider's, and whether
   *  the user sends that id here anyway (#1337). */
  rivalOf: (modelId: string) => { owner: string; routed: boolean } | null;
  /** Send `modelId` through this provider (`on`) or give it back to the builtin. */
  onRoute: (modelId: string, on: boolean) => void;
  apiKey: string;
  baseUrl: string;
  showKey: boolean;
  onChangeKey: (v: string) => void;
  onChangeBaseUrl: (v: string) => void;
  onToggleShowKey: () => void;
  onAddModel: () => void;
  onEditModel: (m: ModelInfo) => void;
  onRemoveModel: (id: string) => void;
  onResetToDefaults: () => void;
  onRemoveProvider: () => void;
}) {
  return (
    <div className="octo-fade-in">
      <div className="flex items-baseline justify-between gap-3">
        <div className="flex items-baseline gap-2.5">
          <h3 className="font-serif text-[17px] text-octo-ivory">{displayProviderName(provider.name)}</h3>
          <span className="font-mono text-[9px] uppercase tracking-[0.2em] text-octo-mute">
            {provider.local ? "local" : "cloud"}
          </span>
        </div>
        {isBuiltin ? (
          <button
            type="button"
            onClick={onResetToDefaults}
            className="font-mono text-[9px] uppercase tracking-[0.18em] text-octo-mute transition hover:text-octo-sage"
            title="Reset to defaults"
          >
            Reset to defaults
          </button>
        ) : (
          <button
            type="button"
            onClick={onRemoveProvider}
            className="font-mono text-[9px] uppercase tracking-[0.18em] text-octo-mute transition hover:text-octo-rouge"
            title="Remove provider"
          >
            Remove
          </button>
        )}
      </div>
      <p className="mt-1 text-[12px] leading-[1.55] text-octo-sage">{providerDescription(provider)}</p>

      {/* Credentials */}
      <div className="mt-4 space-y-3">
        {!provider.local && (
          <div>
            <div className="mb-1 font-mono text-[8px] uppercase tracking-[0.25em] text-octo-mute">API key</div>
            <div className="relative">
              <input
                type={showKey ? "text" : "password"}
                value={apiKey}
                onChange={(e) => onChangeKey(e.target.value)}
                placeholder="API key"
                className="w-full rounded-md border border-octo-border-strong bg-octo-onyx px-3 py-2 pr-12 font-mono text-[12px] text-octo-ivory outline-none placeholder:text-octo-mute focus:border-octo-brass"
              />
              <button
                type="button"
                onClick={onToggleShowKey}
                className="absolute right-2 top-1/2 -translate-y-1/2 px-1 font-mono text-[10px] uppercase tracking-[0.15em] text-octo-mute hover:text-octo-brass"
              >
                {showKey ? "Hide" : "Show"}
              </button>
            </div>
          </div>
        )}

        <div>
          <div className="mb-1 font-mono text-[8px] uppercase tracking-[0.25em] text-octo-mute">
            Base URL {provider.local ? "(required)" : "(optional override)"}
          </div>
          <input
            value={baseUrl}
            onChange={(e) => onChangeBaseUrl(e.target.value)}
            placeholder={provider.apiBase}
            className="w-full rounded-md border border-octo-border-strong bg-octo-onyx px-3 py-2 font-mono text-[11px] text-octo-ivory outline-none placeholder:text-octo-mute focus:border-octo-brass"
          />
          <p className="mt-1.5 text-[11px] leading-[1.5] text-octo-mute">
            {provider.protocol === "anthropic"
              ? "Requests go to base URL + /v1/messages."
              : "Requests go to base URL + /chat/completions."}
          </p>
        </div>
      </div>

      {/* Models */}
      <div className="mt-5">
        <div className="mb-2 flex items-center justify-between">
          <div className="font-mono text-[9px] uppercase tracking-[0.25em] text-octo-mute">
            Models · {provider.models.length}
          </div>
          <button
            type="button"
            data-tour="settings-models-add-model"
            onClick={onAddModel}
            className="flex items-center rounded-md border border-octo-border-strong px-2.5 py-1 font-serif text-[12px] text-octo-sage transition-colors hover:text-octo-ivory"
          >
            Bring in another model
          </button>
        </div>

        {provider.models.length === 0 ? (
          <div className="rounded-md border border-dashed border-octo-hairline px-3 py-4 text-center font-serif text-[12px] text-octo-mute">
            No models yet.
          </div>
        ) : (
          // Plain rows on one hairline: the pane is already the frame, so a row
          // brings none of its own, and its quiet actions show on hover or focus.
          <ul data-tour="settings-models-list" className="divide-y divide-octo-hairline">
            {provider.models.map((m) => {
              const rival = rivalOf(m.id);
              const here = displayProviderName(provider.name);
              return (
              <li
                key={m.id}
                className="octo-rise-in group flex items-center justify-between gap-2 px-1 py-2"
              >
                <div className="min-w-0 flex-1">
                  <span className="font-mono text-[11px] text-octo-ivory">{m.id}</span>
                  {m.displayName && m.displayName !== m.id && (
                    <span className="ml-2 font-sans text-[10px] text-octo-sage">{m.displayName}</span>
                  )}
                  <span className="octo-tabular ml-2 font-mono text-[9px] text-octo-mute">
                    {m.unpriced ? "unpriced" : `$${m.inputCostPerM}/${m.outputCostPerM}`} · {formatContextTokens(m.maxContext)} ctx
                  </span>
                  {/* A stored entry under a builtin's id (#1337): kept, but the
                      builtin takes its calls unless the user sends them here. */}
                  {rival && !rival.routed && (
                    <div data-tour="settings-models-shadowed" className="octo-fade-in mt-0.5 text-[11px] leading-[1.5] text-octo-warning">
                      <span>{`Set aside: ${displayProviderName(rival.owner)} ships ${m.id}, so its calls and price are ${displayProviderName(rival.owner)}'s.`}</span>
                      <button
                        type="button"
                        data-tour="settings-models-route-here"
                        onClick={() => onRoute(m.id, true)}
                        className={ROUTE_BUTTON}
                      >
                        {`Send them to ${here} instead`}
                      </button>
                    </div>
                  )}
                  {rival?.routed && (
                    <div data-tour="settings-models-routed" className="octo-fade-in mt-0.5 text-[11px] leading-[1.5] text-octo-sage">
                      <span>{`${here} takes ${m.id}'s calls and price, not ${displayProviderName(rival.owner)}.`}</span>
                      <button type="button" onClick={() => onRoute(m.id, false)} className={ROUTE_BUTTON}>
                        {`Give them back to ${displayProviderName(rival.owner)}`}
                      </button>
                    </div>
                  )}
                </div>
                <div
                  data-testid="model-row-actions"
                  className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity duration-[220ms] ease-[var(--ease-octo)] group-hover:opacity-100 focus-within:opacity-100"
                >
                  <button
                    type="button"
                    title={`Edit model ${m.id}`}
                    aria-label={`Edit model ${m.id}`}
                    onClick={() => onEditModel(m)}
                    className={QUIET_ICON_BUTTON}
                  >
                    <Pencil size={12} />
                  </button>
                  <button
                    type="button"
                    title={`Remove model ${m.id}`}
                    aria-label={`Remove model ${m.id}`}
                    onClick={() => onRemoveModel(m.id)}
                    className={QUIET_ICON_BUTTON}
                  >
                    <X size={12} />
                  </button>
                </div>
              </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}

// ─── Helpers ──────────────────────────────────────────────────────────

// Built-in providers have canonical capitalizations that a naive title-case
// would mangle (e.g. "openai" → "Openai" instead of "OpenAI").
const PROVIDER_DISPLAY: Record<string, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  deepseek: "DeepSeek",
  ollama: "Ollama",
};

function displayProviderName(name: string): string {
  return PROVIDER_DISPLAY[name] ?? titleCase(name);
}

function titleCase(name: string): string {
  return name ? name[0].toUpperCase() + name.slice(1) : name;
}

function providerDot(name: string): string {
  switch (name) {
    case "anthropic": return "var(--provider-anthropic)";
    case "openai": return "var(--provider-openai)";
    case "deepseek": return "var(--provider-deepseek)";
    case "ollama": return "var(--provider-ollama)";
    default: return "var(--color-octo-mute)";
  }
}

function providerDescription(p: ProviderConfig): string {
  switch (p.name) {
    case "anthropic": return "Claude models (Opus, Sonnet, Haiku). Get your key at console.anthropic.com.";
    case "openai": return "GPT-4o and friends. Get your key at platform.openai.com.";
    case "deepseek": return "Cheaper alternative with strong code performance. platform.deepseek.com.";
    case "ollama": return "Local models running on this machine. Install via ollama.com — no key required.";
    default: return `${p.protocol} provider at ${p.apiBase}.`;
  }
}

function formatLastRefresh(iso: string | null): string {
  if (!iso) return "Never refreshed";
  const d = new Date(iso);
  const now = new Date();
  const diffMs = now.getTime() - d.getTime();
  const diffH = Math.floor(diffMs / 3_600_000);
  const diffMin = Math.floor(diffMs / 60_000);
  if (diffH >= 24) return `${Math.floor(diffH / 24)}d ago`;
  if (diffH >= 1) return `${diffH}h ago`;
  if (diffMin >= 1) return `${diffMin}m ago`;
  return "just now";
}

/** The connect rows in Settings › Models: a typed key saves on Enter (checked
 *  with the provider first; a refused key stays with its reason). */
function ConnectSection() {
  const [keys, setKeys] = useState<Partial<Record<KeyProvider, string>>>({});
  const [checks, setChecks] = useState<Partial<Record<KeyProvider, KeyCheck>>>({});
  const [busy, setBusy] = useState(false);

  async function save(provider: KeyProvider) {
    const key = (keys[provider] ?? "").trim();
    if (!key || busy) return;
    setBusy(true);
    try {
      const result = await useConnectionStore.getState().connectKey(provider, key);
      setChecks((c) => ({ ...c, [provider]: result }));
      if (result.verdict !== "refused") setKeys((k) => ({ ...k, [provider]: "" }));
    } catch (e) {
      pushToast({ level: "error", title: "Couldn't save the key", body: String(e).split("\n")[0].replace(/^other: /, "") });
    } finally {
      setBusy(false);
    }
  }

  return (
    <ConnectRows
      keys={keys}
      onKeyChange={(p, v) => {
        setKeys((k) => ({ ...k, [p]: v }));
        setChecks((c) => ({ ...c, [p]: undefined }));
      }}
      onSaveKey={(p) => void save(p)}
      checks={checks}
      busy={busy}
    />
  );
}
