/**
 * The result card (#1321): a static page serves without a click into a
 * script-less window, a kept recipe runs on one click, anything else goes
 * through the "Open it" dialog, and what the dialog ran comes back here.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, act, waitFor } from "@testing-library/react";
import type { RecipeOutcome, RecipeReport, RunRecipe } from "../lib/runRecipe";

const runRecipes = vi.fn();
const startRunRecipe = vi.fn();
const stopRunRecipe = vi.fn();
const recipePortAnswers = vi.fn();
const openFileInSystem = vi.fn();
const listWorkspaceBackgroundProcesses = vi.fn();
const previewWindowRefusal = vi.fn();

vi.mock("../lib/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/ipc")>();
  return {
    ...actual,
    ipc: {
      ...actual.ipc,
      runRecipes: (...a: unknown[]) => runRecipes(...a),
      startRunRecipe: (...a: unknown[]) => startRunRecipe(...a),
      stopRunRecipe: (...a: unknown[]) => stopRunRecipe(...a),
      recipePortAnswers: (...a: unknown[]) => recipePortAnswers(...a),
      openFileInSystem: (...a: unknown[]) => openFileInSystem(...a),
      listWorkspaceBackgroundProcesses: (...a: unknown[]) => listWorkspaceBackgroundProcesses(...a),
      previewWindowRefusal: (...a: unknown[]) => previewWindowRefusal(...a),
      listBackgroundProcesses: () => Promise.resolve([]),
    },
  };
});

import { ResultCard } from "./ResultCard";
import { useChatStore } from "../stores/chatStore";
import { useRunRecipeStore } from "../stores/runRecipeStore";
import { WINDOW_QUERY } from "../lib/resultCard";

const WS = "ws-1";
const page: RunRecipe = { kind: "static", label: "Static page: index.html", target: "index.html", cwd: ".", port: "workspace", evidence: [] };
const vite: RunRecipe = { kind: "web-dev", label: "Vite dev server", command: "npm run dev -- --port $OCTOPUSH_PORT", cwd: ".", port: "workspace", evidence: [] };
const cli: RunRecipe = { kind: "cli", label: "Rust CLI: greet", command: "cargo run --quiet -- --help", cwd: ".", evidence: [] };
const unknown: RunRecipe = { kind: "unknown", label: "Nothing Octopush can run yet", cwd: ".", evidence: [] };

const report = (over: Partial<RecipeReport> = {}): RecipeReport => ({
  saved: null,
  suggested: null,
  savedError: null,
  inferred: [page],
  ports: { base: 40020, count: 10 },
  preview: null,
  posture: { mode: "Ask first", sandboxed: true, shipsNothing: false },
  ...over,
});

const serving: RecipeOutcome = { outcome: "serving", url: "http://127.0.0.1:40020/", port: 40020 };

beforeEach(() => {
  for (const f of [runRecipes, startRunRecipe, stopRunRecipe, recipePortAnswers, openFileInSystem, listWorkspaceBackgroundProcesses, previewWindowRefusal]) f.mockReset();
  previewWindowRefusal.mockResolvedValue(null);
  recipePortAnswers.mockResolvedValue(true);
  openFileInSystem.mockResolvedValue(undefined);
  stopRunRecipe.mockResolvedValue(true);
  listWorkspaceBackgroundProcesses.mockResolvedValue([]);
  useChatStore.setState({ activeThreadByWs: { [WS]: "t-1" } });
  useChatStore.setState({ ensureThread: vi.fn().mockResolvedValue("t-1") } as never);
  useRunRecipeStore.setState({ openFor: null, beginKept: false, outcomes: {} });
});

afterEach(() => {
  vi.useRealTimers();
});

const mount = (r: RecipeReport, variant: "full" | "compact" = "compact") => {
  runRecipes.mockResolvedValue(r);
  return render(<ResultCard workspaceId={WS} workspacePath="/ws" variant={variant} files={3} onReadDiff={() => {}} />);
};

describe("ResultCard", () => {
  it("serves a static page without a click into a frame that can run no script", async () => {
    startRunRecipe.mockResolvedValue(serving);
    const { container } = mount(report());
    await waitFor(() => expect(startRunRecipe).toHaveBeenCalledWith(WS, null, page));
    const frame = await waitFor(() => {
      const f = container.querySelector("iframe");
      if (!f) throw new Error("no frame yet");
      return f;
    });
    // Scripts, forms, popups and top navigation off: only its own origin kept.
    expect(frame.getAttribute("sandbox")).toBe("allow-same-origin");
    expect(frame.getAttribute("src")).toBe(`http://127.0.0.1:40020/?${WINDOW_QUERY}`);
    expect(frame.getAttribute("title")).toBe("Preview of the page the crew built");
    expect(frame.getAttribute("tabindex")).toBe("-1");
    expect(frame.hasAttribute("inert")).toBe(true);
    expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(frame.className).toContain("pointer-events-none");
    expect(screen.getByText("127.0.0.1:40020 · live · scripts are off in this window")).toBeInTheDocument();
    // Open it takes the page to the browser, on the user's click only.
    expect(openFileInSystem).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Open it" }));
    expect(openFileInSystem).toHaveBeenCalledWith("http://127.0.0.1:40020/");
  });

  it("asks the preview before it frames the page, and never frames one it refuses (#1330)", async () => {
    startRunRecipe.mockResolvedValue({ outcome: "serving", url: "http://127.0.0.1:40020/site/a.html", port: 40020 });
    let answer: (why: string | null) => void = () => {};
    previewWindowRefusal.mockReturnValue(new Promise((r) => (answer = r)));
    const { container } = mount(report());
    expect(await screen.findByText("checking the page…")).toBeInTheDocument();
    // The ask runs in an effect that can land after the text paints (#1521).
    await waitFor(() => expect(previewWindowRefusal).toHaveBeenCalledWith(WS, "/site/a.html"));
    expect(container.querySelector("iframe")).toBeNull();
    await act(async () => answer("it asks to open another page on its own (a meta refresh)"));
    expect(screen.getByText("The window doesn't show this page: it asks to open another page on its own (a meta refresh).")).toBeInTheDocument();
    expect(container.querySelector("iframe")).toBeNull();
    expect(screen.getByText("127.0.0.1:40020 · serving · not shown in this window")).toBeInTheDocument();
    // It opens in the browser on the user's click, never by itself.
    expect(openFileInSystem).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Open it in your browser" }));
    expect(openFileInSystem).toHaveBeenCalledWith("http://127.0.0.1:40020/site/a.html");
  });

  it("frames nothing when the check can't be made", async () => {
    startRunRecipe.mockResolvedValue(serving);
    previewWindowRefusal.mockRejectedValue(new Error("no backend"));
    const { container } = mount(report());
    expect(await screen.findByText("The window doesn't show this page: Octopush couldn't check it.")).toBeInTheDocument();
    expect(container.querySelector("iframe")).toBeNull();
  });

  it("frames a preview the workspace already serves without serving again", async () => {
    const { container } = mount(report({ preview: { url: "http://127.0.0.1:40021/", port: 40021 } }));
    await waitFor(() => expect(container.querySelector("iframe")).not.toBeNull());
    expect(startRunRecipe).not.toHaveBeenCalled();
    expect(container.querySelector("iframe")?.getAttribute("src")).toBe(`http://127.0.0.1:40021/?${WINDOW_QUERY}`);
  });

  it("never frames anything but the workspace's loopback preview", async () => {
    startRunRecipe.mockResolvedValue({ outcome: "serving", url: "http://evil.example:40020/", port: 40020 });
    const { container } = mount(report());
    await screen.findByText(/isn't on this Mac's loopback/);
    expect(container.querySelector("iframe")).toBeNull();
  });

  it("takes the frame down if it ever loads a second document", async () => {
    startRunRecipe.mockResolvedValue(serving);
    const { container } = mount(report());
    const frame = await waitFor(() => {
      const f = container.querySelector("iframe");
      if (!f) throw new Error("no frame yet");
      return f;
    });
    // The initial empty document (the app's own origin, readable) doesn't count.
    Object.defineProperty(frame, "contentDocument", { configurable: true, get: () => ({ URL: "about:blank" }) });
    fireEvent.load(frame);
    expect(container.querySelector("iframe")).not.toBeNull();
    // The preview's page, then another: the frame navigated.
    Object.defineProperty(frame, "contentDocument", { configurable: true, get: () => null });
    fireEvent.load(frame);
    expect(container.querySelector("iframe")).not.toBeNull();
    fireEvent.load(frame);
    expect(container.querySelector("iframe")).toBeNull();
    expect(screen.getByText("The page tried to leave the preview, so the window closed it.")).toBeInTheDocument();
  });

  it("says so when the preview stops answering, and serves it again on one click", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    startRunRecipe.mockResolvedValue(serving);
    const { container } = mount(report());
    await waitFor(() => expect(container.querySelector("iframe")).not.toBeNull());
    recipePortAnswers.mockResolvedValue(false);
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(await screen.findByText("The preview stopped answering.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Serve it again" }));
    await waitFor(() => expect(startRunRecipe).toHaveBeenCalledTimes(2));
  });

  it("never serves a page the repo only suggests: its CTA opens the dialog", async () => {
    mount(report({ inferred: [], suggested: page }));
    const cta = await screen.findByRole("button", { name: "Serve it" });
    expect(startRunRecipe).not.toHaveBeenCalled();
    fireEvent.click(cta);
    expect(useRunRecipeStore.getState().openFor).toBe(WS);
    expect(startRunRecipe).not.toHaveBeenCalled();
  });

  it("shows a dev server's exact line, and sends a recipe that isn't kept through the dialog", async () => {
    mount(report({ inferred: [vite] }));
    expect(await screen.findByText("npm run dev -- --port 40020")).toBeInTheDocument();
    expect(screen.getByText(/in the workspace root · Ask first · sandboxed/)).toBeInTheDocument();
    expect(screen.getByText("Open it shows every script it runs before your yes.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Start it" }));
    expect(useRunRecipeStore.getState().openFor).toBe(WS);
    expect(startRunRecipe).not.toHaveBeenCalled();
  });

  it("runs a kept CLI on one click and shows the end of its output", async () => {
    startRunRecipe.mockResolvedValue({ outcome: "ran", ok: true, stopped: false, output: "greet: say hello\nUsage: greet <name>" });
    mount(report({ saved: cli, inferred: [] }));
    fireEvent.click(await screen.findByRole("button", { name: "Run it" }));
    await waitFor(() => expect(startRunRecipe).toHaveBeenCalledWith(WS, "t-1", cli));
    expect(await screen.findByText(/Usage: greet <name>/)).toBeInTheDocument();
    expect(screen.getByText("ran once · exit 0")).toBeInTheDocument();
    expect(useRunRecipeStore.getState().openFor).toBeNull();
  });

  it("shows what the dialog's run came to, and reads the report again when it closes", async () => {
    mount(report({ inferred: [cli] }));
    await screen.findByRole("button", { name: "Run it" });
    expect(runRecipes).toHaveBeenCalledTimes(1);
    act(() => useRunRecipeStore.getState().open(WS));
    act(() => useRunRecipeStore.getState().noteOutcome(WS, { outcome: "ran", ok: false, stopped: false, output: "boom" }));
    expect(await screen.findByText("boom")).toBeInTheDocument();
    expect(screen.getByText("ran once · it failed")).toBeInTheDocument();
    act(() => useRunRecipeStore.getState().close());
    await waitFor(() => expect(runRecipes).toHaveBeenCalledTimes(2));
    // Another workspace's outcome isn't this card's.
    act(() => useRunRecipeStore.getState().noteOutcome("ws-2", { outcome: "ran", ok: true, stopped: false, output: "other" }));
    expect(screen.queryByText("other")).toBeNull();
  });

  it("scrolls a long refusal once opened, rather than letting the window clip it (#2000)", async () => {
    mount(report({ inferred: [cli] }));
    await screen.findByRole("button", { name: "Run it" });
    const message = Array.from({ length: 30 }, (_, i) => `line ${i + 1} of why it didn't run`).join("\n");
    act(() => useRunRecipeStore.getState().noteOutcome(WS, { outcome: "refused", message }));
    const line = await screen.findByRole("alert");
    expect(line).not.toHaveTextContent("line 30");
    fireEvent.click(screen.getByRole("button", { name: "Whole message" }));
    expect(line).toHaveTextContent("line 30 of why it didn't run");
    expect(line).toHaveClass("max-h-32", "overflow-y-auto");
    expect(line).toHaveAttribute("tabindex", "0");
  });

  it("says plainly when it found no way to run the workspace", async () => {
    mount(report({ inferred: [unknown] }));
    expect(await screen.findByText("Octopush couldn't find a way to run this.")).toBeInTheDocument();
    expect(screen.getByText(/looked for · an index.html · a dev script with a known framework/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Tell it how to run it" }));
    expect(useRunRecipeStore.getState().openFor).toBe(WS);
    fireEvent.click(screen.getByRole("button", { name: /Open the folder/ }));
    expect(openFileInSystem).toHaveBeenCalledWith("/ws");
  });

  it("stops a CLI run it started when it goes away", async () => {
    startRunRecipe.mockReturnValue(new Promise(() => {}));
    const { unmount } = mount(report({ saved: cli, inferred: [] }));
    fireEvent.click(await screen.findByRole("button", { name: "Run it" }));
    await waitFor(() => expect(startRunRecipe).toHaveBeenCalled());
    expect(screen.getByRole("button", { name: "Stop it" })).toBeInTheDocument();
    unmount();
    expect(stopRunRecipe).toHaveBeenCalledWith(WS);
  });

  it("puts the receipt beside the window in its full form, starting with what it ends with", async () => {
    startRunRecipe.mockResolvedValue(serving);
    runRecipes.mockResolvedValue(report());
    render(
      <ResultCard
        workspaceId={WS}
        workspacePath="/ws"
        variant="full"
        eyebrow="The build"
        title="A landing page for a sample shop"
        rows={[{ label: "At most", value: "$0.62 of $2.00", how: "✓ 5 stages · 1 review loop", tone: "kept" }]}
        notes={{ checked: ["the page loads"], notChecked: ["not tested on a phone"] }}
      />,
    );
    expect(screen.getByRole("heading", { name: "A landing page for a sample shop" })).toBeInTheDocument();
    // The eyebrow is the label voice, never brass mono caps (#1352).
    expect(screen.getByText("The build")).toHaveClass("octo-label");
    expect(screen.getByText("The build").className).not.toMatch(/brass|font-mono/);
    expect(await screen.findByText("✓ serving now")).toBeInTheDocument();
    expect(screen.getByText("a page you can open")).toBeInTheDocument();
    expect(screen.getByText("$0.62 of $2.00")).toBeInTheDocument();
    expect(screen.getByText("The crew did not check")).toBeInTheDocument();
    expect(screen.getByText("The crew's own words, from its README.")).toBeInTheDocument();
    expect(document.querySelector('[data-tour="result-receipt"]')).not.toBeNull();
    expect(document.querySelector('[data-tour="result-window"]')).not.toBeNull();
  });

  it("names the template's own end when the build kept it, from the template (#1320)", async () => {
    startRunRecipe.mockResolvedValue(serving);
    const landing = { ...page, label: "Landing page", evidence: ["the Landing page template promised it"] };
    runRecipes.mockResolvedValue(
      report({ inferred: [page], expected: landing, template: { id: "landing-page", name: "Landing page", endsWith: "a page you can open" } }),
    );
    render(<ResultCard workspaceId={WS} workspacePath="/ws" variant="full" title="Landing page: a sample shop" />);
    const how = await screen.findByText("✓ serving now · from the template");
    expect(how).toHaveClass("text-octo-verdigris");
    const value = screen.getByText("a page you can open");
    expect(value).toHaveAttribute("title", "The Landing page template promised it, and Octopush checked it against what the crew built");
  });

  it("says in amber, with no tick, when the build doesn't end the way its template promised (#1320)", async () => {
    const why = "The Landing page template expected a static page, index.html at the workspace root, but package.json has scripts or a framework that build it, so the page isn't served as it is.";
    runRecipes.mockResolvedValue(
      report({
        inferred: [vite],
        expected: null,
        expectedMismatch: why,
        template: { id: "landing-page", name: "Landing page", endsWith: "a page you can open", kind: "static" },
      }),
    );
    render(<ResultCard workspaceId={WS} workspacePath="/ws" variant="full" title="Landing page: a sample shop" />);
    const how = await screen.findByText("the crew built something else: Vite dev server");
    expect(how).toHaveClass("text-octo-warning");
    expect(how.textContent).not.toContain("✓");
    expect(screen.getByText("a page you can open")).toHaveAttribute("title", why);
    // The window offers what was inferred instead, with its exact line.
    expect(await screen.findByText("npm run dev -- --port 40020")).toBeInTheDocument();
    expect(startRunRecipe).not.toHaveBeenCalled();
  });

  it("gives the reason, not 'something else', when what was built is the promised kind somewhere else (#1320)", async () => {
    startRunRecipe.mockResolvedValue(serving);
    const why = "The Landing page template expected a static page, index.html at the workspace root, but there is no index.html.";
    const docs: RunRecipe = { ...page, label: "Static page: docs/index.html", cwd: "docs" };
    runRecipes.mockResolvedValue(
      report({
        inferred: [docs],
        expected: null,
        expectedMismatch: why,
        template: { id: "landing-page", name: "Landing page", endsWith: "a page you can open", kind: "static" },
      }),
    );
    render(<ResultCard workspaceId={WS} workspacePath="/ws" variant="full" title="Landing page: a sample shop" />);
    const how = await screen.findByText(why);
    expect(how).toHaveClass("text-octo-warning");
    expect(screen.queryByText(/static page instead/)).toBeNull();
  });
});
