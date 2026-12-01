import { useEffect, useRef, useState } from "react";
import type { TemplateChoice } from "../lib/projectTemplate";
import type { GenesisStart } from "../lib/genesis";
import { listen } from "@tauri-apps/api/event";
import { open as openFolderDialog } from "@tauri-apps/plugin-dialog";
import { AlertTriangle, ArrowLeft, Download, Folder, FolderPlus, Globe, PenLine, X } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { GenesisPrompt } from "./GenesisPrompt";
import { isModalOpen } from "./ModalShell";
import { OverlayRoom } from "./primitives/OverlayRoom";
import { Button, FOCUS_RING, IconAction, buttonClass } from "./controls/Button";
import { Switch } from "./settings/shared";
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
  // The card chosen on step 1; none until the user picks one (the empty state).
  const [chosen, setChosen] = useState<ProjectType | null>(null);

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
    setChosen(type);
    setDropError(null);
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

  // ── Escape closes the room ─────────────────────────────────────────
  // In the bubble phase on `document`: a fact's popover in the desk takes
  // Escape first in the capture phase and stops it, a dialog on top handles
  // its own, and a field keeps its own Escape (spec §5: the innermost thing
  // closes first).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (isModalOpen()) return;
      const target = e.target;
      if (
        target instanceof Element &&
        target.closest("input, textarea, select, [contenteditable]:not([contenteditable='false'])")
      ) {
        return;
      }
      e.preventDefault();
      // Handled here: the Escape listeners behind the room (on `window`, such
      // as Review's drawers or the empty project's workspace switch) must not
      // act on it too.
      e.stopPropagation();
      onBack();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onBack]);

  // ── Focus: into the room when it opens, back to its opener when it closes ─
  const roomRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    roomRef.current
      ?.querySelector<HTMLElement>('[role="radiogroup"] [tabindex="0"]')
      ?.focus({ preventScroll: true });
    return () => {
      // "Add a project" in the rail; with no project the Welcome screen's
      // button is gone, and focus stays where the next screen puts it.
      if (opener && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);

  // ── A folder dropped anywhere on the room opens the Open step with it ─
  // Tauri's drag-drop handler takes every OS drag before the webview sees it,
  // so this listens through `ipc.onFileDrop`, never DOM `drop` events. The
  // listener lives only while the room is mounted, and the room is then the
  // visible surface (the Welcome screen is never mounted beside it), so one
  // drop is handled once.
  const [dragOver, setDragOver] = useState(false);
  const [dropError, setDropError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    let unlisten: (() => void) | null = null;
    const accept = async (paths: string[]) => {
      const path = paths[0];
      if (!path) return;
      const isDir = await ipc.pathIsDir(path).catch(() => false);
      if (!live) return;
      if (!isDir) {
        setDropError(`${baseName(path)} isn't a folder. Drop a folder to open it as a project.`);
        return;
      }
      setDropError(null);
      setProjectType("open");
      setChosen("open");
      setOpenFolderPath(path);
      setOpenFolderError(null);
      setStep(2);
    };
    ipc
      .onFileDrop((event) => {
        if (event.type === "enter" || event.type === "over") {
          setDragOver(true);
          return;
        }
        setDragOver(false);
        if (event.type === "drop") void accept(event.paths);
      })
      .then((stop) => {
        if (live) unlisten = stop;
        else stop();
      })
      .catch(() => {
        // Outside Tauri (tests, the clips harness) there is no drag-drop
        // channel; the room works without it.
      });
    return () => {
      live = false;
      unlisten?.();
    };
  }, []);

  function goToTypes() {
    setStep(1);
  }

  // ── Render ──────────────────────────────────────────────────────────
  return (
    <OverlayRoom onClose={onBack} ariaLabel="A new project" closeOnEscape={false}>
      <div ref={roomRef} className="relative flex min-h-0 flex-1 flex-col">
        {/* Header (spec §4.7): Back · the step index · Close. */}
        <header className="flex h-[52px] shrink-0 items-center gap-2.5 px-4" data-tauri-drag-region>
          <Button variant="quiet" icon={ArrowLeft} onClick={step === 2 ? goToTypes : onBack}>
            Back
          </Button>
          <span className="flex-1" />
          <ol aria-label="Steps" className="flex items-center gap-2.5 text-[12.5px]">
            <li>
              <StepIndex n="1" label="Type" current={step === 1} done={step === 2} onClick={goToTypes} />
            </li>
            <li>
              <StepIndex n="2" label="Details" current={step === 2} done={false} onClick={() => setStep(2)} disabled={step === 1} />
            </li>
          </ol>
          <span className="flex-1" />
          <IconAction icon={X} label="Close (Esc)" onClick={onBack} />
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto">
          <div key={step === 1 ? "type" : projectType} className="octo-fade-in mx-auto w-full max-w-[680px] px-5 pb-10 pt-[9vh]">
            {step === 1 ? (
              /* ── Step 1 — Type ──────────────────────────────────────── */
              <>
                <Headline title="Where does it begin?">
                  Start empty, clone a repository, open a folder, or let a crew scaffold it.
                </Headline>
                <TypeChoices chosen={chosen} onChoose={handleTypeSelect} />
                <p className="mt-3.5 text-[12px] text-octo-mute">You can also drop a folder anywhere on this window.</p>
              </>
            ) : projectType === "open" ? (
              /* ── Step 2 — Open a folder ─────────────────────────────── */
              <>
                <Headline title="Open a folder">If it isn't a git repository yet, Octopush makes it one.</Headline>

                <div className={`flex items-center gap-3 px-3.5 py-3 ${CARD}`}>
                  <span title="Local folder" className="flex shrink-0 items-center text-octo-mute">
                    <Folder size={16} strokeWidth={1.75} aria-hidden />
                  </span>
                  {openFolderPath ? (
                    <>
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[13px] font-semibold text-octo-ivory">
                          {openFolderPath.split("/").filter(Boolean).pop() ?? openFolderPath}
                        </div>
                        <div className="truncate font-mono text-[11.5px] text-octo-mute" title={openFolderPath}>
                          {openFolderPath}
                        </div>
                      </div>
                      <Button
                        variant="quiet"
                        onClick={() => {
                          setOpenFolderPath(null);
                          setOpenFolderError(null);
                        }}
                        className="hover:text-octo-rouge"
                      >
                        Clear
                      </Button>
                      <Button variant="quiet" onClick={handlePickFolder}>
                        Choose another
                      </Button>
                    </>
                  ) : (
                    <>
                      <div className="min-w-0 flex-1 text-[13px] text-octo-mute">No folder chosen yet.</div>
                      <Button variant="ghost" onClick={handlePickFolder}>
                        Choose a folder…
                      </Button>
                    </>
                  )}
                </div>

                {openFolderError && <ErrorLine message={openFolderError} />}

                <div className="mt-6 flex items-center">
                  <button
                    type="button"
                    onClick={handleOpenFolder}
                    disabled={!openFolderPath || openFolderLoading}
                    title={!openFolderPath ? "Choose a folder first" : undefined}
                    className={buttonClass("ink", !openFolderPath || openFolderLoading)}
                  >
                    {openFolderLoading ? "Opening…" : "Open the folder"}
                  </button>
                </div>
              </>
            ) : projectType === "clone" ? (
              /* ── Step 2 — Clone a repository ────────────────────────── */
              <>
                <Headline title="Clone a repository">Uses your own git sign-in.</Headline>

                <div className="space-y-3.5">
                  <Field label="Git URL">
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
                      spellCheck={false}
                      className={`${FIELD} font-mono text-[12px]`}
                    />
                    {/* The host, under the field: hidden from the
                        accessibility tree, since the label wraps it and the
                        host is already in the value. */}
                    {parsedCloneUrl && (
                      <span aria-hidden="true" className="octo-fade-in mt-1.5 flex min-w-0 items-center gap-1 font-mono text-[11px] text-octo-mute">
                        <span title="Git host" className="flex shrink-0 items-center">
                          <Globe size={12} strokeWidth={1.75} />
                        </span>
                        <span className="truncate">{parsedCloneUrl.host}</span>
                      </span>
                    )}
                  </Field>

                  <Field label="Name">
                    <input
                      value={cloneName}
                      disabled={cloning}
                      onChange={(e) => {
                        setCloneName(e.target.value);
                        setCloneNameManual(true);
                      }}
                      placeholder="auto-detected from URL"
                      className={`${FIELD} text-[13px]`}
                    />
                  </Field>

                  <Field label="Location">
                    <input
                      value={cloneLocation}
                      disabled={cloning}
                      onChange={(e) => setCloneLocation(e.target.value)}
                      placeholder="~/.octopush/projects"
                      spellCheck={false}
                      className={`${FIELD} font-mono text-[12px]`}
                    />
                  </Field>
                </div>

                {/* The clone's progress: a brass meter and its mono line. */}
                {cloning && (
                  <div className="octo-fade-in mt-4">
                    <div
                      role="progressbar"
                      aria-label="Clone progress"
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={progressPct}
                      className="h-1 w-full overflow-hidden rounded-sm bg-octo-panel-2"
                    >
                      <div
                        className="h-full rounded-sm bg-octo-brass transition-[width] duration-[var(--dur-quick)] ease-[var(--ease-octo)]"
                        style={{ width: `${progressPct}%` }}
                      />
                    </div>
                    {cloneProgress && (
                      <div className="octo-tabular mt-1.5 font-mono text-[11px] text-octo-mute">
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
                  <div className={`octo-rise-in mt-5 space-y-3.5 p-4 ${CARD}`}>
                    <div className="text-[13px] font-semibold text-octo-ivory">
                      Private repository · sign in to {authHost}
                    </div>

                    <Field label="Username">
                      <input
                        value={authUsername}
                        disabled={cloning}
                        onChange={(e) => setAuthUsername(e.target.value)}
                        placeholder="your username"
                        className={`${FIELD} text-[13px]`}
                      />
                    </Field>

                    <Field label="Personal access token">
                      <input
                        type="password"
                        value={authToken}
                        disabled={cloning}
                        onChange={(e) => setAuthToken(e.target.value)}
                        placeholder={authHost === "github.com" ? "ghp_…" : "your token"}
                        autoComplete="off"
                        className={`${FIELD} font-mono text-[12px]`}
                      />
                    </Field>

                    <div className="flex items-center justify-between gap-3">
                      <span className="text-[12.5px] text-octo-sage">Remember for {authHost}</span>
                      <Switch
                        checked={authRemember}
                        onChange={setAuthRemember}
                        disabled={cloning}
                        ariaLabel={`Remember for ${authHost}`}
                      />
                    </div>

                    <button
                      type="button"
                      onClick={handleAuthRetry}
                      disabled={cloning || !authUsername.trim() || !authToken}
                      className={buttonClass("ghost", cloning || !authUsername.trim() || !authToken)}
                    >
                      {cloning ? "Trying…" : "Try again"}
                    </button>
                  </div>
                )}

                {/* SSH key missing panel */}
                {sshKeyMissingHost && (
                  <div className={`octo-rise-in mt-5 space-y-3 p-4 ${CARD}`}>
                    <div className="text-[13px] font-semibold text-octo-ivory">SSH key · {sshKeyMissingHost}</div>
                    <p className="text-[12.5px] leading-[1.55] text-octo-sage">
                      Octopush couldn't find an SSH key in your agent for{" "}
                      <span className="font-mono text-octo-ivory">{sshKeyMissingHost}</span>.
                      Add one in a terminal, then click <span className="font-medium text-octo-ivory">Try again</span>:
                    </p>
                    <div className="rounded-control bg-octo-panel-2 px-3 py-2 font-mono text-[12px] text-octo-ivory">
                      ssh-add ~/.ssh/id_ed25519
                    </div>
                    <p className="text-[12.5px] leading-[1.55] text-octo-sage">
                      Or paste an HTTPS URL instead — Octopush will ask for a Personal Access Token.
                    </p>
                    <div className="flex gap-2">
                      <Button variant="ghost" onClick={() => void handleClone()}>
                        Try again
                      </Button>
                      <Button variant="quiet" onClick={switchToHttps}>
                        Switch to HTTPS
                      </Button>
                    </div>
                  </div>
                )}

                {displayError && <ErrorLine message={displayError} />}

                <div className="mt-6 flex items-center">
                  <button
                    type="button"
                    onClick={() => void handleClone()}
                    disabled={cloning || !cloneUrlValid || !cloneNameValid}
                    title={!cloneUrlValid ? "Paste a git remote URL first" : !cloneNameValid ? "Name the project first" : undefined}
                    className={buttonClass("ink", cloning || !cloneUrlValid || !cloneNameValid)}
                  >
                    {cloning ? "Cloning…" : "Clone it"}
                  </button>
                </div>
              </>
            ) : projectType === "genesis" ? (
              /* ── Step 2 — From a prompt (genesis) ───────────────────── */
              <>
                <Headline title="What do you want to build?">
                  A project is born from your prompt, and a crew builds its first slice.
                </Headline>

                <div className="space-y-3.5">
                  <GenesisPrompt
                    loading={createLoading}
                    onSubmit={(prompt, name, model, template, start) =>
                      onGenesis(prompt, name, genesisLocation.trim() || "~/Octopush", model, template, start)
                    }
                    onSketch={onSketch}
                  />
                  <Field label="Location">
                    <input
                      value={genesisLocation}
                      onChange={(e) => setGenesisLocation(e.target.value)}
                      placeholder="~/Octopush"
                      spellCheck={false}
                      className={`${FIELD} font-mono text-[12px]`}
                    />
                  </Field>
                </div>

                {displayError && <ErrorLine message={displayError} />}
              </>
            ) : (
              /* ── Step 2 — Empty project ─────────────────────────────── */
              <>
                <Headline title="Name your new study">A folder, a git repository and a first commit.</Headline>

                <div className="space-y-3.5">
                  <Field label="Name">
                    <input
                      autoFocus
                      value={repoName}
                      onChange={(e) => setRepoName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && emptyNameValid) void handleCreate();
                      }}
                      placeholder="sample-notes"
                      className={`${FIELD} text-[13px]`}
                    />
                  </Field>

                  <Field label="Location">
                    <input
                      value={location}
                      onChange={(e) => setLocation(e.target.value)}
                      placeholder="~/.octopush/projects"
                      spellCheck={false}
                      className={`${FIELD} font-mono text-[12px]`}
                    />
                  </Field>
                </div>

                {displayError && <ErrorLine message={displayError} />}

                <div className="mt-6 flex items-center gap-3">
                  <Button
                    variant="ceremonial"
                    kbd="↵"
                    onClick={() => void handleCreate()}
                    disabledReason={createLoading ? "Creating the project" : !emptyNameValid ? "Name the project first" : null}
                  >
                    {createLoading ? "Creating…" : "Begin a new study"}
                  </Button>
                  {!emptyNameValid && !createLoading && (
                    <span className="text-[12px] text-octo-mute">Name the project first.</span>
                  )}
                </div>
              </>
            )}
            {dropError && <ErrorLine message={dropError} testId="new-project-drop-error" />}
          </div>
        </div>

        {/* Where a dropped folder lands: the whole room, outlined. */}
        {dragOver && (
          <div
            aria-hidden
            className="pointer-events-none absolute inset-6 rounded-sheet border border-dashed border-[var(--brass-dim)] bg-[var(--brass-faint)]"
          />
        )}
      </div>
    </OverlayRoom>
  );
}

