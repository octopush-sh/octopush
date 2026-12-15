import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";
import { draftLabel, formatDraftSize, formatElapsed, OctoStatus, roleForActivity } from "./OctoStatus";
import type { LiveTool, ToolDraft } from "../../stores/chatStore";

const tool = (toolName: string, done = false): LiveTool =>
  ({ callId: "c1", toolName, toolInput: {}, startedAt: "", done }) as LiveTool;

const writing = (bytes: number, since = Date.now(), target: string | null = "docs/report.md"): ToolDraft => ({
  index: 1,
  toolName: "write_file",
  target,
  bytes,
  since,
});

const base = {
  workspaceId: "ws-1",
  streaming: false,
  hasError: false,
  wasStopped: false,
  streamBuffer: "",
  liveTools: [] as LiveTool[],
  approvals: 0,
};

describe("roleForActivity", () => {
  it("approval beats everything", () => {
    const r = roleForActivity({ approvals: 1, liveTools: [tool("Bash")], streamBuffer: "x" });
    expect(r.key).toBe("wait");
    expect(r.label).toBe("Waiting for you");
  });
  it("maps tool families", () => {
    expect(roleForActivity({ approvals: 0, liveTools: [tool("Read")], streamBuffer: "" }).key).toBe("read");
    expect(roleForActivity({ approvals: 0, liveTools: [tool("Grep")], streamBuffer: "" }).key).toBe("search");
    expect(roleForActivity({ approvals: 0, liveTools: [tool("Edit")], streamBuffer: "" }).key).toBe("edit");
    expect(roleForActivity({ approvals: 0, liveTools: [tool("Bash")], streamBuffer: "" }).key).toBe("run");
  });
  it("uses the newest not-done tool; done tools are ignored", () => {
    const r = roleForActivity({
      approvals: 0,
      liveTools: [tool("Read"), tool("Bash", true)],
      streamBuffer: "",
    });
    expect(r.key).toBe("read");
  });
  it("unknown tools fall back to Working… with the think body", () => {
    const r = roleForActivity({ approvals: 0, liveTools: [tool("FrobnicateX")], streamBuffer: "" });
    expect(r.key).toBe("work");
    expect(r.label).toBe("Working…");
    expect(r.bodyClass).toBe("octo-mascot--working");
  });
  it("a retry notice outranks tools and thought, never an approval", () => {
    const notice = "Model overloaded — retrying in 8s (retry 1 of 5)";
    const r = roleForActivity({ approvals: 0, liveTools: [], streamBuffer: "", notice });
    expect(r.key).toBe("retry");
    expect(r.label).toBe(notice);
    expect(r.bodyClass).toBe("octo-mascot--idle");
    expect(roleForActivity({ approvals: 1, liveTools: [], streamBuffer: "", notice }).key).toBe("wait");
    expect(roleForActivity({ approvals: 0, liveTools: [], streamBuffer: "", notice: null }).key).toBe("think");
  });
  it("buffer → write; nothing → think", () => {
    expect(roleForActivity({ approvals: 0, liveTools: [], streamBuffer: "hola" }).key).toBe("write");
    expect(roleForActivity({ approvals: 0, liveTools: [], streamBuffer: "" }).key).toBe("think");
  });
  it("a call still being written replaces Thinking…, below approvals, notices and running tools", () => {
    const draft = writing(14_336);
    const r = roleForActivity({ approvals: 0, liveTools: [], streamBuffer: "", draft });
    expect(r.label).toBe("Writing docs/report.md…");
    expect(r.bodyClass).toBe("octo-mascot--write");
    expect(roleForActivity({ approvals: 1, liveTools: [], streamBuffer: "", draft }).key).toBe("wait");
    expect(roleForActivity({ approvals: 0, liveTools: [], streamBuffer: "", draft, notice: "Retrying" }).key).toBe("retry");
    expect(roleForActivity({ approvals: 0, liveTools: [tool("Read")], streamBuffer: "", draft }).key).toBe("read");
    const command = { ...draft, toolName: "run_command", target: "npm test" };
    expect(roleForActivity({ approvals: 0, liveTools: [], streamBuffer: "", draft: command }).key).toBe("run");
  });
});

