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

/** Every rule with no rule nested in it, an at-rule's inner rules included. */
function innermostRules(css: string): { selector: string; body: string }[] {
  return [...css.matchAll(/([^{};]+)\{([^{}]*)\}/g)].map((m) => ({ selector: m[1].trim(), body: m[2] }));
}

/** [ids, classes + attributes + pseudo-classes, types] of a plain selector. */
function specificity(selector: string): [number, number, number] {
  const ids = selector.match(/#[\w-]+/g)?.length ?? 0;
  const classes = selector.match(/\.[\w-]+|\[[^\]]*\]|:(?!:)[\w-]+/g)?.length ?? 0;
  const types = selector
    .replace(/\[[^\]]*\]/g, " ")
    .split(/[\s>+~]+/)
    .filter((part) => /^[a-z]/i.test(part)).length;
  return [ids, classes, types];
}

function compareSpecificity(a: [number, number, number], b: [number, number, number]): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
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

  it("ignores a change that lands after it was stopped", async () => {
    getReduceTransparency.mockResolvedValue(false);
    const stop = followReduceTransparency();
    await settle();
    stop();
    changeHandler?.(true);
    expect(document.documentElement.hasAttribute(REDUCE_TRANSPARENCY_ATTR)).toBe(false);
  });

  it("ignores a first read that answers after it was stopped", async () => {
    let answer: (reduce: boolean) => void = () => {};
    getReduceTransparency.mockReturnValue(new Promise((r) => (answer = r)));
    const stop = followReduceTransparency();
    stop();
    answer(true);
    await settle();
    expect(document.documentElement.hasAttribute(REDUCE_TRANSPARENCY_ATTR)).toBe(false);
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

  it("reaches a sheet's scrim only while the attribute is set, over the blur", async () => {
    const rules = innermostRules(await stylesheet());
    const drop = rules.find((r) => r.selector.includes(REDUCE_TRANSPARENCY_ATTR) && /backdrop-filter:\s*none/.test(r.body));
    const blur = rules.find((r) => /\.octo-scrim\b/.test(r.selector) && /backdrop-filter:\s*blur\(/.test(r.body));
    expect(drop).toBeDefined();
    expect(blur).toBeDefined();

    const scrim = document.createElement("div");
    scrim.className = "octo-scrim";
    document.body.appendChild(scrim);
    document.documentElement.setAttribute(REDUCE_TRANSPARENCY_ATTR, "");
    expect(scrim.matches(drop!.selector)).toBe(true);
    document.documentElement.removeAttribute(REDUCE_TRANSPARENCY_ATTR);
    expect(scrim.matches(drop!.selector)).toBe(false);
    scrim.remove();

    // More specific than the reduced-motion blur, so it wins whatever order
    // the two rules come in.
    expect(compareSpecificity(specificity(drop!.selector), specificity(blur!.selector))).toBeGreaterThan(0);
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
