/**
 * File paths in terminal output, as ⌘/Ctrl-click links (#1660).
 *
 * `findPathLinks` finds the paths in a run of text; `pathLinksAt` reads the
 * logical line under a buffer row (wrapped rows joined) and maps each path
 * back to the cells it covers, so a path that wraps across rows is one link.
 * Both are pure: the buffer is read through the small structural slice of
 * xterm's API below, so tests can hand in rows of their own.
 */

/** A path segment's characters: letters, marks and digits in any script, and
 *  the punctuation file names carry. A dot is ordinary: `.octopush`, `.github`
 *  and `..` are segments like any other, never where a path starts. */
const SEG = String.raw`[\p{L}\p{M}\p{N}_.@+\-]`;
/** The first character of a relative path. Never `@`: in an agent's output
 *  `@src/a.ts` mentions `src/a.ts`. */
const REL_START = String.raw`[\p{L}\p{M}\p{N}_.+\-]`;
/** The last segment: a name and a short extension (`a.ts`, `.eslintrc.json`).
 *  It may not run on into more of a name, a directory or another extension,
 *  so `a.png_old` and `a.b/c` are not cut short into a link. A dot followed by
 *  a space, a quote, a bracket or another dot is punctuation, not the path's. */
const LAST = String.raw`${SEG}+\.[A-Za-z0-9]{1,8}(?![\p{L}\p{M}\p{N}_@+\-/~]|\.[\p{L}\p{M}\p{N}_@+\-])`;

/**
 * A path, absolute (`/…`), in the home folder (`~/…`) or relative (`./…`,
 * `../…`, `dir/file.ext`), with an optional `:line[:col]`.
 *
 * Never starts inside a token: not after a segment character, `/`, `:` or `~`.
 * That keeps it out of URLs (`https://…/a.ts`, `file:///…`) and makes an
 * absolute path match from its root rather than from somewhere inside it.
 */
const PATH_RE = new RegExp(
  String.raw`(?<![\p{L}\p{M}\p{N}_.+\-/:~])` +
    String.raw`(?:~?/(?:${SEG}+/)*|${REL_START}${SEG}*/(?:${SEG}+/)*)${LAST}` +
    String.raw`(?::(\d+)(?::(\d+))?)?`,
  "gu",
);

/** A URL with a scheme. Its whole run up to whitespace belongs to the
 *  web-links addon: no path link starts inside one (a `?file=src/a.ts`).
 *  The match takes the whole run of scheme characters before `://`, so a URL
 *  glued to what precedes it (`1.https://…`, `x-https://…`) is still found.
 *  It only starts where a scheme character doesn't precede it: a `\b` there
 *  would try again after every dot of an `a.a.a…` run, each try scanning to
 *  its end (quadratic); the lookbehind tries each run once, so it stays
 *  linear. */
