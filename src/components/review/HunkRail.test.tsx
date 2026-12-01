import { describe, it, expect, vi } from "vitest";
import { render, fireEvent } from "@testing-library/react";
import { HunkRail } from "./HunkRail";

/** A class list without the one focus ring (brass by design, spec §5). */
const atRest = (el: Element) => el.className.split(/\s+/).filter((c) => !c.startsWith("focus-visible:")).join(" ");

describe("HunkRail", () => {
  const base = { range: "Lines 1–4", additions: 2, deletions: 1, focused: false, staged: false };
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
    const range = getByText("Lines 1–4");
    expect(range).toHaveClass("whitespace-nowrap", "min-w-0", "truncate");
    expect(range).toHaveAttribute("title", "Lines 1–4");
    const actions = getByRole("button", { name: /reject hunk/i }).parentElement!;
    expect(actions).toHaveClass("shrink-0", "whitespace-nowrap");
  });
  it("Accept is the ghost casting and Reject the quiet one; neither spends brass (#398, #1352)", () => {
    const { getByRole } = render(<HunkRail {...base} onAccept={()=>{}} onReject={()=>{}} onWhy={()=>{}} />);
    const accept = getByRole("button", { name: /accept hunk/i });
    expect(accept).toHaveAttribute("data-variant", "ghost");
    expect(accept).toHaveClass("border-octo-border-strong", "text-octo-ivory");
    expect(accept).not.toHaveClass("border-octo-hairline");
    expect(atRest(accept)).not.toMatch(/brass/);
    const reject = getByRole("button", { name: /reject hunk/i });
    expect(reject).toHaveAttribute("data-variant", "quiet");
    expect(atRest(reject)).not.toMatch(/brass/);
    expect(getByRole("button", { name: /why this change/i })).toHaveAttribute("data-variant", "quiet");
  });
  it("sets every hunk action in sans sentence case, 24px (spec §3.10): the mono caps retired", () => {
    const { getByRole, unmount } = render(<HunkRail {...base} onAccept={()=>{}} onReject={()=>{}} onWhy={()=>{}} />);
    for (const [name, text] of [[/why this change/i, "Why?"], [/reject hunk/i, "Reject"], [/accept hunk/i, "Accept"]] as const) {
      const button = getByRole("button", { name });
      expect(button).toHaveClass("font-sans", "h-6", "text-[12px]");
      expect(button).not.toHaveClass("font-mono");
      expect(button).not.toHaveClass("uppercase");
      expect(button).toHaveTextContent(text);
    }
    unmount();
    const turn = render(<HunkRail {...base} revertOnly onAccept={()=>{}} onReject={()=>{}} onWhy={()=>{}} />);
    const revert = turn.getByRole("button", { name: /revert hunk/i });
    expect(revert).toHaveClass("font-sans");
    expect(revert).not.toHaveClass("uppercase");
    expect(turn.queryByRole("button", { name: /accept hunk/i })).toBeNull();
  });
  it("is a 34px sticky bar on the card's head ground between soft hairlines, the range in mono", () => {
    const { container, getByText } = render(<HunkRail {...base} onAccept={()=>{}} onReject={()=>{}} onWhy={()=>{}} />);
    const bar = container.querySelector("[data-hunk-header]")!;
    expect(bar).toHaveClass("sticky", "top-0", "h-[34px]", "bg-octo-card-head", "border-y", "border-octo-hairline-soft");
    expect(getByText("Lines 1–4").parentElement).toHaveClass("font-mono");
    expect(getByText("+2")).toHaveClass("text-octo-verdigris");
    expect(getByText("−1")).toHaveClass("text-octo-rouge");
  });
  it("orders the actions Why?, Ask for a change, Reject, Accept", () => {
    const { getAllByRole } = render(<HunkRail {...base} onAccept={()=>{}} onReject={()=>{}} onWhy={()=>{}} onComment={()=>{}} />);
    expect(getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual([
      "Why this change?", "Ask for a change", "Reject hunk", "Accept hunk",
    ]);
  });
  it("the committed view keeps Why? only", () => {
    const { getAllByRole } = render(<HunkRail {...base} readOnly onAccept={()=>{}} onReject={()=>{}} onWhy={()=>{}} onComment={()=>{}} />);
    expect(getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual(["Why this change?"]);
  });
  it("uses the range title for both sides when it is given", () => {
    const { getByText } = render(<HunkRail {...base} rangeTitle="Lines 1–3 before, 1–4 after" onAccept={()=>{}} onReject={()=>{}} onWhy={()=>{}} />);
    expect(getByText("Lines 1–4")).toHaveAttribute("title", "Lines 1–3 before, 1–4 after");
  });
  it("focused adds the bright rule data attr, the brass edge and the sanctioned ⟶ marker", () => {
    const { container, rerender } = render(<HunkRail {...base} focused onAccept={()=>{}} onReject={()=>{}} onWhy={()=>{}} />);
    const bar = container.querySelector<HTMLElement>('[data-focused="true"]')!;
    expect(bar).toBeTruthy();
    expect(bar.style.boxShadow).toContain("var(--color-octo-brass)");
    const marker = container.querySelector("[data-focus-marker]")!;
    expect(marker.textContent).toBe("⟶ ");
    expect(marker).toHaveClass("text-octo-brass");
    expect(marker).toHaveAttribute("aria-hidden");
    rerender(<HunkRail {...base} onAccept={()=>{}} onReject={()=>{}} onWhy={()=>{}} />);
    expect(container.querySelector("[data-focus-marker]")).toBeNull();
    expect(container.querySelector<HTMLElement>("[data-hunk-header]")!.style.boxShadow).toBe("");
  });
});
