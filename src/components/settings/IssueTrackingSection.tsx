// Settings → Integrations → Issue tracking. A master-detail over the supported
// trackers: pick a provider on the left, configure its connection and per-project
// links on the right. Jira and Epiku (#1127; it reads, and tells Epiku a
// hand-off was picked up, #1784) are wired; Linear and Azure DevOps are shown
// as upcoming so the layout is honestly built to scale
// (linking depends on the tracker, so project links live inside the tracker's
// own detail, not beside it).
import { useEffect, useRef, useState } from "react";
import { Check } from "lucide-react";
import { ipc } from "../../lib/ipc";
import { tourId } from "../../lib/tour/ids";
import type { EpikuConfigView, ProjectInfo } from "../../lib/types";
import { pushToast } from "../Toasts";
import { MidTruncate } from "../primitives/MidTruncate";
import { DIALOG_FIELD, DIALOG_LABEL, ROW_HELP, ROW_PAD, ROW_TITLE, SectionTitle, SettingsCard } from "./shared";
import { FOCUS_RING, buttonClass } from "../controls/Button";
import { Chip } from "../controls/Chip";

// Sentinel shown in the API-token field when a saved token is loaded; if the
// user submits without editing the field we substitute the original token so
// the bullets aren't persisted as the actual credential.
const MASKED_TOKEN_PLACEHOLDER = "••••••••••••••••";

type TrackerId = "jira" | "epiku" | "linear" | "azure";

interface Tracker {
  id: TrackerId;
  name: string;
  available: boolean;
}

const TRACKERS: Tracker[] = [
  { id: "jira", name: "Jira", available: true },
  { id: "epiku", name: "Epiku", available: true },
  { id: "linear", name: "Linear", available: false },
  { id: "azure", name: "Azure DevOps", available: false },
];

export function IssueTrackingSection({ onConfigSaved }: { onConfigSaved?: () => void }) {
  const [selected, setSelected] = useState<TrackerId>("jira");
  // Whether Jira has a saved connection — drives the status dot honestly, so an
  // unconfigured tracker doesn't read as connected. Seeded from the saved config
  // and updated when the detail saves.
  const [jiraConnected, setJiraConnected] = useState(false);
  // Epiku reads as connected only once a read of its project answered.
  const epiku = useEpikuConnection();

  useEffect(() => {
    ipc.getIssueTrackerConfig()
      .then((cfg) => setJiraConnected(!!(cfg?.baseUrl && cfg?.apiToken)))
      .catch(() => { /* leave as not-connected */ });
  }, []);

  return (
    <section>
      <SectionTitle help="Connect a tracker so Octopush can surface your backlog and the ticket chip, and link each project to it.">
        Issue tracking
      </SectionTitle>

      <div className="grid grid-cols-[176px_minmax(0,1fr)] items-start gap-4">
        {/* Master — tracker list, on the room's ground */}
        <div className="flex flex-col gap-px">
          {TRACKERS.map((t) => (
            <TrackerListItem
              key={t.id}
              tracker={t}
              active={selected === t.id}
              connected={t.id === "jira" ? jiraConnected : t.id === "epiku" && epiku.status.kind === "connected"}
              onSelect={t.available ? () => setSelected(t.id) : undefined}
              dataTour={t.id === "epiku" ? tourId("settings-integrations-epiku") : undefined}
            />
          ))}
        </div>

        {/* Detail — dispatched on the selection so adding a real tracker later
            can't silently render Jira's form under another tracker's name. */}
        <div className="min-w-0">
          {selected === "jira" ? (
            <JiraDetail onConfigSaved={onConfigSaved} onConnectedChange={setJiraConnected} />
          ) : selected === "epiku" ? (
            // Remounted when a saved connection appears or goes, so the form
            // starts from it.
            <EpikuDetail key={epiku.config ? "saved" : "new"} connection={epiku} onConfigSaved={onConfigSaved} />
          ) : null}
        </div>
      </div>
    </section>
  );
}

