// The padding inside a session's pane and the FitAddon (terminal polish):
// xterm opens in an unpadded `.xterm-host`, and the density's padding sits on
// its parent, `.xterm-container`. These tests hold why, against the real
// FitAddon: it sizes the terminal from the computed height and width of the
// element xterm opens in, and subtracts only `.xterm`'s own padding.
import { describe, it, expect, vi, afterEach } from "vitest";
import { FitAddon } from "@xterm/addon-fit";
import type { Terminal } from "@xterm/xterm";

const CELL = { width: 8, height: 19 };
const SCROLLBAR = 14; // xterm's default gutter, kept clear of text

/** A terminal as the FitAddon sees it: its element inside `parent`. */
function fakeTerminal(parent: HTMLElement) {
  const element = document.createElement("div");
  parent.appendChild(element);
  return {
    element,
    options: { scrollback: 10000, overviewRuler: {} },
    _core: { _renderService: { dimensions: { css: { cell: CELL } } } },
  } as unknown as Terminal;
}

/** getComputedStyle as a browser answers it: `height`/`width` are the
 *  element's used size (its border box, for `box-sizing: border-box`). */
function computed(map: Map<Element, { height: number; width: number; padding?: number }>) {
  const real = window.getComputedStyle;
  return vi.spyOn(window, "getComputedStyle").mockImplementation((el: Element) => {
    const box = map.get(el);
    if (!box) return real(el);
    const pad = `${box.padding ?? 0}px`;
    const values: Record<string, string> = {
      height: `${box.height}px`,
      width: `${box.width}px`,
      "padding-top": pad,
      "padding-bottom": pad,
      "padding-left": pad,
      "padding-right": pad,
    };
    return { getPropertyValue: (k: string) => values[k] ?? "" } as unknown as CSSStyleDeclaration;
  });
}

afterEach(() => vi.restoreAllMocks());

describe("padding with fit", () => {
  it("fits exactly the rows and columns of the host, which is the padded box's content", () => {
    // A 700 × 900 pane at the comfortable density (12px / 18px): the host is
    // what is left inside the padding.
    const host = document.createElement("div");
    const term = fakeTerminal(host);
    computed(new Map<Element, { height: number; width: number }>([[host, { height: 700 - 24, width: 900 - 27 }], [term.element!, { height: 0, width: 0 }]]));
    const fit = new FitAddon();
    fit.activate(term);
    expect(fit.proposeDimensions()).toEqual({
      rows: Math.floor(676 / CELL.height),
      cols: Math.floor((873 - SCROLLBAR) / CELL.width),
    });
    // Every row it proposes is drawn inside the host: none is clipped.
    expect(fit.proposeDimensions()!.rows * CELL.height).toBeLessThanOrEqual(676);
  });

  it("would overcount if xterm opened in the padded box itself, the way it used to", () => {
    // The padded box's computed height is its border box: the padding counts
    // as room for rows, and the last row falls under the padding.
    const padded = document.createElement("div");
    const term = fakeTerminal(padded);
    computed(new Map<Element, { height: number; width: number }>([[padded, { height: 700, width: 900 }], [term.element!, { height: 0, width: 0 }]]));
    const fit = new FitAddon();
    fit.activate(term);
    const rows = fit.proposeDimensions()!.rows;
    expect(rows * CELL.height).toBeGreaterThan(700 - 24);
  });

  it("keeps the padding off the host in the stylesheet, and on its parent", async () => {
    // @ts-expect-error node:fs is untyped in this project
    const fs = await import("node:fs");
    const css: string = fs.readFileSync("src/styles.css", "utf8");
    const rule = (selector: string) => css.match(new RegExp(`\\n${selector.replace(/[.[\]"=]/g, "\\$&")} \\{([^}]*)\\}`))?.[1] ?? "";
    expect(rule(".xterm-host")).toMatch(/padding:\s*0;/);
    expect(rule(".xterm-host")).toMatch(/height:\s*100%;/);
    expect(rule(".xterm-container")).toMatch(/padding:\s*var\(--terminal-pad-y\)/);
    // One pair of tokens per density.
    for (const d of ["compact", "comfortable", "roomy"]) {
      expect(css).toContain(`.octo-terminal${d === "comfortable" ? "" : `[data-density="${d}"]`} {`);
    }
  });
});
