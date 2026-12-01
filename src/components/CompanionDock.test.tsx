// @vitest-environment jsdom
/**
 * CompanionDock — the Companion's place in the shell (#1352). Folded it takes
 * the width it is given (0), clips, and is inert, so an error card left from a
 * crash before the fold can neither show nor take focus.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import type { ComponentProps } from "react";
import { CompanionDock } from "./CompanionDock";
import { ErrorBoundary } from "./ErrorBoundary";

function Crash(): never {
  throw new Error("companion blew up");
}

type DockProps = ComponentProps<typeof CompanionDock>;

function dock(over: Partial<DockProps> = {}) {
  const props: DockProps = {
    folded: false,
    width: 320,
    over: false,
    floatWidth: 320,
    resizable: true,
    resizing: false,
    onResizeStart: vi.fn(),
    onResetWidth: vi.fn(),
    onGlideEnd: vi.fn(),
    children: (
      <ErrorBoundary surface="Companion">
        <Crash />
      </ErrorBoundary>
    ),
    ...over,
  };
  return { props, el: <CompanionDock {...props} /> };
}

let consoleError: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  // React and the boundary both report the crash to the console.
  consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => consoleError.mockRestore());

describe("CompanionDock", () => {
  it("shows a crashed Companion's card in place while unfolded, focusable", () => {
    render(dock().el);
    const retry = screen.getByRole("button", { name: "Try again" });
    const box = screen.getByTestId("companion-dock");
    expect(box).not.toHaveAttribute("inert");
    expect(box.className).not.toMatch(/overflow-hidden/);
    expect(retry.closest("[inert]")).toBeNull();
    retry.focus();
    expect(retry).toHaveFocus();
  });

  it("folded after a crash, clips the card and makes it inert", () => {
    const { el, props } = dock();
    const { rerender } = render(el);
    expect(screen.getByRole("button", { name: "Try again" }).closest("[inert]")).toBeNull();

    rerender(<CompanionDock {...props} folded width={0} resizable={false} />);
    const box = screen.getByTestId("companion-dock");
    expect(box).toHaveAttribute("inert");
    expect(box).toHaveClass("overflow-hidden");
    expect(box).toHaveStyle({ width: "0px" });
    // The card is still mounted (the boundary keeps its state for the next
    // unfold), but it sits inside the inert dock: no Tab stop, no click.
    const retry = screen.getByText("Try again").closest("button");
    expect(retry).not.toBeNull();
    expect(retry!.closest("[inert]")).toBe(box);

    // Unfolded again, the card is back in reach.
    rerender(<CompanionDock {...props} />);
    expect(screen.getByTestId("companion-dock")).not.toHaveAttribute("inert");
    expect(screen.getByRole("button", { name: "Try again" }).closest("[inert]")).toBeNull();
  });

  it("offers the resize handle only when expanded in place", () => {
    const { el, props } = dock({ children: <div>panel</div> });
    const { rerender } = render(el);
    const handle = screen.getByRole("separator", { name: "Resize Companion" });
    fireEvent.mouseDown(handle);
    expect(props.onResizeStart).toHaveBeenCalledTimes(1);
    fireEvent.doubleClick(handle);
    expect(props.onResetWidth).toHaveBeenCalledTimes(1);

    rerender(<CompanionDock {...props} resizable={false} />);
    expect(screen.queryByRole("separator", { name: "Resize Companion" })).toBeNull();
  });

  it("floats the panel over split panes at its own width, without taking theirs", () => {
    render(dock({ children: <div>panel</div>, width: 0, over: true, floatWidth: 340, resizable: false }).el);
    const box = screen.getByTestId("companion-dock");
    expect(box).toHaveStyle({ width: "0px" });
    // Brought back over the panes, it is not folded: nothing is inert.
    expect(box).not.toHaveAttribute("inert");
    const float = screen.getByText("panel").parentElement!;
    expect(float).toHaveClass("absolute", "right-0", "octo-fade-in", "shadow-[var(--lift-float)]");
    expect(float).toHaveStyle({ width: "340px" });
  });
});
