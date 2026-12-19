// Settings → Privacy — a statement of what stays local and what leaves, plus
// the Quiet Claude Code opt-in (#703). Every line here must stay EXACTLY
// true: when a feature adds a new outbound destination, add it to OUTBOUND in
// the same change (the website quotes this copy).
import { useEffect, useState } from "react";
import { ipc } from "../../lib/ipc";
import { PANE_SECTIONS, PaneHeader, ROW_PAD, SettingsCard, ToggleRow } from "./shared";
import { tourId } from "../../lib/tour/ids";
import { RUN_COST_TELEMETRY_PRIVACY_LEAD_IN, RUN_COST_TELEMETRY_PRIVACY_LINE } from "../../lib/runCostTelemetry";

/** Inline file path inside body copy: data, so ivory mono on the chip's
 *  `panel-2` ground — never brass. Exported for the test. */
export const PATH_CHIP_CLASS = "rounded-control bg-octo-panel-2 px-1 font-mono text-[12px] text-octo-ivory";

/** Every place this app sends traffic. Exported for the copy test. */
export const OUTBOUND: readonly string[] = [
  "AI providers you configure — Anthropic, OpenAI-compatible endpoints, local models.",
  "Clerk for sign-in and Dodo Payments for checkout, when you use your account.",
  "Octopush's sync service, only if you turn on sync in Account.",
  "A webhook URL you set in Notify me elsewhere, only if you turn it on or send a test — a fixed label, the project's name and the mission's title (the start of its task), never code, diffs, the crew's questions or agent output.",
  "Integrations you connect — Jira, Epiku, GitHub, a LiteLLM gateway, MCP servers — and your git remotes.",
  "Update checks — octopush.sh/update/latest.json and GitHub releases.",
  "LiteLLM's public pricing table on GitHub, when you refresh pricing.",
];

/** Hand-offs through Epiku (#1698): what is asked, what is sent, what is
 *  kept, and the one thing told back, the pick-up (#1784, the owner's
 *  decision of 2026-12-19). Epiku is already in `OUTBOUND` (an integration
 *  you connect): no new destination. Rendered after its lead-in. */
export const EPIKU_HANDOFFS_LEAD_IN = "Hand-offs from Epiku:";
export const EPIKU_HANDOFFS_LINE =
  "only for a project where you turn on Receive hand-offs from Epiku. Octopush asks your Epiku for the hand-offs addressed to you every minute while it is open (less often after a failed read, and at once when its window gets focus), sending only your token and the project id. Each is kept in octopush.db; dismissing one removes its text and keeps its id, so it never arrives twice. When one arrives to wait in Mission Control, Octopush tells your Epiku it picked it up, sending only your token, the project id, the hand-off's id and the name Octopush. Nothing else is written to Epiku.";

/** Third-party tools Octopush launches but doesn't control. */
export const AGENT_CLI_NOTE =
  "Agent CLIs Octopush launches for you (Claude Code, Codex) talk to their own services and follow their own telemetry policies.";

/** The opening words of `AGENT_CLI_NOTE`, set in the lead-in voice like every
 *  other item's opening. Styling only: the sentence is still rendered whole,
 *  from the constant above. */
export const AGENT_CLI_LEAD_IN = "Agent CLIs";

/** The data inventory is a real list: one native marker for every item, in
 *  a 16px gutter, so a wrapped line hangs under the text and never under the
 *  marker. The marker takes the item's own colour. Exported for the test. */
export const INVENTORY_LIST_CLASS =
  "list-disc space-y-2 pl-4 text-[13px] leading-[1.6] text-octo-sage";
/** The outbound destinations: the same list, one level in. */
export const OUTBOUND_LIST_CLASS = "mt-1 list-disc space-y-1 pl-4";
/** Every item opens with its lead-in, in ivory sans at 500 (Atelier, refined,
 *  #1352: serif is the pane's headline only). */
export const LEAD_IN_CLASS = "font-medium text-octo-ivory";

/** First-run setup (#1319): what detection looks at, and nothing else. Must
 *  stay exactly true of `connection::detect` (and of the connect panel's
 *  provenance line). */
export const SETUP_DETECTION =
  "Detection looks only at this Mac: it asks each CLI for its version and Ollama for its models, and checks whether your shell sets key variables. Nothing it finds leaves the Mac.";

/** What "Use that key" does, and when (#1319). Rendered with the action's
 *  name in the lead-in voice, then the path as a chip. */
export const SETUP_ENV_KEY_ACTION = "Use that key";
export const SETUP_ENV_KEY_BEFORE = " copies a key from your shell into ";
export const SETUP_ENV_KEY_AFTER = ", and only when you click it.";

/** The variable "Quiet Claude Code" sets on crew stages and Routines (#703). */
export const QUIET_ENV = "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1";

/** The toggle's label and helper text — the owner-approved copy (#703),
 *  verbatim. The helper's `{env}` is rendered as a code chip. */
export const QUIET_LABEL = "Quiet Claude Code in crews and Routines";
export const QUIET_HELP_BEFORE = "Crew stages and Routines start Claude Code with ";
export const QUIET_HELP_AFTER =
  ". Claude Code then skips its auto-updates, telemetry, error reporting, release notes and availability checks. Features that need feature-flag fetching, such as Remote Control, don't work in those sessions. Your model requests to Anthropic still go out as usual. Run terminals are not affected.";

