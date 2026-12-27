// src/components/controls/controls.test.tsx
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { Columns2, GitBranch, Plus } from "lucide-react";
import { SegmentedControl, SEGMENT_TRAY, segmentClass } from "./SegmentedControl";
import { Switch } from "./Switch";
import { Stepper } from "./Stepper";
import { IconButton } from "./IconButton";
import { Button, buttonClass, IconAction, type ButtonVariant } from "./Button";
import { Chip } from "./Chip";

const classes = (el: Element) => el.className.split(/\s+/);

describe("Chip — strong", () => {
  it("is sage by default and ivory with strong, with one ink class either way", () => {
    const { rerender } = render(<Chip testId="c">Free</Chip>);
    expect(screen.getByTestId("c")).toHaveClass("text-octo-sage");
    expect(screen.getByTestId("c")).not.toHaveClass("text-octo-ivory");
    rerender(<Chip testId="c" strong>Pro</Chip>);
    expect(screen.getByTestId("c")).toHaveClass("text-octo-ivory");
    expect(screen.getByTestId("c")).not.toHaveClass("text-octo-sage");
  });
});

describe("SegmentedControl", () => {
  const opts = [
    { value: "api", label: "API" },
    { value: "cli", label: "CLI" },
  ];
  it("marks the active option and fires onChange", () => {
    const onChange = vi.fn();
    render(<SegmentedControl options={opts} value="api" onChange={onChange} ariaLabel="Substrate" />);
    expect(screen.getByRole("radio", { name: "API" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("radio", { name: "CLI" })).toHaveAttribute("aria-checked", "false");
    fireEvent.click(screen.getByRole("radio", { name: "CLI" }));
    expect(onChange).toHaveBeenCalledWith("cli");
  });

  it("is one tab stop, the chosen segment, and its arrows move and choose (#1352)", () => {
    const three = [...opts, { value: "both", label: "Both" }];
    const onChange = vi.fn();
    render(<SegmentedControl options={three} value="cli" onChange={onChange} ariaLabel="Substrate" />);
    const [api, cli, both] = screen.getAllByRole("radio");
    expect(cli).toHaveAttribute("tabindex", "0");
    expect(api).toHaveAttribute("tabindex", "-1");
    expect(both).toHaveAttribute("tabindex", "-1");

    const group = screen.getByRole("radiogroup", { name: "Substrate" });
    fireEvent.keyDown(group, { key: "ArrowRight" });
    expect(onChange).toHaveBeenLastCalledWith("both");
    expect(document.activeElement).toBe(both);
    fireEvent.keyDown(group, { key: "ArrowLeft" });
    expect(onChange).toHaveBeenLastCalledWith("api");
    fireEvent.keyDown(group, { key: "End" });
    expect(onChange).toHaveBeenLastCalledWith("both");
    fireEvent.keyDown(group, { key: "Home" });
    expect(onChange).toHaveBeenLastCalledWith("api");
  });

  it("moveOnly: the arrows walk focus from the focused segment and never choose; a click still does", () => {
    const three = [...opts, { value: "both", label: "Both" }];
    const onChange = vi.fn();
    render(<SegmentedControl options={three} value="cli" onChange={onChange} ariaLabel="Substrate" moveOnly />);
    const [api, cli, both] = screen.getAllByRole("radio");
    const group = screen.getByRole("radiogroup", { name: "Substrate" });
    cli.focus();
    fireEvent.keyDown(group, { key: "ArrowRight" });
    expect(document.activeElement).toBe(both);
    // From the focused segment, not the chosen one: wraps to the first.
    fireEvent.keyDown(group, { key: "ArrowRight" });
    expect(document.activeElement).toBe(api);
    fireEvent.keyDown(group, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(both);
    fireEvent.keyDown(group, { key: "Home" });
    expect(document.activeElement).toBe(api);
    expect(onChange).not.toHaveBeenCalled();
    // The tab stop stays on the chosen segment.
    expect(cli).toHaveAttribute("tabindex", "0");
    fireEvent.click(both);
    expect(onChange).toHaveBeenCalledWith("both");
  });

  it("lets a modified arrow through: ⌘, ⌃ or ⌥ make it an app shortcut, not a choice", () => {
    const onChange = vi.fn();
    render(<SegmentedControl options={opts} value="api" onChange={onChange} ariaLabel="Substrate" />);
    const group = screen.getByRole("radiogroup");
    for (const mod of [{ metaKey: true }, { ctrlKey: true }, { altKey: true }, { metaKey: true, altKey: true }]) {
      const ev = new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true, ...mod });
      group.dispatchEvent(ev);
      expect(ev.defaultPrevented, JSON.stringify(mod)).toBe(false);
    }
    expect(onChange).not.toHaveBeenCalled();
    // A bare arrow still chooses.
    fireEvent.keyDown(group, { key: "ArrowRight" });
    expect(onChange).toHaveBeenCalledWith("cli");
  });

  it("wraps at either end and ignores the keys while disabled", () => {
    const onChange = vi.fn();
    const { rerender } = render(<SegmentedControl options={opts} value="cli" onChange={onChange} ariaLabel="Substrate" />);
    fireEvent.keyDown(screen.getByRole("radiogroup"), { key: "ArrowRight" });
    expect(onChange).toHaveBeenLastCalledWith("api");
    onChange.mockClear();
    rerender(<SegmentedControl options={opts} value="cli" onChange={onChange} ariaLabel="Substrate" disabled />);
    fireEvent.keyDown(screen.getByRole("radiogroup"), { key: "ArrowRight" });
    expect(onChange).not.toHaveBeenCalled();
  });

  it("wears the refined tray: panel-2, a border-strong edge, an 8px corner", () => {
    render(<SegmentedControl options={opts} value="api" onChange={() => {}} ariaLabel="Substrate" />);
    const tray = classes(screen.getByRole("radiogroup"));
    for (const c of SEGMENT_TRAY.split(/\s+/)) expect(tray).toContain(c);
    expect(tray).toContain("bg-octo-panel-2");
    expect(tray).toContain("border-octo-border-strong");
    expect(tray).toContain("rounded-tray");
  });

  it("casts the chosen segment on panel with the soft lift, in sans, never brass or mono", () => {
    render(<SegmentedControl options={opts} value="api" onChange={() => {}} ariaLabel="Substrate" />);
    const chosen = classes(screen.getByRole("radio", { name: "API" }));
    const other = classes(screen.getByRole("radio", { name: "CLI" }));
    expect(chosen).toEqual(expect.arrayContaining(["bg-octo-panel", "text-octo-ivory", "border-octo-hairline-soft", "shadow-[var(--lift-soft)]", "font-sans", "h-[26px]", "rounded-control"]));
    expect(other).toEqual(expect.arrayContaining(["text-octo-mute", "border-transparent"]));
    // The focus ring is the one brass a segment may carry.
    for (const c of [...chosen, ...other].filter((c) => !c.startsWith("focus-visible:"))) {
      expect(c).not.toMatch(/brass|font-mono|^uppercase$|tracking-/);
    }
  });

  it("keeps an option's own active colours, and offers a small size and icons", () => {
    const substrate = [
      { value: "api", label: "API", activeClass: "bg-[var(--state-blue-ghost)] text-octo-state-blue" },
      { value: "cli", label: "CLI", icon: Columns2 },
    ];
    render(<SegmentedControl options={substrate} value="api" onChange={() => {}} ariaLabel="Substrate" size="sm" />);
    const api = classes(screen.getByRole("radio", { name: "API" }));
    expect(api).toContain("text-octo-state-blue");
    expect(api).not.toContain("bg-octo-panel");
    expect(api).toContain("h-[22px]");
    expect(screen.getByRole("radio", { name: "CLI" }).querySelector("svg")).not.toBeNull();
  });

  it("segmentClass is the one source the mode switcher shares", () => {
    expect(segmentClass({ chosen: true })).toContain("bg-octo-panel");
    expect(segmentClass({ chosen: false })).toContain("hover:text-octo-ivory");
    expect(segmentClass({ chosen: false, fill: true })).toContain("flex-1");
  });
});

describe("Button (Atelier, refined, #1352)", () => {
  it("casts the five variants on their tokens", () => {
    const expected: Record<ButtonVariant, string[]> = {
      ink: ["bg-octo-ink-fill", "text-octo-ink-on", "font-sans", "h-7"],
      ghost: ["border-octo-border-strong", "text-octo-ivory", "font-sans", "h-7"],
      quiet: ["border-transparent", "text-octo-sage", "font-sans", "h-7"],
      raised: ["bg-octo-panel", "border-octo-hairline-soft", "shadow-[var(--lift-soft)]", "h-7"],
      ceremonial: ["font-serif", "text-[15.5px]", "h-8", "border-[var(--brass-dim)]", "bg-[var(--brass-ghost)]", "text-octo-ivory"],
    };
    for (const [variant, want] of Object.entries(expected) as Array<[ButtonVariant, string[]]>) {
      const list = buttonClass(variant).split(/\s+/);
      expect(list, variant).toEqual(expect.arrayContaining([...want, "rounded-control"]));
      // Every casting but the ceremonial one is sans: serif is for what starts something.
      if (variant !== "ceremonial") expect(list, variant).not.toContain("font-serif");
      // Brass is the ceremonial CTA's alone (the focus ring aside).
      const skin = list.filter((c) => !c.startsWith("focus-visible:")).join(" ");
      if (variant !== "ceremonial") expect(skin, variant).not.toMatch(/brass/);
      expect(list.join(" "), variant).not.toMatch(/\bitalic\b|rounded-full/);
    }
  });

  it("renders a label, its icon and a key hint, and fires onClick", () => {
    const onClick = vi.fn();
    render(
      <Button variant="ink" icon={Plus} kbd="↵" onClick={onClick} tour="test-send">
        Send
      </Button>,
    );
    const btn = screen.getByRole("button", { name: /Send/ });
    expect(btn).toHaveAttribute("type", "button");
    expect(btn).toHaveAttribute("data-tour", "test-send");
    expect(btn).toHaveAttribute("data-variant", "ink");
    expect(btn.querySelector("svg")).toHaveAttribute("aria-hidden");
    expect(btn.querySelector("kbd")?.textContent).toBe("↵");
    fireEvent.click(btn);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("a disabled reason keeps it focusable, says why in its title and blocks the click", () => {
    const onClick = vi.fn();
    render(
      <Button variant="ceremonial" disabledReason="Write a brief first." onClick={onClick}>
        Begin the run
      </Button>,
    );
    const btn = screen.getByRole("button", { name: "Begin the run" });
    expect(btn).toHaveAttribute("aria-disabled", "true");
    expect(btn).toHaveAttribute("title", "Write a brief first.");
    expect(btn).not.toBeDisabled();
    fireEvent.click(btn);
    expect(onClick).not.toHaveBeenCalled();
    // Off, the ceremonial frame recedes to mute on a hairline, with no fill.
    expect(classes(btn)).toEqual(expect.arrayContaining(["text-octo-mute", "border-octo-hairline", "bg-transparent"]));
    expect(classes(btn)).not.toContain("bg-[var(--brass-ghost)]");
  });

  it("an everyday button that is off drops to 45% and loses its hover", () => {
    const list = buttonClass("ghost", true).split(/\s+/);
    expect(list).toContain("opacity-45");
    expect(list.some((c) => c.startsWith("hover:"))).toBe(false);
  });
});

describe("IconAction", () => {
  it("is named by its label, reports a toggle's state and fires onClick", () => {
    const onClick = vi.fn();
    render(<IconAction icon={Plus} label="Hide the Companion" pressed onClick={onClick} />);
    const btn = screen.getByRole("button", { name: "Hide the Companion" });
    expect(btn).toHaveAttribute("title", "Hide the Companion");
    expect(btn).toHaveAttribute("aria-pressed", "true");
    expect(classes(btn)).toEqual(expect.arrayContaining(["h-7", "w-7", "rounded-control", "text-octo-mute"]));
    fireEvent.click(btn);
    expect(onClick).toHaveBeenCalled();
  });

  it("with a disabled reason, keeps its name and says why", () => {
    const onClick = vi.fn();
    render(<IconAction icon={Plus} label="History" disabledReason="Offline." onClick={onClick} />);
    const btn = screen.getByRole("button", { name: "History" });
    expect(btn).toHaveAttribute("title", "Offline.");
    fireEvent.click(btn);
    expect(onClick).not.toHaveBeenCalled();
  });
});

describe("Chip", () => {
  it("is plain data on panel-2, mono, 6px, with no border", () => {
    render(<Chip icon={GitBranch} title="Branch">feat/checkout</Chip>);
    const chip = screen.getByText("feat/checkout");
    expect(chip.tagName).toBe("SPAN");
    expect(classes(chip)).toEqual(expect.arrayContaining(["bg-octo-panel-2", "font-mono", "text-[11px]", "rounded-control"]));
    expect(chip.className).not.toMatch(/\bborder\b|rounded-full/);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("acts only as a button, and then says what it does", () => {
    const onClick = vi.fn();
    render(
      <Chip title="Opens the pull request in the browser" onClick={onClick}>
        #128
      </Chip>,
    );
    const chip = screen.getByRole("button", { name: "#128" });
    expect(chip).toHaveAttribute("title", "Opens the pull request in the browser");
    fireEvent.click(chip);
    expect(onClick).toHaveBeenCalled();
  });
});

// The TogglePill retired for the Switch (#1352); the switch keeps its tests.
describe("Switch", () => {
  it("is a switch reflecting its state and toggling", () => {
    const onChange = vi.fn();
    render(<Switch checked={false} onChange={onChange} ariaLabel="Approval gate" />);
    const sw = screen.getByRole("switch", { name: "Approval gate" });
    expect(sw).toHaveAttribute("aria-checked", "false");
    fireEvent.click(sw);
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it("does nothing while disabled", () => {
    const onChange = vi.fn();
    render(<Switch checked={false} onChange={onChange} ariaLabel="Trailers" disabled />);
    const sw = screen.getByRole("switch", { name: "Trailers" });
    expect(sw).toBeDisabled();
    fireEvent.click(sw);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("rests on border-strong, the control's 3:1 boundary, and spends brass only while on", () => {
    const { rerender } = render(<Switch checked={false} onChange={() => {}} ariaLabel="Draft" />);
    const sw = screen.getByRole("switch", { name: "Draft" });
    expect(sw.className).toContain("border-octo-border-strong");
    expect(sw.className).not.toContain("brass-ghost");
    expect(sw.className).not.toContain("brass-dim");
    rerender(<Switch checked onChange={() => {}} ariaLabel="Draft" />);
    expect(sw.className).toContain("border-[var(--brass-dim)]");
  });
});

describe("Stepper", () => {
  it("clamps at min and steps value", () => {
    const onChange = vi.fn();
    render(<Stepper value={1} min={1} max={9} onChange={onChange} ariaLabel="Max loop-backs" />);
    const dec = screen.getByRole("button", { name: "Decrease" });
    expect(dec).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(dec);
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Increase" }));
    expect(onChange).toHaveBeenCalledWith(2);
    expect(screen.getByText("1")).toBeInTheDocument();
  });

  it("is a labelled group whose value is announced as it changes", () => {
    const { rerender } = render(<Stepper value={3} onChange={() => {}} ariaLabel="Font size" />);
    const group = screen.getByRole("group", { name: "Font size" });
    const value = group.querySelector("output")!;
    expect(value).toHaveAttribute("aria-live", "polite");
    expect(value).toHaveTextContent("3");
    rerender(<Stepper value={4} onChange={() => {}} ariaLabel="Font size" />);
    expect(value).toHaveTextContent("4");
  });

  it("sits on the control edge in the segmented tray, its steps lucide icons with titles", () => {
    render(<Stepper value={13} min={10} max={20} onChange={() => {}} ariaLabel="Editor font size" />);
    const group = screen.getByRole("group", { name: "Editor font size" });
    expect(group.className).toContain(SEGMENT_TRAY);
    expect(group.className).toContain("border-octo-border-strong");
    expect(group.className).not.toContain("border-octo-hairline");
    for (const name of ["Decrease", "Increase"]) {
      const button = screen.getByRole("button", { name });
      expect(button).toHaveAttribute("title", name);
      expect(button.querySelector("svg")).not.toBeNull();
      expect(button.textContent).toBe("");
      // A segment's 22px, so the tray is 28px like the small SegmentedControl.
      expect(button.className).toContain("h-[22px]");
    }
  });

  it("keeps the keyboard on a button that reaches its limit", () => {
    let v = 8;
    const { rerender } = render(<Stepper value={v} max={9} onChange={(n) => (v = n)} ariaLabel="Size" />);
    const inc = screen.getByRole("button", { name: "Increase" });
    inc.focus();
    fireEvent.click(inc);
    rerender(<Stepper value={v} max={9} onChange={(n) => (v = n)} ariaLabel="Size" />);
    expect(v).toBe(9);
    expect(inc).toHaveAttribute("aria-disabled", "true");
    expect(inc).not.toBeDisabled();
    expect(inc).toHaveFocus();
  });
});

describe("IconButton", () => {
  it("exposes its label and respects disabled", () => {
    const onClick = vi.fn();
    render(<IconButton label="Move up" onClick={onClick} disabled>x</IconButton>);
    const btn = screen.getByRole("button", { name: "Move up" });
    expect(btn).toBeDisabled();
    fireEvent.click(btn);
    expect(onClick).not.toHaveBeenCalled();
  });
});
