import { useEffect, useState } from "react";
import { Bot } from "lucide-react";
import { loadClaudeCliVersion } from "../../lib/claudeCli";
import { ipc } from "../../lib/ipc";
import { candidate } from "../../lib/connections";
import { agentCliForCommand } from "../../lib/sessionRole";
import { sessionHeaderFacts, type SessionHeaderFacts } from "../../lib/sessionHeader";
import { useConnectionStore } from "../../stores/connectionStore";
import { useProvidersStore } from "../../stores/providersStore";
import type { TerminalGround } from "../../stores/terminalPrefsStore";
import { useSessionUsage } from "../../hooks/useSessionUsage";
import { MidTruncate } from "../primitives/MidTruncate";

interface Props {
  /** The daemon's summary of what holds the session's PTY: an agent CLI. */
  command: string;
  terminalId: string;
  workspacePath: string;
  ground: TerminalGround;
}

/**
 * The session header (terminal polish, follow-up to #1352): one slim line at
 * the top of an agent session's pane, on the terminal's ground, saying which
 * agent runs there, its version, its model and the worktree. Values Octopush
 * can't vouch for are left out (`lib/sessionHeader.ts`). `TerminalPane` folds
 * it away when the pane can't spare the rows.
 *
 * Only Claude Code sessions read a model, from the session usage the Run
 * Companion already reads (Claude Code's hooks say which session a terminal
 * runs; the model is its last prompt's). Other agents show their name, a
 * version where the connect panel's detection found one, and the path.
 */
export function SessionHeader(props: Props) {
  return agentCliForCommand(props.command) === "claude" ? <ClaudeHeader {...props} /> : <AgentHeader {...props} />;
}

function ClaudeHeader({ command, terminalId, workspacePath, ground }: Props) {
  const version = useClaudeVersion();
  const hooksOff = useUserHooksOff();
  const usage = useSessionUsage(terminalId);
  const facts = sessionHeaderFacts({
    busy: true,
    command,
    workspacePath,
    installedVersions: { claude: version },
    model: usage?.model ?? null,
  });
  return facts ? <SessionHeaderLine facts={facts} ground={ground} hooksOff={hooksOff} /> : null;
}

/** The line saying the user's own Claude Code settings turn hooks off
 *  (#1778), read once as the session's header mounts, which is when Claude
 *  Code started in the pane: it is the setting that session started under.
 *  Null when they don't, or it can't be read. */
function useUserHooksOff(): string | null {
  const [line, setLine] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    ipc
      .claudeUserHooksOffNote()
      .then((n) => {
        if (live) setLine(n);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  return line;
}

function AgentHeader({ command, workspacePath, ground }: Props) {
  const codex = useConnectionStore((s) => {
    const c = candidate(s.report, "codex");
    return c?.source === "cli" && c.state !== "absent" ? c.detail : null;
  });
  const facts = sessionHeaderFacts({
    busy: true,
    command,
    workspacePath,
    installedVersions: { codex },
    model: null,
  });
  return facts ? <SessionHeaderLine facts={facts} ground={ground} /> : null;
}

/** The installed Claude Code's version, from the app's one cached probe
 *  (`loadClaudeCliVersion`); null until it answers, or when it can't. */
function useClaudeVersion(): string | null {
  const [version, setVersion] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void loadClaudeCliVersion().then((v) => {
      if (live) setVersion(v?.version ?? null);
    });
    return () => {
      live = false;
    };
  }, []);
  return version;
}

/** The catalog's name for a model, else its id as the session reported it.
 *  The catalog is read once if nothing has read it yet (a local read). */
function useModelLabel(model: string | null): string | null {
  const loaded = useProvidersStore((s) => s.loaded);
  useEffect(() => {
    if (model && !loaded) void useProvidersStore.getState().refresh();
  }, [model, loaded]);
  return useProvidersStore((s) => {
    if (!model) return null;
    for (const p of s.providers) {
      const m = p.models.find((x) => x.id === model);
      if (m?.displayName) return m.displayName;
    }
    return model;
  });
}

const SEP = <span aria-hidden className="opacity-60">·</span>;

export function SessionHeaderLine({
  facts,
  ground,
  hooksOff = null,
}: {
  facts: SessionHeaderFacts;
  ground: TerminalGround;
  /** A Claude Code session started while the user's settings turn hooks
   *  off: the full line, the tooltip of the "hooks off" fact (#1778). */
  hooksOff?: string | null;
}) {
  const model = useModelLabel(facts.model);
  const other = ground === "other";
  // On the other ground the theme's sage and mute fail; the line takes that
  // ground's ink, quieter for the meta.
  const name = other ? "text-octo-terminal-alt-fg" : "text-octo-ivory";
  const meta = other ? "text-octo-terminal-alt-fg opacity-70" : "text-octo-mute";
  const strong = other ? "text-octo-terminal-alt-fg opacity-85" : "text-octo-sage";
  return (
    <div
      data-testid="session-header"
      data-tour="run-session-header"
      data-ground={ground}
      className={`h-[var(--session-header-h)] px-[var(--terminal-pad-x)] ${
        other ? "bg-octo-terminal-alt-bg" : "bg-octo-terminal-bg"
      }`}
    >
      <div
        className={`flex h-full min-w-0 items-center gap-2 border-b font-mono text-[11px] ${
          other ? "border-octo-terminal-alt-fg/15" : "border-octo-hairline-soft"
        } ${meta}`}
      >
        <span role="img" title="Agent CLI" aria-label="Agent CLI" className="flex shrink-0">
          <Bot size={13} strokeWidth={1.75} aria-hidden />
        </span>
        <span data-testid="session-header-name" className={`shrink-0 font-sans text-[12.5px] font-medium ${name}`}>
          {facts.name}
        </span>
        {facts.version && (
          <span
            data-testid="session-header-version"
            title={`The version \`${facts.cli} --version\` gave when Octopush last asked on this Mac. The session runs \`${facts.cli}\` from its own PATH, which may hold another copy.`}
            className="shrink-0"
          >
            {facts.version}
          </span>
        )}
        {hooksOff && (
          <>
            {SEP}
            <span
              data-testid="session-header-hooks-off"
              data-tour="run-session-hooks-off"
              title={hooksOff}
              className="octo-fade-in shrink-0"
            >
              hooks off
            </span>
          </>
        )}
        {model && (
          <>
            {SEP}
            <span
              data-testid="session-header-model"
              title={`The model of this session's last prompt · ${facts.model}`}
              className={`min-w-0 shrink truncate ${strong}`}
            >
              {model}
            </span>
          </>
        )}
        {SEP}
        {/* The worktree yields first when the line is short: its head goes,
            its last folders stay. */}
        <span data-testid="session-header-path" title={facts.fullPath} className="flex min-w-0 flex-1">
          <MidTruncate text={facts.path} tail={18} className="min-w-0 flex-1" />
        </span>
      </div>
    </div>
  );
}
