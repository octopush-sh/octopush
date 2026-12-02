import { WifiOff } from "lucide-react";
import { tourId } from "../../lib/tour/ids";
import { useOnline } from "../../hooks/useOnline";
import { Reveal } from "../primitives/Reveal";
import { SessionTabs } from "./SessionTabs";
import { RunPanes } from "./RunPanes";

interface Props {
  workspaceId: string;
  /** Opens the ⌘⌥K switcher: the tabs' `+N` / `N sessions` button. */
  onOpenSwitcher: () => void;
  /** Open beside: the pairing switcher, for a session's menu and an empty seat. */
  onOpenBeside: () => void;
}

/**
 * Run's one card (Atelier, refined, #1352, spec §3.11 and §4.2): the canvas
 * is this card and nothing else. A 12px corner, the card's quiet edge and
 * `--lift-card` (the surface ladder, owner 2026-12-01: the card stands off
 * the well by tone and shadow, not by a strong border).
 *
 * - **Head** (38px, `card-head`): the session tabs, with the ground toggle
 *   and the layout button at their right end. They are the one row that
 *   names a session: a lone pane has no line of its own under them (owner
 *   feedback on v0.4.169).
 * - **Body** (the theme's terminal ground, which every built-in theme puts on
 *   the card, `panel`; Solarized Dark keeps its base03): the panes, up to
 *   four split by `hairline-soft`; in a split view each under a 28px label
 *   that says which session it shows. The terminals themselves live in
 *   `TerminalHost` and are drawn over the panes' slots, rounding the card's
 *   bottom corners where they reach them (`paneCorners`).
 *
 * The card itself has no entrance animation. A filled `.octo-fade-in` (or
 * any entrance that keeps its opacity or transform) would make the card a
 * stacking context, and the pane dividers' `z-10` would then rank inside it,
 * under the `TerminalHost` frames, which paint in a later layer: their ±3px
 * grip and its washes would be lost over the terminals, leaving a 1px target.
 * The head fades in; the panes enter on their own (the frames fade, a split
 * view's labels rise).
 *
 * There is no prompt line under the terminal (owner, 2026-11-30): a PTY has
 * its own input. Offline, one line above the card says what still works
 * (spec §4.2): sessions on this Mac do; agent CLIs can't reach their models.
 */
export function RunCard({ workspaceId, onOpenSwitcher, onOpenBeside }: Props) {
  const online = useOnline();
  return (
    <div className="flex h-full min-h-0 w-full min-w-0 flex-col">
    <Reveal open={!online} className="shrink-0">
      <p
        role="status"
        data-testid="run-offline"
        data-tour="run-offline"
        className="m-0 flex items-center gap-2 px-1 pb-2 text-[12.5px] text-octo-sage"
      >
        <WifiOff size={14} aria-hidden className="shrink-0 text-octo-warning" />
        You're offline. Sessions on this Mac keep working; agent CLIs can't reach their models.
      </p>
    </Reveal>
    <section
      aria-label="Run"
      data-testid="run-card"
      data-tour={tourId("run-card")}
      className="flex min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden rounded-card border border-octo-card-edge bg-octo-terminal-bg shadow-[var(--lift-card)]"
    >
      <div
        data-testid="run-card-head"
        className="octo-fade-in flex h-[38px] shrink-0 items-center border-b border-octo-card-edge bg-octo-card-head pl-2 pr-1.5"
      >
        <SessionTabs workspaceId={workspaceId} onOpenSwitcher={onOpenSwitcher} onOpenBeside={onOpenBeside} />
      </div>
      <div className="relative min-h-0 min-w-0 flex-1">
        <RunPanes workspaceId={workspaceId} onOpenBeside={onOpenBeside} />
      </div>
    </section>
    </div>
  );
}
