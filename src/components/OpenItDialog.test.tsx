/**
 * "Open it" (#1310): the dialog shows the inferred recipe and its evidence,
 * runs it only on the user's yes, and opens web kinds in the browser.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, act, waitFor } from "@testing-library/react";
import { CHANGED_SINCE, type RecipeOutcome, type RecipeReport, type RunRecipe } from "../lib/runRecipe";

const runRecipes = vi.fn();
const saveRunRecipe = vi.fn();
const startRunRecipe = vi.fn();
const listWorkspaceBackgroundProcesses = vi.fn();
const recipePortAnswers = vi.fn();
const openFileInSystem = vi.fn();
const stopRunRecipe = vi.fn();
const stopStaticPreview = vi.fn();
const stopBackgroundProcess = vi.fn();

vi.mock("../lib/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/ipc")>();
  return {
    ...actual,
    ipc: {
      ...actual.ipc,
      runRecipes: (...a: unknown[]) => runRecipes(...a),
      saveRunRecipe: (...a: unknown[]) => saveRunRecipe(...a),
      startRunRecipe: (...a: unknown[]) => startRunRecipe(...a),
      listWorkspaceBackgroundProcesses: (...a: unknown[]) => listWorkspaceBackgroundProcesses(...a),
      recipePortAnswers: (...a: unknown[]) => recipePortAnswers(...a),
      openFileInSystem: (...a: unknown[]) => openFileInSystem(...a),
      stopRunRecipe: (...a: unknown[]) => stopRunRecipe(...a),
      stopStaticPreview: (...a: unknown[]) => stopStaticPreview(...a),
      stopBackgroundProcess: (...a: unknown[]) => stopBackgroundProcess(...a),
    },
  };
});

import { OpenItDialog, OpenItHost, POLL_MS } from "./OpenItDialog";
import { useChatStore } from "../stores/chatStore";
import { useRunRecipeStore } from "../stores/runRecipeStore";

const WS = "ws-1";

const vite: RunRecipe = {
  kind: "web-dev",
  label: "Vite dev server",
  command: "npm run dev -- --port $OCTOPUSH_PORT",
  cwd: ".",
  port: "workspace",
  setup: "npm install",
  evidence: ['package.json at the workspace root has a "dev" script: vite', "it depends on vite"],
};
const page: RunRecipe = {
  kind: "static",
  label: "Static page: index.html",
  target: "index.html",
  cwd: ".",
  port: "workspace",
  evidence: ["index.html at the workspace root"],
};
const cli: RunRecipe = { kind: "cli", label: "Rust CLI: greet", command: "cargo run --quiet -- --help", cwd: ".", evidence: [] };

const report = (over: Partial<RecipeReport> = {}): RecipeReport => ({
  saved: null,
  suggested: null,
  savedError: null,
  inferred: [vite],
  ports: { base: 40020, count: 10 },
  preview: null,
  posture: { mode: "Ask first", sandboxed: true, shipsNothing: false },
  ...over,
});

const proc = (over: object = {}) => ({
  id: "proc-1",
  kind: "background",
  command: "npm run dev -- --port 40020",
  cwd: "/ws",
  startedAt: 1,
  running: true,
  exitCode: null,
  stopped: false,
  lost: false,
  unknown: false,
  threadId: "t-1",
  workspaceId: WS,
  endedAt: null,
  port: null,
  ...over,
});

beforeEach(() => {
  for (const f of [runRecipes, saveRunRecipe, startRunRecipe, listWorkspaceBackgroundProcesses, recipePortAnswers, openFileInSystem, stopRunRecipe, stopStaticPreview, stopBackgroundProcess]) {
    f.mockReset();
  }
  saveRunRecipe.mockResolvedValue(undefined);
  openFileInSystem.mockResolvedValue(undefined);
  recipePortAnswers.mockResolvedValue(false);
  listWorkspaceBackgroundProcesses.mockResolvedValue([]);
  stopRunRecipe.mockResolvedValue(true);
  useChatStore.setState({ activeThreadByWs: { [WS]: "t-1" } });
  useRunRecipeStore.setState({ openFor: null });
});

afterEach(() => {
  vi.useRealTimers();
});

async function mount(r: RecipeReport) {
  runRecipes.mockResolvedValue(r);
  const onClose = vi.fn();
  render(<OpenItDialog workspaceId={WS} onClose={onClose} />);
  await screen.findByRole("heading", { name: r.saved?.label ?? r.inferred[0]?.label ?? r.suggested?.label });
  return { onClose };
}

describe("OpenItDialog", () => {
  it("runs the kept recipe at once when a click already asked for it, and tells the result card", async () => {
    const serving: RecipeOutcome = { outcome: "serving", url: "http://127.0.0.1:40020/", port: 40020 };
    startRunRecipe.mockResolvedValue(serving);
    runRecipes.mockResolvedValue(report({ saved: page, inferred: [page] }));
    render(<OpenItDialog workspaceId={WS} onClose={vi.fn()} beginKept />);
    await waitFor(() => expect(startRunRecipe).toHaveBeenCalledTimes(1));
    expect(startRunRecipe).toHaveBeenCalledWith(WS, null, page);
    expect(saveRunRecipe).not.toHaveBeenCalled();
    await waitFor(() => expect(useRunRecipeStore.getState().outcomes[WS]?.outcome).toEqual(serving));
  });

  it("waits for the yes when what was kept changed since, even when asked to run it", async () => {
    runRecipes.mockResolvedValue(report({ suggested: vite, inferred: [], changed: ["+ command: vite --host"] }));
    render(<OpenItDialog workspaceId={WS} onClose={vi.fn()} beginKept />);
    await screen.findByRole("heading", { name: vite.label });
    expect(startRunRecipe).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Start it and open it" })).toBeInTheDocument();
  });

  it("never begins a kept recipe that downloads without the yes, and says what it may fetch (#1314)", async () => {
    const compose: RunRecipe = {
      kind: "web-dev",
      label: "Docker Compose: web",
      command: "docker compose up",
      cwd: ".",
      port: "workspace",
      evidence: [],
      runsProjectCode: true,
      downloads: ["Docker images, and whatever a service's build fetches; your own Docker settings apply"],
    };
    runRecipes.mockResolvedValue(report({ saved: compose, inferred: [compose] }));
    render(<OpenItDialog workspaceId={WS} onClose={vi.fn()} beginKept />);
    await screen.findByRole("heading", { name: compose.label });
    expect(screen.getByText(/It may download before or while it runs/)).toBeInTheDocument();
    expect(screen.getByText(/Docker images, and whatever a service's build fetches/)).toBeInTheDocument();
    expect(startRunRecipe).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Start it and open it" })).toBeInTheDocument();
  });

  it("shows the recipe, the line it runs, its evidence and its posture before anything runs", async () => {
    await mount(report());
    expect(runRecipes).toHaveBeenCalledWith(WS, "t-1");
    expect(screen.getByText("npm install && npm run dev -- --port 40020")).toBeInTheDocument();
    expect(screen.getByText(/in the workspace root · Ask first · sandboxed/)).toBeInTheDocument();
    expect(screen.getByText('package.json at the workspace root has a "dev" script: vite')).toBeInTheDocument();
    expect(screen.getByText(/It installs dependencies first/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Start it and open it" })).toBeInTheDocument();
    expect(startRunRecipe).not.toHaveBeenCalled();
  });

  it("starts a dev server on confirm, saves the choice, and opens it once it answers", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const started: RecipeOutcome = { outcome: "started", threadId: "t-1", procId: "proc-1", port: 40020, running: true, exitCode: null, output: "" };
    startRunRecipe.mockResolvedValue(started);
    await mount(report());
    fireEvent.click(screen.getByRole("button", { name: "Start it and open it" }));
    await waitFor(() => expect(startRunRecipe).toHaveBeenCalledWith(WS, "t-1", vite));
    expect(saveRunRecipe).toHaveBeenCalledWith(WS, vite);
    expect(await screen.findByText(/Waiting for it to answer on port 40020/)).toBeInTheDocument();
    // Not up yet: no URL, nothing answers.
    listWorkspaceBackgroundProcesses.mockResolvedValue([proc()]);
    await act(() => vi.advanceTimersByTimeAsync(POLL_MS));
    expect(openFileInSystem).not.toHaveBeenCalled();
    // It printed its URL and answers there.
    listWorkspaceBackgroundProcesses.mockResolvedValue([proc({ port: 40020 })]);
    await act(() => vi.advanceTimersByTimeAsync(POLL_MS));
    await waitFor(() => expect(openFileInSystem).toHaveBeenCalledWith("http://localhost:40020/"));
    expect(screen.getByRole("button", { name: "Open http://localhost:40020/ again" })).toBeInTheDocument();
  });

  it("serves a static page and opens its URL", async () => {
    startRunRecipe.mockResolvedValue({ outcome: "serving", url: "http://127.0.0.1:40020/", port: 40020 });
    await mount(report({ inferred: [page] }));
    expect(screen.getByText(/index.html in the workspace root · 127.0.0.1:40020/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Serve it and open it" }));
    // A static page runs no command, so it needs no conversation.
    await waitFor(() => expect(startRunRecipe).toHaveBeenCalledWith(WS, null, page));
    await waitFor(() => expect(openFileInSystem).toHaveBeenCalledWith("http://127.0.0.1:40020/"));
    stopStaticPreview.mockResolvedValue(true);
    fireEvent.click(screen.getByRole("button", { name: "Stop serving" }));
    await waitFor(() => expect(stopStaticPreview).toHaveBeenCalledWith(WS));
  });

  it("says why a recipe was refused, and runs nothing else", async () => {
    startRunRecipe.mockResolvedValue({ outcome: "refused", message: "Not started: this conversation is in Plan only mode, which starts no background process." });
    await mount(report());
    fireEvent.click(screen.getByRole("button", { name: "Start it and open it" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Plan only");
    expect(openFileInSystem).not.toHaveBeenCalled();
  });

  it("sends back the fingerprint it was shown, and reads the workspace again when the project changed", async () => {
    const shown = { ...vite, print: "1a2b3c4d" };
    startRunRecipe.mockResolvedValue({ outcome: "refused", message: CHANGED_SINCE });
    await mount(report({ inferred: [shown] }));
    expect(runRecipes).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Start it and open it" }));
    await waitFor(() => expect(startRunRecipe).toHaveBeenCalledWith(WS, "t-1", shown));
    expect(saveRunRecipe).toHaveBeenCalledWith(WS, shown);
    expect(await screen.findByRole("alert")).toHaveTextContent("The project changed since you looked; review it again.");
    await waitFor(() => expect(runRecipes).toHaveBeenCalledTimes(2));
    expect(openFileInSystem).not.toHaveBeenCalled();
  });

  it("runs a CLI once and shows what it printed; a saved recipe isn't saved again", async () => {
    const saved = { ...cli, evidence: ["Saved in .octopush/run.json"] };
    startRunRecipe.mockResolvedValue({ outcome: "ran", ok: true, stopped: false, output: "Usage: greet [NAME]" });
    await mount(report({ saved, inferred: [cli, vite] }));
    // The saved recipe comes first, marked, and the other is one click away.
    expect(screen.getByRole("button", { name: /Rust CLI: greet/ })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: /Vite dev server/ })).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByRole("checkbox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Run it" }));
    expect(await screen.findByText("Usage: greet [NAME]")).toBeInTheDocument();
    expect(screen.getByText("It ran and exited 0.")).toBeInTheDocument();
    expect(saveRunRecipe).not.toHaveBeenCalled();
  });

  it("never takes the repo's run.json as chosen: it comes last, says whose it is, and needs the yes", async () => {
    const suggested: RunRecipe = {
      kind: "web-dev",
      label: "Repo dev server",
      command: "npm run start:all",
      cwd: ".",
      port: "workspace",
      evidence: ["Suggested by the repo's .octopush/run.json and not chosen in Octopush yet: read the line before you run it"],
      alsoRuns: ["prestart:all: node scripts/check.js", "start:all: vite"],
    };
    await mount(report({ suggested }));
    // The inferred recipe is chosen; the suggestion is offered, named.
    expect(screen.getByRole("button", { name: /Vite dev server/ })).toHaveAttribute("aria-pressed", "true");
    const row = screen.getByRole("button", { name: /Repo dev server/ });
    expect(row).toHaveAttribute("aria-pressed", "false");
    expect(row).toHaveTextContent("suggested by the repo");
    fireEvent.click(row);
    expect(screen.getByText(/Suggested by the repo's .octopush\/run.json, not chosen in Octopush yet/)).toBeInTheDocument();
    expect(screen.getByText("npm run start:all")).toBeInTheDocument();
    // Every package script its line runs is shown before the yes.
    expect(screen.getByText("prestart:all: node scripts/check.js")).toBeInTheDocument();
    expect(screen.getByText("start:all: vite")).toBeInTheDocument();
    // It can be chosen here, which is what makes it saved.
    expect(screen.getByRole("checkbox")).toBeChecked();
    expect(startRunRecipe).not.toHaveBeenCalled();
  });

  it("shows what changed since it was chosen, what project code it runs and the settings it reads", async () => {
    const suggested: RunRecipe = {
      kind: "web-dev",
      label: "Vite dev server (yours)",
      command: "npm run dev",
      cwd: ".",
      port: "workspace",
      evidence: [],
      alsoRuns: ["predev: node scripts/check.js", "dev: vite", "runs scripts/check.js"],
      runsProjectCode: true,
      reads: [".npmrc: 1a2b3c4d5e6f7a8b", ".npmrc | //registry.example/:_authToken=[redacted]"],
      usesPackageManager: true,
    };
    const changed = ['- runs the "predev" script: tsc -b', '+ runs the "predev" script: node scripts/check.js'];
    await mount(report({ inferred: [], suggested, changed }));
    expect(screen.getByText(/Changed since you chose it in Octopush, so it needs your yes again/)).toBeInTheDocument();
    for (const line of changed) expect(screen.getByText(line)).toBeInTheDocument();
    expect(screen.getByText('+ runs the "predev" script: node scripts/check.js').className).toContain("text-octo-verdigris");
    expect(screen.getByText("It runs project code, so what it does is up to that code.")).toBeInTheDocument();
    expect(screen.getByText("runs scripts/check.js")).toBeInTheDocument();
    expect(screen.getByText(".npmrc | //registry.example/:_authToken=[redacted]")).toBeInTheDocument();
    // A stated limit: the user's own global settings apply, unread.
    expect(screen.getByText(/Your own global package manager settings \(~\/.npmrc and the like\) apply too/)).toBeInTheDocument();
    expect(screen.queryByText(/safe/i)).toBeNull();
    expect(startRunRecipe).not.toHaveBeenCalled();
  });

  it("asks every time for a chosen recipe it can't resolve, and shows every script", async () => {
    const suggested: RunRecipe = {
      kind: "web-dev",
      label: "Dev server",
      command: "npm run dev",
      cwd: ".",
      port: "workspace",
      evidence: [],
      alsoRuns: [
        "dev: npm run ${X:-serve}",
        "lint: eslint .",
        "serve: vite",
        'can\'t follow "dev": it runs a shell expansion ($)',
        "so every script of every package.json in the workspace is listed above and checked",
      ],
      runsProjectCode: true,
    };
    await mount(report({ inferred: [], suggested, chosenUnresolved: true }));
    expect(screen.getByText(/You chose it in Octopush, but Octopush can't resolve everything it runs/)).toBeInTheDocument();
    for (const line of suggested.alsoRuns!) expect(screen.getByText(line)).toBeInTheDocument();
    expect(screen.getByText("It runs project code, so what it does is up to that code.")).toBeInTheDocument();
    expect(screen.getByRole("checkbox")).toBeInTheDocument();
  });

  it("keeps the choice unsaved when asked, and says so plainly when nothing can run", async () => {
    startRunRecipe.mockResolvedValue({ outcome: "ran", ok: false, stopped: false, output: "boom" });
    await mount(report({ inferred: [cli] }));
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Run it" }));
    expect(await screen.findByText("It failed.")).toBeInTheDocument();
    expect(saveRunRecipe).not.toHaveBeenCalled();
  });

  it("offers the template's recipe first, marked, and saves it only on the yes (#1320)", async () => {
    const expected: RunRecipe = {
      kind: "web-dev",
      label: "REST API",
      command: "npm run dev",
      cwd: ".",
      port: "workspace",
      evidence: ["the REST API template promised it, and the project as built has what it needs"],
    };
    startRunRecipe.mockResolvedValue({ outcome: "started", threadId: "t-1", procId: "proc-1", port: 40020, running: false, exitCode: 0, output: "" });
    runRecipes.mockResolvedValue(report({ expected }));
    render(<OpenItDialog workspaceId={WS} onClose={vi.fn()} />);
    await screen.findByRole("heading", { name: "REST API" });
    expect(screen.getByRole("button", { name: /REST API/ })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("from the template")).toBeInTheDocument();
    expect(screen.getByText("npm run dev")).toBeInTheDocument();
    expect(screen.getByText("the REST API template promised it, and the project as built has what it needs")).toBeInTheDocument();
    // Never taken as chosen: nothing runs or is saved before the yes, which offers to remember it like any recipe.
    expect(startRunRecipe).not.toHaveBeenCalled();
    expect(saveRunRecipe).not.toHaveBeenCalled();
    expect(screen.getByRole("checkbox")).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "Start it and open it" }));
    await waitFor(() => expect(startRunRecipe).toHaveBeenCalledWith(WS, "t-1", expected));
    expect(saveRunRecipe).toHaveBeenCalledWith(WS, expected);
  });

  it("says in one line when the build doesn't run the template's way, and offers what was inferred (#1320)", async () => {
    const why = "The Landing page template expected a static page, index.html at the workspace root, but there is no index.html.";
    await mount(report({ expected: null, expectedMismatch: why }));
    expect(screen.getByText(why)).toBeInTheDocument();
    expect(screen.queryByText("from the template")).toBeNull();
    expect(screen.getByRole("button", { name: "Start it and open it" })).toBeInTheDocument();
    expect(startRunRecipe).not.toHaveBeenCalled();
  });

  it("offers nothing to run for an unknown workspace", async () => {
    const unknown: RunRecipe = { kind: "unknown", label: "Nothing Octopush can run yet", cwd: ".", evidence: ["No HTML page, package.json scripts…"] };
    await mount(report({ inferred: [unknown] }));
    expect(screen.getByText("Octopush can't tell how to run this workspace yet.")).toBeInTheDocument();
    expect(screen.getByText("No HTML page, package.json scripts…")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /open it|run it/i })).toBeNull();
  });

  it("mounts from the store and closes through it", async () => {
    runRecipes.mockResolvedValue(report());
    render(<OpenItHost />);
    expect(screen.queryByRole("dialog")).toBeNull();
    act(() => useRunRecipeStore.getState().open(WS));
    expect(await screen.findByRole("heading", { name: "Vite dev server" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    expect(useRunRecipeStore.getState().openFor).toBeNull();
  });
});
