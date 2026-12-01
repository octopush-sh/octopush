import { clsx } from "clsx";
import { useRef, type KeyboardEvent } from "react";
import { GitCompare, MessageSquare, SquareTerminal, Waypoints, type LucideIcon } from "lucide-react";
import { MODES, MODE_LABELS, MODE_SHORTCUTS, type WorkspaceMode } from "../lib/modes";
import { useAttentionStore } from "../stores/attentionStore";
import { tourId } from "../lib/tour/ids";
import { SEGMENT_TRAY, segmentClass } from "./controls/SegmentedControl";

// `data-tour` ids for the segments (docs/WHATS-NEW.md §2).
const MODE_TOUR: Record<WorkspaceMode, string> = {
  talk: tourId("mode-talk"),
  run: tourId("mode-run"),
  review: tourId("mode-review"),
  direct: tourId("mode-direct"),
};

/** One glyph per mode, because the words alone carry culture: "Run" reads as
 *  *execute something* to one developer and *where my shells are* to another.
 *  Icons go on all four segments — iconising only Run would read as a special
 *  case rather than a mode — and the labels stay, because mode navigation is
 *  where a wrong guess costs the most. Only a window of 1180px or less sheds
 *  them, and only on the inactive modes, which keep their icon and tooltip. */
const MODE_ICON: Record<WorkspaceMode, LucideIcon> = {
  run: SquareTerminal,
  talk: MessageSquare,
  review: GitCompare,
  direct: Waypoints,
};

interface Props {
  mode: WorkspaceMode;
  onChange: (next: WorkspaceMode) => void;
  /** When set, an attention flag for this workspace marks the Run or Talk
   *  segment (whichever corresponds to the flag's kind), so the user knows to
   *  switch modes *within* the workspace they're already in. Without this, an
   *  in-workspace alert would be silently swallowed by the cross-workspace
   *  monogram filter. */
  workspaceId?: string;
}

/**
 * The mode switcher (Atelier, refined, #1352, spec §3.3): the segmented
 * control at the window bar's centre. The one segmented tablist in the app —
 * modes are navigation, so it is a tablist with one tab stop whose arrow keys
 * (and Home / End) move to a mode and open it. Its look is the segmented
 * control's (`SEGMENT_TRAY`, `segmentClass`): sans title-case labels, the
 * chosen segment raised on `panel` with its icon in brass, the rest mute.
 *
 * A mode that needs you (an attention flag for this workspace, on a mode you
 * are not in) carries a brass dot at the segment's corner, pulsing as the
 * beacon does and a static ring under reduced motion, and says so in its name
 * and tooltip.
 */
export function ModeSwitcher({ mode, onChange, workspaceId }: Props) {
  const flag = useAttentionStore((s) =>
    workspaceId ? s.flagsByWs[workspaceId] : undefined,
  );
  // Map the flag's kind to the mode that should be marked. Only when the user
  // is in a DIFFERENT mode than the one needing attention — otherwise the
  // alert and the user are already on the same surface and the mark is noise.
  const flagMode: WorkspaceMode | null =
    flag?.kind === "chat" ? "talk" : flag?.kind === "terminal" ? "run" : null;
  const needsYou = (m: WorkspaceMode) => flagMode === m && mode !== m;

  const refs = useRef(new Map<WorkspaceMode, HTMLButtonElement>());
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    // A modified arrow is an app shortcut (⌘⌥← / → cycles sessions), never a
    // mode change: let it through untouched.
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const at = MODES.indexOf(mode);
    const last = MODES.length - 1;
    let to: number | null = null;
    if (e.key === "ArrowRight") to = at === last ? 0 : at + 1;
    else if (e.key === "ArrowLeft") to = at === 0 ? last : at - 1;
    else if (e.key === "Home") to = 0;
    else if (e.key === "End") to = last;
    if (to === null) return;
    e.preventDefault();
    const next = MODES[to];
    onChange(next);
    refs.current.get(next)?.focus();
  };

  return (
    <div
      data-tour="mode-switcher"
      role="tablist"
      aria-label="Workspace mode"
      aria-orientation="horizontal"
      onKeyDown={onKeyDown}
      // The tray is a control's boundary: `border-strong` (3:1, WCAG 1.4.11),
      // never the decorative hairline.
      className={`${SEGMENT_TRAY} inline-flex`}
    >
      {MODES.map((m) => {
        const active = m === mode;
        const marked = needsYou(m);
        const Icon = MODE_ICON[m];
        const name = marked ? `${MODE_LABELS[m]} needs your attention` : MODE_LABELS[m];
        return (
          <button
            key={m}
            ref={(el) => {
              if (el) refs.current.set(m, el);
              else refs.current.delete(m);
            }}
            type="button"
            role="tab"
            data-tour={MODE_TOUR[m]}
            onClick={() => onChange(m)}
            aria-selected={active}
            tabIndex={active ? 0 : -1}
            // Named outright: on a narrow bar an inactive mode is its icon
            // alone, and a hidden label names nothing.
            aria-label={name}
            title={marked ? name : `${MODE_LABELS[m]} (${MODE_SHORTCUTS[m]})`}
            className={clsx("octo-mode-seg", segmentClass({ chosen: active }))}
          >
            <Icon
              size={13}
              strokeWidth={1.75}
              aria-hidden
              className={clsx("shrink-0 transition-colors duration-[var(--dur-quick)]", active && "text-octo-brass")}
            />
            {/* A rung of the bar's ladder (styles.css, `.octo-bar`): the
                chosen mode always keeps its label. */}
            <span className="octo-demote octo-demote-mode-label">{MODE_LABELS[m]}</span>
            {marked && (
              <span
                aria-hidden
                data-testid="mode-attention"
                className="octo-stage-pulse pointer-events-none absolute right-1 top-1 h-[5px] w-[5px] rounded-full bg-octo-brass"
              />
            )}
          </button>
        );
      })}
    </div>
  );
}
