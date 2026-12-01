import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, render, screen, within, fireEvent } from "@testing-library/react";
import type { ComponentProps } from "react";
import { WorkContextPanel } from "./WorkContextPanel";
import { useIssuesStore } from "../stores/issuesStore";
import { useWorkspaceStore } from "../stores/workspaceStore";
import { useCompanionPrefs } from "../stores/companionPrefsStore";
import type { Issue, Workspace } from "../lib/types";

vi.mock("../lib/ipc", () => ({
  ipc: {
    listMyIssues: vi.fn(),
    getIssue: vi.fn(),
    openFileInSystem: vi.fn(),
    getProjectIssueTracker: vi.fn(),
  },
}));

import { ipc } from "../lib/ipc";
const listMyIssuesMock = vi.mocked(ipc.listMyIssues);
const openFileInSystemMock = vi.mocked(ipc.openFileInSystem);
const getProjectIssueTrackerMock = vi.mocked(ipc.getProjectIssueTracker);

const issue: Issue = {
  key: "AB-1",
  summary: "alpha ticket",
  statusName: "In Progress",
  statusCategory: "inProgress",
  issueType: "Story",
  priority: null,
  url: "https://x/AB-1",
  parentKey: null,
  subtask: false,
  hierarchyLevel: 0,
};

const workspace: Workspace = {
  id: "w1",
  projectId: "p1",
  name: "alpha-ws",
  task: "",
  branch: "feat/AB-1",
  worktreePath: null,
  setupScript: "",
  status: "active",
  createdAt: "",
  lastActive: "",
  glyph: null,
  tint: null,
  testCommand: null,
  linkedIssueKey: null,
  fromBranch: null,
} as Workspace;

beforeEach(() => {
  vi.clearAllMocks();
  listMyIssuesMock.mockResolvedValue([issue]);
  openFileInSystemMock.mockResolvedValue(undefined);
  localStorage.clear();
  useIssuesStore.setState({
    issues: [issue],
    loading: false,
    error: null,
    detailByKey: {},
    detailLoadingByKey: {},
    epicIssuesByKey: {},
    epicLoadingByKey: {},
    projectId: null,
    tracker: null,
    scope: null,
  });
  useWorkspaceStore.setState({ workspaces: [workspace] });
  useCompanionPrefs.setState({ workContextCollapsed: {} });
});

function renderPanel(extra: Partial<ComponentProps<typeof WorkContextPanel>> = {}) {
  return render(
    <WorkContextPanel
      configured
      projectKey="AB"
      projectId="p1"
      activeKey={null}
      {...extra}
    />,
  );
}

describe("WorkContextPanel ticket rows", () => {
  it("row is a plain container with exactly two sibling buttons (no nested interactive)", async () => {
    renderPanel();
    const row = await screen.findByTitle("AB-1 · alpha ticket");
    // The row itself is NOT a button (no role) — children-presentational fix.
    expect(row).not.toHaveAttribute("role");
    expect(row).not.toHaveAttribute("tabindex");
    // Main open-in-Jira button + workspace jump chip, as siblings.
    const buttons = within(row).getAllByRole("button");
    expect(buttons).toHaveLength(2);
    expect(buttons[0]).toHaveAccessibleName("Open AB-1 · alpha ticket");
    expect(buttons[1]).toHaveAccessibleName("Jump to workspace alpha-ws");
    // No button nested inside another button.
    for (const b of buttons) {
      expect(b.closest("button")).toBe(b);
      expect(b.parentElement?.closest("button")).toBeNull();
    }
  });

  it("clicking the main button opens the ticket url", async () => {
    renderPanel();
    const row = await screen.findByTitle("AB-1 · alpha ticket");
    fireEvent.click(within(row).getByRole("button", { name: /open ab-1/i }));
    expect(openFileInSystemMock).toHaveBeenCalledWith("https://x/AB-1");
  });

  it("an Epiku project (no key, whole backlog) lists its stories, not just the count", async () => {
    const story: Issue = { ...issue, key: "ST-1.1", summary: "sample story", url: "https://x/ST-1.1" };
    useIssuesStore.setState({ issues: [story] });
    listMyIssuesMock.mockResolvedValue([story]);
    renderPanel({ projectKey: null, wholeBacklog: true });
    expect(await screen.findByTitle("ST-1.1 · sample story")).toBeInTheDocument();
  });

  it("reloads the backlog when the tracker scope changes, Jira to Epiku (#1283)", async () => {
    const story: Issue = { ...issue, key: "ST-1.1", summary: "sample story", url: "https://x/ST-1.1" };
    useIssuesStore.setState({ scope: "jira", projectId: "p1", tracker: "jira" });
    const { rerender } = renderPanel();
    await screen.findByTitle("AB-1 · alpha ticket");
    listMyIssuesMock.mockResolvedValue([story]);
    getProjectIssueTrackerMock.mockResolvedValue({ choice: "epiku", epikuProject: null, active: "epiku" });
    await act(() => useIssuesStore.getState().setProject("p1"));
    rerender(<WorkContextPanel configured projectKey={null} wholeBacklog projectId="p1" activeKey={null} />);
    expect(await screen.findByTitle("ST-1.1 · sample story")).toBeInTheDocument();
    expect(listMyIssuesMock).toHaveBeenLastCalledWith("p1");
  });

  it("an empty Epiku backlog says so instead of showing nothing", async () => {
    useIssuesStore.setState({ issues: [] });
    listMyIssuesMock.mockResolvedValue([]);
    renderPanel({ projectKey: null, wholeBacklog: true });
    expect(await screen.findByText("Backlog clear ✓")).toBeInTheDocument();
  });
});