// ──────────────────────────────────────────────────────────────────────────────
// Sub-components
// ──────────────────────────────────────────────────────────────────────────────

/** The last part of a path, for a sentence about it. */
function baseName(path: string): string {
  return path.split("/").filter(Boolean).pop() ?? path;
}

/** A card on the room: `panel`, the soft hairline, 12px, the soft lift. */
const CARD = "rounded-card border border-octo-hairline-soft bg-octo-panel shadow-[var(--lift-soft)]";

/** A field: full width, `border-strong` at rest (3:1), brass while focused. */
const FIELD =
  "h-9 w-full rounded-control border border-octo-border-strong bg-octo-onyx px-3 text-octo-ivory outline-none transition-colors duration-[var(--dur-quick)] ease-[var(--ease-octo)] placeholder:text-octo-mute focus:border-octo-brass disabled:opacity-60";

/** The step's one serif headline and its one sans line. */
function Headline({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <>
      <h1 className="font-serif text-[30px] font-medium leading-[1.2] tracking-[-0.01em] text-octo-ivory">{title}</h1>
      <p className="mb-[22px] mt-1.5 text-[13px] leading-[1.55] text-octo-sage">{children}</p>
    </>
  );
}

function ErrorLine({ message, testId }: { message: string; testId?: string }) {
  return (
    <div role="alert" data-testid={testId} className="octo-fade-in mt-4 flex items-start gap-2 text-octo-rouge">
      <AlertTriangle size={14} aria-hidden className="mt-0.5 shrink-0" />
      <span className="min-w-0 break-words font-mono text-[12px] leading-[1.55]">{message}</span>
    </div>
  );
}

