import { useEffect, useRef } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { XTERM_FONT_FAMILY, getXtermTheme } from "../../lib/xtermTheme";
import { legacyAltArrowSequence } from "../../lib/xtermAltArrow";
import { isMac } from "../../lib/platform";
import { remeasureOnFontLoad } from "../../lib/xtermFontLoad";

/** Buffered terminal output: `total` counts every character ever appended,
 *  `text` keeps the tail, so a view writes only what it hasn't shown. */
export interface BufferedOutput {
  text: string;
  total: number;
}

interface Props {
  /** What to draw (raw, with ANSI: xterm draws the colours). */
  output: BufferedOutput | null;
  /** A new key mounts a fresh terminal. */
  sessionKey: string;
  /** Keystrokes typed into it. Without, the terminal is read-only. */
  onInput?: (data: string) => void;
  /** Its size in rows and columns, as it changes, for the PTY behind it. */
  onResize?: (rows: number, cols: number) => void;
  className?: string;
  ariaLabel?: string;
}

/**
 * The xterm.js surface every Talk process view draws in: the live `$`
 * process (`TerminalView`) and an agent's background process (#1160). It
 * writes only the tail of `output` it hasn't shown yet, follows the theme,
 * and fits its container.
 */
export function XtermSurface({ output, sessionKey, onInput, onResize, className, ariaLabel }: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  // How much of the output's `total` this terminal has written.
  const writtenRef = useRef(0);
  // The latest callbacks, read by the once-registered handlers.
  const inputRef = useRef(onInput);
  inputRef.current = onInput;
  const resizeRef = useRef(onResize);
  resizeRef.current = onResize;
  const interactive = Boolean(onInput);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const term = new Terminal({
      fontFamily: XTERM_FONT_FAMILY,
      fontSize: 12,
      lineHeight: 1.3,
      theme: getXtermTheme(),
      cursorBlink: interactive,
      disableStdin: !interactive,
      allowProposedApi: true,
      scrollback: 5000,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);
    termRef.current = term;
    writtenRef.current = 0;

    // Follow Octopush theme switches: themeStore.applyThemeToDom fires
    // `octo:theme` after writing the new tokens to :root. xterm can't read
    // `var(--…)` directly, so rebuild its theme from the live tokens (see
    // lib/xtermTheme.ts · getXtermTheme) and assign it in place — no remount.
    const onThemeChange = () => {
      term.options.theme = getXtermTheme();
    };
    window.addEventListener("octo:theme", onThemeChange);

    const onData = term.onData((data) => inputRef.current?.(data));
    // Option+Left/Right word jumps, which xterm 6 no longer maps itself
    // (lib/xtermAltArrow.ts); `input(…, true)` reaches onData above.
    term.attachCustomKeyEventHandler((e) => {
      if (!inputRef.current) return true;
      const altArrow = legacyAltArrowSequence(e, isMac());
      if (!altArrow) return true;
      term.input(altArrow, true);
      e.preventDefault();
      e.stopPropagation();
      return false;
    });

    let lastSize = { rows: 0, cols: 0 };
    const safeFit = () => {
      if (el.clientWidth > 0 && el.clientHeight > 0) {
        try {
          fit.fit();
        } catch {
          return; /* container briefly 0×0 during mount/hide */
        }
        // Tell the PTY the new geometry so TUIs reflow.
        if (term.rows !== lastSize.rows || term.cols !== lastSize.cols) {
          lastSize = { rows: term.rows, cols: term.cols };
          resizeRef.current?.(term.rows, term.cols);
        }
      }
    };
    safeFit();
    const ro = new ResizeObserver(safeFit);
    ro.observe(el);
    // The face is a bundled web font: once it has loaded, xterm measures its
    // cell again and the surface refits (lib/xtermFontLoad.ts).
    const cancelFontLoad = remeasureOnFontLoad(term, safeFit);

    return () => {
      cancelFontLoad();
      onData.dispose();
      ro.disconnect();
      window.removeEventListener("octo:theme", onThemeChange);
      term.dispose();
      termRef.current = null;
    };
  }, [sessionKey, interactive]);

  // Write the unseen tail whenever the buffer grows.
  useEffect(() => {
    const term = termRef.current;
    if (!term || !output) return;
    const pending = output.total - writtenRef.current;
    if (pending <= 0) return;
    // `text` is capped to its tail; never slice past its start.
    const tail = output.text.slice(Math.max(0, output.text.length - pending));
    term.write(tail);
    writtenRef.current = output.total;
  }, [output]);

  return <div ref={containerRef} className={className} aria-label={ariaLabel} />;
}
