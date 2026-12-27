// Settings → General — the crew readiness card, application-wide behavior (attention chime, workspace
// defaults, the Talk turn limits — off by default — and future app-wide
// preferences). Editor preferences live in their own pane.
import { useEffect, useState } from "react";
import { useAttentionStore } from "../../stores/attentionStore";
import { useWorkspacePrefs } from "../../stores/workspacePrefsStore";
import { MODES, MODE_LABELS } from "../../lib/modes";
import { ipc } from "../../lib/ipc";
import { Stepper } from "../controls/Stepper";
import { Reveal } from "../primitives/Reveal";
import { PANE_SECTIONS, PaneHeader, SectionTitle, SegmentedRow, SettingRow, SettingsCard, Switch, ToggleRow } from "./shared";
import { ReadinessCard } from "./ReadinessCard";
import { useNotifyPrefs } from "../../stores/notifyPrefsStore";
import { NotifyElsewhereRow } from "./NotifyElsewhereRow";
import { PLAN_RESUME_LABEL } from "../../lib/planWait";

const MODE_OPTIONS = MODES.map((m) => ({ value: m, label: MODE_LABELS[m] }));

/** Talk's turn-limit range — mirrors the backend clamp in `chat_history.rs`
 *  (`TALK_MAX_ITERATIONS_MIN/MAX`). Both limits are OFF by default (no
 *  limit); `TALK_TURNS_DEFAULT` is only the value a freshly switched-on
 *  limit starts at. */
export const TALK_TURNS_DEFAULT = 25;
export const TALK_TURNS_MIN = 5;
export const TALK_TURNS_MAX = 200;
export const TALK_TURNS_STEP = 5;

export function GeneralPane({ onShowCaches, onOpenFile }: { onShowCaches?: () => void; onOpenFile?: (path: string) => void } = {}) {
  const crewNotifications = useNotifyPrefs((s) => s.crewNotifications);
  const setCrewNotifications = useNotifyPrefs((s) => s.setCrewNotifications);
  const soundEnabled = useAttentionStore((s) => s.soundEnabled);
  const setSoundEnabled = useAttentionStore((s) => s.setSoundEnabled);
  const defaultMode = useWorkspacePrefs((s) => s.defaultMode);
  const setDefaultMode = useWorkspacePrefs((s) => s.setDefaultMode);

  return (
    <>
      <PaneHeader title="General" lead="How Octopush behaves on this Mac." />

      <div className={PANE_SECTIONS}>
        <ReadinessCard onShowCaches={onShowCaches} onOpenFile={onOpenFile} />

        <section>
          <SectionTitle>Workspace defaults</SectionTitle>
          <SettingsCard>
            <SegmentedRow
              label="Default mode for new workspaces"
              description="The mode a workspace opens in when you create it. Existing workspaces fall back to this too until you switch them."
              value={defaultMode}
              options={MODE_OPTIONS}
              onChange={setDefaultMode}
              ariaLabel="Default workspace mode"
              testId="default-mode-segmented"
            />
          </SettingsCard>
        </section>

        <section>
          <SectionTitle>Talk</SectionTitle>
          <SettingsCard>
            <LimitTurnsRow
              field="talkMaxIterations"
              label="Limit tool turns per message"
              description="Off, a message runs as many rounds of tool calls as the answer needs, until the model answers or you stop it. On, Octopush asks the model to answer with what it has after this many rounds."
              stepperLabel="Tool turns per message"
              testId="talk-turns-row"
            />
            <LimitTurnsRow
              field="subagentMaxTurns"
              label="Limit sub-agent tool turns"
              description="Off, a sub-agent runs until it finishes or you stop it, so the director never builds on a report cut mid-work. On, one run may take this many rounds of tool calls; a definition's own max-turns applies under it, and a sub-agent that writes and runs out of turns pauses the conversation until you give it more or accept what it has."
              stepperLabel="Sub-agent tool turns"
              testId="subagent-turns-row"
            />
          </SettingsCard>
        </section>

        <section>
          <SectionTitle>Crews</SectionTitle>
          <SettingsCard>
            <PlanResumeRow />
          </SettingsCard>
        </section>

        <section>
          <SectionTitle>Safety</SectionTitle>
          <SettingsCard>
            <SecretGuardRow />
          </SettingsCard>
        </section>

        <section>
          <SectionTitle>Attention</SectionTitle>
          <SettingsCard>
            <ToggleRow
              label="Play sound when an agent or terminal needs attention"
              description="A short chime plays when a chat finishes a response or a terminal rings the bell in a workspace you're not currently looking at."
              checked={soundEnabled}
              onChange={setSoundEnabled}
            />
            <ToggleRow
              label="Notify when a crew needs you"
              description="A native notification when a crew needs a decision (gate, halt, budget) — always — or finishes while Octopush isn't focused, when Claude Code in a terminal you can't see waits on permission or your input, and when a command in Talk waits for your approval. So a fleet can work unattended."
              checked={crewNotifications}
              onChange={setCrewNotifications}
            />
            <NotifyElsewhereRow />
            <MenuBarRow />
            <ClaudeHooksRow />
          </SettingsCard>
        </section>
      </div>
    </>
  );
}