function StepIndex({
  n,
  label,
  current,
  done,
  onClick,
  disabled = false,
}: {
  n: string;
  label: string;
  current: boolean;
  done: boolean;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-current={current ? "step" : undefined}
      className={`inline-flex items-center rounded-control px-1 transition-colors duration-[var(--dur-quick)] ease-[var(--ease-octo)] disabled:cursor-default ${FOCUS_RING} ${
        current ? "font-medium text-octo-ivory" : done ? "text-octo-sage hover:text-octo-ivory" : "text-octo-mute"
      }`}
    >
      <span className="mr-1.5 font-mono text-[11px]">{n}</span>
      {label}
    </button>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-[12.5px] font-medium text-octo-ivory">{label}</span>
      {children}
    </label>
  );
}

const TYPES: Array<{ type: ProjectType; icon: LucideIcon; label: string; description: string }> = [
  { type: "empty", icon: FolderPlus, label: "Empty", description: "A fresh git repository on this Mac." },
  { type: "clone", icon: Download, label: "Clone", description: "From a remote Git URL." },
  { type: "open", icon: Folder, label: "Open", description: "A folder already on this Mac." },
  { type: "genesis", icon: PenLine, label: "From a prompt", description: "Describe it. A crew builds the first slice." },
];

/** The four large choice cards (spec §3.7): a radiogroup with one tab stop.
 *  The arrows move between cards (two columns); Enter, Space or a click
 *  chooses, which also opens the details, so an arrow never does. */
