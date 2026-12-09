import { ipc } from "./ipc";

/** Set on `<html>` while macOS "Reduce transparency" is on (#1355). The
 *  `html[data-reduce-transparency]` rule in styles.css drops the sheet scrim's
 *  blur and uses the denser `--scrim-dense`. WKWebView doesn't support
 *  `prefers-reduced-transparency`, so the core reads the setting and this
 *  attribute carries it to the CSS. */
export const REDUCE_TRANSPARENCY_ATTR = "data-reduce-transparency";

export function applyReduceTransparency(root: HTMLElement, on: boolean): void {
  if (on) root.setAttribute(REDUCE_TRANSPARENCY_ATTR, "");
  else root.removeAttribute(REDUCE_TRANSPARENCY_ATTR);
}

/** Mirror the setting on `root` for as long as the window lives: the value the
 *  core holds now, then every change. If a change arrives before the first
 *  read answers, the change wins. Outside the app (no core to ask) the
 *  attribute stays off. Returns a disposer. */
export function followReduceTransparency(root: HTMLElement = document.documentElement): () => void {
  let changed = false;
  let disposed = false;
  const unlisten = ipc
    .onReduceTransparencyChanged((reduce) => {
      changed = true;
      if (!disposed) applyReduceTransparency(root, reduce);
    })
    .catch(() => undefined);
  ipc
    .getReduceTransparency()
    .then((reduce) => {
      if (!changed && !disposed) applyReduceTransparency(root, reduce);
    })
    .catch(() => undefined);
  return () => {
    disposed = true;
    void unlisten.then((off) => off?.());
  };
}
