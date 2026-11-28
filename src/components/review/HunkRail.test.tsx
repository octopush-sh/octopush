import { describe, it, expect, vi } from "vitest";
import { render, fireEvent } from "@testing-library/react";
import { HunkRail } from "./HunkRail";

describe("HunkRail", () => {
  const base = { range: "lines 1–4", additions: 2, deletions: 1, focused: false, staged: false };
  it("calls onAccept", () => {
    const onAccept = vi.fn();
    const { getByRole } = render(<HunkRail {...base} onAccept={onAccept} onReject={() => {}} onWhy={() => {}} />);
    fireEvent.click(getByRole("button", { name: /accept/i }));
    expect(onAccept).toHaveBeenCalled();
  });
  it("shows staged + hides actions when staged", () => {
    const { queryByRole, container } = render(<HunkRail {...base} staged onAccept={()=>{}} onReject={()=>{}} onWhy={()=>{}} />);
    expect(queryByRole("button", { name: /accept/i })).toBeNull();
    expect(container.textContent?.toLowerCase()).toContain("staged");
  });
  it("keeps the line range on one line; on a narrow rail it ellipsizes, not the actions", () => {
    // Visual audit #358: a narrow canvas cut the actions to "Reje". The range
    // is the elastic atom (full text in its title); the actions never shrink.
    const { getByText, getByRole } = render(<HunkRail {...base} onAccept={()=>{}} onReject={()=>{}} onWhy={()=>{}} />);
    const range = getByText("lines 1–4");
    expect(range).toHaveClass("whitespace-nowrap", "min-w-0", "truncate");
    expect(range).toHaveAttribute("title", "lines 1–4");
    const actions = getByRole("button", { name: /reject hunk/i }).parentElement!;
    expect(actions).toHaveClass("shrink-0", "whitespace-nowrap");
  });
  it("Accept is a ghost button that only turns brass on hover (#398)", () => {
    const { getByRole } = render(<HunkRail {...base} onAccept={()=>{}} onReject={()=>{}} onWhy={()=>{}} />);
    const accept = getByRole("button", { name: /accept hunk/i });
    expect(accept).toHaveClass("border-octo-border-strong", "text-octo-sage", "hover:text-octo-brass");
    expect(accept).not.toHaveClass("border-octo-hairline");
    expect(accept).not.toHaveClass("text-octo-brass");
    expect(accept.style.background).toBe("");
  });
  it("sets every hunk action in the toolbar's mono caps, not the button default (#1228)", () => {
    const { getByRole, unmount } = render(<HunkRail {...base} onAccept={()=>{}} onReject={()=>{}} onWhy={()=>{}} />);
    for (const name of [/why this change/i, /reject hunk/i, /accept hunk/i]) {
      expect(getByRole("button", { name })).toHaveClass("font-mono", "uppercase");
    }
    unmount();
    const turn = render(<HunkRail {...base} revertOnly onAccept={()=>{}} onReject={()=>{}} onWhy={()=>{}} />);
    expect(turn.getByRole("button", { name: /revert hunk/i })).toHaveClass("font-mono", "uppercase");
  });
  it("focused adds the bright rule data attr", () => {
    const { container } = render(<HunkRail {...base} focused onAccept={()=>{}} onReject={()=>{}} onWhy={()=>{}} />);
    expect(container.querySelector('[data-focused="true"]')).toBeTruthy();
  });
});
