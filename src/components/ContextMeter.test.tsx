/**
 * The context meter shared by Talk's Conversation section and Run's Context
 * section: one figure, one bar, two thresholds.
 */
import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import {
  CLAUDE_CODE_COMPACT_BUFFER,
  ContextMeter,
  compactCaption,
  compactTrigger,
  contextTone,
} from "./ContextMeter";

describe("contextTone", () => {
  it("is calm below 80%, warns from 80% and turns rouge from 95%", () => {
    expect(contextTone(148_000, 1_000_000).pct).toBeCloseTo(14.8);
    expect(contextTone(148_000, 1_000_000).tone).toBe("ok");
    expect(contextTone(799_999, 1_000_000).tone).toBe("ok");
    expect(contextTone(800_000, 1_000_000).tone).toBe("warning");
    expect(contextTone(949_999, 1_000_000).tone).toBe("warning");
    expect(contextTone(950_000, 1_000_000).tone).toBe("rouge");
  });

  it("caps at 100% and treats an unknown window as empty", () => {
    expect(contextTone(300_000, 200_000)).toEqual({ pct: 100, tone: "rouge" });
    expect(contextTone(50_000, 0)).toEqual({ pct: 0, tone: "ok" });
  });

  it("with a compaction point short of the window, measures the thresholds against it (#1422)", () => {
    expect(contextTone(319_999, 1_000_000, 400_000).pct).toBeCloseTo(32);
    expect(contextTone(319_999, 1_000_000, 400_000).tone).toBe("ok");
    expect(contextTone(320_000, 1_000_000, 400_000).tone).toBe("warning");
    expect(contextTone(379_999, 1_000_000, 400_000).tone).toBe("warning");
    expect(contextTone(380_000, 1_000_000, 400_000).tone).toBe("rouge");
    // At or past the window's end, or unknown, the window decides.
    expect(contextTone(380_000, 1_000_000, 1_000_000).tone).toBe("ok");
    expect(contextTone(180_000, 200_000, 400_000).tone).toBe("warning");
    expect(contextTone(380_000, 1_000_000, null).tone).toBe("ok");
    expect(contextTone(50_000, 0, 400_000)).toEqual({ pct: 0, tone: "ok" });
  });

  it("for a Claude Code session, measures the thresholds against where compaction triggers (#1448)", () => {
    expect(CLAUDE_CODE_COMPACT_BUFFER).toBe(33_000);
    // Near 400k it compacts at about 367K: amber from 293.6K, rouge from
    // 348.65K, so rouge comes before the compaction, not after it.
    const near400k = (used: number) => contextTone(used, 1_000_000, 400_000, true);
    expect(near400k(293_599).tone).toBe("ok");
    expect(near400k(293_600).tone).toBe("warning");
    expect(near400k(348_649).tone).toBe("warning");
    expect(near400k(348_650).tone).toBe("rouge");
    expect(near400k(366_000).tone).toBe("rouge");
    // The share stays the window's.
    expect(near400k(348_650).pct).toBeCloseTo(34.865);
    // A window it compacts in at its end: 200K compacts near 167K.
    const at200k = (used: number) => contextTone(used, 200_000, null, true);
    expect(at200k(133_599).tone).toBe("ok");
    expect(at200k(133_600).tone).toBe("warning");
    expect(at200k(158_649).tone).toBe("warning");
    expect(at200k(158_650).tone).toBe("rouge");
    expect(at200k(158_650).pct).toBeCloseTo(79.325);
    // A point at the window's end is the window, less the same buffer.
    expect(contextTone(773_600, 1_000_000, 1_000_000, true).tone).toBe("warning");
    // Without `claudeCode` (Talk's engine never compacts) the window decides.
    expect(contextTone(158_650, 200_000).tone).toBe("ok");
    expect(contextTone(50_000, 0, null, true)).toEqual({ pct: 0, tone: "ok" });
  });
});

describe("compactTrigger", () => {
  it("is the point less the buffer, and never below nothing", () => {
    expect(compactTrigger(400_000)).toBe(367_000);
    expect(compactTrigger(1_000_000)).toBe(967_000);
    expect(compactTrigger(200_000)).toBe(167_000);
    expect(compactTrigger(20_000)).toBe(20_000);
    expect(compactTrigger(0)).toBe(0);
  });
});

describe("compactCaption", () => {
  it("says compacts when certain and may compact while it rolls out", () => {
    expect(compactCaption(400_000, true)).toBe("compacts near 400k");
    expect(compactCaption(400_000, false)).toBe("may compact near 400k");
  });
});

