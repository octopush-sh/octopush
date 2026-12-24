// Settings → Models — a master-detail catalog editor. The provider list (master)
// sits beside a detail panel for the selected provider; add/edit happen in
// focused dialogs, and an unsaved-changes bar reveals only when the working copy
// diverges from what's on disk. Backend contract is unchanged: saveProviders
// validates server-side, then keys/base-URLs merge into settings.json.
import { useEffect, useMemo, useRef, useState } from "react";
import { Pencil, Plus, X, RefreshCw } from "lucide-react";
import { formatContextTokens } from "../../lib/cost";
import { tourId } from "../../lib/tour/ids";
import { ipc } from "../../lib/ipc";
import { useProvidersStore } from "../../stores/providersStore";
import type { ModelInfo, ProviderConfig } from "../../lib/types";
import { ConfirmDialog } from "../ConfirmDialog";
import { Button, FOCUS_RING, IconAction } from "../controls/Button";
import { Chip } from "../controls/Chip";
import { Reveal } from "../primitives/Reveal";
import { StatusLine } from "../StatusLine";
import { errorText, reportTime, statusReport } from "../../lib/statusReport";
import { pushToast } from "../Toasts";
import {
  PANE_SECTIONS, PaneHeader, ROW_HELP, ROW_INPUT, ROW_PAD, ROW_TITLE, SectionTitle, SettingRow, SettingsCard, ToggleRow,
} from "./shared";
import { ModelDialog } from "./ModelDialog";
import { AddProviderDialog } from "./AddProviderDialog";
import { ModelTiersSection } from "./ModelTiersSection";
import { ConnectRows } from "../connect/ConnectRows";
import { useConnectionStore } from "../../stores/connectionStore";
import type { KeyCheck, KeyProvider } from "../../lib/ipc";
import { builtinRival, reservedModelIds, withRoute } from "../../lib/builtinModelIds";
import { loadClaudeCliVersion } from "../../lib/claudeCli";
import type { ClaudeCliVersion } from "../../lib/ipc";
import {
  UNCOMPRESSED_REPLIES_ENV, offersUncompressedReplies, uncompressedRepliesNote, withUncompressedReplies,
} from "../../lib/uncompressedReplies";

const BUILTIN_PROVIDER_NAMES = new Set(["anthropic", "openai", "deepseek", "ollama"]);

// The phrase on a model row's set-aside line (#1337): a quiet sans link,
// ivory on hover (Atelier, refined, #1352: everyday actions are sans).
const ROUTE_BUTTON = `ml-2 rounded-control text-[12px] font-medium text-octo-sage transition-colors duration-[var(--dur-quick)] ease-[var(--ease-octo)] hover:text-octo-ivory ${FOCUS_RING}`;

