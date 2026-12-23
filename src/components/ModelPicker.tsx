import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { clsx } from "clsx";
import { Check, ChevronDown, Cpu } from "lucide-react";
import { ipc } from "../lib/ipc";
import { LIFTED_GROUND } from "../lib/menuStyles";
import { factTriggerClass } from "./genesis/Fact";
import type { ModelInfo } from "../lib/types";
import { AUTO_MODEL } from "../lib/policy";
import { formatContextTokens, formatUsd } from "../lib/cost";
import { claudeNameFromId } from "../lib/modelName";
import { useProvidersStore } from "../stores/providersStore";

/** localStorage key for the recently-used model ids (most-recent first). */
const RECENTS_KEY = "octopush.modelPicker.recents";
const RECENTS_MAX = 3;

function loadRecents(): string[] {
  try {
    const raw = localStorage.getItem(RECENTS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is string => typeof x === "string").slice(0, RECENTS_MAX);
  } catch {
    return [];
  }
}

function pushRecent(modelId: string): string[] {
  const current = loadRecents().filter((id) => id !== modelId);
  const next = [modelId, ...current].slice(0, RECENTS_MAX);
  try {
    localStorage.setItem(RECENTS_KEY, JSON.stringify(next));
  } catch {
    /* ignore quota / disabled storage */
  }
  return next;
}

// Provider color palette — one accent dot per provider family.
const PROVIDER_COLORS: Record<string, string> = {
  anthropic: "var(--provider-anthropic)",
  openai: "var(--provider-openai)",
  deepseek: "var(--provider-deepseek)",
  ollama: "var(--provider-ollama)",
};

function providerColor(name: string): string {
  return PROVIDER_COLORS[name] ?? "var(--color-octo-sage)";
}

// Format cost as "$X.XX" trimming trailing zeros.
function formatCost(perM: number): string {
  if (perM === 0) return "free";
  if (perM < 1) return formatUsd(perM);
  return `$${perM % 1 === 0 ? perM.toFixed(0) : perM.toFixed(1)}`;
}

// Format context window: "200k", "1M", etc.

interface Props {
  activeModel: string;
  onSelectModel: (model: string) => void;
  /** When provided, only show models from these provider names. Used by
   *  PipelineSetup to restrict CLI-substrate stages to Anthropic models. */
  allowedProviders?: string[];
  /** Offer **Auto** (the economy director) above the models: the strong tier
   *  decides, tiered sub-agents do the legwork. Talk's composer only. */
  autoOption?: boolean;
  /** How the closed picker reads. `chip` (the default) is the framed mono
   *  chip; `fact` is the composer bar's selector (Atelier, refined, #1352,
   *  spec §3.2): `Cpu`, the model's name in sans, a chevron, and the list
   *  headed by the label "Model". Unset, it reads "Choose a model" in mute
   *  (Settings › Models › Model tiers, #1439). */
  variant?: "chip" | "fact";
  /** The Mac is offline (Talk's composer): the local models come first,
   *  since only they can answer (spec §4.3). */
  offline?: boolean;
  /** The trigger's `data-tour` id. */
  tour?: string;
}

