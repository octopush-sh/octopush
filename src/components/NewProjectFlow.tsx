import { useEffect, useRef, useState } from "react";
import type { TemplateChoice } from "../lib/projectTemplate";
import type { GenesisStart } from "../lib/genesis";
import { listen } from "@tauri-apps/api/event";
import { open as openFolderDialog } from "@tauri-apps/plugin-dialog";
import { Folder, Globe, Sparkles } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { GenesisPrompt } from "./GenesisPrompt";
import { useProjectStore } from "../stores/projectStore";
import { ipc } from "../lib/ipc";
import { parseGitUrl } from "../lib/parseGitUrl";
import type { ProjectInfo } from "../lib/types";

interface Props {
  onBack: () => void;
  /** Prompt genesis from the wizard: describe → a project is born + a crew is
   *  staged. Location comes from the wizard's own field. */
  onGenesis: (
    prompt: string,
    name: string,
    location: string,
    model: string | null,
    template: TemplateChoice | null,
    start: GenesisStart,
  ) => void;
  /** "Think it through first" from the wizard — open the Sketchbook. */
  onSketch: (prompt: string) => void;
}

type ProjectType = "empty" | "clone" | "genesis" | "open";
type Step = 1 | 2;

interface CloneProgress {
  phase: string;
  percent: number;
  current: number;
  total: number;
}

// ──────────────────────────────────────────────────────────────────────────────
// Error-shape helpers for structured errors the Rust backend sends back
// ──────────────────────────────────────────────────────────────────────────────

/** Normalise an unknown thrown value to a plain object (or null). */
function parseBackendError(err: unknown): Record<string, unknown> | null {
  if (err && typeof err === "object") {
    return err as Record<string, unknown>;
  }
  if (typeof err === "string") {
    try {
      const parsed = JSON.parse(err);
      if (parsed && typeof parsed === "object") return parsed as Record<string, unknown>;
    } catch {
      // fall through
    }
  }
  return null;
}

function isAuthRequired(err: unknown): { host: string } | null {
  const e = parseBackendError(err);
  if (e?.["kind"] === "AuthRequired" && typeof e["host"] === "string") {
    return { host: e["host"] as string };
  }
  return null;
}

function isSshKeyMissing(err: unknown): { host: string } | null {
  const e = parseBackendError(err);
  if (e?.["kind"] === "SshKeyMissing" && typeof e["host"] === "string") {
    return { host: e["host"] as string };
  }
  return null;
}

// ──────────────────────────────────────────────────────────────────────────────
// SSH-to-HTTPS URL conversion
// ──────────────────────────────────────────────────────────────────────────────

/** Convert an SSH remote URL to its HTTPS equivalent.
 *  git@github.com:owner/repo.git              → https://github.com/owner/repo.git
 *  ssh://git@github.com/owner/repo.git        → https://github.com/owner/repo.git
 *  git@ssh.dev.azure.com:v3/org/project/repo  → https://dev.azure.com/org/project/_git/repo
 *  Already-HTTPS URLs are returned unchanged.
 */
