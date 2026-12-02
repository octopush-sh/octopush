import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { Cpu, Gauge } from "lucide-react";
import { Fact } from "./Fact";

const base = {
  title: "Change the model",
  open: false,
  onToggle: () => {},
  onClose: () => {},
  popLabel: "Model",
};

describe("Fact (Atelier, refined, #1352)", () => {
  it("keeps the shipped keyed form: the key in the label voice over the value", () => {
    render(
      <Fact {...base} icon={Gauge} label="At most" value="$1.50" mono>
        <p>budget</p>
      </Fact>,
    );
    const fact = screen.getByRole("button", { name: "At most: $1.50" });
    const key = screen.getByText("At most");
    // The label voice, not the mono eyebrow it replaces.
    expect(key.className.split(/\s+/)).toContain("octo-label");
    expect(key.className).not.toMatch(/font-mono|tracking-\[/);
    expect(fact.querySelector("[data-fact-caret]")).toBeNull();
  });

  it("the keyless form shows the value alone on one 28px line, and keeps the key in its name", () => {
    render(
      <Fact {...base} icon={Cpu} label="Model" keyless value="Claude Sonnet 5.5">
        <p>models</p>
      </Fact>,
    );
    const fact = screen.getByRole("button", { name: "Model: Claude Sonnet 5.5" });
    expect(screen.queryByText("Model")).toBeNull();
    expect(fact.className.split(/\s+/)).toContain("h-7");
    expect(fact.textContent).toBe("Claude Sonnet 5.5");
  });

  it("a selector carries a small chevron after its value", () => {
    render(
      <Fact {...base} icon={Cpu} label="Model" keyless caret value="Claude Sonnet 5.5">
        <p>models</p>
      </Fact>,
    );
    const caret = screen.getByRole("button", { name: "Model: Claude Sonnet 5.5" }).querySelector("[data-fact-caret]");
    expect(caret).not.toBeNull();
    expect(caret).toHaveAttribute("aria-hidden");
  });

  it("opens its popover headed by the label, in the label voice, on the floating lift", () => {
    const onToggle = vi.fn();
    const { rerender } = render(
      <Fact {...base} onToggle={onToggle} icon={Cpu} label="Model" keyless caret value="Claude Sonnet 5.5">
        <p>models</p>
      </Fact>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Model: Claude Sonnet 5.5" }));
    expect(onToggle).toHaveBeenCalled();
    rerender(
      <Fact {...base} open onToggle={onToggle} icon={Cpu} label="Model" keyless caret value="Claude Sonnet 5.5">
        <p>models</p>
      </Fact>,
    );
    const pop = screen.getByRole("dialog", { name: "Model" });
    expect(pop.className).toMatch(/shadow-\[var\(--lift-float\)\]/);
    expect(pop.className.split(/\s+/)).toContain("rounded-pop");
    expect(pop.querySelector(".octo-label")?.textContent).toBe("Model");
    expect(screen.getByRole("button", { name: "Model: Claude Sonnet 5.5" })).toHaveAttribute("aria-expanded", "true");
  });

  it("a fact with no popover is plain text with the same name", () => {
    render(<Fact {...base} icon={Cpu} label="Runs on" keyless value="Claude Code" />);
    expect(screen.getByRole("group", { name: "Runs on: Claude Code" })).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
  });
});

describe("Fact popover placement", () => {
  /** jsdom lays nothing out: give the fact, the canvas and the popover boxes. */
  function layout(popWidth: number) {
    const rect = (left: number, width: number) =>
      ({ left, right: left + width, top: 0, bottom: 0, width, height: 0, x: left, y: 0, toJSON: () => ({}) }) as DOMRect;
    const boxes = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      // The canvas that clips the popover spans 300–600px; the fact sits at 400px.
      if (this.dataset.clip === "1") return rect(300, 300);
      if (this.querySelector(':scope > [role="dialog"]')) return rect(400, 120);
      return rect(0, 0);
    });
    // Layout widths ignore the entrance's scale; the popover measures by them.
    const width = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.getAttribute("role") === "dialog" ? popWidth : 0;
    });
    return () => {
      boxes.mockRestore();
      width.mockRestore();
    };
  }
  const mountClipped = () =>
    render(
      <div data-clip="1" style={{ overflowX: "auto" }}>
        <Fact {...base} open icon={Cpu} label="Model" keyless value="Claude Sonnet 5.5">
          <p>models</p>
        </Fact>
      </div>,
    );

  it("slides its popover left, just enough, where the left-aligned one would be clipped", () => {
    const restore = layout(292);
    try {
      mountClipped();
      // 400 + 292 − (600 − 8) = 100 over; 400 − (300 + 8) = 92 of room: it slides 92.
      expect(screen.getByRole("dialog", { name: "Model" }).style.left).toBe("-92px");
    } finally {
      restore();
    }
  });

  it("caps a popover wider than the room to it", () => {
    const restore = layout(352);
    try {
      mountClipped();
      const pop = screen.getByRole("dialog", { name: "Model" });
      // 300px of canvas less 8px a side.
      expect(pop.style.maxWidth).toBe("284px");
      expect(pop.style.left).toBe("-92px");
    } finally {
      restore();
    }
  });

  it("closes when the focus leaves it, so only one popover is ever open", () => {
    const onClose = vi.fn();
    render(
      <>
        <Fact {...base} open onClose={onClose} icon={Cpu} label="Model" keyless value="Claude Sonnet 5.5">
          <button type="button">inside</button>
        </Fact>
        <button type="button">elsewhere</button>
      </>,
    );
    const inside = screen.getByRole("button", { name: "inside" });
    inside.focus();
    fireEvent.focusOut(inside, { relatedTarget: screen.getByRole("button", { name: "Model: Claude Sonnet 5.5" }) });
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.focusOut(inside, { relatedTarget: screen.getByRole("button", { name: "elsewhere" }) });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes on a press that starts a window drag, which Tauri stops at the document (#1402)", () => {
    // Tauri's drag script: a `document` bubble listener, registered before
    // the app, that takes a press on a drag region and stops it there
    // (`stopImmediatePropagation`), as on New project's header.
    const tauriDrag = (e: MouseEvent) => {
      const target = e.target as Element;
      if (!target.closest("button") && target.closest('[data-tauri-drag-region="deep"]')) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    };
    document.addEventListener("mousedown", tauriDrag);
    try {
      const onClose = vi.fn();
      render(
        <header data-tauri-drag-region="deep">
          <Fact {...base} open onClose={onClose} icon={Cpu} label="Model" keyless value="Claude Sonnet 5.5">
            <button type="button">inside</button>
          </Fact>
          <span data-testid="blank">blank space</span>
        </header>,
      );
      fireEvent.mouseDown(screen.getByRole("button", { name: "inside" }));
      expect(onClose).not.toHaveBeenCalled();
      fireEvent.mouseDown(screen.getByTestId("blank"));
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      document.removeEventListener("mousedown", tauriDrag);
    }
  });
});
