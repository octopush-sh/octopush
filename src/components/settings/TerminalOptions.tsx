// Settings → Appearance → Terminal, below the Terminal ground row: the
// terminal's face, size, line height, cursor and density (terminal polish,
// follow-up to #1352), and a preview on the terminal's ground. Every choice
// applies to the open terminals at once (TerminalPane subscribes), so the
// preview is the only terminal this pane needs to show.
import { useMemo, type CSSProperties } from "react";
import {
  TERMINAL_FONT_SIZE_MAX,
  TERMINAL_FONT_SIZE_MIN,
  TERMINAL_FONT_SIZE_STEP,
  TERMINAL_LINE_HEIGHT_MAX,
  TERMINAL_LINE_HEIGHT_MIN,
  TERMINAL_LINE_HEIGHT_STEP,
  isTerminalFaceKey,
  useTerminalPrefs,
  type TerminalCursorStyle,
  type TerminalDensity,
} from "../../stores/terminalPrefsStore";
import { DENSITY_LABEL, fontChoiceNote, fontChoices } from "../../lib/terminalOptions";
import { terminalFaces } from "../../lib/tokens";
import { useReducedMotion } from "../../hooks/useReducedMotion";
import { tourId } from "../../lib/tour/ids";
import { Listbox } from "../controls/Listbox";
import { Stepper } from "../controls/Stepper";
import { ROW_PAD, SettingRow, Segments, ToggleRow } from "./shared";

const CURSOR_OPTIONS: ReadonlyArray<{ value: TerminalCursorStyle; label: string }> = [
  { value: "bar", label: "Bar" },
  { value: "block", label: "Block" },
  { value: "underline", label: "Underline" },
];

const DENSITY_OPTIONS: ReadonlyArray<{ value: TerminalDensity; label: string }> = (
  ["compact", "comfortable", "roomy"] as const
).map((value) => ({ value, label: DENSITY_LABEL[value] }));

export function TerminalFontRow() {
  const font = useTerminalPrefs((s) => s.font);
  const setFont = useTerminalPrefs((s) => s.setFont);
  // Asked once per visit: a face installed meanwhile shows the next time.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const choices = useMemo(() => fontChoices(font), []);
  const options = choices.map((c) => ({ value: c.key, label: c.name, description: fontChoiceNote(c) }));
  if (!options.some((o) => o.value === font)) options.push({ value: font, label: terminalFaces[font], description: undefined });
  return (
    <SettingRow
      title="Font"
      help="The monospace faces this Mac has. A face that goes missing falls back to the next one."
      tour={tourId("settings-terminal-font")}
      control={
        <span data-testid="settings-terminal-font" className="inline-flex">
          <Listbox
            value={font}
            options={options}
            onChange={(v) => {
              if (isTerminalFaceKey(v)) setFont(v);
            }}
            ariaLabel="Terminal font"
            className="w-[180px]"
          />
        </span>
      }
    />
  );
}

export function TerminalSizeRows() {
  const fontSize = useTerminalPrefs((s) => s.fontSize);
  const setFontSize = useTerminalPrefs((s) => s.setFontSize);
  const lineHeight = useTerminalPrefs((s) => s.lineHeight);
  const setLineHeight = useTerminalPrefs((s) => s.setLineHeight);
  return (
    <>
      <SettingRow
        title="Font size"
        help={`In pixels, from ${TERMINAL_FONT_SIZE_MIN} to ${TERMINAL_FONT_SIZE_MAX}. ⌘= and ⌘− still zoom one pane; ⌘0 returns it here.`}
        testId="settings-terminal-font-size"
        control={
          <Stepper
            value={fontSize}
            min={TERMINAL_FONT_SIZE_MIN}
            max={TERMINAL_FONT_SIZE_MAX}
            step={TERMINAL_FONT_SIZE_STEP}
            onChange={setFontSize}
            ariaLabel="Terminal font size"
          />
        }
      />
      <SettingRow
        title="Line height"
        help="The height of each row, as a multiple of the font size."
        testId="settings-terminal-line-height"
        control={
          <Stepper
            value={lineHeight}
            min={TERMINAL_LINE_HEIGHT_MIN}
            max={TERMINAL_LINE_HEIGHT_MAX}
            step={TERMINAL_LINE_HEIGHT_STEP}
            onChange={setLineHeight}
            ariaLabel="Terminal line height"
          />
        }
      />
    </>
  );
}

