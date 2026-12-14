import { describe, it, expect, vi } from "vitest";
import {
  activatePathLink,
  activateWebLink,
  expandHome,
  findPathLinks,
  pathLinksAt,
  WRAP_WINDOW_ROWS,
  type LinkBuffer,
  type LinkBufferLine,
} from "./terminalPathLinks";

/** The paths found in `text`, as printed (suffix included). */
const texts = (text: string) => findPathLinks(text).map((l) => l.text);

describe("findPathLinks", () => {
  it("matches an absolute path with a hidden folder from its root", () => {
    const text = "PNG, ready to upload: /Users/sample/.octopush/projects/sample/docs/shots/a.png";
    const [link] = findPathLinks(text);
    expect(link.path).toBe("/Users/sample/.octopush/projects/sample/docs/shots/a.png");
    expect(link.start).toBe(text.indexOf("/Users"));
    expect(link.end).toBe(text.length);
    expect(findPathLinks(text)).toHaveLength(1);
  });

  it("treats hidden segments as ordinary segments", () => {
    expect(texts("see .github/workflows/ci.yml and /tmp/x/.claude/settings.json")).toEqual([
      ".github/workflows/ci.yml",
      "/tmp/x/.claude/settings.json",
    ]);
  });

  it("matches a plain absolute path", () => {
    expect(texts("wrote /tmp/sample/out/report.md")).toEqual(["/tmp/sample/out/report.md"]);
    expect(texts("/a.js")).toEqual(["/a.js"]);
  });

  it("matches a path in the home folder, with the tilde", () => {
    const [link] = findPathLinks("saved to ~/.octopush/projects/sample/notes.md.");
    expect(link.path).toBe("~/.octopush/projects/sample/notes.md");
  });

  it("matches relative ./, ../ and bare paths", () => {
    expect(texts("./src/main.ts ../lib/a.rs src/components/App.tsx ./a.go")).toEqual([
      "./src/main.ts",
      "../lib/a.rs",
      "src/components/App.tsx",
      "./a.go",
    ]);
    expect(texts("../../pkg/@scope/x/index.d.ts")).toEqual(["../../pkg/@scope/x/index.d.ts"]);
  });

  it("does not match a bare file name or a directory", () => {
    expect(texts("edit main.ts in src/components and /usr/bin/env")).toEqual([]);
  });

  it("reads a :line and a :line:col suffix", () => {
    const [a, b] = findPathLinks("src/a.ts:12:3 error, /tmp/sample/b.rs:40 warning");
    expect(a).toMatchObject({ text: "src/a.ts:12:3", path: "src/a.ts", line: 12, col: 3 });
    expect(b).toMatchObject({ text: "/tmp/sample/b.rs:40", path: "/tmp/sample/b.rs", line: 40 });
    expect(b.col).toBeUndefined();
  });

  it("keeps the line when a range or text follows it", () => {
    expect(findPathLinks("src/a.ts:12-20")[0]).toMatchObject({ path: "src/a.ts", line: 12 });
  });

  it("never matches inside a URL", () => {
    expect(texts("https://example.com/sample/blob/main/src/a.ts")).toEqual([]);
    expect(texts("file:///Users/sample/a.ts")).toEqual([]);
    expect(texts("http://localhost:5173/?file=src/a.ts")).toEqual([]);
    // A path beside a URL still is one.
    expect(texts("https://example.com/x.js and src/a.ts")).toEqual(["src/a.ts"]);
  });

  it("never matches inside a URL glued to what comes before it", () => {
    expect(texts("1.https://x.com/?file=src/a.ts")).toEqual([]);
    expect(texts("x-https://x.com/?file=src/a.ts")).toEqual([]);
    expect(texts("a+http://x.com/?file=src/a.ts")).toEqual([]);
    expect(texts("v1.2.https://x.com/?file=src/a.ts")).toEqual([]);
    expect(texts("(https://x.com/?file=src/a.ts) src/b.ts")).toEqual(["src/b.ts"]);
  });

  it("excludes trailing punctuation", () => {
    expect(texts("open /tmp/sample/a.png.")).toEqual(["/tmp/sample/a.png"]);
    expect(texts("src/a.ts, src/b.ts;")).toEqual(["src/a.ts", "src/b.ts"]);
    expect(texts("(see src/a.ts)")).toEqual(["src/a.ts"]);
    expect(texts("`src/a.ts`")).toEqual(["src/a.ts"]);
    expect(texts('"/tmp/sample/a.ts"')).toEqual(["/tmp/sample/a.ts"]);
    expect(texts("src/a.ts:12.")).toEqual(["src/a.ts:12"]);
    expect(texts("src/a.ts...")).toEqual(["src/a.ts"]);
  });

  it("does not cut a name short into a link", () => {
    expect(texts("dir/a.png_old dir/a.verylongextension")).toEqual([]);
  });

  it("links an @-mention's path without the @", () => {
    const [link] = findPathLinks("look at @src/lib/ipc.ts please");
    expect(link.path).toBe("src/lib/ipc.ts");
  });

  it("matches paths with letters outside ASCII", () => {
    expect(texts("docs/año/señal.md")).toEqual(["docs/año/señal.md"]);
  });

  it("stays linear on long runs that almost read as a URL or a path", () => {
    // A `\b` before the URL scheme made `a.a.a…` quadratic (~0.4s at 40k).
    for (const text of [
      "a.".repeat(20_000),
      "1.".repeat(20_000),
      "a-".repeat(20_000),
      "a/".repeat(20_000),
      "a:".repeat(20_000),
      "a:/".repeat(15_000),
      `/${"a".repeat(40_000)}`,
    ]) {
      const t0 = performance.now();
      findPathLinks(text);
      expect(performance.now() - t0).toBeLessThan(50);
    }
  });
});

