import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { ElsewhereModal } from "./ElsewhereModal";
import type { Issue } from "../lib/types";

vi.mock("../lib/ipc", () => ({
  ipc: { openFileInSystem: vi.fn() },
}));

import { ipc } from "../lib/ipc";
const openFileInSystemMock = vi.mocked(ipc.openFileInSystem);

beforeEach(() => {
  vi.clearAllMocks();
  openFileInSystemMock.mockResolvedValue(undefined);
});

const issues: Issue[] = [
  { key: "A-1", summary: "a one", statusName: "In Progress", statusCategory: "inProgress", issueType: "Story", priority: null, url: "https://x/A-1", parentKey: null, subtask: false, hierarchyLevel: 0 },
  { key: "A-2", summary: "a two", statusName: "To Do",       statusCategory: "todo",       issueType: "Bug",   priority: null, url: "https://x/A-2", parentKey: null, subtask: false, hierarchyLevel: 0 },
  { key: "B-1", summary: "b one", statusName: "In Progress", statusCategory: "inProgress", issueType: "Story", priority: null, url: "https://x/B-1", parentKey: null, subtask: false, hierarchyLevel: 0 },
];

describe("ElsewhereModal", () => {
  it("groups by project prefix and excludes the active project", () => {
    render(
      <ElsewhereModal issues={issues} activeProjectKey="HERE" onClose={vi.fn()} />,
    );
    // Both A-* and B-* are 'elsewhere' (active project is HERE).
    expect(screen.getByText(/^A$/)).toBeInTheDocument();
    expect(screen.getByText(/^B$/)).toBeInTheDocument();
    expect(screen.getByText("A-1")).toBeInTheDocument();
    expect(screen.getByText("B-1")).toBeInTheDocument();
  });

  it("lists only in-progress tickets, matching the footer's count", () => {
    render(
      <ElsewhereModal issues={issues} activeProjectKey="HERE" onClose={vi.fn()} />,
    );
    // A-2 is 'todo' — selectElsewhereCount ignores it, so the modal must too.
    expect(screen.queryByText("A-2")).not.toBeInTheDocument();
    expect(screen.getByText("A-1")).toBeInTheDocument();
    expect(screen.getByText("B-1")).toBeInTheDocument();
  });

  it("excludes active-project tickets even when in progress", () => {
    render(
      <ElsewhereModal issues={issues} activeProjectKey="A" onClose={vi.fn()} />,
    );
    expect(screen.queryByText("A-1")).not.toBeInTheDocument();
    expect(screen.getByText("B-1")).toBeInTheDocument();
  });

  it("clicking a row opens the issue url", () => {
    render(
      <ElsewhereModal issues={issues} activeProjectKey="HERE" onClose={vi.fn()} />,
    );
    fireEvent.click(screen.getByText("A-1").closest("button")!);
    expect(openFileInSystemMock).toHaveBeenCalledWith("https://x/A-1");
  });

  it("rings a focused row inside its own box, where the scroller and the next row can't hide it (#1352 review)", () => {
    render(<ElsewhereModal issues={issues} activeProjectKey="HERE" onClose={vi.fn()} />);
    const cls = screen.getByText("A-1").closest("button")!.className.split(/\s+/);
    // The offset is the ring's width, inward: the whole ring is in the row.
    expect(cls).toContain("focus-visible:outline-[1.5px]");
    expect(cls).toContain("focus-visible:outline-offset-[-1.5px]");
    expect(cls).toContain("focus-visible:outline-octo-brass");
  });

  it("close button calls onClose", () => {
    const onClose = vi.fn();
    render(<ElsewhereModal issues={issues} activeProjectKey="HERE" onClose={onClose} />);
    fireEvent.click(screen.getByRole("button", { name: /close/i }));
    expect(onClose).toHaveBeenCalled();
  });
});
