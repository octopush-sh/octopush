/**
 * XtermSurface (Talk's process views) and the bundled face: once JetBrains
 * Mono has loaded, xterm measures its cell again and the surface refits.
 * xterm needs a canvas jsdom lacks, so it is mocked as in TerminalPane.test.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, act } from "@testing-library/react";

const hoisted = vi.hoisted(() => ({
  log: [] as string[],
  fit: null as null | { fit: ReturnType<typeof vi.fn> },
}));

vi.mock("@xterm/xterm", () => {
  class Terminal {
    private size = 12;
    options: Record<string, unknown> = {};
    rows = 24;
    cols = 80;
    constructor(opts: Record<string, unknown>) {
      Object.assign(this.options, opts);
      this.size = opts.fontSize as number;
      Object.defineProperty(this.options, "fontSize", {
        get: () => this.size,
        set: (v: number) => {
          hoisted.log.push(`size ${v}`);
          this.size = v;
        },
      });
    }
    loadAddon = vi.fn();
    open = vi.fn();
    onData = vi.fn(() => ({ dispose: vi.fn() }));
    attachCustomKeyEventHandler = vi.fn();
    write = vi.fn();
    input = vi.fn();
    dispose = vi.fn();
  }
  return { Terminal };
});

vi.mock("@xterm/addon-fit", () => {
  class FitAddon {
    fit = vi.fn(() => hoisted.log.push("fit"));
    constructor() {
      hoisted.fit = this;
    }
  }
  return { FitAddon };
});

class ResizeObserverMock {
  observe = vi.fn();
  disconnect = vi.fn();
}
Object.defineProperty(globalThis, "ResizeObserver", { writable: true, configurable: true, value: ResizeObserverMock });

const { XtermSurface } = await import("./XtermSurface");

function deferredFonts() {
  const d = { resolve: () => {}, reject: (_e: unknown) => {} };
  const load = vi.fn(
    (_font: string) =>
      new Promise<void>((res, rej) => {
        d.resolve = res;
        d.reject = rej;
      }),
  );
  Object.defineProperty(document, "fonts", { configurable: true, value: { load } });
  return { load, d };
}

const spies = () => [
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(600),
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(300),
];

afterEach(() => {
  hoisted.log.length = 0;
  delete (document as unknown as { fonts?: unknown }).fonts;
  vi.restoreAllMocks();
});

describe("XtermSurface — the bundled face", () => {
  it("re-measures its cell once the face has loaded, then refits", async () => {
    spies();
    const { load, d } = deferredFonts();
    render(<XtermSurface output={null} sessionKey="s1" />);
    expect(load).toHaveBeenCalledWith(expect.stringMatching(/^12px .*"JetBrains Mono"/));
    hoisted.log.length = 0; // the first fit, on mount
    await act(async () => {
      d.resolve();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(hoisted.log).toEqual(["size 13", "size 12", "fit"]);
  });

  it("does nothing if it unmounts first, or if the face fails to load", async () => {
    spies();
    const first = deferredFonts();
    const { unmount } = render(<XtermSurface output={null} sessionKey="s2" />);
    hoisted.log.length = 0;
    unmount();
    await act(async () => {
      first.d.resolve();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(hoisted.log).toEqual([]);

    const second = deferredFonts();
    render(<XtermSurface output={null} sessionKey="s3" />);
    hoisted.log.length = 0;
    await act(async () => {
      second.d.reject(new Error("network"));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(hoisted.log).toEqual([]);
  });
});
