import { tourId } from "../../lib/tour/ids";
import { useEffect } from "react";
import { Eye, Hand, Lock, PencilLine, type LucideIcon } from "lucide-react";
import { usePermissionModeStore } from "../../stores/permissionModeStore";
import { Selector } from "../controls/Selector";
import { FOCUS_RING } from "../controls/Button";
import {
  FORCED_HINT,
  MODE_CHORD,
  PERMISSION_MODES,
  PERMISSION_MODE_HELP,
  PERMISSION_MODE_HINTS,
  PERMISSION_MODE_LABELS,
  nextPermissionMode,
  type PermissionMode,
} from "../../lib/permissionModes";

/** Each mode's icon: the composer's selector and the command palette's rows. */
export const PERMISSION_MODE_ICONS: Record<PermissionMode, LucideIcon> = { plan: Eye, ask: Hand, edit: PencilLine };
const ICONS = PERMISSION_MODE_ICONS;

const OPTIONS = PERMISSION_MODES.map((m) => ({
  value: m,
  label: PERMISSION_MODE_LABELS[m],
  help: PERMISSION_MODE_HELP[m],
  icon: ICONS[m],
  title: `${PERMISSION_MODE_LABELS[m]}: ${PERMISSION_MODE_HINTS[m]}`,
}));

interface Props {
  threadId: string;
  /** A turn is running: the mode is read again when it ends. */
  streaming: boolean;
}

/**
 * The Composer's permission-mode selector (#1231; a selector in the
 * composer's bar, Atelier, refined, #1352): Plan only, Ask first or Edit
 * freely for this conversation, readable at rest with its icon, the three
 * modes one click away. It shows the mode the turns run in, so a read-only
 * mission that forces Plan only shows as such, with a `Lock` and no popover,
 * and can't be changed. ⌘⌥P (the Composer's chord) moves to the next. A
 * change during a turn applies from its next round.
 */
export function PermissionModeControl({ threadId, streaming }: Props) {
  const mode = usePermissionModeStore((s) => s.byThread[threadId]);
  const load = usePermissionModeStore((s) => s.load);
  const setMode = usePermissionModeStore((s) => s.set);

  // Read for each conversation, and again when a turn ends: a mission may
  // have started or settled meanwhile.
  useEffect(() => {
    void load(threadId);
  }, [threadId, streaming, load]);

  if (!mode) return null;
  const current = mode.effective;
  const label = PERMISSION_MODE_LABELS[current];

  if (mode.forced) {
    return (
      <button
        type="button"
        aria-disabled="true"
        aria-label={`Permission mode: ${label}. ${FORCED_HINT}`}
        title={`${label}. ${FORCED_HINT} The mode can't be changed while it is.`}
        data-tour="talk-permission-mode"
        className={`flex h-7 cursor-default items-center gap-1.5 rounded-control border border-transparent px-2 text-[12.5px] text-octo-sage ${FOCUS_RING}`}
      >
        <Lock size={14} aria-hidden className="shrink-0 text-octo-mute" />
        <span>{label}</span>
      </button>
    );
  }

  const next = PERMISSION_MODE_LABELS[nextPermissionMode(current)];
  return (
    <Selector
      icon={ICONS[current]}
      label="Permission mode"
      value={current}
      options={OPTIONS}
      onChoose={(m) => void setMode(threadId, m)}
      ariaLabel={`Permission mode: ${label}`}
      keyShortcuts="Meta+Alt+P"
      title={`Permission mode: ${label}. ${PERMISSION_MODE_HINTS[current]} ${MODE_CHORD} switches to ${next} (with the focus in the composer).`}
      tour={tourId("talk-permission-mode")}
    />
  );
}