describe("expandHome", () => {
  it("puts the home folder in for ~", () => {
    expect(expandHome("~/.octopush/a.md", "/Users/sample")).toBe("/Users/sample/.octopush/a.md");
    expect(expandHome("~/a.md", "/Users/sample/")).toBe("/Users/sample/a.md");
  });

  it("leaves any other path alone", () => {
    expect(expandHome("/tmp/a.md", "/Users/sample")).toBe("/tmp/a.md");
    expect(expandHome("src/~/a.md", "/Users/sample")).toBe("src/~/a.md");
  });
});

describe("activatePathLink", () => {
  const plain = { metaKey: false, ctrlKey: false };
  const cmd = { metaKey: true, ctrlKey: false };
  const ctrl = { metaKey: false, ctrlKey: true };
  const opener = (home: Promise<string> = Promise.resolve("/Users/sample")) => ({
    open: vi.fn(),
    homeDir: vi.fn(() => home),
    fail: vi.fn(),
  });
  const linkOf = (text: string) => findPathLinks(text)[0];

  it("ignores a plain click", async () => {
    const o = opener();
    await activatePathLink(linkOf("/tmp/sample/a.ts"), plain, o);
    await activatePathLink(linkOf("~/a.ts"), plain, o);
    expect(o.open).not.toHaveBeenCalled();
    expect(o.homeDir).not.toHaveBeenCalled();
  });

  it("opens on a ⌘-click or a Ctrl-click, with the line and column", async () => {
    const o = opener();
    await activatePathLink(linkOf("src/a.ts:12:3"), cmd, o);
    await activatePathLink(linkOf("/tmp/sample/b.rs:40"), ctrl, o);
    await activatePathLink(linkOf("/tmp/sample/c.md"), cmd, o);
    expect(o.open.mock.calls).toEqual([
      ["src/a.ts", 12, 3],
      ["/tmp/sample/b.rs", 40, undefined],
      ["/tmp/sample/c.md", undefined, undefined],
    ]);
    expect(o.homeDir).not.toHaveBeenCalled();
  });

  it("opens a ~/ path in the home folder", async () => {
    const o = opener();
    await activatePathLink(linkOf("~/.octopush/projects/sample/a.png:7"), cmd, o);
    expect(o.open).toHaveBeenCalledWith("/Users/sample/.octopush/projects/sample/a.png", 7, undefined);
  });

  it("reports a ~/ path when the home folder can't be read", async () => {
    const o = opener(Promise.reject(new Error("no home")));
    await activatePathLink(linkOf("~/a.ts"), ctrl, o);
    expect(o.open).not.toHaveBeenCalled();
    expect(o.fail).toHaveBeenCalledWith("~/a.ts", expect.any(Error));
  });
});

describe("activateWebLink", () => {
  it("opens a URL on a ⌘- or Ctrl-click and ignores a plain click", () => {
    const open = vi.fn();
    activateWebLink({ metaKey: false, ctrlKey: false }, "https://example.com/", open);
    expect(open).not.toHaveBeenCalled();
    activateWebLink({ metaKey: true, ctrlKey: false }, "https://example.com/a", open);
    activateWebLink({ metaKey: false, ctrlKey: true }, "https://example.com/b", open);
    expect(open.mock.calls).toEqual([["https://example.com/a"], ["https://example.com/b"]]);
  });
});

// ─── The buffer side ─────────────────────────────────────────────────

/** A row of `cols` cells holding `text`: one cell per character, two for a
 *  wide one (a Han character or `＊`), the second of them empty, as xterm
 *  lays a wide character out. */
function row(text: string, cols: number, isWrapped = false): LinkBufferLine {
  const cells: Array<{ chars: string; width: number }> = [];
  for (const ch of text) {
    if (/[\p{Script=Han}＊]/u.test(ch)) {
      cells.push({ chars: ch, width: 2 }, { chars: "", width: 0 });
    } else {
      cells.push({ chars: ch, width: 1 });
    }
  }
  while (cells.length < cols) cells.push({ chars: "", width: 1 });
  return {
    isWrapped,
    length: cols,
    getCell: (x) => {
      const c = cells[x];
      return c && { getChars: () => c.chars, getWidth: () => c.width };
    },
  };
}

