// Settings → Shortcuts — a read-only reference of every keybinding.
import { MODES, MODE_LABELS, MODE_SHORTCUTS } from "../../lib/modes";
import { tourId } from "../../lib/tour/ids";
import { PANE_SECTIONS, PaneHeader, SETTINGS_CARD, SectionTitle } from "./shared";

export function ShortcutsPane() {
  return (
    <>
      <PaneHeader
        title="Shortcuts"
        lead="The keys, for reference. Every keybinding Octopush respects."
      />

      <div className={PANE_SECTIONS}>
        <ShortcutGroup title="Navigation">
          <Shortcut keys="⌘1 … ⌘9" desc="Switch to workspace N" />
          {/* In switcher order, from the same table as its tooltips. */}
          {MODES.map((m, i) => (
            <Shortcut
              key={m}
              keys={MODE_SHORTCUTS[m]}
              desc={`${MODE_LABELS[m]} mode`}
              tour={i === 0 ? tourId("settings-shortcuts-modes") : undefined}
            />
          ))}
          <Shortcut keys="⌘⇧M" desc="Mission Control" />
          <Shortcut keys="⌘⇧L" desc="Logbook Room" />
          <Shortcut keys={"⌘\\"} desc="Toggle companion" />
        </ShortcutGroup>

        <ShortcutGroup title="Actions">
          <Shortcut keys="⌘K" desc="Command palette" />
          <Shortcut keys="⌘N" desc="New workspace" />
          <Shortcut keys="⌘," desc="Open Settings" />
          <Shortcut keys="⌘⇧T" desc="Open Settings · Usage" />
        </ShortcutGroup>

        <ShortcutGroup title="Rail">
          <Shortcut keys="⌘⌥G" desc="Move the focused mission or project to a group" />
          <Shortcut keys="⇧F10" desc="Open the focused row's menu" />
          <Shortcut keys="⌘-click · ⇧-click" desc="Select several missions of one project" />
          <Shortcut keys="Esc" desc="Clear the selection" />
        </ShortcutGroup>

        <ShortcutGroup title="Talk">
          <Shortcut keys="↵" desc="Send message" />
          <Shortcut keys="⇧↵" desc="New line in message" />
          <Shortcut keys="Esc" desc="Stop the running turn" />
          <Shortcut keys="⌘⌥N" desc="New conversation" />
          <Shortcut keys="⌘⌥K" desc="Switch conversation" />
          <Shortcut keys="⌘⌥A" desc="Focus the oldest waiting approval card" />
          <Shortcut keys="⌘⌥P" desc="Next permission mode, with the composer focused" />
          <Shortcut keys="⌘⌥E" desc="Expand the draft to read and edit it, with the composer focused" />
          <Shortcut keys="⌘↵" desc="Approval card focused: approve (on a credentials or secret card, the safe answer)" />
          <Shortcut keys="Esc" desc="Approval card focused: deny" />
          <Shortcut keys="⌘." desc="Crew row focused: stop that sub-agent; the rest go on" />
        </ShortcutGroup>

        <ShortcutGroup title="Run">
          <Shortcut keys="⌘⌥K" desc="Switch session" />
        </ShortcutGroup>
      </div>
    </>
  );
}

function ShortcutGroup({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section>
      <SectionTitle>{title}</SectionTitle>
      <ul className={`divide-y divide-octo-hairline-soft ${SETTINGS_CARD}`}>
        {children}
      </ul>
    </section>
  );
}

function Shortcut({ keys, desc, tour }: { keys: string; desc: string; tour?: string }) {
  return (
    <li data-tour={tour} className="flex min-h-8 items-center justify-between gap-4 px-3.5 py-2">
      <span className="text-[13px] text-octo-ivory">{desc}</span>
      {/* A key binding is data: the chip (mono 11 on panel-2, no border). */}
      <kbd className="shrink-0 whitespace-nowrap rounded-control bg-octo-panel-2 px-[7px] py-[2px] font-mono text-[11px] text-octo-sage">
        {keys}
      </kbd>
    </li>
  );
}