export function ModelPicker({
  activeModel,
  onSelectModel,
  allowedProviders,
  autoOption = false,
  variant = "chip",
  offline = false,
  tour,
}: Props) {
  // Shared catalog — a model saved in Settings · Models shows up here live.
  const catalog = useProvidersStore((s) => s.providers);
  const refreshCatalog = useProvidersStore((s) => s.refresh);
  const providers = useMemo(
    () => catalog.filter((p) => p.enabled && p.models.length > 0),
    [catalog],
  );
  const [open, setOpen] = useState(false);
  // The tier map, for the Auto row's "runs on <strong model>" line. Re-read
  // on open so a tier remapped in Settings is reflected without a remount.
  const [tiers, setTiers] = useState<Record<string, string>>({});
  useEffect(() => {
    if (!autoOption) return;
    if (!open && Object.keys(tiers).length > 0) return; // mount or open, not close
    ipc.getSettings().then((s) => setTiers(s.modelTiers ?? {})).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoOption, open]);
  const [recents, setRecents] = useState<string[]>(() => loadRecents());
  const containerRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{
    left: number; top?: number; bottom?: number; width: number; maxHeight: number;
    placement: "below" | "above";
  } | null>(null);

  // Load on mount and re-read on every open, so the list is never stale
  // regardless of which path wrote the catalog.
  useEffect(() => {
    void refreshCatalog();
  }, [refreshCatalog]);
  useEffect(() => {
    if (open) void refreshCatalog();
  }, [open, refreshCatalog]);

  const PANEL_W = 300;
  const updatePosition = useCallback(() => {
    const el = buttonRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const gap = 6, margin = 8;
    const vw = window.innerWidth, vh = window.innerHeight;
    // Width is bounded by the viewport so the panel never clips horizontally
    // (the picker can live inside a narrow drawer hard against the right edge).
    const width = Math.min(PANEL_W, vw - 2 * margin);
    // Align to the button, then shift left so the right edge stays on-screen.
    let left = rect.left;
    if (left + width > vw - margin) left = vw - width - margin;
    left = Math.max(margin, left);
    const spaceBelow = vh - rect.bottom - gap - margin;
    const spaceAbove = rect.top - gap - margin;
    if (spaceBelow >= 260 || spaceBelow >= spaceAbove) {
      setPos({ left, top: rect.bottom + gap, width, maxHeight: Math.max(140, spaceBelow), placement: "below" });
    } else {
      setPos({ left, bottom: vh - rect.top + gap, width, maxHeight: Math.max(140, spaceAbove), placement: "above" });
    }
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
    window.addEventListener("scroll", updatePosition, true);
    window.addEventListener("resize", updatePosition);
    return () => {
      window.removeEventListener("scroll", updatePosition, true);
      window.removeEventListener("resize", updatePosition);
    };
  }, [open, updatePosition]);

  // Build a lookup of every available model so the Recents row knows the
  // displayName + provider for an id pulled out of localStorage.
  const modelIndex = useMemo(() => {
    const map = new Map<string, { model: ModelInfo; providerName: string }>();
    for (const p of providers) {
      for (const m of p.models) {
        map.set(m.id, { model: m, providerName: p.name });
      }
    }
    return map;
  }, [providers]);

  const recentEntries = useMemo(
    () =>
      recents
        .map((id) => modelIndex.get(id))
        .filter((x): x is { model: ModelInfo; providerName: string } => !!x)
        .filter((x) => !allowedProviders || allowedProviders.includes(x.providerName)),
    [recents, modelIndex, allowedProviders],
  );

  // Intent-based recommendations. Each intent picks the first model whose
  // tags match the pattern. The intents are deliberately broad so users
  // pick by what they need ("I want this fast"), not by model trivia.
  const recommendations = useMemo(() => {
    function pick(predicate: (m: ModelInfo) => boolean) {
      for (const p of providers) {
        if (allowedProviders && !allowedProviders.includes(p.name)) continue;
        for (const m of p.models) {
          if (predicate(m)) return { model: m, providerName: p.name };
        }
      }
      return null;
    }
    const all = (model: ModelInfo): string[] => model.tags ?? [];
    const has = (model: ModelInfo, t: string) =>
      all(model).some((tag) => tag.toLowerCase().includes(t));

    return [
      {
        intent: "For depth",
        entry: pick(
          (m) =>
            has(m, "reasoning") || has(m, "largest"),
        ),
      },
      {
        intent: "For speed",
        entry: pick((m) => has(m, "fast")),
      },
      {
        intent: "For cost",
        entry: pick((m) => has(m, "free") || has(m, "cheap")),
      },
    ].filter((r): r is { intent: string; entry: NonNullable<typeof r.entry> } =>
      r.entry !== null,
    );
  }, [providers, allowedProviders]);

  // Local-only filter — toggled by a small chip in the dropdown header. The
  // filter applies to the per-provider list, not the Recents or Recommended
  // rows (those are pinned regardless so users don't lose context).
  const [localOnly, setLocalOnly] = useState(false);
  const visibleProviders = useMemo(() => {
    let result = localOnly ? providers.filter((p) => p.local) : providers;
    if (allowedProviders) result = result.filter((p) => allowedProviders.includes(p.name));
    return result;
  }, [providers, localOnly, allowedProviders]);
  // Offline, the models on this Mac lead the list, above the pinned
  // sections: they are the only ones that can answer.
  const localFirst = useMemo(
    () => (offline ? visibleProviders.filter((p) => p.local) : []),
    [offline, visibleProviders],
  );
  const restProviders = useMemo(
    () => (offline ? visibleProviders.filter((p) => !p.local) : visibleProviders),
    [offline, visibleProviders],
  );

  function handleSelect(modelId: string) {
    onSelectModel(modelId);
    setRecents(pushRecent(modelId));
    setOpen(false);
  }

  // Close on outside click
  useEffect(() => {
    if (!open) return;
    function handlePointerDown(e: PointerEvent) {
      const t = e.target as Node;
      if (containerRef.current?.contains(t)) return;
      if (panelRef.current?.contains(t)) return;
      setOpen(false);
    }
    document.addEventListener("pointerdown", handlePointerDown);
    return () => document.removeEventListener("pointerdown", handlePointerDown);
  }, [open]);

  // Tabbing away from the picker closes it, so one popover is open at a
  // time from the keyboard too (focus inside the list keeps it open).
  const closeOnFocusOut = (e: React.FocusEvent) => {
    const next = e.relatedTarget;
    if (!(next instanceof Node)) return;
    if (containerRef.current?.contains(next) || panelRef.current?.contains(next)) return;
    setOpen(false);
  };

  // Close on Escape
  useEffect(() => {
    if (!open) return;
    function handleKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        // Shield an enclosing bubble-phase Escape listener (e.g. the builder
        // dock) from also closing on this Escape.
        e.stopPropagation();
        setOpen(false);
      }
    }
    document.addEventListener("keydown", handleKey);
    return () => document.removeEventListener("keydown", handleKey);
  }, [open]);

  const strongName = (() => {
    const id = tiers.strong;
    if (!id) return null;
    return modelIndex.get(id)?.model.displayName || id;
  })();

  // Find active model display name + provider
  const activeInfo = (() => {
    if (autoOption && activeModel === AUTO_MODEL) {
      return { displayName: strongName ? `Auto · ${strongName}` : "Auto", providerName: "" };
    }
    for (const p of providers) {
      for (const m of p.models) {
        if (m.id === activeModel) {
          return { displayName: m.displayName || m.id, providerName: p.name };
        }
      }
    }
    return { displayName: activeModel || "Select model", providerName: "" };
  })();

  const isAuto = autoOption && activeModel === AUTO_MODEL;
  // The fact's prompt while nothing is chosen: a label in sans and mute,
  // never a value in the data voice.
  const unset = !activeModel;
  // The fact names its model in sans, so a model no enabled provider lists
  // (its provider off, the catalog still loading) reads by the catalog's
  // name or a Claude id's own, never its slug (#1582). The id stays in the
  // title.
  const factName = (() => {
    if (unset || isAuto || activeInfo.displayName !== activeModel) return activeInfo.displayName;
    for (const p of catalog) {
      const m = p.models.find((x) => x.id === activeModel);
      if (m?.displayName && m.displayName !== activeModel) return m.displayName;
    }
    return claudeNameFromId(activeModel) ?? activeModel;
  })();
  const factValue = unset ? "Choose a model" : factName;
  const factTitle = unset
    ? factValue
    : !isAuto && factName !== activeModel
      ? `Model: ${factName} · ${activeModel}`
      : `Model: ${factName}`;
  const dotColor = isAuto
    ? "var(--color-octo-brass)"
    : activeInfo.providerName
      ? providerColor(activeInfo.providerName)
      : "var(--color-octo-mute)";

  return (
    <div ref={containerRef} className="relative flex items-center gap-2">
      {variant === "fact" ? (
        <button
          ref={buttonRef}
          type="button"
          onClick={() => setOpen((v) => !v)}
          onBlur={closeOnFocusOut}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-label={unset ? factValue : `Model: ${factValue}`}
          title={factTitle}
          data-tour={tour}
          className={`min-w-0 ${factTriggerClass(open)}`}
        >
          <Cpu
            size={14}
            aria-hidden
            className={`shrink-0 transition-colors duration-[var(--dur-quick)] ${open ? "text-octo-brass" : "text-octo-mute"}`}
          />
          <span
            className={`min-w-0 max-w-[180px] truncate text-[12.5px] leading-[1.3] ${unset ? "text-octo-mute" : "text-octo-ivory"}`}
          >
            {factValue}
          </span>
          <ChevronDown size={11} aria-hidden className="-ml-0.5 shrink-0 text-octo-mute" />
        </button>
      ) : (
      <button
        ref={buttonRef}
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="listbox"
        aria-expanded={open}
        className={clsx(
          "flex min-w-0 max-w-[200px] items-center gap-1.5 whitespace-nowrap rounded-md border px-2.5 py-1 font-mono text-[11px] transition-colors",
          open
            ? "border-octo-brass/40 bg-octo-brass/8 text-octo-brass"
            : "border-octo-hairline text-octo-sage hover:border-octo-brass/30 hover:text-octo-brass",
        )}
      >
        <span
          aria-hidden
          className="h-1.5 w-1.5 shrink-0 rounded-full"
          style={{ backgroundColor: dotColor }}
        />
        <span className="min-w-0 truncate">{activeInfo.displayName}</span>
        <span
          aria-hidden
          className="ml-0.5 shrink-0 text-[9px] opacity-60"
        >
          ▾
        </span>
      </button>
      )}

      {/* Dropdown panel — rendered via a portal to document.body so it
          escapes any overflow-clipped or transform ancestors (e.g. the
          PipelineSetup scroll container). Position is computed from the
          button's bounding rect and kept in sync via scroll/resize events. */}
      {open && pos &&
        createPortal(
          <div
            ref={panelRef}
            role="listbox"
            aria-label="Select model"
            className={`octo-menu-enter fixed z-[60] overflow-y-auto overflow-x-hidden rounded-pop border border-octo-hairline ${LIFTED_GROUND}`}
            style={{
              left: pos.left,
              top: pos.top,
              bottom: pos.bottom,
              width: pos.width,
              maxHeight: pos.maxHeight,
              transformOrigin: pos.placement === "below" ? "top left" : "bottom left",
            }}
          >
            {providers.length === 0 ? (
              <div className="px-4 py-3 text-[12.5px] text-octo-mute">
                No models configured
              </div>
            ) : (
              <div className="py-2">
                {/* Filter strip — currently just a Local-only toggle. Filters
                    apply to the per-provider list at the bottom; pinned
                    sections (Recommended, Recents) are always shown so the
                    user doesn't lose access to their go-to picks. */}
                <div className="flex items-center justify-between gap-2 px-3 pb-1.5">
                  {variant === "fact" ? <span className="octo-label leading-none">Model</span> : <span />}
                  <button
                    type="button"
                    onClick={() => setLocalOnly((v) => !v)}
                    aria-pressed={localOnly}
                    title="Show only the models that run on this Mac"
                    className={clsx(
                      "rounded-control border px-1.5 py-0.5 text-[11.5px] font-medium transition-colors duration-[var(--dur-quick)]",
                      localOnly
                        ? "border-octo-hairline-soft bg-octo-panel-2 text-octo-ivory"
                        : "border-transparent text-octo-sage hover:bg-octo-panel-2 hover:text-octo-ivory",
                    )}
                  >
                    Local only
                  </button>
                </div>
                {localFirst.length > 0 && (
                  <>
                    {localFirst.map((provider) => (
                      <ProviderGroup
                        key={`local-${provider.name}`}
                        provider={provider}
                        activeModel={activeModel}
                        onSelect={handleSelect}
                      />
                    ))}
                    <div className="mx-3 my-1.5 h-px bg-octo-hairline-soft" />
                  </>
                )}

                {/* Auto — the economy director. Pinned above everything: the
                    policy is the default a cost-conscious Talk should start
                    from, and the models below are the per-message overrides. */}
                {autoOption && (
                  <>
                    <button
                      role="option"
                      aria-selected={isAuto}
                      data-testid="model-picker-auto"
                      onClick={() => handleSelect(AUTO_MODEL)}
                      className={clsx(
                        "flex w-full flex-col gap-0.5 overflow-hidden px-3 py-1.5 text-left text-octo-ivory transition-colors",
                        isAuto ? "bg-octo-panel-2" : "hover:bg-octo-panel-2",
                      )}
                    >
                      <span className="flex w-full min-w-0 items-center gap-2">
                        <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ backgroundColor: "var(--color-octo-brass)" }} />
                        <span className="min-w-0 flex-1 truncate text-[12.5px]">Auto</span>
                        {isAuto && <Check size={12} aria-hidden className="shrink-0 text-octo-brass" />}
                        <span className="shrink-0 font-mono text-[10px] text-octo-mute">
                          {strongName ? `director on ${strongName}` : "strong tier not mapped"}
                        </span>
                      </span>
                      <span className="pl-3.5 text-[11.5px] leading-snug text-octo-sage">
                        {strongName
                          ? "The strong model decides with a lean context; tiered sub-agents do the reading, testing and reviewing."
                          : "Map the strong tier in Settings › Models to run the economy director."}
                      </span>
                    </button>
                    <div className="mx-3 my-1.5 h-px bg-octo-hairline-soft" />
                  </>
                )}

                {/* Recommended — intent-based picks. Three rows max, each
                    prefaced by the intent (serif) and showing the
                    matching model row. Always visible regardless of filters. */}
                {recommendations.length > 0 && (
                  <>
                    <div className="octo-label px-3 pb-1 pt-1.5 leading-none">
                      Recommended
                    </div>
                    {recommendations.map(({ intent, entry }) => (
                      <div
                        key={`rec-${intent}`}
                        className="flex items-center gap-1.5"
                      >
                        <span className="w-[68px] shrink-0 pl-3 text-[11px] text-octo-sage">
                          {intent}
                        </span>
                        <div className="flex-1">
                          <ModelRow
                            model={entry.model}
                            providerName={entry.providerName}
                            isActive={activeModel === entry.model.id}
                            onClick={() => handleSelect(entry.model.id)}
                          />
                        </div>
                      </div>
                    ))}
                    <div className="mx-3 my-1.5 h-px bg-octo-hairline-soft" />
                  </>
                )}

                {/* Recents — last 3 selected models, pinned at the top so the
                    user can flip between the ones they actually use without
                    scanning every provider. */}
                {recentEntries.length > 0 && (
                  <>
                    <div className="octo-label px-3 pb-1 pt-1.5 leading-none">
                      Recents
                    </div>
                    {recentEntries.map(({ model, providerName }) => (
                      <ModelRow
                        key={`recent-${model.id}`}
                        model={model}
                        providerName={providerName}
                        isActive={activeModel === model.id}
                        onClick={() => handleSelect(model.id)}
                      />
                    ))}
                    <div className="mx-3 my-1.5 h-px bg-octo-hairline-soft" />
                  </>
                )}

                {visibleProviders.length === 0 ? (
                  <div className="px-3 py-2 text-[12px] text-octo-mute">
                    No models match the current filter.
                  </div>
                ) : (
                  restProviders.map((provider, idx) => (
                    <div key={provider.name}>
                      {idx > 0 && (
                        <div className="mx-3 my-1.5 h-px bg-octo-hairline-soft" />
                      )}
                      <ProviderGroup provider={provider} activeModel={activeModel} onSelect={handleSelect} />
                    </div>
                  ))
                )}
              </div>
            )}
          </div>,
          document.body,
        )}

    </div>
  );
}