const URL_RE = /(?<![a-z0-9+.-])[a-z0-9+.-]+:\/\/[^\s"'<>`]*/gi;

export interface PathLink {
  /** Index of the link's first character in the scanned text. */
  start: number;
  /** One past its last character. */
  end: number;
  /** The link as printed, `:line[:col]` included. */
  text: string;
  /** The path alone, as printed (`~/` not expanded). */
  path: string;
  /** 1-based line from a `:line` suffix. */
  line?: number;
  /** 1-based column from a `:line:col` suffix. */
  col?: number;
}

/** Every path in `text`, in order. */
export function findPathLinks(text: string): PathLink[] {
  const urls: Array<[number, number]> = [];
  for (const m of text.matchAll(URL_RE)) urls.push([m.index, m.index + m[0].length]);
  const inUrl = (i: number) => urls.some(([s, e]) => i >= s && i < e);

  const links: PathLink[] = [];
  for (const m of text.matchAll(PATH_RE)) {
    const start = m.index;
    if (inUrl(start)) continue;
    const [whole, line, col] = m;
    const suffix = line === undefined ? 0 : 1 + line.length + (col === undefined ? 0 : 1 + col.length);
    const link: PathLink = {
      start,
      end: start + whole.length,
      text: whole,
      path: whole.slice(0, whole.length - suffix),
    };
    if (line !== undefined) link.line = Number(line);
    if (col !== undefined) link.col = Number(col);
    links.push(link);
  }
  return links;
}

/** `~/x` with `home` put in for `~`; any other path unchanged. */
export function expandHome(path: string, home: string): string {
  if (!path.startsWith("~/")) return path;
  return `${home.replace(/\/+$/, "")}${path.slice(1)}`;
}

/** What opening a path link needs from the pane around it. */
export interface PathLinkOpener {
  /** Opens the file at `path`; `line` and `col` are 1-based. */
  open: (path: string, line?: number, col?: number) => void;
  /** The user's home folder, for a `~/` path. */
  homeDir: () => Promise<string>;
  /** A `~/` path whose home folder couldn't be read. */
  fail: (path: string, error: unknown) => void;
}

/** A click that follows a terminal link, a path or a URL alike: ⌘ or Ctrl
 *  held. A plain click only selects and focuses. */
export function isLinkClick(event: Pick<MouseEvent, "metaKey" | "ctrlKey">): boolean {
  return event.metaKey || event.ctrlKey;
}

/**
 * A click on a path link: a ⌘- or Ctrl-click opens it, with its line and
 * column and `~/` expanded; a plain click does nothing, so selecting text in
 * the terminal and focusing the pane never jump to Review. Resolves once the
 * path is handed on or the click is ignored.
 */
export async function activatePathLink(
  link: PathLink,
  event: Pick<MouseEvent, "metaKey" | "ctrlKey">,
  opener: PathLinkOpener,
): Promise<void> {
  if (!isLinkClick(event)) return;
  let path = link.path;
  if (path.startsWith("~/")) {
    try {
      path = expandHome(path, await opener.homeDir());
    } catch (e) {
      opener.fail(link.path, e);
      return;
    }
  }
  opener.open(path, link.line, link.col);
}

/** Opens `uri` in a new browser window that can't reach back into this one. */
function openInBrowser(uri: string): void {
  const win = window.open();
  if (!win) return;
  try {
    win.opener = null;
  } catch {
    // Some hosts make `opener` read-only; the window still opens.
  }
  win.location.href = uri;
}

/**
 * A click on a URL the terminal printed: like a path, it opens only on a ⌘-
 * or Ctrl-click, so both kinds of link answer the same gesture and a plain
 * click never leaves for the browser.
 */
export function activateWebLink(
  event: Pick<MouseEvent, "metaKey" | "ctrlKey">,
  uri: string,
  open: (uri: string) => void = openInBrowser,
): void {
  if (isLinkClick(event)) open(uri);
}

// ─── The buffer side ─────────────────────────────────────────────────

/** The slice of xterm's `IBufferCell` read here. */
export interface LinkBufferCell {
  getChars(): string;
  getWidth(): number;
}
/** The slice of xterm's `IBufferLine` read here. */
export interface LinkBufferLine {
  /** This row continues the one above it (the text wrapped onto it). */
  readonly isWrapped: boolean;
  readonly length: number;
  getCell(x: number): LinkBufferCell | undefined;
}
/** The slice of xterm's `IBuffer` read here (0-based rows). */
export interface LinkBuffer {
  getLine(y: number): LinkBufferLine | undefined;
}

/** A 1-based cell position, as xterm's link ranges take it. */
export interface CellPosition {
  x: number;
  y: number;
}

export interface BufferPathLink extends PathLink {
  /** The cells the link covers, 1-based and inclusive at both ends, in
   *  buffer rows; `start.y` and `end.y` differ for a wrapped path. */
  range: { start: CellPosition; end: CellPosition };
}

/** How many rows above and below the hovered one are read. A path longer
 *  than this many rows is no path an agent prints; the cap keeps a hover over
 *  a huge wrapped line (minified output) from reading all of it. */
export const WRAP_WINDOW_ROWS = 16;

/**
 * The path links on 1-based buffer row `bufferLineNumber`: read with the rows
 * it wraps from and onto, so a path that crosses a row boundary is found
 * whole, with a range that spans those rows.
 */
export function pathLinksAt(buffer: LinkBuffer, bufferLineNumber: number): BufferPathLink[] {
  const row = bufferLineNumber - 1;
  if (!buffer.getLine(row)) return [];

  let first = row;
  while (first > 0 && row - first < WRAP_WINDOW_ROWS && buffer.getLine(first)?.isWrapped) first--;
  // Stopped by the cap while the line still continues upward: a path at the
  // window's very start may be cut, so it isn't offered.
  const cutAbove = !!buffer.getLine(first)?.isWrapped;
  let last = row;
  while (last - row < WRAP_WINDOW_ROWS && buffer.getLine(last + 1)?.isWrapped) last++;
  const cutBelow = !!buffer.getLine(last + 1)?.isWrapped;

  // The logical line's text, and for each UTF-16 unit of it the cell it came
  // from. A wide character's second cell (width 0) adds nothing; an empty
  // cell reads as a space, so text never joins across a gap.
  let text = "";
  const cells: Array<{ x: number; y: number; width: number }> = [];
  for (let y = first; y <= last; y++) {
    const line = buffer.getLine(y);
    if (!line) break;
    for (let x = 0; x < line.length; x++) {
      const cell = line.getCell(x);
      if (!cell) continue;
      const width = cell.getWidth();
      if (width === 0) continue;
      const chars = cell.getChars() || " ";
      for (let i = 0; i < chars.length; i++) cells.push({ x, y, width });
      text += chars;
    }
  }

  const links: BufferPathLink[] = [];
  for (const link of findPathLinks(text)) {
    if (cutAbove && link.start === 0) continue;
    if (cutBelow && link.end === text.length) continue;
    const from = cells[link.start];
    const to = cells[link.end - 1];
    // Only the links on the hovered row; the rows around it ask for their own.
    if (from.y > row || to.y < row) continue;
    links.push({
      ...link,
      range: {
        start: { x: from.x + 1, y: from.y + 1 },
        end: { x: to.x + to.width, y: to.y + 1 },
      },
    });
  }
  return links;
}
