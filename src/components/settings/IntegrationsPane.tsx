// Settings → Integrations — external services Octopush connects to: the issue
// tracker (master-detail, Jira today), the bundled Octopush MCP server for
// coding agents, and the stdio MCP servers whose tools appear in chat.
import { useEffect, useState } from "react";
import { ipc } from "../../lib/ipc";
import type { ClaudeCliVersion, McpStatus } from "../../lib/ipc";
import { CLAUDE_UPDATE_REASON, claudeSecurityLabel, claudeUpdateLabel, loadClaudeCliVersion } from "../../lib/claudeCli";
import { pushToast } from "../Toasts";
import { copyToClipboard } from "../../lib/clipboard";
import { Check } from "lucide-react";
import { tourId } from "../../lib/tour/ids";
import { buttonClass } from "../controls/Button";
import { PANE_SECTIONS, PaneHeader, ROW_INPUT, SectionTitle, SettingRow, SettingsCard } from "./shared";
import { IssueTrackingSection } from "./IssueTrackingSection";
import { McpServersSection } from "./McpServersSection";
import { ProjectMcpApprovals } from "./ProjectMcpApprovals";

export function IntegrationsPane({ onConfigSaved }: { onConfigSaved?: () => void }) {
  return (
    <>
      <PaneHeader
        title="Integrations"
        lead="Issue tracking, MCP servers and Claude Code."
      />

      <div className={PANE_SECTIONS}>
        {/* ── Issue tracking — master-detail over trackers ── */}
        <IssueTrackingSection onConfigSaved={onConfigSaved} />

        {/* ── MCP servers Octopush connects to (chat tools) ── */}
        <McpServersSection />
        <ProjectMcpApprovals />

        {/* ── Coding Agents — Octopush MCP server ── */}
        <ClaudeCodeCard />
      </div>
    </>
  );
}

/**
 * Integrations card for the bundled Octopush MCP server. One click registers it
 * with Claude Code (`claude mcp add`), with a copyable manual command as the
 * fallback when the CLI can't be located from the app's environment.
 */
function ClaudeCodeCard() {
  const [status, setStatus] = useState<McpStatus | null>(null);
  const [cli, setCli] = useState<ClaudeCliVersion | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let alive = true;
    ipc.mcpConnectionStatus()
      .then((s) => alive && setStatus(s))
      .catch(() => alive && setStatus(null));
    void loadClaudeCliVersion().then((v) => alive && setCli(v));
    return () => {
      alive = false;
    };
  }, []);

  async function connect() {
    setBusy(true);
    setMessage(null);
    try {
      const result = await ipc.connectClaudeCode();
      setMessage(result.message);
      setStatus((s) => (s ? { ...s, registered: result.registered, binaryPath: result.binaryPath } : s));
      pushToast({
        level: result.ok ? "success" : "error",
        title: result.ok ? "Claude Code connected" : "Couldn't connect automatically",
        body: result.message,
      });
    } catch (e) {
      setMessage(String(e));
      pushToast({ level: "error", title: "Connect failed", body: String(e) });
    } finally {
      setBusy(false);
    }
  }

  async function copyCommand() {
    if (!status) return;
    // Native clipboard (via copyToClipboard) — the pane has its own inline
    // "copied" feedback, so success stays silent; only flip the label on success.
    if (await copyToClipboard(status.manualCommand)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    }
  }

  const registered = status?.registered ?? false;
  const updateLabel = claudeUpdateLabel(cli);
  // The same note as Readiness and the launcher: the tested floor first, else
  // a security fix the CLI lacks.
  const cliNote = updateLabel ?? claudeSecurityLabel(cli);

  return (
    <section>
      <SectionTitle help="The Octopush MCP server lets agents in your terminal author DIRECT-mode pipelines and read your projects, workspaces, and runs — over the same store this app uses.">
        Coding Agents
      </SectionTitle>

      <SettingsCard tour={tourId("settings-claude-code-card")}>
        <SettingRow
          title="Claude Code"
          help={
            <>
              Register the bundled <span className="font-mono text-octo-mute">octopush-mcp</span> server.
            </>
          }
          control={
            registered ? (
              <span className="octo-pop-in inline-flex items-center gap-1.5 text-[12px] font-medium text-octo-verdigris">
                <Check size={13} aria-hidden />
                Connected
              </span>
            ) : (
              <span className="text-[12px] text-octo-mute">Not connected</span>
            )
          }
        >
          {/* Installed CLI version vs the tested floor — informational, never blocking. */}
          {cli?.version && (
            <div
              data-tour="settings-claude-cli-version"
              className="octo-fade-in mt-2 font-mono text-[11px] text-octo-mute"
              title={`Octopush is tested with Claude Code ${cli.floor}`}
            >
              CLI <span className="octo-tabular text-octo-sage">{cli.version}</span>
            </div>
          )}
          {cliNote && (
            <div
              data-testid="claude-cli-update"
              data-tour="settings-claude-cli-update"
              className="octo-rise-in mt-2 rounded-control bg-[var(--warning-ghost)] px-3 py-2"
            >
              <div className="font-mono text-[11px] text-octo-warning">{cliNote}</div>
              {updateLabel && (
                <p className="m-0 mt-0.5 text-[12px] leading-[1.5] text-octo-sage">{CLAUDE_UPDATE_REASON}</p>
              )}
            </div>
          )}

          <div className="mt-3 flex items-center gap-3">
            <button
              type="button"
              onClick={() => void connect()}
              disabled={busy}
              className={`min-w-[180px] ${buttonClass("ghost", busy)}`}
            >
              {busy ? "Connecting…" : registered ? "Reconnect to Claude Code" : "Connect to Claude Code"}
            </button>
          </div>

          {message && (
            <p className="octo-pop-in mt-2 text-[12px] leading-[1.5] text-octo-sage">{message}</p>
          )}
        </SettingRow>

        {/* Manual fallback — always available for non-Claude clients or a missing CLI. */}
        <SettingRow title="Or register manually" htmlFor="claude-code-manual-command">
          <div className="mt-2 flex items-center gap-2">
            <input
              id="claude-code-manual-command"
              type="text"
              value={status?.manualCommand ?? "claude mcp add octopush -s user -- /path/to/octopush-mcp"}
              readOnly
              className={`h-8 min-w-0 flex-1 ${ROW_INPUT} font-mono text-[12px]`}
            />
            <button
              type="button"
              onClick={() => void copyCommand()}
              className={`min-w-[80px] ${buttonClass("ghost")}`}
            >
              {copied && <Check size={13} aria-hidden />}
              {copied ? "Copied" : "Copy"}
            </button>
          </div>
          {status && !status.claudeFound && (
            <p className="mt-2 text-[12px] text-octo-mute">
              Claude Code CLI not detected — run the command above in your terminal.
            </p>
          )}
        </SettingRow>
      </SettingsCard>
    </section>
  );
}