function TrackerListItem({ tracker, active, connected, onSelect, dataTour }: {
  tracker: Tracker;
  active: boolean;
  connected: boolean;
  onSelect?: () => void;
  dataTour?: string;
}) {
  const disabled = !tracker.available;
  return (
    <button
      type="button"
      onClick={onSelect}
      disabled={disabled}
      aria-pressed={active}
      data-tour={dataTour}
      title={disabled ? `${tracker.name} — coming soon` : connected ? `${tracker.name} — connected` : undefined}
      className={`flex h-8 items-center gap-2.5 rounded-control px-2.5 text-left transition-[color,background-color,box-shadow] duration-[var(--dur-quick)] ease-[var(--ease-octo)] ${FOCUS_RING} ${
        disabled
          ? "cursor-default text-octo-mute"
          : active
            ? "bg-octo-panel text-octo-ivory shadow-[var(--lift-soft)]"
            : "text-octo-sage hover:bg-octo-panel-2 hover:text-octo-ivory"
      }`}
    >
      <span
        aria-hidden
        className="h-2 w-2 shrink-0 rounded-full"
        style={{ background: connected ? "var(--color-octo-verdigris)" : "var(--color-octo-border-strong)" }}
      />
      <span className="flex-1 truncate text-[13px]">{tracker.name}</span>
      {disabled && <span className="shrink-0 text-[11.5px] text-octo-mute">Soon</span>}
    </button>
  );
}

