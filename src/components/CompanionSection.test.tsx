/**
 * The Companion's one section chrome: a title that folds its body, a
 * remembered open/closed state, an optional action on the line, and 22px of
 * space instead of a rule (Atelier, refined, #1352).
 */
import { describe, it, expect, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { CompanionSection } from "./CompanionSection";

beforeEach(() => {
  localStorage.clear();
});

describe("CompanionSection", () => {
  it("folds and unfolds its body from the eyebrow, keeping the action reachable", () => {
    render(
      <CompanionSection title="Chats" count={3} action={<button type="button">add</button>}>
        <div>body</div>
      </CompanionSection>,
    );
    const fold = screen.getByRole("button", { name: /chats/i });
    expect(fold).toHaveAttribute("aria-expanded", "true");
    expect(fold).toHaveTextContent("· 3");
    fireEvent.click(fold);
    expect(fold).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("body").closest("[inert]")).not.toBeNull();
    expect(screen.getByText("add")).toBeInTheDocument();
  });

  it("puts what the section is about at the right of the title, inside the fold control", () => {
    const { rerender } = render(
      <CompanionSection title="Changes" meta="3 files · +84 −12">
        <div>body</div>
      </CompanionSection>,
    );
    const fold = screen.getByRole("button", { name: /changes/i });
    const meta = screen.getByTestId("companion-section-meta");
    expect(fold).toContainElement(meta);
    expect(meta).toHaveTextContent("3 files · +84 −12");
    // The meta is data, in mono, and the part that gives way.
    expect(meta.className).toContain("truncate");
    expect(meta.className).toContain("font-mono");
    rerender(
      <CompanionSection title="Changes" meta={null}>
        <div>body</div>
      </CompanionSection>,
    );
    expect(screen.queryByTestId("companion-section-meta")).toBeNull();
  });

  it("titles in sans 12.5/600, splits sections by space alone and shows the chevron while folded", () => {
    const { container } = render(
      <CompanionSection title="Context" testId="sec">
        <div>body</div>
      </CompanionSection>,
    );
    const title = screen.getByTestId("companion-section-title");
    expect(title).toHaveClass("text-[12.5px]", "font-semibold", "text-octo-ivory");
    expect(title.className).not.toMatch(/font-mono|uppercase|tracking/);
    const section = screen.getByTestId("sec");
    expect(section).toHaveClass("pb-[22px]");
    expect(section.className).not.toMatch(/border/);
    const chevron = screen.getByTestId("companion-section-chevron");
    // Open: shown under the pointer and on focus only.
    expect(chevron.getAttribute("class")).toMatch(/opacity-0/);
    fireEvent.click(screen.getByRole("button", { name: /context/i }));
    expect(chevron.getAttribute("class")).toMatch(/opacity-100/);
    expect(container.querySelector("[class*='tracking-[0.3em]']")).toBeNull();
  });

  it("remembers the folded state under its storage key", () => {
    const { unmount } = render(
      <CompanionSection title="Conversation" storageKey="conversation">
        <div>body</div>
      </CompanionSection>,
    );
    fireEvent.click(screen.getByRole("button", { name: /conversation/i }));
    unmount();
    render(
      <CompanionSection title="Conversation" storageKey="conversation">
        <div>body</div>
      </CompanionSection>,
    );
    expect(screen.getByRole("button", { name: /conversation/i })).toHaveAttribute("aria-expanded", "false");
  });
});