export function sshToHttps(url: string): string {
  // Azure DevOps uses a dedicated SSH host and a `v3/` path that has no HTTPS
  // counterpart; the HTTPS form lives on dev.azure.com under `_git`, and Azure
  // would read a `.git` suffix as part of the repository name.
  const azure = url.match(
    /^(?:ssh:\/\/)?[^@/]+@ssh\.dev\.azure\.com(?::\d+)?[:/]v3\/([^/]+)\/([^/]+)\/([^/]+?)(?:\.git)?\/*$/,
  );
  if (azure) return `https://dev.azure.com/${azure[1]}/${azure[2]}/_git/${azure[3]}`;
  // Legacy visualstudio.com organisations: org@vs-ssh.visualstudio.com:v3/org/project/repo
  const vsts = url.match(
    /^(?:ssh:\/\/)?[^@/]+@vs-ssh\.visualstudio\.com(?::\d+)?[:/]v3\/([^/]+)\/([^/]+)\/([^/]+?)(?:\.git)?\/*$/,
  );
  if (vsts) return `https://${vsts[1]}.visualstudio.com/${vsts[2]}/_git/${vsts[3]}`;
  // Anything else on Azure's SSH hosts has no HTTPS twin: leave it alone
  // rather than hand back a URL on a host that serves no HTTPS at all.
  if (/^(?:ssh:\/\/)?[^@/]+@(?:ssh\.dev\.azure\.com|vs-ssh\.visualstudio\.com)(?::|\/)/.test(url)) return url;
  // SCP style: git@github.com:owner/repo.git
  const sshScp = url.match(/^[^@/]+@([^:/]+):(.+)$/);
  if (sshScp) return `https://${sshScp[1]}/${sshScp[2]}`;
  // ssh:// scheme: ssh://git@github.com/owner/repo.git (a custom port has no HTTPS meaning)
  const sshProto = url.match(/^ssh:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/);
  if (sshProto) return `https://${sshProto[1]}/${sshProto[2]}`;
  return url; // already HTTPS or unknown
}

// ──────────────────────────────────────────────────────────────────────────────
// Component
// ──────────────────────────────────────────────────────────────────────────────

export function NewProjectFlow({ onBack, onGenesis, onSketch }: Props) {
  const { create, loading: createLoading, error: createError } = useProjectStore();

  // Step navigation
  const [step, setStep] = useState<Step>(1);
  const [projectType, setProjectType] = useState<ProjectType>("empty");

  // Empty-project fields
  const [repoName, setRepoName] = useState("");
  const [location, setLocation] = useState("~/.octopush/projects");
  // Genesis projects default to a visible home ("it's mine, on my disk").
  const [genesisLocation, setGenesisLocation] = useState("~/Octopush");

  // Clone fields
  const [cloneUrl, setCloneUrl] = useState("");
  const [cloneName, setCloneName] = useState("");
  const [cloneNameManual, setCloneNameManual] = useState(false); // true = user edited name manually
  const [cloneLocation, setCloneLocation] = useState("~/.octopush/projects");

  // Clone operation state
  const [cloning, setCloning] = useState(false);
  const [cloneError, setCloneError] = useState<string | null>(null);
  const [cloneProgress, setCloneProgress] = useState<CloneProgress | null>(null);

  // HTTPS auth fallback panel
  const [authHost, setAuthHost] = useState<string | null>(null);
  const [authUsername, setAuthUsername] = useState("");
  const [authToken, setAuthToken] = useState("");
  const [authRemember, setAuthRemember] = useState(true);

  // SSH key missing panel
  const [sshKeyMissingHost, setSshKeyMissingHost] = useState<string | null>(null);

  // Open-folder state
  const [openFolderPath, setOpenFolderPath] = useState<string | null>(null);
  const [openFolderError, setOpenFolderError] = useState<string | null>(null);
  const [openFolderLoading, setOpenFolderLoading] = useState(false);

  const urlInputRef = useRef<HTMLInputElement>(null);

  // ── Auto-detect name from URL ───────────────────────────────────────
  useEffect(() => {
    if (cloneNameManual) return;
    const parsed = parseGitUrl(cloneUrl);
    setCloneName(parsed?.repo ?? "");
  }, [cloneUrl, cloneNameManual]);

  // ── Pre-fill credentials from settings when auth panel appears ──────
  useEffect(() => {
    if (!authHost) return;
    // A settings read that lands after the panel moved on to another host
    // must not fill that host's panel with this one's credentials.
    let stale = false;
    ipc.getSettings().then((settings) => {
      if (stale) return;
      const saved = settings.gitCredentials?.[authHost];
      if (saved) {
        setAuthUsername(saved.username);
        setAuthToken(saved.token);
        return;
      }
      // A URL that already names its user (Azure DevOps and Bitbucket clone
      // URLs do) is what git will send, whatever is typed — show it.
      const urlUser = parseGitUrl(cloneUrl)?.user;
      if (urlUser) setAuthUsername((current) => current || urlUser);
    }).catch(() => {});
    return () => {
      stale = true;
    };
  }, [authHost, cloneUrl]);

  // ── Subscribe to clone progress events ─────────────────────────────
  useEffect(() => {
    if (!cloning) return;
    const unsub = listen<CloneProgress>("clone://progress", (ev) => {
      setCloneProgress(ev.payload);
    });
    return () => {
      unsub.then((u) => u());
    };
  }, [cloning]);

  // ── Helpers ─────────────────────────────────────────────────────────
  const parsedCloneUrl = parseGitUrl(cloneUrl);
  const cloneNameValid = cloneName.trim().length > 0;
  const cloneUrlValid = parsedCloneUrl !== null;
  const emptyNameValid = repoName.trim().length > 0;

  function handleTypeSelect(type: ProjectType) {
    setProjectType(type);
    setStep(2);
    if (type !== "open") {
      // Reset open-folder state when switching away
      setOpenFolderPath(null);
      setOpenFolderError(null);
    }
  }

  async function handlePickFolder() {
    const selected = await openFolderDialog({
      directory: true,
      multiple: false,
      title: "Open project folder",
    });
    if (typeof selected === "string") {
      setOpenFolderPath(selected);
      setOpenFolderError(null);
    }
  }

  async function handleOpenFolder() {
    if (!openFolderPath) return;
    setOpenFolderLoading(true);
    setOpenFolderError(null);
    try {
      const project = await ipc.openProject(openFolderPath);
      useProjectStore.setState({ current: project, loading: false });
    } catch (err: unknown) {
      setOpenFolderError(String(err));
    } finally {
      setOpenFolderLoading(false);
    }
  }

  async function handleCreate() {
    if (projectType === "empty") {
      await create(location.trim(), repoName.trim());
    }
  }

  type CloneOutcome =
    | { kind: "ok"; project: ProjectInfo }
    | { kind: "auth"; host: string }
    | { kind: "ssh"; host: string }
    | { kind: "error"; message: string };

  /** The one clone call every path goes through, so the progress bar and the
   *  disabled primary button cover a credentialed retry as much as a first try. */
  async function runClone(
    credentials?: { username: string; token: string; remember: boolean },
  ): Promise<CloneOutcome> {
    setCloning(true);
    setCloneError(null);
    setCloneProgress(null);
    try {
      const project = await ipc.cloneProject({
        path: cloneLocation.trim(),
        url: cloneUrl.trim(),
        nameOverride: cloneName.trim() || undefined,
        credentials,
      });
      return { kind: "ok", project };
    } catch (err: unknown) {
      const auth = isAuthRequired(err);
      if (auth) return { kind: "auth", host: auth.host };
      const ssh = isSshKeyMissing(err);
      if (ssh) return { kind: "ssh", host: ssh.host };
      return { kind: "error", message: String(err) };
    } finally {
      setCloning(false);
    }
  }

  async function handleClone() {
    setAuthHost(null);
    setSshKeyMissingHost(null);
    const outcome = await runClone();
    if (outcome.kind === "ok") useProjectStore.setState({ current: outcome.project, loading: false });
    else if (outcome.kind === "auth") setAuthHost(outcome.host);
    else if (outcome.kind === "ssh") setSshKeyMissingHost(outcome.host);
    else setCloneError(outcome.message);
  }

  function switchToHttps() {
    setCloneUrl((prev) => sshToHttps(prev));
    setSshKeyMissingHost(null);
    setCloneError(null);
  }

  async function handleAuthRetry() {
    if (!authHost) return;
    // The panel stays mounted through the retry, so a rejected token keeps
    // what was typed instead of re-running the saved-credentials prefill.
    // The username ends up in the origin remote and the keychain: no stray spaces.
    const username = authUsername.trim();
    const outcome = await runClone({ username, token: authToken, remember: authRemember });
    if (outcome.kind === "ok") {
      if (authRemember) {
        await ipc.saveGitCredentials(authHost, username, authToken).catch(() => {});
      }
      setAuthHost(null);
      // Open the project last: this view unmounts once a project is current.
      useProjectStore.setState({ current: outcome.project, loading: false });
    } else if (outcome.kind === "auth") {
      setCloneError("Authentication failed — check your credentials.");
    } else if (outcome.kind === "ssh") {
      setAuthHost(null);
      setSshKeyMissingHost(outcome.host);
    } else {
      setCloneError(outcome.message);
    }
  }

  // ── Derived ─────────────────────────────────────────────────────────
  const progressPct = cloneProgress?.percent ?? 0;

  const displayError = cloneError ?? createError;

  // ── Render ──────────────────────────────────────────────────────────
  return (
    <div
      data-tauri-drag-region
      className="flex h-full w-full bg-octo-bg"
      style={{
        background:
          "radial-gradient(ellipse at 30% 25%, rgba(212,165,116,0.05), transparent 50%), var(--color-octo-onyx)",
      }}
    >
      {/* Left index pane */}
      <aside className="w-[220px] shrink-0 border-r border-octo-hairline bg-octo-panel px-6 py-10">
        <button
          type="button"
          onClick={onBack}
          className="mb-10 font-mono text-[9px] uppercase tracking-[0.25em] text-octo-mute hover:text-octo-sage"
        >
          ← Back
        </button>

        <div className="font-serif text-[18px] text-octo-ivory">
          A new project
        </div>

        <div className="mt-6 space-y-1">
          <StepIndex
            active={step === 1}
            numeral="1"
            label="Type"
            onClick={() => setStep(1)}
          />
          <StepIndex
            active={step === 2}
            numeral="2"
            label="Details"
            onClick={() => setStep(2)}
            disabled={step === 1}
          />
        </div>
      </aside>

      {/* Right content pane */}
      <main className="flex flex-1 flex-col justify-center px-14 py-10">
        {step === 1 ? (
          /* ── Step I — Type selection ─────────────────────────────── */
          <>
            <div className="font-mono text-[10px] uppercase tracking-[0.3em] text-octo-brass">
              STEP 1 OF 2
            </div>
            <h1 className="mt-3 font-serif text-[26px] leading-[1.05] tracking-[-0.005em] text-octo-ivory">
              Where does it begin?
            </h1>
            <p className="mt-3 max-w-[48ch] text-[13px] leading-[1.6] text-octo-sage">
              Start from scratch, clone an existing repository, open a local folder, or scaffold from a template.
            </p>

            <div className="mt-8 grid max-w-[860px] grid-cols-4 gap-3">
              <TypeCard
                glyph="∅"
                label="Empty"
                description="A fresh git repository."
                selected={projectType === "empty"}
                disabled={false}
                onClick={() => handleTypeSelect("empty")}
              />
              <TypeCard
                glyph="⎘"
                label="Clone"
                description="From a remote URL."
                selected={projectType === "clone"}
                disabled={false}
                onClick={() => handleTypeSelect("clone")}
              />
              <TypeCard
                glyph="⌖"
                label="Open"
                description="From an existing folder."
                selected={projectType === "open"}
                disabled={false}
                onClick={() => handleTypeSelect("open")}
              />
              <TypeCard
                icon={Sparkles}
                label="From a prompt"
                description="Describe it; a crew scaffolds it."
                selected={projectType === "genesis"}
                onClick={() => handleTypeSelect("genesis")}
              />
            </div>
          </>
        ) : projectType === "open" ? (
          /* ── Step II — Open existing folder ─────────────────────── */
          <>
            <div className="font-mono text-[10px] uppercase tracking-[0.3em] text-octo-brass">
              STEP 2 OF 2
            </div>
            <h1 className="mt-3 font-serif text-[26px] leading-[1.05] tracking-[-0.005em] text-octo-ivory">
              Open a folder.
            </h1>
            <p className="mt-3 max-w-[52ch] text-[13px] leading-[1.6] text-octo-sage">
              Point Octopush at an existing repository on your machine. We'll register it as a project and load its workspaces.
            </p>

            <div className="mt-8 max-w-[520px]">
              {!openFolderPath ? (
                <button
                  type="button"
                  onClick={handlePickFolder}
                  className="rounded-md px-4 py-2 font-serif text-[13px] text-octo-brass transition"
                  style={{ background: "var(--brass-ghost)", border: "1px solid var(--brass-dim)" }}
                >
                  Pick a folder…
                </button>
              ) : (
                <div
                  className="rounded-md px-4 py-3"
                  style={{
                    border: "1px solid var(--brass-dim)",
                    background: "var(--brass-ghost)",
                  }}
                >
                  <div className="flex items-center gap-1.5 font-mono text-[10px] uppercase tracking-[0.2em] text-octo-brass">
                    <span title="Local folder" className="flex items-center text-octo-mute">
                      <Folder size={11} strokeWidth={1.75} />
                    </span>
                    {openFolderPath.split("/").filter(Boolean).pop() ?? openFolderPath}
                  </div>
                  <div className="mt-1 font-mono text-[11px] text-octo-mute">
                    {openFolderPath}
                  </div>
                  <div className="mt-3 flex items-center gap-4">
                    <button
                      type="button"
                      onClick={handlePickFolder}
                      className="font-mono text-[9px] uppercase tracking-[0.2em] text-octo-mute hover:text-octo-sage transition"
                    >
                      Change folder
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setOpenFolderPath(null);
                        setOpenFolderError(null);
                      }}
                      className="font-mono text-[9px] uppercase tracking-[0.2em] text-octo-mute hover:text-octo-rouge transition"
                    >
                      × Clear
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Inline error */}
            {openFolderError && (
              <div
                className="mt-6 max-w-[520px] rounded-md px-3 py-2 text-[12px] text-octo-rouge"
                style={{
                  borderLeft: "1px solid var(--color-octo-rouge)",
                  background: "rgba(209, 139, 139, 0.08)",
                }}
              >
                {openFolderError}
              </div>
            )}

            <div className="mt-10 flex items-center gap-3">
              <button
                type="button"
                onClick={() => {
                  setStep(1);
                  setOpenFolderPath(null);
                  setOpenFolderError(null);
                }}
                className="rounded-md px-3 py-2 text-[12px] text-octo-mute hover:text-octo-sage"
              >
                ← Back
              </button>
              <button
                type="button"
                onClick={handleOpenFolder}
                disabled={!openFolderPath || openFolderLoading}
                className="rounded-md px-4 py-2 font-serif text-[13px] text-octo-brass transition disabled:cursor-not-allowed disabled:opacity-40"
                style={{ background: "var(--brass-ghost)", border: "1px solid var(--brass-dim)" }}
              >
                {openFolderLoading ? "Opening…" : "Open"}
              </button>
            </div>
          </>
        ) : projectType === "clone" ? (
          /* ── Step II — Clone details ─────────────────────────────── */
          <>
            <div className="font-mono text-[10px] uppercase tracking-[0.3em] text-octo-brass">
              STEP 2 OF 2
            </div>
            <h1 className="mt-3 font-serif text-[26px] leading-[1.05] tracking-[-0.005em] text-octo-ivory">
              Clone a repository.
            </h1>
            <p className="mt-3 max-w-[48ch] text-[13px] leading-[1.6] text-octo-sage">
              Paste the remote URL and Octopush will detect the name automatically.
            </p>

            <div className="mt-8 max-w-[520px] space-y-5">
              <Field label="REPOSITORY URL">
                {/* The field's border lives on the wrapper so the host badge
                    sits beside the text instead of over it: a long URL scrolls
                    inside the input and never runs under the badge. The badge
                    is hidden from the accessibility tree: the label wraps it,
                    and the host is already in the value. */}
                <div className="flex items-center rounded-md border border-octo-border-strong bg-octo-onyx focus-within:border-octo-brass">
                  <input
                    ref={urlInputRef}
                    autoFocus
                    value={cloneUrl}
                    disabled={cloning}
                    onChange={(e) => {
                      setCloneUrl(e.target.value);
                      // A different URL may mean a different host: the panels,
                      // errors and credentials of the previous one no longer
                      // apply — never offer one host's token to another.
                      setAuthHost(null);
                      setSshKeyMissingHost(null);
                      setCloneError(null);
                      setAuthUsername("");
                      setAuthToken("");
                    }}
                    placeholder="Paste a git remote URL…"
                    className="min-w-0 flex-1 bg-transparent px-3 py-2 font-mono text-[12px] text-octo-ivory outline-none placeholder:font-serif placeholder:not-italic placeholder:text-octo-mute"
                  />
                  {parsedCloneUrl && (
                    <span
                      aria-hidden="true"
                      className="octo-pop-in flex min-w-0 max-w-[45%] items-center gap-1 pr-3 font-mono text-[9px] tracking-[0.15em] text-octo-brass"
                    >
                      <span title="Git host" className="flex shrink-0 items-center text-octo-mute">
                        <Globe size={11} strokeWidth={1.75} />
                      </span>
                      <span className="truncate">{parsedCloneUrl.host}</span>
                    </span>
                  )}
                </div>
              </Field>

              <Field label="PROJECT NAME">
                <input
                  value={cloneName}
                  disabled={cloning}
                  onChange={(e) => {
                    setCloneName(e.target.value);
                    setCloneNameManual(true);
                  }}
                  placeholder="auto-detected from URL"
                  className="w-full rounded-md border border-octo-border-strong bg-octo-onyx px-3 py-2 font-sans text-[14px] text-octo-ivory outline-none placeholder:font-serif placeholder:not-italic placeholder:text-octo-mute focus:border-octo-brass"
                />
              </Field>

              <Field label="LOCATION">
                <input
                  value={cloneLocation}
                  disabled={cloning}
                  onChange={(e) => setCloneLocation(e.target.value)}
                  placeholder="~/.octopush/projects"
                  className="w-full rounded-md border border-octo-border-strong bg-octo-onyx px-3 py-2 font-mono text-[12px] text-octo-ivory outline-none placeholder:text-octo-mute focus:border-octo-brass"
                />
              </Field>
            </div>

            {/* Progress bar */}
            {cloning && (
              <div className="mt-5 max-w-[520px]">
                <div className="h-[2px] w-full overflow-hidden rounded-full bg-octo-hairline">
                  <div
                    className="h-full rounded-full transition-all duration-200"
                    style={{
                      width: `${progressPct}%`,
                      background: "var(--color-octo-brass)",
                    }}
                  />
                </div>
                {cloneProgress && (
                  <div className="mt-1 font-mono text-[9px] text-octo-mute">
                    {cloneProgress.phase}
                    {" · "}
                    {cloneProgress.current}/{cloneProgress.total}
                    {" · "}
                    {cloneProgress.percent}%
                  </div>
                )}
              </div>
            )}

            {/* HTTPS auth fallback panel */}
            {authHost && (
              <div
                className="mt-6 max-w-[520px] rounded-md p-4 space-y-4"
                style={{
                  border: "1px solid var(--brass-dim)",
                  background: "var(--brass-ghost)",
                }}
              >
                <div className="font-mono text-[9px] uppercase tracking-[0.25em] text-octo-brass">
                  Private repository · sign in to {authHost}
                </div>

                <div className="space-y-3">
                  <Field label="USERNAME">
                    <input
                      value={authUsername}
                      disabled={cloning}
                      onChange={(e) => setAuthUsername(e.target.value)}
                      placeholder="your username"
                      className="w-full rounded-md border border-octo-border-strong bg-octo-onyx px-3 py-2 font-sans text-[13px] text-octo-ivory outline-none placeholder:font-serif placeholder:not-italic placeholder:text-octo-mute focus:border-octo-brass"
                    />
                  </Field>

                  <Field label="PERSONAL ACCESS TOKEN">
                    <input
                      type="password"
                      value={authToken}
                      disabled={cloning}
                      onChange={(e) => setAuthToken(e.target.value)}
                      placeholder={authHost === "github.com" ? "ghp_…" : "your token"}
                      className="w-full rounded-md border border-octo-border-strong bg-octo-onyx px-3 py-2 font-mono text-[12px] text-octo-ivory outline-none placeholder:font-serif placeholder:not-italic placeholder:text-octo-mute focus:border-octo-brass"
                    />
                  </Field>
                </div>

                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={authRemember}
                    disabled={cloning}
                    onChange={(e) => setAuthRemember(e.target.checked)}
                    className="rounded border-octo-border-strong"
                  />
                  <span className="font-mono text-[9px] uppercase tracking-[0.2em] text-octo-sage">
                    Remember for {authHost}
                  </span>
                </label>

                <button
                  type="button"
                  onClick={handleAuthRetry}
                  disabled={cloning || !authUsername.trim() || !authToken}
                  className="rounded-md px-4 py-2 font-serif text-[13px] text-octo-brass transition disabled:cursor-not-allowed disabled:opacity-40"
                  style={{ background: "var(--brass-ghost)", border: "1px solid var(--brass-dim)" }}
                >
                  {cloning ? "Trying…" : "Try again"}
                </button>
              </div>
            )}

            {/* SSH key missing panel */}
            {sshKeyMissingHost && (
              <div
                className="mt-6 max-w-[520px] rounded-md p-4 space-y-4"
                style={{
                  border: "1px solid var(--brass-dim)",
                  background: "var(--brass-ghost)",
                }}
              >
                <div className="font-mono text-[10px] uppercase tracking-[0.25em] text-octo-brass">
                  SSH KEY · {sshKeyMissingHost}
                </div>
                <p className="text-[13px] leading-[1.55] text-octo-sage">
                  Octopush couldn't find an SSH key in your agent for{" "}
                  <span className="font-mono text-octo-ivory">{sshKeyMissingHost}</span>.
                  Add one in a terminal, then click{" "}
                  <em className="font-serif text-octo-ivory">Try again</em>:
                </p>
                <div className="rounded-md border border-octo-hairline bg-octo-onyx px-3 py-2 font-mono text-[12px] text-octo-sage">
                  ssh-add ~/.ssh/id_ed25519
                </div>
                <p className="text-[13px] leading-[1.55] text-octo-sage">
                  Or paste an HTTPS URL instead — Octopush will ask for a Personal Access Token.
                </p>
                <div className="flex gap-3">
                  <button
                    type="button"
                    onClick={() => handleClone()}
                    className="rounded-md px-4 py-2 font-serif text-[13px] text-octo-brass transition"
                    style={{ background: "var(--brass-ghost)", border: "1px solid var(--brass-dim)" }}
                  >
                    Try again
                  </button>
                  <button
                    type="button"
                    onClick={switchToHttps}
                    className="rounded-md px-4 py-2 font-mono text-[11px] uppercase tracking-[0.15em] text-octo-sage transition hover:text-octo-ivory"
                    style={{ border: "1px solid var(--color-octo-hairline)" }}
                  >
                    Switch to HTTPS
                  </button>
                </div>
              </div>
            )}

            {/* Error message */}
            {displayError && (
              <div
                className="mt-6 max-w-[520px] rounded-md px-3 py-2 text-[12px] text-octo-rouge"
                style={{
                  borderLeft: "1px solid var(--color-octo-rouge)",
                  background: "rgba(209, 139, 139, 0.08)",
                }}
              >
                {displayError}
              </div>
            )}

            <div className="mt-10 flex items-center gap-3">
              <button
                type="button"
                onClick={() => setStep(1)}
                className="rounded-md px-3 py-2 text-[12px] text-octo-mute hover:text-octo-sage"
              >
                ← Back
              </button>
              <button
                type="button"
                onClick={() => handleClone()}
                disabled={cloning || !cloneUrlValid || !cloneNameValid}
                className="rounded-md px-4 py-2 font-serif text-[13px] text-octo-brass transition disabled:cursor-not-allowed disabled:opacity-40"
                style={{ background: "var(--brass-ghost)", border: "1px solid var(--brass-dim)" }}
              >
                {cloning ? "Cloning…" : "Clone & open"}
              </button>
            </div>
          </>
        ) : projectType === "genesis" ? (
          /* ── Step II — From a prompt (genesis) ───────────────────── */
          <>
            <div className="font-mono text-[10px] uppercase tracking-[0.3em] text-octo-brass">
              STEP 2 OF 2
            </div>
            <h1 className="mt-3 font-serif text-[26px] leading-[1.05] tracking-[-0.005em] text-octo-ivory">
              What do you want to build?
            </h1>
            <p className="mt-3 max-w-[48ch] text-[13px] leading-[1.6] text-octo-sage">
              A project is born from your prompt, and a crew builds its first slice.
            </p>

            <div className="mt-8 max-w-[520px] space-y-5">
              <GenesisPrompt
                loading={createLoading}
                onSubmit={(prompt, name, model, template, start) =>
                  onGenesis(prompt, name, genesisLocation.trim() || "~/Octopush", model, template, start)
                }
                onSketch={onSketch}
              />
              <Field label="LOCATION">
                <input
                  value={genesisLocation}
                  onChange={(e) => setGenesisLocation(e.target.value)}
                  placeholder="~/Octopush"
                  className="w-full rounded-md border border-octo-border-strong bg-octo-onyx px-3 py-2 font-mono text-[12px] text-octo-ivory outline-none placeholder:text-octo-mute focus:border-octo-brass"
                />
              </Field>
            </div>

            {displayError && (
              <div
                className="mt-6 max-w-[520px] rounded-md px-3 py-2 text-[12px] text-octo-rouge"
                style={{
                  borderLeft: "1px solid var(--color-octo-rouge)",
                  background: "rgba(209, 139, 139, 0.08)",
                }}
              >
                {displayError}
              </div>
            )}

            <div className="mt-10 flex items-center gap-3">
              <button
                type="button"
                onClick={() => setStep(1)}
                className="rounded-md px-3 py-2 text-[12px] text-octo-mute hover:text-octo-sage"
              >
                ← Back
              </button>
            </div>
          </>
        ) : (
          /* ── Step II — Empty project details ─────────────────────── */
          <>
            <div className="font-mono text-[10px] uppercase tracking-[0.3em] text-octo-brass">
              STEP 2 OF 2
            </div>
            <h1 className="mt-3 font-serif text-[26px] leading-[1.05] tracking-[-0.005em] text-octo-ivory">
              Name your new study.
            </h1>
            <p className="mt-3 max-w-[48ch] text-[13px] leading-[1.6] text-octo-sage">
              A project is the home for your codebase. Each project can hold many workspaces — one per branch you're working on.
            </p>

            <div className="mt-8 max-w-[520px] space-y-5">
              <Field label="PROJECT NAME">
                <input
                  autoFocus
                  value={repoName}
                  onChange={(e) => setRepoName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && emptyNameValid) void handleCreate();
                  }}
                  placeholder="Hyperion"
                  className="w-full rounded-md border border-octo-border-strong bg-octo-onyx px-3 py-2 font-sans text-[14px] text-octo-ivory outline-none placeholder:font-serif placeholder:not-italic placeholder:text-octo-mute focus:border-octo-brass"
                />
              </Field>

              <Field label="LOCATION">
                <input
                  value={location}
                  onChange={(e) => setLocation(e.target.value)}
                  placeholder="~/.octopush/projects"
                  className="w-full rounded-md border border-octo-border-strong bg-octo-onyx px-3 py-2 font-mono text-[12px] text-octo-ivory outline-none placeholder:text-octo-mute focus:border-octo-brass"
                />
              </Field>
            </div>

            {displayError && (
              <div
                className="mt-6 max-w-[520px] rounded-md px-3 py-2 text-[12px] text-octo-rouge"
                style={{
                  borderLeft: "1px solid var(--color-octo-rouge)",
                  background: "rgba(209, 139, 139, 0.08)",
                }}
              >
                {displayError}
              </div>
            )}

            <div className="mt-10 flex items-center gap-3">
              <button
                type="button"
                onClick={() => setStep(1)}
                className="rounded-md px-3 py-2 text-[12px] text-octo-mute hover:text-octo-sage"
              >
                ← Back
              </button>
              <button
                type="button"
                onClick={handleCreate}
                disabled={!emptyNameValid || createLoading}
                className="rounded-md px-4 py-2 font-serif text-[13px] text-octo-brass transition disabled:cursor-not-allowed disabled:opacity-40"
                style={{ background: "var(--brass-ghost)", border: "1px solid var(--brass-dim)" }}
              >
                {createLoading ? "Creating…" : "Bring it to life"}
              </button>
              <div className="ml-auto font-mono text-[9px] uppercase tracking-[0.2em] text-octo-mute">
                ↵ to create
              </div>
            </div>
          </>
        )}
      </main>
    </div>
  );
}

