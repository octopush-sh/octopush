// Settings → Appearance — the theme picker. Each card renders a live preview
// built from the theme's real palette; the card is the swatch, so no hex caption.
// The pre-redesign palettes sit in their own Legacy group below the current family.
// Under them, the Terminal section: the terminal ground (Atelier, refined,
// #1352, spec §3.11), then the face, size, line height, cursor and density
// (terminal polish) with a preview of them.
import { useRef, type KeyboardEvent } from "react";
import { Check } from "lucide-react";
import { useThemeStore } from "../../stores/themeStore";
import { useTerminalPrefs, type TerminalGround } from "../../stores/terminalPrefsStore";
import { isLegacyTheme, themeLabel } from "../../lib/themeNames";
import type { ThemeConfig } from "../../lib/types";
import { FOCUS_RING } from "../controls/Button";
import { PANE_SECTIONS, PaneHeader, SectionTitle, Segments, SettingRow, SettingsCard } from "./shared";
import {
  TerminalCursorRows,
  TerminalDensityRow,
  TerminalFontRow,
  TerminalPreview,
  TerminalSizeRows,
} from "./TerminalOptions";

const GROUND_OPTIONS: ReadonlyArray<{ value: TerminalGround; label: string }> = [
  { value: "theme", label: "Theme" },
  { value: "other", label: "Other" },
];

export function AppearancePane() {
  const { themes, theme: current, apply } = useThemeStore();
  const ground = useTerminalPrefs((s) => s.ground);
  const setGround = useTerminalPrefs((s) => s.setGround);
  const family = themes.filter((t) => !isLegacyTheme(t.name));
  const legacy = themes.filter((t) => isLegacyTheme(t.name));

  // Only promise legacy themes when the list really has some to show.
  const lead = legacy.length > 0
    ? "Every theme runs the same design. Pick a mood. The legacy themes are listed below the current family."
    : "Every theme runs the same design. Pick a mood.";

  return (
    <>
      <PaneHeader title="Appearance" lead={lead} />

      <div className={PANE_SECTIONS}>
        <section>
          <SectionTitle id="settings-theme-family">Theme</SectionTitle>
          <ThemeGrid
            themes={family}
            current={current?.name ?? null}
            onSelect={(t) => void apply(t)}
            labelledBy="settings-theme-family"
          />
        </section>

        {legacy.length > 0 && (
          <section data-tour="settings-appearance-legacy">
            <SectionTitle id="settings-theme-legacy">Legacy</SectionTitle>
            <ThemeGrid
              themes={legacy}
              current={current?.name ?? null}
              onSelect={(t) => void apply(t)}
              labelledBy="settings-theme-legacy"
            />
          </section>
        )}

        {/* The same choice as the Run card's ground toggle. */}
        <section data-tour="settings-appearance-terminal-ground">
          <SectionTitle>Terminal</SectionTitle>
          <SettingsCard>
            <SettingRow
              title="Terminal ground"
              help="Follow the theme, or always use the other ground: light under a dark theme, dark under a light one. It changes the terminal alone."
              control={
                <Segments
                  value={ground}
                  options={GROUND_OPTIONS}
                  onChange={setGround}
                  ariaLabel="Terminal ground"
                  testId="settings-terminal-ground"
                />
              }
            />
            <TerminalFontRow />
            <TerminalSizeRows />
            <TerminalCursorRows />
            <TerminalDensityRow />
            <TerminalPreview />
          </SettingsCard>
        </section>
      </div>
    </>
  );
}

/** One group of theme cards: a radiogroup with one tab stop (spec §5). The
 *  arrows move between cards; Enter, Space or a click chooses, because
 *  choosing a theme repaints the whole window and rewrites `theme.json`,
 *  which is too much to do on every arrow press. */
function ThemeGrid({ themes, current, onSelect, labelledBy }: {
  themes: ThemeConfig[];
  current: string | null;
  onSelect: (t: ThemeConfig) => void;
  labelledBy: string;
}) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const at = themes.findIndex((t) => t.name === current);
  const stop = at === -1 ? 0 : at;

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const from = refs.current.findIndex((el) => el === document.activeElement);
    const here = from === -1 ? stop : from;
    const last = themes.length - 1;
    let to: number | null = null;
    // Two columns: left / right step by one, up / down by a row.
    if (e.key === "ArrowRight") to = here === last ? 0 : here + 1;
    else if (e.key === "ArrowLeft") to = here === 0 ? last : here - 1;
    else if (e.key === "ArrowDown") to = Math.min(last, here + 2);
    else if (e.key === "ArrowUp") to = Math.max(0, here - 2);
    else if (e.key === "Home") to = 0;
    else if (e.key === "End") to = last;
    if (to === null) return;
    e.preventDefault();
    refs.current[to]?.focus();
  };

  return (
    <div role="radiogroup" aria-labelledby={labelledBy} onKeyDown={onKeyDown} className="grid grid-cols-2 gap-2.5">
      {themes.map((t, i) => (
        <ThemeCard
          key={t.name}
          ref={(el) => {
            refs.current[i] = el;
          }}
          theme={t}
          active={current === t.name}
          tabStop={i === stop}
          onSelect={() => onSelect(t)}
        />
      ))}
    </div>
  );
}

function ThemeCard({ theme, active, tabStop, onSelect, ref }: {
  theme: ThemeConfig;
  active: boolean;
  tabStop: boolean;
  onSelect: () => void;
  ref: (el: HTMLButtonElement | null) => void;
}) {
  return (
    <button
      ref={ref}
      type="button"
      role="radio"
      aria-checked={active}
      tabIndex={tabStop ? 0 : -1}
      onClick={onSelect}
      className={`flex flex-col gap-2 rounded-pop border bg-octo-panel p-2.5 text-left transition-[border-color,box-shadow] duration-[var(--dur-quick)] ease-[var(--ease-octo)] ${FOCUS_RING} ${
        active
          ? "border-[var(--brass-dim)] shadow-[var(--lift-soft)]"
          : "border-octo-hairline-soft hover:border-octo-border-strong"
      }`}
    >
      {/* Live preview built from the theme's own palette: its ground, a panel
          band, and four inks (accent · text · success · the recessed panel). */}
      <span
        className="relative block h-11 overflow-hidden rounded-control"
        style={{ background: theme.bg, border: `1px solid ${theme.border}` }}
        aria-hidden
      >
        <span className="absolute inset-x-1.5 top-1.5 block h-2.5 rounded-[3px]" style={{ background: theme.panel }} />
        <span className="absolute bottom-1.5 left-1.5 flex items-center gap-1">
          <span className="block h-3.5 w-3.5 rounded-full" style={{ background: theme.accent }} />
          <span className="block h-3.5 w-3.5 rounded-full" style={{ background: theme.text }} />
          <span className="block h-3.5 w-3.5 rounded-full" style={{ background: theme.success }} />
          <span className="block h-3.5 w-3.5 rounded-full" style={{ background: theme.panel2 }} />
        </span>
      </span>

      <span className="flex items-center justify-between">
        <span className="text-[13px] font-medium text-octo-ivory">{themeLabel(theme.name)}</span>
        {active && (
          <span className="octo-pop-in text-octo-brass" title="The current theme" aria-label="Active theme">
            <Check size={14} aria-hidden />
          </span>
        )}
      </span>
    </button>
  );
}