/** What Claude Code stages may send when the toggle is off (#703), verbatim. */
export const QUIET_OFF_NOTE =
  "When this is off, Claude Code in crew stages and Routines can also make its own nonessential calls (auto-update checks, telemetry, error reports), as described in Claude Code's documentation.";

export function PrivacyPane() {
  return (
    <>
      <PaneHeader
        title="Privacy"
        lead="Your work stays on this Mac, unless you turn on sync. Requests to AI providers go straight from this machine to the provider, never through Octopush."
      />

      <div className={PANE_SECTIONS}>
      <SettingsCard>
      <div className={ROW_PAD}>
      <ul className={INVENTORY_LIST_CLASS} data-testid="privacy-inventory">
        <li>
          <span className={LEAD_IN_CLASS}>Stored on this Mac:</span> projects, workspaces, chats,
          tool executions, Direct runs, token usage — in{" "}
          <code className={PATH_CHIP_CLASS}>
            ~/Library/Application Support/octopush/octopush.db
          </code>
          . Runs and custom pipelines leave it only if you turn on sync.
        </li>
        <li>
          <span className={LEAD_IN_CLASS}>API keys:</span> stored in{" "}
          <code className={PATH_CHIP_CLASS}>~/.octopush/settings.json</code>. MCP servers you add in
          Settings: <code className={PATH_CHIP_CLASS}>~/.claude/mcp.json</code>. A Token sign-in, an
          OAuth client secret, the values you mark Keep in Keychain and your Epiku token go to the macOS
          Keychain, and mcp-remote keeps a browser sign-in in{" "}
          <code className={PATH_CHIP_CLASS}>~/.mcp-auth</code>. A project's own{" "}
          <code className={PATH_CHIP_CLASS}>.claude/mcp.json</code> stays as written; its servers start only
          once you approve them, and the approvals stay in octopush.db. Your account
          session lives in the macOS Keychain too.
        </li>
        <li>
          <span className={LEAD_IN_CLASS}>Outbound traffic, only to:</span>
          <ul className={OUTBOUND_LIST_CLASS} data-testid="privacy-outbound">
            {OUTBOUND.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </li>
        <li data-testid="privacy-epiku-handoffs">
          <span className={LEAD_IN_CLASS}>{EPIKU_HANDOFFS_LEAD_IN}</span> {EPIKU_HANDOFFS_LINE}
        </li>
        <li data-testid="privacy-setup">
          <span className={LEAD_IN_CLASS}>Setup:</span> {SETUP_DETECTION}{" "}
          <span className={LEAD_IN_CLASS}>{SETUP_ENV_KEY_ACTION}</span>
          {SETUP_ENV_KEY_BEFORE}
          <code className={PATH_CHIP_CLASS}>~/.octopush/settings.json</code>
          {SETUP_ENV_KEY_AFTER}
        </li>
        <li>
          <span className={LEAD_IN_CLASS}>No analytics, no telemetry.</span>
        </li>
        <li data-testid="privacy-agent-cli">
          <span className={LEAD_IN_CLASS}>{AGENT_CLI_NOTE.slice(0, AGENT_CLI_LEAD_IN.length)}</span>
          {AGENT_CLI_NOTE.slice(AGENT_CLI_LEAD_IN.length)}
        </li>
        <li data-testid="privacy-run-cost-telemetry">
          <span className={LEAD_IN_CLASS}>{RUN_COST_TELEMETRY_PRIVACY_LEAD_IN}</span>{" "}
          {RUN_COST_TELEMETRY_PRIVACY_LINE}
        </li>
      </ul>
      </div>
      </SettingsCard>

      <div className="space-y-2">
        <QuietClaudeCodeRow />
        <p
          className="text-[12px] leading-[1.5] text-octo-sage"
          data-testid="privacy-quiet-off-note"
        >
          {QUIET_OFF_NOTE}
        </p>
      </div>
      </div>
    </>
  );
}

/** `quietClaudeCode` — **off unless saved as `true`** (#703). Read-modify-
 *  write on `settings.json` so the other fields aren't clobbered; a failed
 *  save puts the switch back, so it never shows a state that isn't stored. */
function QuietClaudeCodeRow() {
  const [enabled, setEnabled] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    ipc
      .getSettings()
      .then((s) => {
        if (live) setEnabled(s.quietClaudeCode === true);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);

  async function persist(on: boolean) {
    setEnabled(on);
    setBusy(true);
    try {
      const s = await ipc.getSettings();
      await ipc.saveSettings({ ...s, quietClaudeCode: on });
    } catch {
      setEnabled(!on);
    } finally {
      setBusy(false);
    }
  }

  return (
    <SettingsCard tour={tourId("settings-quiet-claude-code")}>
      <ToggleRow
        label={QUIET_LABEL}
        description={
          <>
            {QUIET_HELP_BEFORE}
            <code className={PATH_CHIP_CLASS}>{QUIET_ENV}</code>
            {QUIET_HELP_AFTER}
          </>
        }
        checked={enabled}
        onChange={(on) => void persist(on)}
        busy={busy}
        testId="quiet-claude-code-switch"
      />
    </SettingsCard>
  );
}