function TypeChoices({ chosen, onChoose }: { chosen: ProjectType | null; onChoose: (t: ProjectType) => void }) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const at = TYPES.findIndex((t) => t.type === chosen);
  const stop = at === -1 ? 0 : at;
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const from = refs.current.findIndex((el) => el === document.activeElement);
    const here = from === -1 ? stop : from;
    const last = TYPES.length - 1;
    let to: number | null = null;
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
    <div role="radiogroup" aria-label="Project type" onKeyDown={onKeyDown} className="grid grid-cols-2 gap-2">
      {TYPES.map(({ type, icon: Icon, label, description }, i) => {
        const on = chosen === type;
        return (
          <button
            key={type}
            ref={(el) => {
              refs.current[i] = el;
            }}
            type="button"
            role="radio"
            aria-checked={on}
            tabIndex={i === stop ? 0 : -1}
            onClick={() => onChoose(type)}
            className={`group flex flex-col items-start rounded-pop border p-4 text-left shadow-[var(--lift-soft)] transition-[border-color,background-color] duration-[var(--dur-quick)] ease-[var(--ease-octo)] ${FOCUS_RING} ${
              on
                ? "border-[var(--brass-dim)] bg-[var(--brass-ghost)]"
                : "border-octo-hairline-soft bg-octo-panel hover:border-octo-border-strong"
            }`}
          >
            <span
              className={`mb-3 inline-flex h-[30px] w-[30px] items-center justify-center rounded-control bg-octo-panel-2 ${
                on ? "text-octo-brass" : "text-octo-sage"
              }`}
            >
              <Icon size={15} strokeWidth={1.75} aria-hidden />
            </span>
            <span className="text-[13.5px] font-semibold text-octo-ivory">{label}</span>
            <span className="mt-0.5 text-[12.5px] leading-[1.45] text-octo-sage">{description}</span>
          </button>
        );
      })}
    </div>
  );
}
