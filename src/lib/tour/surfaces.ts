// Named surfaces a guided tour or a recorded demo can open before a step
// (`open:` in a whats-new changeset — docs/WHATS-NEW.md §3).
//
// Navigation state lives in App.tsx (settings tab, workspace mode, overlays),
// so surfaces don't reach into it: they dispatch an `octo:navigate` event that
// App.tsx handles. The keys of SURFACES are the public names; the changeset
// validator (scripts/whats-new.mjs) reads them from this file, so keep each key
// a quoted string literal.
import type { SettingsTab } from "../settingsTabs";
import type { WorkspaceMode } from "../modes";

export const NAVIGATE_EVENT = "octo:navigate";

export type NavigateDetail =
  | { kind: "settings"; tab: SettingsTab }
  | { kind: "close-settings" }
  /** Close everything a tour may have opened (Settings, palette, rooms). */
  | { kind: "close-overlays" }
  | { kind: "mode"; mode: WorkspaceMode }
  /** Open one Run terminal of a workspace of the open project (the setup toast). */
  | { kind: "terminal"; workspaceId: string; terminalId: string }
  | { kind: "palette" }
  /** Talk's ⌘⌥K conversation switcher (switches to Talk first). */
  | { kind: "conversation-switcher" }
  /** Run's Open beside (⌘D): the pairing switcher, or an empty seat. */
  | { kind: "open-beside" }
  /** The ⌘P file finder of the active workspace. */
  | { kind: "file-finder" }
  | { kind: "mission-control" }
  | { kind: "logbook" };

export function navigate(detail: NavigateDetail): void {
  window.dispatchEvent(new CustomEvent<NavigateDetail>(NAVIGATE_EVENT, { detail }));
}

const settings = (tab: SettingsTab) => () => navigate({ kind: "settings", tab });
const mode = (m: WorkspaceMode) => () => navigate({ kind: "mode", mode: m });

export const SURFACES: Record<string, () => void> = {
  "settings/general": settings("general"),
  "settings/projects": settings("projects"),
  "settings/editor": settings("editor"),
  "settings/models": settings("models"),
  "settings/routines": settings("routines"),
  "settings/appearance": settings("appearance"),
  "settings/usage": settings("usage"),
  "settings/shortcuts": settings("shortcuts"),
  "settings/privacy": settings("privacy"),
  "settings/integrations": settings("integrations"),
  "settings/account": settings("account"),
  "settings/about": settings("about"),
  "mode/talk": mode("talk"),
  "mode/run": mode("run"),
  "mode/review": mode("review"),
  "mode/direct": mode("direct"),
  "run/open-beside": () => navigate({ kind: "open-beside" }),
  "palette": () => navigate({ kind: "palette" }),
  "talk/switcher": () => navigate({ kind: "conversation-switcher" }),
  "file-finder": () => navigate({ kind: "file-finder" }),
  "mission-control": () => navigate({ kind: "mission-control" }),
  "logbook": () => navigate({ kind: "logbook" }),
};

/** Open a named surface. Returns false for an unknown name (the step is then skipped). */
export function openSurface(name: string): boolean {
  const open = SURFACES[name];
  if (!open) return false;
  open();
  return true;
}
