import { describe, it, expect, vi } from "vitest";
import { remeasureCells, remeasureOnFontLoad, type FontLoader } from "./xtermFontLoad";

/** A terminal's options that log every size xterm is given. */
function fakeTerm(log: string[], size = 13) {
  const options = { fontFamily: '"JetBrains Mono", monospace' } as { fontFamily: string; fontSize?: number };
  Object.defineProperty(options, "fontSize", {
    get: () => size,
    set: (v: number) => {
      log.push(`size ${v}`);
      size = v;
    },
    enumerable: true,
  });
  return { options };
}

/** A font loader whose load the test settles by hand. */
function deferredFonts() {
  let resolve!: () => void;
  let reject!: (e: unknown) => void;
  const load = vi.fn(
    () =>
      new Promise<void>((res, rej) => {
        resolve = res;
        reject = rej;
      }),
  );
  return { fonts: { load } as FontLoader, load, resolve: () => resolve(), reject: (e: unknown) => reject(e) };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe("remeasureCells", () => {
  it("steps the size and back, so xterm measures twice and lands on the real size", () => {
    const log: string[] = [];
    const term = fakeTerm(log, 12.5);
    remeasureCells(term);
    expect(log).toEqual(["size 13.5", "size 12.5"]);
    expect(term.options.fontSize).toBe(12.5);
  });
});

describe("remeasureOnFontLoad", () => {
  it("loads the face the terminal draws in, at its size", () => {
    const { fonts, load } = deferredFonts();
    remeasureOnFontLoad(fakeTerm([]), () => {}, { fonts });
    expect(load).toHaveBeenCalledWith('13px "JetBrains Mono", monospace');
  });

  it("once it has loaded: applies what depends on the face, re-measures, then refits, in that order", async () => {
    const log: string[] = [];
    const { fonts, resolve } = deferredFonts();
    remeasureOnFontLoad(fakeTerm(log), () => log.push("refit"), { fonts, apply: () => log.push("apply") });
    await settle();
    expect(log).toEqual([]);
    resolve();
    await settle();
    expect(log).toEqual(["apply", "size 14", "size 13", "refit"]);
  });

  it("changes nothing and throws nothing when the face fails to load", async () => {
    const log: string[] = [];
    const { fonts, reject } = deferredFonts();
    const refit = vi.fn();
    remeasureOnFontLoad(fakeTerm(log), refit, { fonts });
    reject(new Error("network"));
    await settle();
    expect(log).toEqual([]);
    expect(refit).not.toHaveBeenCalled();
  });

  it("does nothing once cancelled: a terminal that went away before the face arrived", async () => {
    const log: string[] = [];
    const { fonts, resolve } = deferredFonts();
    const refit = vi.fn();
    const cancel = remeasureOnFontLoad(fakeTerm(log), refit, { fonts });
    cancel();
    resolve();
    await settle();
    expect(log).toEqual([]);
    expect(refit).not.toHaveBeenCalled();
  });

  it("does nothing where the page has no font loading API", () => {
    const refit = vi.fn();
    const cancel = remeasureOnFontLoad(fakeTerm([]), refit);
    expect(() => cancel()).not.toThrow();
    expect(refit).not.toHaveBeenCalled();
  });
});
