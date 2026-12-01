import { tourId } from "../../lib/tour/ids";
import { SessionLine } from "./SessionLine";
import { RunPanes } from "./RunPanes";

interface Props {
  workspaceId: string;
  /** Opens the ⌘⌥K switcher: the session line's `+N` / `N sessions` button. */
  onOpenSwitcher: () => void;
  /** Open beside: the pairing switcher, for a caption's menu and an empty seat. */
  onOpenBeside: () => void;
}

/**
 * Run's one card (Atelier, refined, #1352, spec §3.11 and §4.2): the canvas
 * is this card and nothing else. A 12px corner, the `border` edge (the
 * terminal card keeps the stronger hairline, like popovers and sheets) and
 * `--lift-soft`.
 *
 * - **Head** (38px, `panel`): the session line, with the layout button at its
 *   right end. It was a row of its own above the canvas (#1352, PR 2).
 * - **Body** (the theme's terminal ground): the panes, each under its 32px
 *   caption, up to four split by `hairline-soft`. The terminals themselves
 *   live in `TerminalHost` and are drawn over the panes' slots, rounding the
 *   card's bottom corners where they reach them (`paneCorners`).
 *
 * There is no prompt line under the terminal (owner, 2026-11-30): a PTY has
 * its own input.
 */
export function RunCard({ workspaceId, onOpenSwitcher, onOpenBeside }: Props) {
  return (
    <section
      aria-label="Run"
      data-testid="run-card"
      data-tour={tourId("run-card")}
      className="octo-fade-in flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden rounded-card border border-octo-border bg-octo-terminal-bg shadow-[var(--lift-soft)]"
    >
      <div
        data-testid="run-card-head"
        className="flex h-[38px] shrink-0 items-center border-b border-octo-hairline-soft bg-octo-panel pl-2 pr-1.5"
      >
        <SessionLine workspaceId={workspaceId} onOpenSwitcher={onOpenSwitcher} />
      </div>
      <div className="relative min-h-0 min-w-0 flex-1">
        <RunPanes workspaceId={workspaceId} onOpenBeside={onOpenBeside} />
      </div>
    </section>
  );
}
