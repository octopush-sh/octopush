import { describe, it, expect } from "vitest";
import {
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

// ─── The buffer side ─────────────────────────────────────────────────

/** A row of `cols` cells holding `text` (one cell per character; a `＊` in it
 *  stands for a wide character, taking two cells). */
function row(text: string, cols: number, isWrapped = false): LinkBufferLine {
  const cells: Array<{ chars: string; width: number }> = [];
  for (const ch of text) {
    if (ch === "＊") {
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
    const buf = bufferOf([row("src/compo", 10), row("nents/a.ts", 10)]);
    expect(pathLinksAt(buf, 1)).toEqual([]);
    expect(pathLinksAt(buf, 2).map((l) => l.path)).toEqual(["nents/a.ts"]);
  });

  it("maps cells past a wide character", () => {
    const buf = bufferOf([row("＊ src/a.ts", 20)]);
    const [link] = pathLinksAt(buf, 1);
    expect(link.path).toBe("src/a.ts");
    // The wide character takes columns 1–2, the space 3: the path starts at 4.
    expect(link.range).toEqual({ start: { x: 4, y: 1 }, end: { x: 11, y: 1 } });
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
