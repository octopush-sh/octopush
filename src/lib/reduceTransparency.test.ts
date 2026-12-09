import { describe, it, expect, vi, beforeEach } from "vitest";

const getReduceTransparency = vi.fn<() => Promise<boolean>>();
let changeHandler: ((reduce: boolean) => void) | null = null;
const unlisten = vi.fn();

vi.mock("./ipc", () => ({
  ipc: {
    getReduceTransparency: () => getReduceTransparency(),
    onReduceTransparencyChanged: (handler: (reduce: boolean) => void) => {
      changeHandler = handler;
      return Promise.resolve(unlisten);
    },
  },
}));

const { REDUCE_TRANSPARENCY_ATTR, applyReduceTransparency, followReduceTransparency } = await import(
  "./reduceTransparency"
);

/** Let the mocked IPC promises settle. */
const settle = () => new Promise((r) => setTimeout(r, 0));

/** The stylesheet without comments. Vitest blanks CSS imports, so read the file. */
async function stylesheet(): Promise<string> {
  // @ts-expect-error node:fs is untyped in this project
  const fs = await import("node:fs");
  return (fs.readFileSync("src/styles.css", "utf8") as string).replace(/\/\*[\s\S]*?\*\//g, "");
}

/** The declarations of the first rule whose selector is exactly `selector`. */
function declarations(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return css.match(new RegExp(`(?:^|[\\s}])${escaped}\\s*\\{([^}]*)\\}`))?.[1] ?? "";
}

describe("Reduce transparency → <html> attribute (#1355)", () => {
  beforeEach(() => {
    document.documentElement.removeAttribute(REDUCE_TRANSPARENCY_ATTR);
    getReduceTransparency.mockReset();
    unlisten.mockReset();
    changeHandler = null;
  });

  it("sets the attribute while the setting is on and removes it when off", () => {
    const root = document.documentElement;
    applyReduceTransparency(root, true);
    expect(root.matches("html[data-reduce-transparency]")).toBe(true);
    applyReduceTransparency(root, false);
    expect(root.hasAttribute(REDUCE_TRANSPARENCY_ATTR)).toBe(false);
  });

  it("starts from the core's value, then follows every change", async () => {
    getReduceTransparency.mockResolvedValue(true);
    const stop = followReduceTransparency();
    await settle();
    expect(document.documentElement.hasAttribute(REDUCE_TRANSPARENCY_ATTR)).toBe(true);

    changeHandler?.(false);
    expect(document.documentElement.hasAttribute(REDUCE_TRANSPARENCY_ATTR)).toBe(false);
    changeHandler?.(true);
    expect(document.documentElement.hasAttribute(REDUCE_TRANSPARENCY_ATTR)).toBe(true);

    stop();
    await settle();
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it("lets a change that lands before the first read win", async () => {
    let answer: (reduce: boolean) => void = () => {};
    getReduceTransparency.mockReturnValue(new Promise((r) => (answer = r)));
    followReduceTransparency();
    changeHandler?.(true);
    answer(false); // a read taken before the change
    await settle();
    expect(document.documentElement.hasAttribute(REDUCE_TRANSPARENCY_ATTR)).toBe(true);
  });

  it("stays off outside the app, where there is no core to ask", async () => {
    getReduceTransparency.mockRejectedValue(new Error("no core"));
    followReduceTransparency();
    await settle();
    expect(document.documentElement.hasAttribute(REDUCE_TRANSPARENCY_ATTR)).toBe(false);
  });
});

describe("the attribute's style: no blur, a denser scrim", () => {
  it("drops the scrim's backdrop blur and uses --scrim-dense", async () => {
    const rule = declarations(await stylesheet(), "html[data-reduce-transparency] .octo-scrim");
    expect(rule).toMatch(/(?:^|;)\s*backdrop-filter:\s*none/);
    expect(rule).toMatch(/-webkit-backdrop-filter:\s*none/);
    expect(rule).toMatch(/background:\s*var\(--scrim-dense\)/);
  });

  it("reaches a sheet's scrim only while the attribute is set", () => {
    // Its specificity, (0,2,1), also beats the reduced-motion rule's
    // `.octo-scrim`, (0,1,0), whatever order the two come in.
    const scrim = document.createElement("div");
    scrim.className = "octo-scrim";
    document.body.appendChild(scrim);
    document.documentElement.setAttribute(REDUCE_TRANSPARENCY_ATTR, "");
    expect(scrim.matches("html[data-reduce-transparency] .octo-scrim")).toBe(true);
    document.documentElement.removeAttribute(REDUCE_TRANSPARENCY_ATTR);
    expect(scrim.matches("html[data-reduce-transparency] .octo-scrim")).toBe(false);
    scrim.remove();
  });

  it("gives --scrim-dense a first-paint value next to --scrim", async () => {
    const css = await stylesheet();
    expect(css).toMatch(/--scrim:\s*rgba\([^)]*\);\s*--scrim-dense:\s*rgba\(12, 10, 8, 0\.8\);/);
  });

  it("keeps the media query for engines that support it", async () => {
    const css = await stylesheet();
    expect(css).toMatch(
      /@media \(prefers-reduced-transparency: reduce\)\s*\{\s*\.octo-scrim\s*\{[^}]*backdrop-filter:\s*none[^}]*background:\s*var\(--scrim-dense\)/,
    );
  });
});
