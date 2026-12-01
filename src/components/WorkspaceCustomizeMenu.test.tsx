import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { WorkspaceCustomizeMenu } from "./WorkspaceCustomizeMenu";

describe("WorkspaceCustomizeMenu", () => {
  function defaults() {
    return {
      initialGlyph: null as string | null,
      initialTint: null as
        | "brass" | "verdigris" | "rouge" | "indigo" | "lavender" | "smoke" | "bone"
        | null,
      defaultGlyph: "A",
      onSubmit: vi.fn(),
      onCancel: vi.fn(),
    };
  }

  it("renders 7 tint preset buttons", () => {
    render(<WorkspaceCustomizeMenu {...defaults()} />);
    expect(screen.getByRole("button", { name: /brass/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /verdigris/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /rouge/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /indigo/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /lavender/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /smoke/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /bone/i })).toBeInTheDocument();
  });

  it("prefills the glyph input with the initial glyph or default", () => {
    const { rerender } = render(
      <WorkspaceCustomizeMenu {...defaults()} initialGlyph={null} defaultGlyph="X" />,
    );
    expect(screen.getByLabelText(/glyph/i)).toHaveValue("X");

    rerender(<WorkspaceCustomizeMenu {...defaults()} initialGlyph="§" defaultGlyph="X" />);
    expect(screen.getByLabelText(/glyph/i)).toHaveValue("§");
  });

  it("calls onSubmit with null glyph when input matches default, and chosen tint", () => {
    const onSubmit = vi.fn();
    render(
      <WorkspaceCustomizeMenu
        {...defaults()}
        onSubmit={onSubmit}
        initialGlyph={null}
        defaultGlyph="A"
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /verdigris/i }));
    fireEvent.click(screen.getByRole("button", { name: /save/i }));
    expect(onSubmit).toHaveBeenCalledWith(null, "verdigris");
  });

  it("returns the user-typed glyph when it differs from default", () => {
    const onSubmit = vi.fn();
    render(
      <WorkspaceCustomizeMenu
        {...defaults()}
        onSubmit={onSubmit}
        initialGlyph={null}
        defaultGlyph="A"
      />,
    );
    const input = screen.getByLabelText(/glyph/i) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "§" } });
    fireEvent.click(screen.getByRole("button", { name: /save/i }));
    expect(onSubmit).toHaveBeenCalledWith("§", null);
  });

  it("presses no swatch for an untinted item, and the item's own tint for a tinted one", () => {
    const { rerender } = render(<WorkspaceCustomizeMenu {...defaults()} initialTint={null} />);
    expect(screen.queryAllByRole("button", { pressed: true })).toHaveLength(0);
    expect(screen.getByRole("button", { name: "brass" })).toHaveAttribute("aria-pressed", "false");
    rerender(<WorkspaceCustomizeMenu {...defaults()} initialTint="rouge" />);
    expect(screen.getByRole("button", { name: "rouge" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "brass" })).toHaveAttribute("aria-pressed", "false");
  });

  it("saves brass when brass is chosen on an untinted item (it is a real choice, #1352)", () => {
    const onSubmit = vi.fn();
    render(<WorkspaceCustomizeMenu {...defaults()} onSubmit={onSubmit} initialTint={null} />);
    fireEvent.click(screen.getByRole("button", { name: "brass" }));
    expect(screen.getByRole("button", { name: "brass" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: /save/i }));
    expect(onSubmit).toHaveBeenCalledWith(null, "brass");
  });

  it("leaves an untinted item untinted when no tint is picked, and keeps a chosen tint as it is", () => {
    const onSubmit = vi.fn();
    const { unmount } = render(<WorkspaceCustomizeMenu {...defaults()} onSubmit={onSubmit} initialTint={null} />);
    fireEvent.click(screen.getByRole("button", { name: /save/i }));
    expect(onSubmit).toHaveBeenLastCalledWith(null, null);
    unmount();
    render(<WorkspaceCustomizeMenu {...defaults()} onSubmit={onSubmit} initialTint="lavender" />);
    fireEvent.click(screen.getByRole("button", { name: /save/i }));
    expect(onSubmit).toHaveBeenLastCalledWith(null, "lavender");
  });

  it("calls onCancel when the cancel button is clicked", () => {
    const onCancel = vi.fn();
    render(<WorkspaceCustomizeMenu {...defaults()} onCancel={onCancel} />);
    fireEvent.click(screen.getByRole("button", { name: /cancel/i }));
    expect(onCancel).toHaveBeenCalled();
  });
});