/** A field in the provider card: `border-strong` at rest, brass while focused. */
const FIELD = `h-8 w-full ${ROW_INPUT} font-mono text-[12px]`;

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
  const [pricingMessage, setPricingMessage] = useState<{ text: string; failed: boolean } | null>(null);

  const [showAddProvider, setShowAddProvider] = useState(false);
  const [modelDialog, setModelDialog] = useState<ModelDialogState | null>(null);
  const [confirmRemoveProvider, setConfirmRemoveProvider] = useState<string | null>(null);
  const [confirmRemoveModelId, setConfirmRemoveModelId] = useState<string | null>(null);
  // Re-read the catalog and keys from disk after the connect rows saved one.
  const [reloadKey, setReloadKey] = useState(0);
  const connectionReport = useConnectionStore((s) => s.report);
  const connected = useConnectionStore((s) => s.active !== null);
  const connectedAt = useConnectionStore((s) => s.connectedAt);

  // This Mac's Claude Code: "Ask for uncompressed replies" says when it is
  // too old to read the variable (#1363).
  const [cli, setCli] = useState<ClaudeCliVersion | null>(null);
  useEffect(() => {
    let alive = true;
    void loadClaudeCliVersion().then((v) => { if (alive) setCli(v); });
    return () => { alive = false; };
  }, []);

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

  // A provider in the list holds a saved key (on disk, not just typed): the
  // pane already shows it set up, so the connect rows don't offer it again.
  const savedKeys = useMemo(() => {
    try {
      return (JSON.parse(snapshot) as { keys: Record<string, string> }).keys ?? {};
    } catch {
      return {} as Record<string, string>;
    }
  }, [snapshot]);
  const savedKey = providers.some((p) => !!savedKeys[p.name]?.trim());
  // Providers whose last key check here was refused, until one is accepted.
  const [refused, setRefused] = useState<Record<string, boolean>>({});
  // A different key saved for a provider (here, or found on a reload) was
  // never refused: its dot stops reading rouge.
  const lastSavedKeys = useRef(savedKeys);
  useEffect(() => {
    const before = lastSavedKeys.current;
    lastSavedKeys.current = savedKeys;
    setRefused((r) => clearRefusedOnNewKey(r, before, savedKeys));
  }, [savedKeys]);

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
      // A key saved here connects as well: tell the connection rows.
      void useConnectionStore.getState().detect();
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
      setPricingMessage({ text: `Updated ${result.modelsUpdated} of ${result.modelsTotal}`, failed: false });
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
      setPricingMessage({ text: `Refresh failed: ${errorText(e)}`, failed: true });
    } finally {
      setRefreshingPricing(false);
      // A failure stays to be read and copied, until the next refresh.
      setTimeout(() => setPricingMessage((m) => (m?.failed ? m : null)), 5000);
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
      <PaneHeader title="Models" lead="Providers, their models and prices." />

      {/* Nothing connected and no saved key yet: the genesis block's connect
          rows, a card under its title like every section, so a CLI sign-in or
          an environment key connects here in one click too. */}
      <Reveal open={!!connectionReport && !connected && !savedKey && !dirty}>
        <section className="mb-[22px]">
          <SectionTitle help="Nothing is connected yet. Use a CLI you're signed in to, or paste a key.">
            Connect a model
          </SectionTitle>
          <SettingsCard>
            <div className={ROW_PAD}>
              <ConnectSection onChecked={(p, check) => setRefused((r) => ({ ...r, [p]: check.verdict === "refused" }))} />
            </div>
          </SettingsCard>
        </section>
      </Reveal>

      <div className={PANE_SECTIONS}>
        <section>
          <SectionTitle help="API keys live on this machine in ~/.octopush/settings.json. They never leave the device except in requests to the providers themselves.">
            Providers
          </SectionTitle>
          <div className="grid grid-cols-[196px_minmax(0,1fr)] items-start gap-4">
            {/* ── Master: provider list, on the room's ground ── */}
            <div className="flex flex-col">
              <div data-tour="settings-models-providers" className="flex flex-col gap-px">
                {providers.map((p) => (
                  <ProviderListItem
                    key={p.name}
                    provider={p}
                    active={selected?.name === p.name}
                    keyState={providerKeyState(p, !!savedKeys[p.name]?.trim(), !!refused[p.name])}
                    onSelect={() => setSelectedName(p.name)}
                  />
                ))}
              </div>

              <Button
                variant="ghost"
                icon={Plus}
                tour={tourId("settings-models-add-provider")}
                onClick={() => setShowAddProvider(true)}
                className="mt-2 justify-start"
              >
                Connect another provider
              </Button>

              {/* Pricing — the list's quiet foot */}
              <div className="mt-3 flex items-center gap-2 border-t border-octo-hairline-soft pt-2.5">
                <div className="min-w-0 flex-1">
                  <div className="octo-label">Pricing</div>
                  <StatusLine
                    key={pricingMessage?.text}
                    text={pricingMessage?.text ?? formatLastRefresh(lastPricingRefresh)}
                    lines={2}
                    copy={
                      pricingMessage?.failed
                        ? () => statusReport(pricingMessage.text, [["Where", "Settings › Models › Pricing"], ["Time", reportTime(Date.now())]])
                        : undefined
                    }
                    box="mt-0.5"
                    className="octo-tabular font-mono text-[11px] leading-[1.5] text-octo-sage"
                  />
                </div>
                <IconAction
                  icon={RefreshCw}
                  label="Refresh pricing"
                  onClick={() => void handleRefreshPricing()}
                  disabled={refreshingPricing}
                  className={refreshingPricing ? "[&>svg]:animate-spin" : ""}
                />
              </div>
            </div>

            {/* ── Detail: selected provider, a card ── */}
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
                  uncompressedNote={uncompressedRepliesNote(cli)}
                  onUncompressedReplies={(on) => patchProvider(selected.name, withUncompressedReplies(selected, on))}
                />
              ) : (
                <SettingsCard>
                  <p className={`${ROW_PAD} text-[12.5px] text-octo-mute`}>No providers configured.</p>
                </SettingsCard>
              )}
            </div>
          </div>
        </section>

        <ModelTiersSection />
      </div>

      {/* ── Unsaved-changes bar ── */}
      <div className="sticky bottom-0 mt-6">
        <Reveal open={dirty}>
          <div className="flex items-center gap-2 rounded-card border border-[var(--brass-dim)] bg-octo-panel px-3.5 py-2.5 shadow-[var(--lift-float)]">
            <span className="text-[13px] font-medium text-octo-ivory">Unsaved changes</span>
            <Button variant="quiet" onClick={handleDiscard} disabled={saving} className="ml-auto">
              Discard
            </Button>
            <Button variant="ink" onClick={() => void handleSave()} disabled={saving} className="min-w-[120px]">
              {saving ? "Saving…" : "Save changes"}
            </Button>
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