describe("draftLabel", () => {
  it("names the tool and its target, never more", () => {
    expect(draftLabel({ toolName: "write_file", target: null })).toBe("Writing a file…");
    expect(draftLabel({ toolName: "edit_file", target: "src/a.ts" })).toBe("Editing src/a.ts…");
    expect(draftLabel({ toolName: "run_command", target: null })).toBe("Preparing a command…");
    expect(draftLabel({ toolName: "run_command", target: "npm run build" })).toBe("Preparing a command · npm run build");
    expect(draftLabel({ toolName: "mcp__docs__search", target: null })).toBe("Preparing mcp__docs__search…");
    // A long path keeps its end; a long command its start.
    const path = `src/${"deep/".repeat(20)}report.md`;
    const shown = draftLabel({ toolName: "write_file", target: path });
    expect(shown.endsWith("report.md…")).toBe(true);
    expect(shown.length).toBeLessThan(path.length);
    expect(draftLabel({ toolName: "run_command", target: "x".repeat(100) }).length).toBeLessThan(70);
  });
  it("formats size and elapsed time", () => {
    expect(formatDraftSize(812)).toBe("812 B");
    expect(formatDraftSize(14_336)).toBe("14 KB");
    expect(formatDraftSize(1_258_291)).toBe("1.2 MB");
    expect(formatElapsed(14_200)).toBe("14s");
    expect(formatElapsed(125_000)).toBe("2m 05s");
  });
});

