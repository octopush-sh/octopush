// The paths of a unified diff's headers, as the files are named on disk. The
// one place that reads git's quoting, which every accent brings, and the
// narrow space in the name macOS gives a screenshot.

const GIT_ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };

/** Undo git's C-style quoting of a path in a diff header — what it writes
 *  for a path with a quote, a backslash, a control character or (with
 *  `core.quotePath`, the default) any non-ASCII byte: `"a/caf\303\251.ts"`
 *  → `a/café.ts`. An unquoted path comes back as is. */
export function unquoteGitPath(s: string): string {
  if (s.length < 2 || !s.startsWith('"') || !s.endsWith('"')) return s;
  const body = s.slice(1, -1);
  const enc = new TextEncoder();
  const bytes: number[] = [];
  for (let i = 0; i < body.length; i++) {
    if (body[i] === "\\" && i + 1 < body.length) {
      const oct = /^[0-7]{3}/.exec(body.slice(i + 1, i + 4));
      if (oct) {
        bytes.push(parseInt(oct[0], 8));
        i += 3;
      } else {
        bytes.push(GIT_ESCAPES[body[i + 1]] ?? body.charCodeAt(i + 1));
        i += 1;
      }
      continue;
    }
    const cp = body.codePointAt(i)!;
    if (cp > 0xffff) i++;
    bytes.push(...enc.encode(String.fromCodePoint(cp)));
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** The new side's path on a `diff --git a/… b/…` line, or null when the line
 *  isn't one. */
export function diffHeaderPath(line: string): string | null {
  const m = /^diff --git (?:a\/.+|"a\/.+") (?:b\/(.+)|("b\/.+"))$/.exec(line);
  return m && (m[1] ?? unquoteGitPath(m[2]).slice(2));
}