describe("WorkContextPanel collapse", () => {
  it("follows defaultCollapsed when the user has not toggled", async () => {
    const { container } = renderPanel({ defaultCollapsed: true });
    await screen.findByTitle("AB-1 · alpha ticket");
    const body = container.querySelector("[inert]");
    expect(body).not.toBeNull();
    expect(body).toHaveAttribute("aria-hidden", "true");
    expect(
      screen.getByRole("button", { name: "Expand work context" }),
    ).toBeInTheDocument();
  });

  it("expands by default in talk (defaultCollapsed=false) with no inert body", async () => {
    const { container } = renderPanel({ defaultCollapsed: false });
    await screen.findByTitle("AB-1 · alpha ticket");
    expect(container.querySelector("[inert]")).toBeNull();
  });

  it("persists a user toggle per project, overriding the default", async () => {
    renderPanel({ defaultCollapsed: false });
    await screen.findByTitle("AB-1 · alpha ticket");
    fireEvent.click(screen.getByRole("button", { name: "Collapse work context" }));
    expect(useCompanionPrefs.getState().workContextCollapsed["p1"]).toBe(true);
    // A stored value wins over the mode default on the next render.
    const second = renderPanel({ defaultCollapsed: false });
    expect(second.container.querySelector("[inert]")).not.toBeNull();
  });
});

describe("WorkContextPanel lists (Atelier, refined, #1352)", () => {
  it("draws the lists as a small segmented control at its natural width, with no scroll or fade while it fits", async () => {
    renderPanel();
    const tablist = await screen.findByRole("tablist", { name: "Work context" });
    // The tray keeps its natural width: it never stretches, so its border
    // never runs under a fade.
    expect(tablist).toHaveClass("inline-flex", "rounded-tray", "border-octo-border-strong");
    expect(tablist.className).not.toMatch(/\bflex-1\b|mask-image|overflow-x-auto/);
    expect(within(tablist).getByRole("tab", { name: /Mine/ })).toHaveAttribute("aria-selected", "true");
    const wrap = screen.getByTestId("work-context-lists");
    expect(wrap).not.toHaveAttribute("data-overflow");
    expect(wrap.className).not.toMatch(/overflow-x-auto|mask-image/);
    // Room for the segments' focus ring inside the wrapper.
    expect(wrap).toHaveClass("py-1", "pl-1");
  });

  it("scrolls and fades the lists only when they overflow the room they have", async () => {
    const scroll = vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.dataset.testid === "work-context-lists" ? 400 : 0;
    });
    const client = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.dataset.testid === "work-context-lists" ? 240 : 0;
    });
    try {
      renderPanel();
      const wrap = await screen.findByTestId("work-context-lists");
      expect(wrap).toHaveAttribute("data-overflow", "true");
      expect(wrap.className).toMatch(/overflow-x-auto/);
      expect(wrap.className).toMatch(/mask-image/);
      // The fade is the wrapper's; the tray itself is never masked.
      expect(screen.getByRole("tablist", { name: "Work context" }).className).not.toMatch(/mask-image/);
    } finally {
      scroll.mockRestore();
      client.mockRestore();
    }
  });

  /** Lists 400px wide in 240px of room, scrolled to `left`. */
  function mockOverflow(left: () => number) {
    const isWrap = (el: HTMLElement) => el.dataset.testid === "work-context-lists";
    const spies = [
      vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (this: HTMLElement) {
        return isWrap(this) ? 400 : 0;
      }),
      vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
        return isWrap(this) ? 240 : 0;
      }),
      vi.spyOn(Element.prototype, "scrollLeft", "get").mockImplementation(function (this: Element) {
        return isWrap(this as HTMLElement) ? left() : 0;
      }),
    ];
    return () => spies.forEach((s) => s.mockRestore());
  }

  it("fades the right edge only while more of the lists lies past it", async () => {
    let left = 0;
    const restore = mockOverflow(() => left);
    try {
      renderPanel();
      const wrap = await screen.findByTestId("work-context-lists");
      expect(wrap).toHaveAttribute("data-more", "true");
      expect(wrap.className).toMatch(/mask-image/);
      // Scrolled to the end: still a scroll box, but the last segment reads
      // in full, with no fade over it.
      left = 160;
      fireEvent.scroll(wrap);
      expect(wrap).toHaveAttribute("data-overflow", "true");
      expect(wrap).not.toHaveAttribute("data-more");
      expect(wrap.className).not.toMatch(/mask-image/);
      // Back from the end, the fade returns.
      left = 40;
      fireEvent.scroll(wrap);
      expect(wrap.className).toMatch(/mask-image/);
    } finally {
      restore();
    }
  });

  it("scrolls a focused segment clear of the fade", async () => {
    const restore = mockOverflow(() => 0);
    const scrollIntoView = vi.fn();
    const had = Object.prototype.hasOwnProperty.call(Element.prototype, "scrollIntoView");
    const before = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoView;
    try {
      renderPanel();
      const wrap = await screen.findByTestId("work-context-lists");
      // The scroll padding on the right matches the 24px fade, so `nearest`
      // stops a focused segment short of it; 4px on the left keeps its ring.
      expect(wrap).toHaveClass("scroll-pr-6", "scroll-pl-1");
      expect(wrap.className).toMatch(/black_24px/);
      const tabs = within(screen.getByRole("tablist", { name: "Work context" })).getAllByRole("tab");
      const last = tabs[tabs.length - 1];
      fireEvent.focus(last);
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(scrollIntoView.mock.contexts[0]).toBe(last);
      expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" });
    } finally {
      if (had) Element.prototype.scrollIntoView = before;
      else delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
      restore();
    }
  });
});