/** `claudeHooksEnabled` — **on unless saved as `false`** (#287). Read-modify-
 *  write on `settings.json` so the other fields aren't clobbered. */
function ClaudeHooksRow() {
  const [enabled, setEnabled] = useState(true);

  useEffect(() => {
    ipc
      .getSettings()
      .then((s) => setEnabled(s.claudeHooksEnabled ?? true))
      .catch(() => {});
  }, []);

  async function persist(on: boolean) {
    setEnabled(on);
    try {
      const s = await ipc.getSettings();
      await ipc.saveSettings({ ...s, claudeHooksEnabled: on });
    } catch {
      // Leave the switch where the user put it; the next change retries.
    }
  }

  return (
    <div data-tour="settings-claude-hooks">
      <ToggleRow
        label="Let Claude Code say what it's waiting on"
        description="Octopush adds hook entries to the workspace's .claude/settings.local.json and keeps that file out of git. The hooks also say which Claude Code session each terminal runs, which is what the Context section in Run reads. Nothing they report leaves this Mac."
        checked={enabled}
        onChange={(on) => void persist(on)}
        testId="claude-hooks-switch"
      />
    </div>
  );
}

/** `menuBarEnabled` — **on unless saved as `false`** (#718). Saving it shows
 *  or hides the Octo in the macOS menu bar at once (`save_settings`). */
function MenuBarRow() {
  const [enabled, setEnabled] = useState(true);

  useEffect(() => {
    ipc
      .getSettings()
      .then((s) => setEnabled(s.menuBarEnabled ?? true))
      .catch(() => {});
  }, []);

  async function persist(on: boolean) {
    setEnabled(on);
    try {
      const s = await ipc.getSettings();
      await ipc.saveSettings({ ...s, menuBarEnabled: on });
    } catch {
      // Leave the switch where the user put it; the next change retries.
    }
  }

  return (
    <div data-tour="settings-menu-bar">
      <ToggleRow
        label="Show in menu bar"
        description="The Octo sits in the macOS menu bar with the number of crews that need you. Its menu lists them, the longest-waiting first; choose one to open it, even with the window closed. Nothing it shows leaves this Mac."
        checked={enabled}
        onChange={(on) => void persist(on)}
        testId="menu-bar-switch"
      />
    </div>
  );
}

/** `secretGuardEnabled` — **on unless saved as `false`** (#730). Off restores
 *  the unguarded commit, push and pull request paths exactly. */