describe("ContextMeter", () => {
  it("formats both counts with the shared context formatter", () => {
    render(<ContextMeter used={148_000} limit={1_000_000} testId="m" />);
    expect(screen.getByTestId("m")).toHaveTextContent("148k / 1M");
    expect(screen.getByTestId("m")).not.toHaveTextContent("%");
  });

  it("with a label, the figure takes the tone (Talk's row)", () => {
    render(<ContextMeter label="context" used={190_000} limit={200_000} testId="m" />);
    const meter = screen.getByTestId("m");
    expect(meter).toHaveTextContent("context");
    expect(meter).toHaveAttribute("data-tone", "rouge");
    expect(screen.getByText("190k / 200k").style.color).toBe("var(--color-octo-rouge)");
  });

  it("without a label, the figure stays ivory and only the bar carries the tone", () => {
    render(<ContextMeter used={170_000} limit={200_000} testId="m" />);
    const figure = screen.getByText("170k / 200k");
    expect(figure.className).toContain("text-octo-ivory");
    expect(figure.style.color).toBe("");
    const fill = screen.getByTestId("m").querySelector<HTMLElement>("[style*='width']")!;
    expect(fill.style.background).toBe("var(--color-octo-warning)");
    expect(fill.style.width).toBe("85%");
  });

  it("with no known window, shows the prompt's size alone and no bar", () => {
    render(<ContextMeter used={148_000} limit={null} testId="m" />);
    const meter = screen.getByTestId("m");
    expect(meter).toHaveTextContent("148k");
    expect(meter).not.toHaveTextContent("/");
    expect(meter.querySelector("[style*='width']")).toBeNull();
  });

  it("draws a hairline tick where Claude Code compacts, tones against it and says so (#1422)", () => {
    const { rerender } = render(
      <ContextMeter used={330_000} limit={1_000_000} compactAt={400_000} compactCertain testId="m" />,
    );
    const meter = screen.getByTestId("m");
    const tick = meter.querySelector<HTMLElement>("[data-compact-tick]")!;
    expect(tick).not.toBeNull();
    expect(tick.style.left).toBe("40%");
    expect(meter).toHaveAttribute("data-tone", "warning");
    expect(meter.querySelector("[data-compact-caption]")).toHaveTextContent("compacts near 400k");
    // The bar's width stays the window's share.
    expect(meter.querySelector<HTMLElement>("[style*='width']")!.style.width).toBe("33%");

    rerender(<ContextMeter used={385_000} limit={1_000_000} compactAt={400_000} compactCertain={false} testId="m" />);
    expect(screen.getByTestId("m")).toHaveAttribute("data-tone", "rouge");
    expect(screen.getByTestId("m").querySelector("[data-compact-caption]")).toHaveTextContent("may compact near 400k");
  });

  it("draws no tick or caption without a compaction point short of a known window", () => {
    const { rerender } = render(<ContextMeter used={330_000} limit={1_000_000} testId="m" />);
    const none = () => {
      const meter = screen.getByTestId("m");
      expect(meter.querySelector("[data-compact-tick]")).toBeNull();
      expect(meter.querySelector("[data-compact-caption]")).toBeNull();
    };
    none();
    expect(screen.getByTestId("m")).toHaveAttribute("data-tone", "ok");
    rerender(<ContextMeter used={150_000} limit={200_000} compactAt={400_000} compactCertain testId="m" />);
    none();
    rerender(<ContextMeter used={150_000} limit={null} compactAt={400_000} compactCertain testId="m" />);
    none();
  });

  it("for a Claude Code session, tones against where compaction triggers and keeps the caption's point (#1448)", () => {
    const { rerender } = render(<ContextMeter used={350_000} limit={1_000_000} compactAt={400_000} testId="m" />);
    expect(screen.getByTestId("m")).toHaveAttribute("data-tone", "warning");
    rerender(<ContextMeter used={350_000} limit={1_000_000} compactAt={400_000} claudeCode testId="m" />);
    const meter = screen.getByTestId("m");
    expect(meter).toHaveAttribute("data-tone", "rouge");
    // The caption says "near 400k", never the approximate trigger.
    expect(meter.querySelector("[data-compact-caption]")).toHaveTextContent(/^may compact near 400k$/);
    expect(meter.querySelector<HTMLElement>("[data-compact-tick]")!.style.left).toBe("40%");
    expect(meter.querySelector<HTMLElement>("[style*='width']")!.style.width).toBe("35%");
  });
});