describe("OctoStatus", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("renders nothing when idle", () => {
    const { container } = render(<OctoStatus {...base} />);
    expect(container.firstChild).toBeNull();
  });

  it("shows the role label and body class while streaming", () => {
    const { container, getByText } = render(
      <OctoStatus {...base} streaming liveTools={[tool("Grep")]} />,
    );
    expect(getByText("Searching…")).toBeTruthy();
    expect(container.querySelector(".octo-mascot--search")).not.toBeNull();
  });

  it("stays pinned bottom-center in TALK", () => {
    const { container } = render(<OctoStatus {...base} streaming />);
    const root = container.firstElementChild as HTMLElement;
    expect(root.dataset.placement).toBe("pinned");
    expect(root.className).toMatch(/\babsolute\b/);
  });

  it("says it is retrying, in sage, while the provider is retried", () => {
    const { getByText } = render(
      <OctoStatus {...base} streaming notice="Rate limit reached — retrying in 4s (retry 2 of 5)" />,
    );
    const label = getByText("Rate limit reached — retrying in 4s (retry 2 of 5)");
    expect(label.className).toContain("text-octo-sage");
  });

  it("shows a call being written with its path and growing size, then elapsed time", () => {
    const since = Date.now();
    const { getByText, queryByText, rerender, container } = render(
      <OctoStatus {...base} streaming draft={writing(0, since)} />,
    );
    expect(getByText("Writing docs/report.md…")).toBeTruthy();
    expect(queryByText("Thinking…")).toBeNull();
    rerender(<OctoStatus {...base} streaming draft={writing(4_096, since)} />);
    expect(getByText("4 KB")).toBeTruthy();
    rerender(<OctoStatus {...base} streaming draft={writing(14_336, since)} />);
    const detail = getByText("14 KB");
    expect(detail.className).toContain("font-mono");
    expect(detail.className).toContain("octo-tabular");
    expect(detail.className).toContain("octo-fade-in");
    // The detail ticks; the root is a live region, so it stays out of what's announced.
    expect(detail.getAttribute("aria-hidden")).toBe("true");
    expect(detail.closest("[aria-live]")).toBe(container.firstElementChild);
    expect(getByText("Writing docs/report.md…").getAttribute("aria-hidden")).toBeNull();
    expect(getByText("Writing docs/report.md…").className).toContain("opacity-100");
    act(() => vi.advanceTimersByTime(12_000));
    expect(getByText("14 KB · 12s")).toBeTruthy();
    expect((container.firstElementChild as HTMLElement).dataset.tour).toBe("talk-player");
  });

  it("a long thought shows its elapsed time after ten seconds", () => {
    const { getByText, queryByText } = render(<OctoStatus {...base} streaming />);
    act(() => vi.advanceTimersByTime(9_000));
    expect(queryByText(/^\d+s$/)).toBeNull();
    act(() => vi.advanceTimersByTime(2_000));
    expect(getByText("Thinking…")).toBeTruthy();
    expect(getByText("11s")).toBeTruthy();
  });

  it("waiting label renders in brass", () => {
    const { getByText } = render(<OctoStatus {...base} streaming approvals={2} />);
    expect(getByText("Waiting for you").className).toContain("text-octo-brass");
  });

  it("plays the ✓ beat then unmounts when streaming ends cleanly", () => {
    const { container, rerender } = render(<OctoStatus {...base} streaming streamBuffer="x" />);
    rerender(<OctoStatus {...base} />);
    expect(container.querySelector(".octo-mascot--pushed-beat")).not.toBeNull();
    act(() => vi.advanceTimersByTime(800));
    expect(container.firstChild).toBeNull();
  });

  it("skips the beat on error — just leaves", () => {
    const { container, rerender } = render(<OctoStatus {...base} streaming streamBuffer="x" />);
    rerender(<OctoStatus {...base} hasError />);
    expect(container.querySelector(".octo-mascot--pushed-beat")).toBeNull();
    act(() => vi.advanceTimersByTime(300));
    expect(container.firstChild).toBeNull();
  });

  it("skips the beat when the user stopped the turn", () => {
    const { container, rerender } = render(<OctoStatus {...base} streaming streamBuffer="x" />);
    rerender(<OctoStatus {...base} wasStopped />);
    expect(container.querySelector(".octo-mascot--pushed-beat")).toBeNull();
    act(() => vi.advanceTimersByTime(300));
    expect(container.firstChild).toBeNull();
  });

  it("switching workspace never plays a phantom beat — it hard-resets", () => {
    const { container, rerender } = render(<OctoStatus {...base} streaming streamBuffer="x" />);
    // Same render cycle delivers the new workspace id AND its idle state.
    rerender(<OctoStatus {...base} workspaceId="ws-2" />);
    expect(container.querySelector(".octo-mascot--pushed-beat")).toBeNull();
    expect(container.firstChild).toBeNull();
  });

  it("switching into a streaming workspace shows live immediately", () => {
    const { container, rerender } = render(<OctoStatus {...base} streaming streamBuffer="x" />);
    rerender(<OctoStatus {...base} workspaceId="ws-2" streaming liveTools={[tool("Read")]} />);
    expect(container.querySelector(".octo-mascot--pushed-beat")).toBeNull();
    expect(container.querySelector(".octo-mascot--read")).not.toBeNull();
  });

  it("a role that flickers away and back within the crossfade never strands the label invisible", () => {
    // Chained Bash commands: Running… → (tool ends) Thinking… → (next command
    // starts <200ms later) Running…. The label must remain visible.
    const { getByText, rerender } = render(
      <OctoStatus {...base} streaming liveTools={[tool("Bash")]} />,
    );
    expect(getByText("Running…").className).toContain("opacity-100");
    rerender(<OctoStatus {...base} streaming liveTools={[]} />); // swap to Thinking… begins
    act(() => vi.advanceTimersByTime(80)); // …but the next command lands mid-swap
    rerender(<OctoStatus {...base} streaming liveTools={[tool("Bash")]} />);
    act(() => vi.advanceTimersByTime(400)); // give any pending swap time to settle
    expect(getByText("Running…").className).toContain("opacity-100");
  });
});