// ──────────────────────────────────────────────────────────────────────────────
// Sub-components
// ──────────────────────────────────────────────────────────────────────────────

function StepIndex({
  active,
  numeral,
  label,
  onClick,
  disabled = false,
}: {
  active: boolean;
  numeral: string;
  label: string;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="flex w-full items-baseline gap-3 py-1.5 text-left disabled:cursor-not-allowed"
    >
      <span
        className={`w-6 font-mono text-[10px] uppercase tracking-[0.2em] ${
          active ? "text-octo-brass" : "text-octo-mute"
        }`}
      >
        {numeral}
      </span>
      <span
        className={
          active
            ? "font-serif text-[14px] text-octo-ivory"
            : "font-sans text-[12px] text-octo-mute"
        }
      >
        {label}
      </span>
    </button>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <div className="mb-2 font-mono text-[9px] uppercase tracking-[0.25em] text-octo-mute">
        {label}
      </div>
      {children}
    </label>
  );
}

function TypeCard({
  glyph,
  icon: Icon,
  label,
  description,
  selected,
  disabled = false,
  onClick,
}: {
  glyph?: string;
  icon?: LucideIcon;
  label: string;
  description: string;
  selected: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="flex flex-col items-start gap-3 rounded-md p-4 text-left transition disabled:cursor-not-allowed disabled:opacity-40"
      style={{
        border: selected ? "1px solid var(--brass-dim)" : "1px solid var(--color-octo-hairline)",
        background: selected ? "var(--brass-ghost)" : "transparent",
      }}
    >
      <span
        className="flex h-[24px] items-center font-serif text-[20px]"
        style={{ color: selected ? "var(--color-octo-brass)" : "var(--color-octo-sage)" }}
      >
        {Icon ? <Icon size={20} strokeWidth={1.5} aria-hidden /> : glyph}
      </span>
      <div>
        <div
          className="font-mono text-[10px] uppercase tracking-[0.2em]"
          style={{ color: selected ? "var(--color-octo-brass)" : "var(--color-octo-ivory)" }}
        >
          {label}
        </div>
        <div className="mt-1 font-serif text-[12px] text-octo-sage">
          {description}
        </div>
      </div>
    </button>
  );
}
