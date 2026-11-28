// Settings — the shell. Owns the overlay, the grouped left nav, and the pane
// router. Each pane lives in its own focused module under ./settings.
import { useEffect, useState } from "react";
import {
  SETTINGS_GROUPS,
  SETTINGS_TAB_LABELS,
  type SettingsTab,
} from "../lib/settingsTabs";
import { tourId } from "../lib/tour/ids";
import { OctoMark } from "./icons/OctoMark";
import { GeneralPane } from "./settings/GeneralPane";
import { EditorPane } from "./settings/EditorPane";
import { ModelsPane } from "./settings/ModelsPane";
import { RoutinesPane } from "./settings/RoutinesPane";
import { AppearancePane } from "./settings/AppearancePane";
import { UsagePane } from "./settings/UsagePane";
import { ShortcutsPane } from "./settings/ShortcutsPane";
import { PrivacyPane } from "./settings/PrivacyPane";
import { IntegrationsPane } from "./settings/IntegrationsPane";
import { AboutPane } from "./settings/AboutPane";
import { AccountPane } from "./settings/AccountPane";
import { OverlayRoom, RoomClose } from "./primitives/OverlayRoom";
import { usePerfStore } from "../stores/perfStore";

interface Props {
  open: boolean;
  initialTab?: SettingsTab;
  /** A section to bring into view on open (Talk's "Raise the cap" → Budgets). */
  focus?: "budgets" | null;
  onClose: () => void;
  onIssueTrackerConfigSaved?: () => void;
}

export function Settings({ open, initialTab = "general", focus = null, onClose, onIssueTrackerConfigSaved }: Props) {
  const [tab, setTab] = useState<SettingsTab>(initialTab);

  // When (re)opened, jump to the requested tab.
  useEffect(() => {
    if (open) setTab(initialTab);
  }, [open, initialTab]);

  if (!open) return null;

  return (
    <OverlayRoom onClose={onClose} ariaLabel="Settings">
      {/* Header */}
      <header className="flex items-baseline gap-4 border-b border-octo-hairline px-8 py-6">
        <span className="font-mono text-[10px] uppercase tracking-[0.3em] text-octo-brass">
          Preferences
        </span>
        <span className="flex items-center gap-2.5">
          <OctoMark size={18} />
          <h1 className="brand-wordmark text-[22px] text-octo-ivory">Octopush</h1>
        </span>
        <RoomClose onClose={onClose} label="Close settings" className="ml-auto" />
      </header>

      {/* Body: grouped nav + pane */}
      <div className="flex flex-1 min-h-0 overflow-hidden">
        <aside className="flex w-[200px] shrink-0 flex-col gap-5 overflow-y-auto border-r border-octo-hairline px-3 py-6">
          {SETTINGS_GROUPS.map((group) => (
            <div key={group.label}>
              <div className="mb-1.5 px-3 font-mono text-[9px] uppercase tracking-[0.3em] text-octo-brass">
                {group.label}
              </div>
              {group.tabs.map((t) => (
                <TabButton
                  key={t}
                  label={SETTINGS_TAB_LABELS[t]}
                  tour={SETTINGS_NAV_TOUR[t]}
                  active={tab === t}
                  onClick={() => setTab(t)}
                />
              ))}
            </div>
          ))}
        </aside>

        {/* Pane — keyed so the active pane crossfades when the tab changes, and
            scroll resets to top on switch. Every pane renders in the one
            content column (`--settings-content`), so cards end at the same x
            on every tab; panes set no width of their own. */}
        <main key={tab} className="octo-fade-in flex-1 overflow-y-auto px-10 py-8">
          <div data-testid="settings-content" className="max-w-[var(--settings-content)]">
            {tab === "general" && (
              <GeneralPane
                onShowCaches={() => {
                  usePerfStore.getState().setDetailsOpen(true);
                  onClose();
                }}
              />
            )}
            {tab === "editor" && <EditorPane />}
            {tab === "models" && <ModelsPane />}
            {tab === "routines" && <RoutinesPane />}
            {tab === "appearance" && <AppearancePane />}
            {tab === "usage" && <UsagePane focus={tab === initialTab ? focus : null} />}
            {tab === "shortcuts" && <ShortcutsPane />}
            {tab === "privacy" && <PrivacyPane />}
            {tab === "integrations" && <IntegrationsPane onConfigSaved={onIssueTrackerConfigSaved} />}
            {tab === "account" && <AccountPane />}
            {tab === "about" && <AboutPane />}
          </div>
        </main>
      </div>
    </OverlayRoom>
  );
}

// `data-tour` ids for the nav items (docs/WHATS-NEW.md §2).
const SETTINGS_NAV_TOUR: Record<SettingsTab, string> = {
  general: tourId("settings-nav-general"),
  editor: tourId("settings-nav-editor"),
  models: tourId("settings-nav-models"),
  routines: tourId("settings-nav-routines"),
  appearance: tourId("settings-nav-appearance"),
  usage: tourId("settings-nav-usage"),
  shortcuts: tourId("settings-nav-shortcuts"),
  privacy: tourId("settings-nav-privacy"),
  integrations: tourId("settings-nav-integrations"),
  account: tourId("settings-nav-account"),
  about: tourId("settings-nav-about"),
};

function TabButton({ label, tour, active, onClick }: {
  label: string;
  tour: string;
  active: boolean;
  onClick: () => void;
}) {
  // Every row has the same height, font and 1px border slot in every state;
  // only the ground, border colour and text colour mark the active row, so
  // switching tabs never moves a row below it.
  return (
    <button
      type="button"
      data-tour={tour}
      onClick={onClick}
      aria-current={active ? "page" : undefined}
      className="mb-0.5 flex h-8 w-full items-center rounded-md border border-solid px-3 text-left transition"
      style={
        active
          ? { background: "var(--brass-ghost)", borderColor: "var(--brass-dim)" }
          : { borderColor: "transparent" }
      }
    >
      <span
        className={
          active
            ? "font-sans text-[13px] text-octo-brass"
            : "font-sans text-[13px] text-octo-sage hover:text-octo-ivory"
        }
      >
        {label}
      </span>
    </button>
  );
}
