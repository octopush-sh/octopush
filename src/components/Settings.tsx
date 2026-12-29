// Settings — the shell. Owns the room, the grouped left nav, and the pane
// router. Each pane lives in its own focused module under ./settings
// (Atelier, refined, #1352, spec §4.8).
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
import { ProjectsPane } from "./settings/ProjectsPane";
import { ModelsPane } from "./settings/ModelsPane";
import { RoutinesPane } from "./settings/RoutinesPane";
import { AppearancePane } from "./settings/AppearancePane";
import { UsagePane } from "./settings/UsagePane";
import { ShortcutsPane } from "./settings/ShortcutsPane";
import { PrivacyPane } from "./settings/PrivacyPane";
import { IntegrationsPane } from "./settings/IntegrationsPane";
import { AboutPane } from "./settings/AboutPane";
import { AccountPane } from "./settings/AccountPane";
import { OverlayRoom, RoomHeader } from "./primitives/OverlayRoom";
import { Button, FOCUS_RING } from "./controls/Button";
import { usePerfStore } from "../stores/perfStore";

interface Props {
  open: boolean;
  initialTab?: SettingsTab;
  /** A section to bring into view on open (Talk's "Raise the cap" → Budgets). */
  focus?: "budgets" | null;
  onClose: () => void;
  onIssueTrackerConfigSaved?: () => void;
  /** Open an absolute path in Review's editor (Readiness's "Open MEMORY.md");
   *  absent with no workspace to open it in. Settings closes first. */
  onOpenFile?: (path: string) => void;
}

export function Settings({ open, initialTab = "general", focus = null, onClose, onIssueTrackerConfigSaved, onOpenFile }: Props) {
  const [tab, setTab] = useState<SettingsTab>(initialTab);

  // When (re)opened, jump to the requested tab.
  useEffect(() => {
    if (open) setTab(initialTab);
  }, [open, initialTab]);

  if (!open) return null;

  return (
    <OverlayRoom onClose={onClose} ariaLabel="Settings">
      {/* Header (spec §4.8): the Octo, the label, and Close. The room has no
          headline of its own; each pane carries one. `RoomHeader` leaves the
          traffic lights their room and drags the window (#1402). */}
      <RoomHeader className="gap-2.5 pr-4">
        <OctoMark size={18} />
        <h1 className="octo-label">Settings</h1>
        <Button
          variant="quiet"
          onClick={onClose}
          aria-label="Close settings"
          title="Close settings (Esc)"
          className="ml-auto"
        >
          <kbd className="font-mono text-[10.5px] font-normal text-octo-mute">Esc</kbd>
          Close
        </Button>
      </RoomHeader>

      {/* Body: grouped nav + pane. The nav column takes the room's plain onyx
          ground, so the room's brass wash stays behind the pane: the current
          row's `panel` steps off the same ground on every tab, top to bottom
          (#1406). */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <nav
          aria-label="Settings sections"
          className="flex w-[220px] shrink-0 flex-col overflow-y-auto border-r border-octo-hairline-soft bg-octo-onyx px-2.5 pb-4 pt-1.5"
        >
          {SETTINGS_GROUPS.map((group) => (
            <div key={group.label}>
              <div className="octo-label px-2.5 pb-1 pt-3.5">{group.label}</div>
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
        </nav>

        {/* Pane — keyed so the active pane crossfades when the tab changes, and
            scroll resets to top on switch. Every pane renders in the one
            content column (`--settings-content`), so cards end at the same x
            on every tab; panes set no width of their own. */}
        <main key={tab} className="octo-fade-in flex-1 overflow-y-auto px-8 pb-12 pt-2">
          <div data-testid="settings-content" className="max-w-[var(--settings-content)]">
            {tab === "general" && (
              <GeneralPane
                onShowCaches={() => {
                  usePerfStore.getState().setDetailsOpen(true);
                  onClose();
                }}
                onOpenFile={
                  onOpenFile
                    ? (path) => {
                        onClose();
                        onOpenFile(path);
                      }
                    : undefined
                }
              />
            )}
            {tab === "projects" && <ProjectsPane />}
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
  projects: tourId("settings-nav-projects"),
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
  // Every row has the same height, font and weight in every state; only the
  // ground, the lift and the ink mark the current row (spec §4.8: `panel`,
  // `--lift-soft`, ivory; no brass fill, no brass border), so switching tabs
  // never moves a row below it.
  return (
    <button
      type="button"
      data-tour={tour}
      onClick={onClick}
      aria-current={active ? "page" : undefined}
      className={`mb-px flex h-8 w-full items-center rounded-control px-2.5 text-left transition-[color,background-color,box-shadow] duration-[var(--dur-quick)] ease-[var(--ease-octo)] ${FOCUS_RING} ${
        active
          ? "bg-octo-panel text-octo-ivory shadow-[var(--lift-soft)]"
          : "text-octo-sage hover:bg-octo-panel-2 hover:text-octo-ivory"
      }`}
    >
      <span className="truncate font-sans text-[13px]">{label}</span>
    </button>
  );
}
