import { describe, it, expect } from "vitest";
import {
  COMPOSER_MIN_PX,
  autoCap,
  clampManual,
  isExpandChord,
  isRoomHeight,
  manualMax,
  resizeStep,
  roomHeight,
  sharePercent,
  sheetSize,
} from "./composerRoom";

const chord = (over: Partial<KeyboardEvent> = {}) =>
  ({ metaKey: true, ctrlKey: false, altKey: true, shiftKey: false, repeat: false, key: "Dead", code: "KeyE", ...over }) as KeyboardEvent;

describe("composerRoom (#1714)", () => {
  it("fits the draft from one line to 45% of the canvas", () => {
    expect(COMPOSER_MIN_PX).toBe(52);
    expect(autoCap(1000)).toBe(450);
    expect(roomHeight({ content: 20, manual: null, canvasH: 1000 })).toBe(52);
    expect(roomHeight({ content: 200, manual: null, canvasH: 1000 })).toBe(200);
    expect(roomHeight({ content: 2000, manual: null, canvasH: 1000 })).toBe(450);
    // A canvas too short for a line still gives the draft one.
    expect(autoCap(60)).toBe(52);
  });

  it("holds a chosen height between one line and 70% of the canvas, whatever the text", () => {
    expect(manualMax(1000)).toBe(700);
    expect(clampManual(10, 1000)).toBe(52);
    expect(clampManual(5000, 1000)).toBe(700);
    expect(roomHeight({ content: 2000, manual: 300, canvasH: 1000 })).toBe(300);
    expect(roomHeight({ content: 20, manual: 300, canvasH: 1000 })).toBe(300);
    expect(roomHeight({ content: 20, manual: 900, canvasH: 1000 })).toBe(700);
  });

  it("opens a brief at least as tall as fitting it, over a smaller chosen height", () => {
    expect(roomHeight({ content: 2000, manual: 100, canvasH: 1000, brief: true })).toBe(450);
    expect(roomHeight({ content: 200, manual: 100, canvasH: 1000, brief: true })).toBe(200);
    expect(roomHeight({ content: 2000, manual: 600, canvasH: 1000, brief: true })).toBe(600);
  });

  it("steps 5% of the canvas, 1% with ⇧; reads in whole percent", () => {
    expect(resizeStep(1000, false)).toBe(50);
    expect(resizeStep(1000, true)).toBe(10);
    expect(sharePercent(450, 1000)).toBe(45);
    expect(sharePercent(52, 0)).toBe(0);
  });

  it("sizes the sheet at the canvas's width and 85% of its height, inside the window", () => {
    expect(sheetSize({ w: 900, h: 1000 }, { w: 1400, h: 1100 })).toEqual({ w: 900, h: 850 });
    expect(sheetSize({ w: 1600, h: 1000 }, { w: 1200, h: 800 })).toEqual({ w: 1152, h: 752 });
  });

  it("keeps only heights", () => {
    expect(isRoomHeight(300)).toBe(true);
    expect(isRoomHeight(10)).toBe(false);
    expect(isRoomHeight("300")).toBe(false);
    expect(isRoomHeight(Number.NaN)).toBe(false);
    expect(isRoomHeight(Number.POSITIVE_INFINITY)).toBe(false);
  });

  it("reads ⌘⌥E by its physical key, never a repeat, never ⌘⇧E or ⌃", () => {
    expect(isExpandChord(chord())).toBe(true);
    expect(isExpandChord(chord({ key: "e", code: "" }))).toBe(true);
    expect(isExpandChord(chord({ repeat: true }))).toBe(false);
    expect(isExpandChord(chord({ altKey: false, shiftKey: true, key: "E" }))).toBe(false);
    expect(isExpandChord(chord({ ctrlKey: true }))).toBe(false);
    expect(isExpandChord(chord({ metaKey: false }))).toBe(false);
    expect(isExpandChord(chord({ code: "KeyP", key: "π" }))).toBe(false);
  });
});