function ProviderListItem({ provider, active, keyState, onSelect }: {
  provider: ProviderConfig;
  active: boolean;
  keyState: ProviderKeyState;
  onSelect: () => void;
}) {
  // Like the room's nav: the current provider is the raised `panel` line,
  // ground and ink only, so choosing one moves nothing.
  const dot = PROVIDER_KEY_DOT[keyState];
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-pressed={active}
      className={`flex h-8 items-center gap-2.5 rounded-control px-2.5 text-left transition-[color,background-color,box-shadow] duration-[var(--dur-quick)] ease-[var(--ease-octo)] ${FOCUS_RING} ${
        active
          ? "bg-octo-panel text-octo-ivory shadow-[var(--lift-soft)]"
          : "text-octo-sage hover:bg-octo-panel-2 hover:text-octo-ivory"
      }`}
    >
      <span
        role="img"
        aria-label={dot.title}
        title={dot.title}
        data-key-state={keyState}
        className={`h-2 w-2 shrink-0 rounded-full ${dot.className}`}
      />
      <span className="flex-1 truncate text-[13px]">{displayProviderName(provider.name)}</span>
      <span className="octo-tabular shrink-0 font-mono text-[11px] text-octo-mute">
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
  uncompressedNote,
  onUncompressedReplies,
}: {
  provider: ProviderConfig;
  isBuiltin: boolean;
  /** Why this Mac's Claude Code can't take uncompressed replies yet, or null (#1363). */
  uncompressedNote: string | null;
  onUncompressedReplies: (on: boolean) => void;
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
    <SettingsCard className="octo-fade-in">
      {/* Head: the provider, where it runs, and its one card-level action. */}
      <div className={ROW_PAD}>
        <div className="flex items-center gap-2.5">
          <h4 className="text-[13.5px] font-semibold text-octo-ivory">{displayProviderName(provider.name)}</h4>
          <Chip>{provider.local ? "local" : "cloud"}</Chip>
          {isBuiltin ? (
            <Button variant="quiet" onClick={onResetToDefaults} title="Reset to defaults" className="ml-auto">
              Reset to defaults
            </Button>
          ) : (
            <Button
              variant="quiet"
              onClick={onRemoveProvider}
              title="Remove provider"
              className="ml-auto hover:text-octo-rouge"
            >
              Remove
            </Button>
          )}
        </div>
        <p className={ROW_HELP}>{providerDescription(provider)}</p>
      </div>

      {/* Credentials */}
      {!provider.local && (
        <SettingRow title="API key" htmlFor={`provider-key-${provider.name}`}>
          <div className="relative mt-2">
            <input
              id={`provider-key-${provider.name}`}
              type={showKey ? "text" : "password"}
              value={apiKey}
              onChange={(e) => onChangeKey(e.target.value)}
              placeholder="API key"
              autoComplete="off"
              spellCheck={false}
              className={`${FIELD} pr-16`}
            />
            <button
              type="button"
              onClick={onToggleShowKey}
              className={`absolute right-1.5 top-1/2 -translate-y-1/2 rounded-control px-1.5 py-0.5 text-[12px] font-medium text-octo-sage transition-colors duration-[var(--dur-quick)] ease-[var(--ease-octo)] hover:text-octo-ivory ${FOCUS_RING}`}
            >
              {showKey ? "Hide" : "Show"}
            </button>
          </div>
        </SettingRow>
      )}

      <SettingRow
        title={`Base URL ${provider.local ? "(required)" : "(optional override)"}`}
        htmlFor={`provider-base-${provider.name}`}
      >
        <input
          id={`provider-base-${provider.name}`}
          value={baseUrl}
          onChange={(e) => onChangeBaseUrl(e.target.value)}
          placeholder={provider.apiBase}
          spellCheck={false}
          className={`mt-2 ${FIELD}`}
        />
        <p className="mt-1.5 text-[12px] leading-[1.5] text-octo-mute">
          {provider.protocol === "anthropic"
            ? "Requests go to base URL + /v1/messages."
            : "Requests go to base URL + /chat/completions."}
        </p>
      </SettingRow>

      {/* A gateway, or Anthropic behind its own base URL (#1363). */}
      {offersUncompressedReplies(provider, baseUrl) && (
        <div data-tour="settings-models-uncompressed" className="octo-fade-in">
          <ToggleRow
            label="Ask for uncompressed replies"
            description={
              <>
                For a proxy that cuts compressed replies. Claude Code crew stages and Run sessions through this provider
                get <code className="font-mono text-[12px] text-octo-ivory">{UNCOMPRESSED_REPLIES_ENV}</code>.
                {uncompressedNote && (
                  <span data-tour="settings-models-uncompressed-note" className="mt-0.5 block text-octo-warning">
                    {uncompressedNote}
                  </span>
                )}
              </>
            }
            checked={!!provider.uncompressedReplies}
            onChange={onUncompressedReplies}
            testId="uncompressed-replies-switch"
          />
        </div>
      )}

      {/* Models */}
      <div className={ROW_PAD}>
        <div className="flex items-center gap-2">
          <span className={ROW_TITLE}>Models</span>
          <span className="octo-tabular font-mono text-[11px] text-octo-mute">{provider.models.length}</span>
          <Button
            variant="ghost"
            icon={Plus}
            tour={tourId("settings-models-add-model")}
            onClick={onAddModel}
            className="ml-auto"
          >
            Bring in another model
          </Button>
        </div>

        {provider.models.length === 0 ? (
          <p className="mt-2 text-[12.5px] text-octo-mute">No models yet.</p>
        ) : (
          // Plain rows on the soft hairline: the card is already the frame, so
          // a row brings none of its own, and its quiet actions show on hover
          // or focus.
          <ul data-tour="settings-models-list" className="mt-2 divide-y divide-octo-hairline-soft">
            {provider.models.map((m) => {
              const rival = rivalOf(m.id);
              const here = displayProviderName(provider.name);
              return (
              <li
                key={m.id}
                className="octo-rise-in group flex min-h-8 items-center justify-between gap-2 py-1.5"
              >
                <div className="min-w-0 flex-1">
                  <span className="font-mono text-[12px] text-octo-ivory">{m.id}</span>
                  {m.displayName && m.displayName !== m.id && (
                    <span className="ml-2 text-[12px] text-octo-sage">{m.displayName}</span>
                  )}
                  <span className="octo-tabular ml-2 font-mono text-[11px] text-octo-mute">
                    {m.unpriced ? "unpriced" : `$${m.inputCostPerM}/${m.outputCostPerM}`} · {formatContextTokens(m.maxContext)} ctx
                  </span>
                  {/* A stored entry under a builtin's id (#1337): kept, but the
                      builtin takes its calls unless the user sends them here. */}
                  {rival && !rival.routed && (
                    <div data-tour="settings-models-shadowed" className="octo-fade-in mt-0.5 text-[12px] leading-[1.5] text-octo-warning">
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
                    <div data-tour="settings-models-routed" className="octo-fade-in mt-0.5 text-[12px] leading-[1.5] text-octo-sage">
                      <span>{`${here} takes ${m.id}'s calls and price, not ${displayProviderName(rival.owner)}.`}</span>
                      <button type="button" onClick={() => onRoute(m.id, false)} className={ROUTE_BUTTON}>
                        {`Give them back to ${displayProviderName(rival.owner)}`}
                      </button>
                    </div>
                  )}
                </div>
                <div
                  data-testid="model-row-actions"
                  className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity duration-[var(--dur-quick)] ease-[var(--ease-octo)] group-hover:opacity-100 focus-within:opacity-100"
                >
                  <IconAction icon={Pencil} label={`Edit model ${m.id}`} onClick={() => onEditModel(m)} />
                  <IconAction icon={X} label={`Remove model ${m.id}`} onClick={() => onRemoveModel(m.id)} />
                </div>
              </li>
              );
            })}
          </ul>
        )}
      </div>
    </SettingsCard>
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

/** What a provider's dot in the list says (#1289): the app's status vocabulary,
 *  never a vendor's colour. A failed check outranks a saved key. */
export type ProviderKeyState = "refused" | "saved" | "local" | "none";

export function providerKeyState(provider: ProviderConfig, keySaved: boolean, refused: boolean): ProviderKeyState {
  if (refused) return "refused";
  if (keySaved) return "saved";
  return provider.local ? "local" : "none";
}

/** `refused` without the providers whose saved key changed from `before` to
 *  `after`; the same object when none did, so React skips the render. */
export function clearRefusedOnNewKey(
  refused: Record<string, boolean>,
  before: Record<string, string>,
  after: Record<string, string>,
): Record<string, boolean> {
  const stale = Object.keys(refused).filter((p) => refused[p] && (before[p] ?? "") !== (after[p] ?? ""));
  if (stale.length === 0) return refused;
  const next = { ...refused };
  for (const p of stale) delete next[p];
  return next;
}

export const PROVIDER_KEY_DOT:Record<ProviderKeyState, { className: string; title: string }> = {
  saved: { className: "bg-octo-verdigris", title: "Key saved" },
  refused: { className: "bg-octo-rouge", title: "The last key check failed" },
  local: { className: "bg-octo-mute", title: "Runs on this Mac · no key needed" },
  none: { className: "bg-octo-mute", title: "No key saved" },
};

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
function ConnectSection({ onChecked }: { onChecked: (provider: KeyProvider, check: KeyCheck) => void }) {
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
      onChecked(provider, result);
      if (result.verdict !== "refused") setKeys((k) => ({ ...k, [provider]: "" }));
    } catch (e) {
      pushToast({ level: "error", title: "Couldn't save the key", body: errorText(e) });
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
      eyebrow={false}
    />
  );
}
