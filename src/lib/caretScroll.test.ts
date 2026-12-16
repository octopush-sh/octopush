import { describe, it, expect } from "vitest";
import { scrollTopForCaret } from "./caretScroll";

const view = (scrollTop: number) => ({ scrollTop, clientHeight: 200, padTop: 14, padBottom: 6 });

describe("scrollTopForCaret", () => {
  it("leaves a caret already in view where it is", () => {
    expect(scrollTopForCaret({ top: 100, bottom: 121 }, view(0))).toBe(0);
    expect(scrollTopForCaret({ top: 300, bottom: 321 }, view(200))).toBe(200);
  });

  it("scrolls up to show a caret above the view, its padding with it", () => {
    expect(scrollTopForCaret({ top: 14, bottom: 35 }, view(300))).toBe(0);
    expect(scrollTopForCaret({ top: 140, bottom: 161 }, view(300))).toBe(126);
  });

  it("scrolls down the least that shows a caret below the view whole", () => {
    expect(scrollTopForCaret({ top: 500, bottom: 521 }, view(0))).toBe(521 + 6 - 200);
  });

  it("only scrolls up in a field that isn't laid out yet", () => {
    const flat = { scrollTop: 40, clientHeight: 0, padTop: 0, padBottom: 0 };
    expect(scrollTopForCaret({ top: 0, bottom: 24 }, flat)).toBe(0);
    expect(scrollTopForCaret({ top: 60, bottom: 84 }, flat)).toBe(40);
  });
});
