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
  it("slides its popover left, just enough, where the left-aligned one would be clipped", () => {
    const rect = (left: number, width: number) =>
      ({ left, right: left + width, top: 0, bottom: 0, width, height: 0, x: left, y: 0, toJSON: () => ({}) }) as DOMRect;
    const spy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      // The popover spans 400–692px; the canvas that clips it spans 300–600px.
      if (this.getAttribute("role") === "dialog") return rect(400, 292);
      if (this.dataset.clip === "1") return rect(300, 300);
      return rect(0, 0);
    });
    try {
      render(
        <div data-clip="1" style={{ overflowX: "auto" }}>
          <Fact {...base} open icon={Cpu} label="Model" keyless value="Claude Sonnet 5.5">
            <p>models</p>
          </Fact>
        </div>,
      );
      const pop = screen.getByRole("dialog", { name: "Model" });
      // 692 − (600 − 8) = 100 over; 400 − (300 + 8) = 92 of room: it slides 92.
      expect(pop.style.left).toBe("-92px");
    } finally {
      spy.mockRestore();
    }
  });
});