/**
 * Single model row in the dropdown. Shared between the Recents section and
 * the per-provider sections — keeping the markup in one place means the two
 * stay visually consistent.
 */
function ModelRow({
  model,
  providerName,
  isActive,
  onClick,
}: {
  model: ModelInfo;
  providerName: string;
  isActive: boolean;
  onClick: () => void;
}) {
  const label = model.displayName || model.id;
  const dot = providerColor(providerName);

  // Static per-provider rates — the picker is a reference surface for
  // comparing providers, not a live cost estimator. The inline preview
  // below the chat input handles "what does THIS prompt cost?" because
  // there you can edit text and see the number update in place.
  // A model Octopush has no price for reads "unpriced", never "free/free".
  const rates = model.unpriced ? "unpriced" : `${formatCost(model.inputCostPerM)}/${formatCost(model.outputCostPerM)}`;
  const meta = `${rates} · ${formatContextTokens(model.maxContext)} ctx`;

  return (
    <button
      role="option"
      aria-selected={isActive}
      onClick={onClick}
      className={clsx(
        "flex w-full flex-col gap-0.5 overflow-hidden px-3 py-1.5 text-left text-octo-ivory transition-colors",
        isActive ? "bg-octo-panel-2" : "hover:bg-octo-panel-2",
      )}
    >
      {/* Line 1 — dot · name (truncates) · cost/ctx (right) */}
      <span className="flex w-full min-w-0 items-center gap-2">
        <span
          aria-hidden
          className="h-1.5 w-1.5 shrink-0 rounded-full"
          style={{ backgroundColor: dot }}
        />
        <span className="min-w-0 flex-1 truncate text-[12.5px]">{label}</span>
        {isActive && <Check size={12} aria-hidden className="shrink-0 text-octo-brass" />}
        <span className="shrink-0 font-mono text-[10px] text-octo-mute">{meta}</span>
      </span>
      {/* Line 2 — the curated tags, as data chips (Atelier, refined: no
          pills, no brass), wrapping under the name. */}
      {model.tags && model.tags.length > 0 && (
        <span className="flex flex-wrap items-center gap-1 pl-3.5">
          {model.tags.map((tag) => (
            <span
              key={tag}
              className="rounded-control bg-octo-panel-2 px-1.5 py-px font-mono text-[10px] leading-tight text-octo-mute"
            >
              {tag}
            </span>
          ))}
        </span>
      )}
    </button>
  );
}

/** One provider's heading (in the label voice; its text stays the
 *  provider's name in capitals) and its model rows. */
function ProviderGroup({
  provider,
  activeModel,
  onSelect,
}: {
  provider: { name: string; models: ModelInfo[] };
  activeModel: string;
  onSelect: (modelId: string) => void;
}) {
  return (
    <>
      <div className="octo-label px-3 pb-1 pt-1.5 leading-none">
        {provider.name === "ollama" ? "OLLAMA · local" : provider.name.toUpperCase()}
      </div>
      {provider.models.map((model) => (
        <ModelRow
          key={model.id}
          model={model}
          providerName={provider.name}
          isActive={activeModel === model.id}
          onClick={() => onSelect(model.id)}
        />
      ))}
    </>
  );
}