function SecretGuardRow() {
  const [enabled, setEnabled] = useState(true);

  useEffect(() => {
    ipc
      .getSettings()
      .then((s) => setEnabled(s.secretGuardEnabled ?? true))
      .catch(() => {});
  }, []);

  async function persist(on: boolean) {
    setEnabled(on);
    try {
      const s = await ipc.getSettings();
      await ipc.saveSettings({ ...s, secretGuardEnabled: on });
    } catch {
      // Leave the switch where the user put it; the next change retries.
    }
  }

  return (
    <div data-tour="settings-secret-guard">
      <ToggleRow
        label="Guard commits against secrets"
        description="Before a commit, a push or a pull request, and before a crew's commit, PR, merge or release stage, Octopush checks the change on this Mac for API keys, tokens, private keys and the keys you saved here. A finding asks you first; a crew run waits for you. Nothing is sent anywhere."
        checked={enabled}
        onChange={(on) => void persist(on)}
        testId="secret-guard-switch"
      />
    </div>
  );
}

/** "Resume after a plan limit" — **on unless turned off** (#831). The default
 *  of every crew that hasn't chosen in the launcher; kept in the app's
 *  database, so a detached run reads it too. */
function PlanResumeRow() {
  const [enabled, setEnabled] = useState(true);

  useEffect(() => {
    ipc
      .planAutoResumeDefault()
      .then(setEnabled)
      .catch(() => {});
  }, []);

  function persist(on: boolean) {
    setEnabled(on);
    ipc.setPlanAutoResumeDefault(on).catch(() => setEnabled(!on));
  }

  return (
    <div data-tour="settings-plan-resume">
      <ToggleRow
        label={PLAN_RESUME_LABEL}
        description="When your Claude plan's limit stops a crew's stage, the run waits for the window to reset, then continues the same session. Off, it waits for you to resume it. A crew you set in the Direct launcher keeps its own choice; a Routine follows its crew."
        checked={enabled}
        onChange={persist}
        testId="plan-resume-switch"
      />
    </div>
  );
}

function clampTurns(n: number): number {
  return Math.min(TALK_TURNS_MAX, Math.max(TALK_TURNS_MIN, Math.round(n)));
}

/** One persisted turn limit, **off by default — no limit**: the director's
 *  own rounds (`talkMaxIterations`) or one sub-agent run's
 *  (`subagentMaxTurns`). A switch turns the limit on (starting at
 *  `TALK_TURNS_DEFAULT`) and reveals the rounds stepper; off again persists
 *  `null`. Read-modify-write on `settings.json` so the other fields aren't
 *  clobbered. */
function LimitTurnsRow({
  field,
  label,
  description,
  stepperLabel,
  testId,
}: {
  field: "talkMaxIterations" | "subagentMaxTurns";
  label: string;
  description: string;
  stepperLabel: string;
  testId: string;
}) {
  const [limit, setLimit] = useState<number | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    ipc
      .getSettings()
      .then((s) => {
        const v = s[field];
        setLimit(typeof v === "number" ? clampTurns(v) : null);
      })
      .catch(() => {});
  }, [field]);

  async function persist(value: number | null) {
    setLimit(value);
    try {
      const s = await ipc.getSettings();
      await ipc.saveSettings({ ...s, [field]: value });
      setSaved(true);
      setTimeout(() => setSaved(false), 1500);
    } catch {
      // Leave the control where the user put it; the next change retries.
    }
  }

  const limited = limit !== null;
  return (
    <SettingRow
      testId={testId}
      title={label}
      help={
        <>
          {description}
          {saved && <span className="octo-fade-in mt-0.5 block font-mono text-[11px] text-octo-verdigris">Saved</span>}
        </>
      }
      control={
        <Switch
          checked={limited}
          onChange={(on) => void persist(on ? TALK_TURNS_DEFAULT : null)}
          ariaLabel={label}
          testId={`${testId}-switch`}
        />
      }
    >
      <Reveal open={limited}>
        <div className="flex items-center justify-between gap-4 pt-2.5">
          <span className="text-[12px] text-octo-sage">Rounds</span>
          <Stepper
            value={limit ?? TALK_TURNS_DEFAULT}
            min={TALK_TURNS_MIN}
            max={TALK_TURNS_MAX}
            step={TALK_TURNS_STEP}
            onChange={(n) => void persist(clampTurns(n))}
            ariaLabel={stepperLabel}
          />
        </div>
      </Reveal>
    </SettingRow>
  );
}
