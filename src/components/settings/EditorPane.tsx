// Settings → Editor — code-editor preferences: word wrap, font size, tab width,
// line numbers, and the external "Open in editor" command, as one card of
// rows. Split out of General so behavior and editor concerns no longer share
// a pane.
import { useEffect, useState } from "react";
import { useEditorPrefs, FONT_MIN, FONT_MAX, TAB_WIDTHS } from "../../stores/editorPrefsStore";
import { ipc } from "../../lib/ipc";
import { tourId } from "../../lib/tour/ids";
import type { EditorChoice } from "../../lib/types";
import { SegmentedControl } from "../controls/SegmentedControl";
import { Stepper } from "../controls/Stepper";
import { PaneHeader, ROW_INPUT, SettingRow, SettingsCard, ToggleRow } from "./shared";

export function EditorPane() {
  const wrap = useEditorPrefs((s) => s.wrap);
  const setWrap = useEditorPrefs((s) => s.setWrap);
  const lineNumbers = useEditorPrefs((s) => s.lineNumbers);
  const setLineNumbers = useEditorPrefs((s) => s.setLineNumbers);

  return (
    <>
      <PaneHeader title="Editor" lead="The editor in Review." />

      <SettingsCard>
        <ToggleRow
          testId="editor-wrap"
          label="Word wrap"
          description="Wrap long lines to the editor width instead of scrolling horizontally."
          checked={wrap}
          onChange={setWrap}
        />
        <FontSizeRow />
        <TabWidthRow />
        <ToggleRow
          testId="editor-linenumbers"
          label="Line numbers"
          description="Show line numbers in the editor gutter."
          checked={lineNumbers}
          onChange={setLineNumbers}
        />
        <EditorCommandRow />
      </SettingsCard>
    </>
  );
}

function FontSizeRow() {
  const fontSize = useEditorPrefs((s) => s.fontSize);
  const setFontSize = useEditorPrefs((s) => s.setFontSize);
  return (
    <SettingRow
      title="Font size"
      tour={tourId("settings-editor-font-size")}
      help={`Editor text size in pixels, from ${FONT_MIN} to ${FONT_MAX}.`}
      control={
        <Stepper
          value={fontSize}
          min={FONT_MIN}
          max={FONT_MAX}
          onChange={setFontSize}
          ariaLabel="Editor font size"
        />
      }
    />
  );
}

function TabWidthRow() {
  const tabWidth = useEditorPrefs((s) => s.tabWidth);
  const setTabWidth = useEditorPrefs((s) => s.setTabWidth);
  return (
    <SettingRow
      title="Tab width"
      help="Spaces per indentation level."
      control={
        <SegmentedControl
          size="sm"
          moveOnly
          ariaLabel="Tab width"
          value={String(tabWidth)}
          onChange={(v) => setTabWidth(Number(v))}
          options={TAB_WIDTHS.map((w) => ({ value: String(w), label: String(w) }))}
        />
      }
    />
  );
}

function EditorCommandRow() {
  const [cmd, setCmd] = useState("");
  const [detected, setDetected] = useState<EditorChoice[]>([]);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    ipc.getSettings().then((s) => setCmd(s.editorCommand ?? "")).catch(() => {});
    ipc.detectEditors().then(setDetected).catch(() => {});
  }, []);

  async function persist() {
    const s = await ipc.getSettings();
    await ipc.saveSettings({ ...s, editorCommand: cmd.trim() || null });
    setSaved(true);
    setTimeout(() => setSaved(false), 1500);
  }

  return (
    <SettingRow
      title="Editor command"
      htmlFor="editor-command-input"
      tour={tourId("settings-editor-command")}
      help={
        <>
          Used by "Open in editor" in the rail. Leave empty to auto-detect.
          {detected.length > 0 && ` Detected: ${detected.map((e) => e.name).join(", ")}.`}
          {saved && <span className="octo-fade-in mt-0.5 block font-mono text-[11px] text-octo-verdigris">Saved</span>}
        </>
      }
      control={
        <input
          id="editor-command-input"
          value={cmd}
          onChange={(e) => setCmd(e.target.value)}
          onBlur={persist}
          placeholder={detected[0]?.command ?? "code"}
          spellCheck={false}
          className={`h-7 w-[180px] ${ROW_INPUT} font-mono text-[12px]`}
        />
      }
    />
  );
}