export function TerminalCursorRows() {
  const style = useTerminalPrefs((s) => s.cursorStyle);
  const setStyle = useTerminalPrefs((s) => s.setCursorStyle);
  const blink = useTerminalPrefs((s) => s.cursorBlink);
  const setBlink = useTerminalPrefs((s) => s.setCursorBlink);
  const reduced = useReducedMotion();
  return (
    <>
      <SettingRow
        title="Cursor"
        help="Its shape in the pane you type in. The other panes show a hollow cell."
        control={
          <Segments
            value={style}
            options={CURSOR_OPTIONS}
            onChange={setStyle}
            ariaLabel="Cursor style"
            testId="settings-terminal-cursor"
          />
        }
      />
      <ToggleRow
        testId="settings-terminal-blink"
        label="Blinking cursor"
        description={
          reduced
            ? "Reduce motion is on in macOS, so the cursor stays still whatever this says."
            : "The cursor stays still under Reduce motion, whatever this says."
        }
        checked={blink}
        onChange={setBlink}
      />
    </>
  );
}

export function TerminalDensityRow() {
  const density = useTerminalPrefs((s) => s.density);
  const setDensity = useTerminalPrefs((s) => s.setDensity);
  return (
    <SettingRow
      title="Density"
      help="The room around the text inside each pane."
      tour={tourId("settings-terminal-density")}
      control={
        <Segments
          value={density}
          options={DENSITY_OPTIONS}
          onChange={setDensity}
          ariaLabel="Terminal density"
          testId="settings-terminal-density"
        />
      }
    />
  );
}

/**
 * The terminal as the choices make it: the face, size and line height, the
 * density's padding, the cursor's shape, on the ground the terminals are on.
 * Drawn in HTML, not xterm: a sample, not a session.
 */
export function TerminalPreview() {
  const prefs = useTerminalPrefs();
  const other = prefs.ground === "other";
  const ink = other ? "text-octo-terminal-alt-fg" : "text-octo-ivory";
  const meta = other ? "text-octo-terminal-alt-fg opacity-70" : "text-octo-mute";
  // The cursor's ink as xterm paints it: the accent on the theme's ground,
  // the other ground's solved ink there (lib/xtermTheme.ts).
  const fill = other ? "bg-octo-terminal-alt-fg" : "bg-octo-brass";
  const shape =
    prefs.cursorStyle === "block"
      ? "h-[1.15em] w-[0.6em] translate-y-[0.2em]"
      : prefs.cursorStyle === "underline"
        ? "h-[2px] w-[0.6em]"
        : "h-[1.15em] w-[2px] translate-y-[0.2em]";
  const cursor = `inline-block ${shape} ${fill}`;
  return (
    <div
      data-testid="settings-terminal-preview"
      data-tour="settings-terminal-preview"
      data-density={prefs.density}
      aria-label="Terminal preview"
      role="img"
      className={`octo-terminal ${ROW_PAD}`}
    >
      {/* The face is a token (`--font-face-<key>`), set as `--terminal-face`
          for `.octo-terminal-face`; size and line height are the user's
          numbers. */}
      <div
        className={`octo-terminal-face overflow-hidden rounded-control border border-octo-hairline-soft px-[var(--terminal-pad-x)] py-[var(--terminal-pad-y)] transition-[padding] duration-[var(--dur-standard)] ${
          other ? "bg-octo-terminal-alt-bg" : "bg-octo-terminal-bg"
        }`}
        style={
          {
            "--terminal-face": `var(--font-face-${prefs.font})`,
            fontSize: `${prefs.fontSize}px`,
            lineHeight: prefs.lineHeight,
          } as CSSProperties
        }
      >
        <div className={meta}>~/projects/sample-app</div>
        <div className={ink}>
          <span className={meta}>$ </span>git status --short
        </div>
        <div className={meta}> M src/App.tsx</div>
        <div className={ink}>
          <span className={meta}>$ </span>
          <span aria-hidden className={cursor} />
        </div>
      </div>
    </div>
  );
}
