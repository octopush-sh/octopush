import { describe, it, expect, vi } from "vitest";
import { act, render, screen, fireEvent } from "@testing-library/react";
import { useLayoutEffect, useRef, useState } from "react";
import { ModalShell } from "./ModalShell";

function Harness() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        open it
      </button>
      {open && (
        <ModalShell onClose={() => setOpen(false)} ariaLabel="Test dialog">
          <div>
            <button type="button">first inside</button>
            <button type="button">last inside</button>
          </div>
        </ModalShell>
      )}
    </>
  );
}

describe("ModalShell focus management", () => {
  it("focuses the dialog on mount and restores the opener on unmount", () => {
    render(<Harness />);
    const trigger = screen.getByRole("button", { name: "open it" });
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog", { name: "Test dialog" });
    expect(document.activeElement).toBe(dialog);

    // Escape closes (existing behavior) and focus returns to the trigger.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger);
  });

  it("does not steal focus from an autoFocus child, and still restores the opener", () => {
    function AutoFocusHarness() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            open it
          </button>
          {open && (
            <ModalShell onClose={() => setOpen(false)} ariaLabel="AF dialog">
              <input autoFocus data-testid="af" />
            </ModalShell>
          )}
        </>
      );
    }
    render(<AutoFocusHarness />);
    const trigger = screen.getByRole("button", { name: "open it" });
    trigger.focus();
    fireEvent.click(trigger);

    // The child's autoFocus wins — the shell must not yank focus to itself.
    expect(document.activeElement).toBe(screen.getByTestId("af"));

    // And the recorded opener is the trigger (not the dialog's own input):
    // closing hands focus back to it.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger);
  });

  it("initialFocus: the input takes focus even when the opener took it back after autoFocus", () => {
    // Focus moving away between the commit (autoFocus) and the shell's effect
    // left the dialog div focused instead of the input.
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    function Steal() {
      useLayoutEffect(() => outside.focus(), []);
      return null;
    }
    function FocusHarness({ withInitial }: { withInitial: boolean }) {
      const ref = useRef<HTMLInputElement>(null);
      return (
        <ModalShell onClose={() => {}} ariaLabel="Focus dialog" initialFocus={withInitial ? ref : undefined}>
          <input ref={ref} autoFocus data-testid="query" />
          <Steal />
        </ModalShell>
      );
    }
    const { unmount } = render(<FocusHarness withInitial={false} />);
    expect(document.activeElement).toBe(screen.getByRole("dialog", { name: "Focus dialog" }));
    unmount();

    render(<FocusHarness withInitial />);
    expect(document.activeElement).toBe(screen.getByTestId("query"));
    outside.remove();
  });

  it("initialFocus: a frame later, focus left on the dialog itself goes to the input", () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    try {
      function FocusHarness() {
        const ref = useRef<HTMLInputElement>(null);
        return (
          <ModalShell onClose={() => {}} ariaLabel="Late dialog" initialFocus={ref}>
            <input ref={ref} data-testid="query" />
          </ModalShell>
        );
      }
      render(<FocusHarness />);
      const input = screen.getByTestId("query");
      expect(document.activeElement).toBe(input);
      act(() => screen.getByRole("dialog", { name: "Late dialog" }).focus());
      act(() => void vi.advanceTimersByTime(16));
      expect(document.activeElement).toBe(input);
    } finally {
      vi.useRealTimers();
    }
  });

  it("traps Tab within the dialog", () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "open it" }));
    const dialog = screen.getByRole("dialog", { name: "Test dialog" });
    const first = screen.getByRole("button", { name: "first inside" });
    const last = screen.getByRole("button", { name: "last inside" });

    // Tab from the last focusable cycles to the first.
    last.focus();
    fireEvent.keyDown(dialog, { key: "Tab" });
    expect(document.activeElement).toBe(first);

    // Shift+Tab from the first cycles back to the last.
    fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);
  });

  it("Tab from the dialog container itself lands on the first focusable", () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "open it" }));
    const dialog = screen.getByRole("dialog", { name: "Test dialog" });
    expect(document.activeElement).toBe(dialog);
    fireEvent.keyDown(dialog, { key: "Tab" });
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "first inside" }),
    );
  });

  it("Escape closes only the topmost of stacked modals", () => {
    const outerClose = vi.fn();
    const innerClose = vi.fn();
    function StackedHarness() {
      const [innerOpen, setInnerOpen] = useState(false);
      return (
        <ModalShell onClose={outerClose} ariaLabel="Outer dialog">
          <div>
            <button type="button" onClick={() => setInnerOpen(true)}>
              open inner
            </button>
            {innerOpen && (
              <ModalShell
                onClose={() => {
                  innerClose();
                  setInnerOpen(false);
                }}
                ariaLabel="Inner dialog"
              >
                <div>inner content</div>
              </ModalShell>
            )}
          </div>
        </ModalShell>
      );
    }
    render(<StackedHarness />);
    fireEvent.click(screen.getByRole("button", { name: "open inner" }));
    expect(screen.getByRole("dialog", { name: "Inner dialog" })).toBeInTheDocument();

    // First Escape: only the inner (topmost) modal closes.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(innerClose).toHaveBeenCalledTimes(1);
    expect(outerClose).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog", { name: "Inner dialog" })).not.toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "Outer dialog" })).toBeInTheDocument();

    // Second Escape: now the outer modal is topmost and closes.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(outerClose).toHaveBeenCalledTimes(1);
    expect(innerClose).toHaveBeenCalledTimes(1);
  });

  it("a drag that began inside and was let go over the backdrop doesn't close it (#1890)", () => {
    const onClose = vi.fn();
    render(<ModalShell onClose={onClose} ariaLabel="Drag test"><p>an image</p></ModalShell>);
    const backdrop = screen.getByRole("dialog");
    // The browser sends the click to what both ends share: the backdrop.
    fireEvent.pointerDown(screen.getByText("an image"));
    fireEvent.click(backdrop);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.pointerDown(backdrop);
    fireEvent.click(backdrop);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("does not break backdrop click-to-close", () => {
    const onClose = vi.fn();
    render(
      <ModalShell onClose={onClose} ariaLabel="Backdrop test">
        <div>content</div>
      </ModalShell>,
    );
    fireEvent.click(screen.getByRole("dialog", { name: "Backdrop test" }));
    expect(onClose).toHaveBeenCalled();
  });
});