function JiraDetail({ onConfigSaved, onConnectedChange }: {
  onConfigSaved?: () => void;
  onConnectedChange?: (connected: boolean) => void;
}) {
  const [baseUrl, setBaseUrl] = useState("");
  const [email, setEmail] = useState("");
  const [apiToken, setApiToken] = useState("");
  const [showToken, setShowToken] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const originalTokenRef = useRef("");

  const [projects, setProjects] = useState<ProjectInfo[]>([]);
  const [mapDrafts, setMapDrafts] = useState<Record<string, string>>({});
  const [mapSaving, setMapSaving] = useState<Record<string, boolean>>({});
  const [mapSaved, setMapSaved] = useState<Record<string, boolean>>({});

  useEffect(() => {
    ipc.getIssueTrackerConfig()
      .then((cfg) => {
        if (cfg) {
          setBaseUrl(cfg.baseUrl ?? "");
          setEmail(cfg.email ?? "");
          if (cfg.apiToken) {
            originalTokenRef.current = cfg.apiToken;
            setApiToken(MASKED_TOKEN_PLACEHOLDER);
          }
        }
      })
      .catch(() => { /* quiet — the form still renders empty */ });
  }, []);

  useEffect(() => {
    ipc.listRecentProjects()
      .then((rows) => {
        setProjects(rows);
        const drafts: Record<string, string> = {};
        for (const p of rows) drafts[p.id] = p.jiraProjectKey ?? "";
        setMapDrafts(drafts);
      })
      .catch(() => { /* quiet — connection section still renders */ });
  }, []);

  async function saveMapping(projectId: string) {
    const value = (mapDrafts[projectId] ?? "").trim();
    setMapSaving((s) => ({ ...s, [projectId]: true }));
    try {
      await ipc.updateProjectJiraKey(projectId, value === "" ? null : value);
      setMapSaved((s) => ({ ...s, [projectId]: true }));
      setTimeout(() => setMapSaved((s) => ({ ...s, [projectId]: false })), 2000);
    } catch (e) {
      pushToast({ level: "error", title: "Save link failed", body: String(e) });
    } finally {
      setMapSaving((s) => ({ ...s, [projectId]: false }));
    }
  }

  async function handleSave() {
    setSaving(true);
    try {
      const tokenToSave =
        apiToken === MASKED_TOKEN_PLACEHOLDER ? originalTokenRef.current : apiToken;
      await ipc.saveIssueTrackerConfig({ baseUrl, email, apiToken: tokenToSave });
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
      onConnectedChange?.(!!(baseUrl.trim() && tokenToSave));
      onConfigSaved?.();
      // Fire-and-forget: refresh the backlog immediately so the RUN Companion
      // populates without waiting for a re-mount.
      const { useIssuesStore } = await import("../../stores/issuesStore");
      useIssuesStore.getState().load();
    } catch (e) {
      pushToast({ level: "error", title: "Save failed", body: String(e) });
    } finally {
      setSaving(false);
    }
  }

  return (
    <SettingsCard className="octo-fade-in">
     <div className={ROW_PAD}>
      <div className="flex items-center gap-2.5">
        <h4 className="text-[13.5px] font-semibold text-octo-ivory">Jira</h4>
        <Chip>Cloud</Chip>
      </div>
      <p className={ROW_HELP}>
        Read-only access for the backlog and ticket chip. The token lives on this machine in
        ~/.octopush/settings.json.
      </p>

      {/* Connection */}
      <div className="mt-4 space-y-3">
        <Field label="Base URL">
          <input
            type="text"
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
            placeholder="https://your-company.atlassian.net"
            className={inputClass}
          />
        </Field>
        <Field label="Email">
          <input
            type="text"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="you@your-company.com"
            className={inputClass}
          />
        </Field>
        <Field label="API token">
          <div className="relative">
            <input
              type={showToken ? "text" : "password"}
              value={apiToken}
              onChange={(e) => setApiToken(e.target.value)}
              placeholder="API token"
              className={`${inputClass} pr-16`}
            />
            <button
              type="button"
              onClick={() => setShowToken((v) => !v)}
              className={SHOW_TOGGLE}
            >
              {showToken ? "Hide" : "Show"}
            </button>
          </div>
        </Field>
        <div className="pt-1">
          <button
            type="button"
            onClick={handleSave}
            disabled={saving}
            className={`min-w-[120px] ${buttonClass("ink", saving)}`}
          >
            {saved && <Check size={13} aria-hidden />}
            {saved ? "Saved" : saving ? "Saving…" : "Save changes"}
          </button>
        </div>
      </div>

     </div>

      {/* Project links */}
      <div className={ROW_PAD}>
        <div className={ROW_TITLE}>Project links</div>
        <p className={`${ROW_HELP} mb-2.5`}>
          Map each project to its Jira project key. Empty = inferred from the workspace branch.
        </p>
        {projects.length === 0 ? (
          <p className="text-[12.5px] text-octo-mute">No projects opened yet.</p>
        ) : (
          <div className="space-y-2">
            {projects.map((p, i) => (
              <div key={p.id} className="flex items-center gap-3">
                {/* The name takes the width the key input leaves (a definite
                    `flex-1 min-w-0` box) and is MIDDLE-truncated: sibling projects
                    share their head (`octopush-enterprise-…`), so the tail is what
                    tells the rows apart (design-system E1). The wrapper must be a
                    FLEX box: as a block, the inline-flex MidTruncate box is sized
                    from its own unbreakable text, spills under the key input and
                    is hard-cut with no ellipsis (#757). */}
                <div
                  className="flex min-w-0 flex-1 text-[13px] text-octo-ivory"
                  title={p.name}
                  data-tour={i === 0 ? tourId("settings-integrations-project-link") : undefined}
                >
                  <MidTruncate text={p.name} />
                </div>
                <div className="w-[200px] min-w-[96px] shrink">
                  <input
                    type="text"
                    value={mapDrafts[p.id] ?? ""}
                    onChange={(e) => setMapDrafts((d) => ({ ...d, [p.id]: e.target.value }))}
                    placeholder="Project key"
                    className={inputClass}
                  />
                </div>
                <button
                  type="button"
                  onClick={() => void saveMapping(p.id)}
                  disabled={mapSaving[p.id]}
                  aria-label={`Save the link for ${p.name}`}
                  className={`min-w-[96px] ${buttonClass("ghost", !!mapSaving[p.id])}`}
                >
                  {mapSaved[p.id] ? <Check size={12} aria-hidden /> : null}
                  {mapSaved[p.id] ? "Saved" : mapSaving[p.id] ? "Saving…" : "Save the link"}
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </SettingsCard>
  );
}

/** What Octopush reads from Epiku and sends it (#1127; the hand-offs,
 *  #1698; the pick-up, its one write, #1784). Privacy copy: it must stay
 *  exactly true. */
export const EPIKU_READS_COPY =
  "Octopush reads the project's stories for the backlog and the ticket chip and, for a project that turns them on in its Issue tracking, the hand-offs addressed to you, and tells Epiku when it has picked one up. Requests carry only the token, the project id and a story, epic or hand-off id, and a pick-up also the name Octopush. The token is kept in the macOS Keychain.";

type EpikuStatus =
  | { kind: "none" }
  | { kind: "checking" }
  | { kind: "connected"; stories: number }
  | { kind: "failed"; reason: string };

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/^other: /, "");

/** The saved Epiku connection and its "Connected" gate: one read of the
 *  project's stories with the kept token (`check_epiku_connection`). */
function useEpikuConnection() {
  const [config, setConfig] = useState<EpikuConfigView | null>(null);
  const [status, setStatus] = useState<EpikuStatus>({ kind: "none" });
  async function check() {
    setStatus({ kind: "checking" });
    try {
      setStatus({ kind: "connected", stories: await ipc.checkEpikuConnection() });
    } catch (e) {
      setStatus({ kind: "failed", reason: errorText(e) });
    }
  }
  useEffect(() => {
    ipc.getEpikuConfig()
      .then((cfg) => {
        setConfig(cfg);
        if (cfg?.hasToken) void check();
      })
      .catch(() => { /* leave as not set up */ });
  }, []);
  return { config, setConfig, status, setStatus, check };
}

function EpikuDetail({ connection, onConfigSaved }: {
  connection: ReturnType<typeof useEpikuConnection>;
  onConfigSaved?: () => void;
}) {
  const { config, setConfig, status, setStatus, check } = connection;
  const [baseUrl, setBaseUrl] = useState(config?.baseUrl ?? "");
  const [project, setProject] = useState(config?.project ?? "");
  const [token, setToken] = useState("");
  const [showToken, setShowToken] = useState(false);
  const [saving, setSaving] = useState(false);

  async function afterChange() {
    onConfigSaved?.();
    const { useIssuesStore } = await import("../../stores/issuesStore");
    const issues = useIssuesStore.getState();
    await issues.setProject(issues.projectId);
    void issues.load();
  }

  async function handleSave() {
    setSaving(true);
    try {
      const view = await ipc.saveEpikuConfig(baseUrl, project, token.trim() === "" ? null : token);
      setConfig(view);
      setBaseUrl(view.baseUrl);
      setToken("");
      await check();
      await afterChange();
    } catch (e) {
      pushToast({ level: "error", title: "Epiku wasn't saved", body: errorText(e) });
    } finally {
      setSaving(false);
    }
  }

  async function handleForget() {
    try {
      await ipc.removeEpikuConfig();
      setConfig(null);
      setStatus({ kind: "none" });
      await afterChange();
    } catch (e) {
      pushToast({ level: "error", title: "Epiku wasn't removed", body: errorText(e) });
    }
  }

  return (
    <SettingsCard className="octo-fade-in">
     <div className={ROW_PAD}>
      <div className="flex items-center gap-2.5">
        <h4 className="text-[13.5px] font-semibold text-octo-ivory">Epiku</h4>
      </div>
      <p className={ROW_HELP} data-testid="settings-epiku-reads">
        {EPIKU_READS_COPY}
      </p>

      <div className="mt-4 space-y-3">
        <Field label="Base URL">
          <input
            type="text"
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
            placeholder="https://epiku.your-domain.com"
            className={inputClass}
          />
        </Field>
        <Field label="Project">
          <input
            type="text"
            value={project}
            onChange={(e) => setProject(e.target.value)}
            placeholder="your-project"
            className={inputClass}
          />
        </Field>
        <Field label="Token">
          <div className="relative">
            <input
              type={showToken ? "text" : "password"}
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder={config?.hasToken ? "Kept in the Keychain. Leave blank to keep it" : "Epiku token"}
              aria-label="Epiku token"
              className={`${inputClass} pr-16`}
            />
            <button
              type="button"
              onClick={() => setShowToken((v) => !v)}
              className={SHOW_TOGGLE}
            >
              {showToken ? "Hide" : "Show"}
            </button>
          </div>
        </Field>
        <div
          data-tour="settings-epiku-status"
          aria-live="polite"
          className={`min-h-[16px] font-mono text-[11px] ${
            status.kind === "connected" ? "text-octo-verdigris" : status.kind === "failed" ? "text-octo-rouge" : "text-octo-mute"
          }`}
        >
          {status.kind === "connected" && `Connected · ${status.stories} ${status.stories === 1 ? "story" : "stories"}`}
          {status.kind === "checking" && "Checking the connection…"}
          {status.kind === "failed" && `Not connected: ${status.reason}`}
          {status.kind === "none" && "Not connected yet."}
        </div>
        <div className="flex items-center gap-3 pt-1">
          <button
            type="button"
            onClick={handleSave}
            disabled={saving}
            className={`min-w-[120px] ${buttonClass("ink", saving)}`}
          >
            {saving ? "Connecting…" : "Save and connect"}
          </button>
          {config && (
            <button
              type="button"
              onClick={() => void handleForget()}
              className={`octo-fade-in ${buttonClass("ghost")}`}
            >
              Forget this connection
            </button>
          )}
        </div>
        <p className="text-[12px] leading-[1.5] text-octo-mute">
          A project reads Epiku once you choose it in the project&apos;s menu, under Issue tracking.
        </p>
      </div>
     </div>
    </SettingsCard>
  );
}

const inputClass = DIALOG_FIELD;

/** A secret field's Show / Hide: sans, sage, ivory on hover. */
const SHOW_TOGGLE = `absolute right-1.5 top-1/2 -translate-y-1/2 rounded-control px-1.5 py-0.5 text-[12px] font-medium text-octo-sage transition-colors duration-[var(--dur-quick)] ease-[var(--ease-octo)] hover:text-octo-ivory ${FOCUS_RING}`;

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <div className={DIALOG_LABEL}>{label}</div>
      {children}
    </div>
  );
}
