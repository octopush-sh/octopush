//! The terminal's face is a bundled web font (JetBrains Mono, styles.css).
//! xterm measures its cell once, when a terminal opens, possibly while that
//! face is still loading, and never again on its own: a cell measured on a
//! fallback face drifts from the glyphs drawn once the face arrives. Every
//! xterm surface (Run's panes, Talk's process views) loads the face, has
//! xterm measure again, and refits.

import type { Terminal } from "@xterm/xterm";

/** Make xterm measure its cell again, at the size it has. It measures only
 *  when the font size or family changes, so step the size and step it back;
 *  each step re-measures synchronously and the second lands on the real one. */
export function remeasureCells(term: Pick<Terminal, "options">): void {
  const size = term.options.fontSize ?? 13;
  term.options.fontSize = size + 1;
  term.options.fontSize = size;
}

/** The page's font loading API, or what stands in for it in a test. */
export interface FontLoader {
  load: (font: string) => Promise<unknown>;
}

function pageFonts(): FontLoader | undefined {
  const fonts = typeof document === "undefined" ? undefined : (document.fonts as unknown as FontLoader | undefined);
  return typeof fonts?.load === "function" ? fonts : undefined;
}

/**
 * Load the face `term` draws in; once it has loaded, run `apply` (what the
 * caller derives from the face, such as its line height), have xterm measure
 * its cell again, and `refit` so rows and columns follow. Returns a cancel:
 * once called (the terminal went away), nothing more runs. A face that fails
 * to load changes nothing, and nothing is thrown.
 */
export function remeasureOnFontLoad(
  term: Pick<Terminal, "options">,
  refit: () => void,
  opts: { apply?: () => void; fonts?: FontLoader } = {},
): () => void {
  const fonts = opts.fonts ?? pageFonts();
  if (!fonts) return () => {};
  let live = true;
  fonts
    .load(`${term.options.fontSize ?? 13}px ${term.options.fontFamily ?? "monospace"}`)
    .then(() => {
      if (!live) return;
      opts.apply?.();
      remeasureCells(term);
      refit();
    })
    .catch(() => {
      // The face didn't load: xterm keeps the measure it has, which is the
      // face it is drawing in.
    });
  return () => {
    live = false;
  };
}