describe("ModalShell — focus restore must not scroll", () => {
  it("hands focus back without scrolling the opener into view", () => {
    // The editor's `.cm-content` is one contenteditable spanning the whole
    // document, so a plain focus() scrolls it to its top — i.e. closing a
    // dialog opened from the editor jumped the file back to line 1.
    const opener = document.createElement("div");
    opener.tabIndex = 0;
    document.body.appendChild(opener);
    opener.focus();
    const spy = vi.spyOn(opener, "focus");

    const { unmount } = render(
      <ModalShell onClose={() => {}}>
        <div>body</div>
      </ModalShell>,
    );
    unmount();

    expect(spy).toHaveBeenCalledWith({ preventScroll: true });
    spy.mockRestore();
    opener.remove();
  });
});

describe("ModalShell — the sheet scrim (Atelier, refined, #1352)", () => {
  it("lays the theme's --scrim over the app through .octo-scrim, not a fixed onyx wash", () => {
    render(
      <ModalShell onClose={() => {}} ariaLabel="Scrim test">
        <div>content</div>
      </ModalShell>,
    );
    const backdrop = screen.getByRole("dialog", { name: "Scrim test" });
    expect(backdrop.className.split(/\s+/)).toContain("octo-scrim");
    // The old wash was onyx at 80% whatever the theme: on Vellum, a dark slab
    // over cream. The scrim is derived per theme (themeStore).
    expect(backdrop.className).not.toMatch(/bg-octo-onyx\/\d+/);
    // Its entrance stays the shared primitive.
    expect(backdrop.className.split(/\s+/)).toContain("octo-overlay-enter");
  });
});

describe("ModalShell — the scrim's blur is motion, so it obeys reduced motion", () => {
  it("draws the blur only under prefers-reduced-motion: no-preference", async () => {
    // Vitest blanks CSS imports, so read the stylesheet itself.
    // @ts-expect-error node:fs is untyped in this project
    const fs = await import("node:fs");
    const css = (fs.readFileSync("src/styles.css", "utf8") as string).replace(/\/\*[\s\S]*?\*\//g, "");
    // The base rule is the scrim alone: no blur for anyone who asked for less motion.
    const base = css.match(/\n\s*\.octo-scrim\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(base).toMatch(/background:\s*var\(--scrim\)/);
    expect(base).not.toMatch(/backdrop-filter/);
    // WKWebView has no prefers-reduced-transparency, so the blur is gated on motion.
    expect(css).toMatch(
      /@media \(prefers-reduced-motion: no-preference\)\s*\{\s*\.octo-scrim\s*\{[^}]*backdrop-filter:\s*blur\(6px\)/,
    );
  });
});

describe("ModalShell yieldEscape (#1352)", () => {
  function Inner({ handled }: { handled: boolean }) {
    // An inner layer (a menu) that takes Escape in the capture phase.
    useLayoutEffect(() => {
      if (!handled) return;
      const onKey = (e: KeyboardEvent) => {
        if (e.key === "Escape") e.preventDefault();
      };
      window.addEventListener("keydown", onKey, true);
      return () => window.removeEventListener("keydown", onKey, true);
    }, [handled]);
    return <button type="button">inside</button>;
  }

  it("keeps the sheet open when an inner layer already handled Escape, and closes it otherwise", () => {
    const onClose = vi.fn();
    const { rerender } = render(
      <ModalShell onClose={onClose} yieldEscape ariaLabel="Sheet">
        <Inner handled />
      </ModalShell>,
    );
    fireEvent.keyDown(window, { key: "Escape", cancelable: true });
    expect(onClose).not.toHaveBeenCalled();
    rerender(
      <ModalShell onClose={onClose} yieldEscape ariaLabel="Sheet">
        <Inner handled={false} />
      </ModalShell>,
    );
    fireEvent.keyDown(window, { key: "Escape", cancelable: true });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("without it, Escape closes even when something else handled it (the default stays)", () => {
    const onClose = vi.fn();
    render(
      <ModalShell onClose={onClose} ariaLabel="Dialog">
        <Inner handled />
      </ModalShell>,
    );
    fireEvent.keyDown(window, { key: "Escape", cancelable: true });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