/** `text` as a terminal of `cols` columns lays it out: one logical line,
 *  wrapped onto as many rows as it needs. */
function wrapped(text: string, cols: number): LinkBufferLine[] {
  const rows: LinkBufferLine[] = [];
  for (let i = 0; i < text.length || i === 0; i += cols) {
    rows.push(row(text.slice(i, i + cols), cols, i > 0));
  }
  return rows;
}

const bufferOf = (rows: LinkBufferLine[]): LinkBuffer => ({ getLine: (y) => rows[y] });

describe("pathLinksAt", () => {
  it("finds a path on a single row, with a 1-based inclusive range", () => {
    const buf = bufferOf([row("$ ls", 40), row("see /tmp/sample/a.ts now", 40)]);
    const [link] = pathLinksAt(buf, 2);
    expect(link.path).toBe("/tmp/sample/a.ts");
    expect(link.range).toEqual({ start: { x: 5, y: 2 }, end: { x: 20, y: 2 } });
    expect(pathLinksAt(buf, 1)).toEqual([]);
  });

  it("makes a path wrapped across rows one link, from any of its rows", () => {
    const path = "/Users/sample/.octopush/projects/sample/docs/shots/screen.png";
    const rows = [row("$ claude", 20), ...wrapped(`PNG: ${path}`, 20)];
    const buf = bufferOf(rows);
    const expected = {
      start: { x: 6, y: 2 },
      // 5 + 61 characters = 66 → the last one in column 6 of the 4th wrapped row.
      end: { x: 6, y: 5 },
    };
    for (let y = 2; y <= 5; y++) {
      const links = pathLinksAt(buf, y);
      expect(links).toHaveLength(1);
      expect(links[0].path).toBe(path);
      expect(links[0].range).toEqual(expected);
    }
  });

  it("does not join a row to one that is not its continuation", () => {
    // Full rows, so joining them would read as one path: `src/components/a.ts`.
    const down = bufferOf([row("src/compon", 10), row("ents/a.ts", 10)]);
    expect(pathLinksAt(down, 1)).toEqual([]);
    expect(pathLinksAt(down, 2).map((l) => l.path)).toEqual(["ents/a.ts"]);
    // `/tmp/components/a.ts` if joined upward.
    const up = bufferOf([row("/tmp/compo", 10), row("nents/a.ts", 10)]);
    expect(pathLinksAt(up, 2).map((l) => l.path)).toEqual(["nents/a.ts"]);
  });

  it("maps cells past a wide character", () => {
    const buf = bufferOf([row("＊ src/a.ts", 20)]);
    const [link] = pathLinksAt(buf, 1);
    expect(link.path).toBe("src/a.ts");
    // The wide character takes columns 1–2, the space 3: the path starts at 4.
    expect(link.range).toEqual({ start: { x: 4, y: 1 }, end: { x: 11, y: 1 } });
  });

  it("reads a wide letter inside a path as one character", () => {
    const buf = bufferOf([row("docs/日本/a.md", 20)]);
    const [link] = pathLinksAt(buf, 1);
    expect(link.path).toBe("docs/日本/a.md");
    // 日 takes columns 6–7, 本 8–9: the path ends in column 14.
    expect(link.range).toEqual({ start: { x: 1, y: 1 }, end: { x: 14, y: 1 } });
  });

  it("never offers a piece of a path longer than the read window", () => {
    // 205 characters on 10 columns: 21 rows, more than the window reaches
    // from its first or its last row. Each cut lands where the piece would
    // still read as a path (`/abcdefg.t/…`, `…/abcdefg.t`).
    expect(WRAP_WINDOW_ROWS).toBe(16);
    const path = `/${"abcdefg.t/".repeat(20)}a.ts`;
    const buf = bufferOf(wrapped(path, 10));
    expect(pathLinksAt(buf, 1)).toEqual([]);
    expect(pathLinksAt(buf, 21)).toEqual([]);
    // From a row whose window holds all of it, it is one link.
    expect(pathLinksAt(buf, 10).map((l) => l.path)).toEqual([path]);
  });

  it("finds a path after a long wrapped run, from its own row", () => {
    const cols = 10;
    const text = `${"x".repeat(cols * (WRAP_WINDOW_ROWS + 4))} /tmp/sample/a.ts`;
    const rows = wrapped(text, cols);
    const [link] = pathLinksAt(bufferOf(rows), rows.length);
    expect(link.path).toBe("/tmp/sample/a.ts");
  });

  it("answers no links for a row past the buffer", () => {
    expect(pathLinksAt(bufferOf([]), 1)).toEqual([]);
  });
});
