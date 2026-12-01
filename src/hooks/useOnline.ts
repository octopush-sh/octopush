import { useSyncExternalStore } from "react";

/**
 * Whether this Mac has a network, as the webview sees it (`navigator.onLine`,
 * kept current by the window's `online` / `offline` events). Atelier,
 * refined (#1352, spec §4) gives every mode an offline line that says what
 * still works there; this is what they read. `true` where the webview can't
 * tell (no `navigator`), so nothing is ever disabled on a guess.
 */
export function useOnline(): boolean {
  return useSyncExternalStore(subscribe, readOnline, () => true);
}

function readOnline(): boolean {
  return typeof navigator === "undefined" || navigator.onLine !== false;
}

function subscribe(onChange: () => void): () => void {
  window.addEventListener("online", onChange);
  window.addEventListener("offline", onChange);
  return () => {
    window.removeEventListener("online", onChange);
    window.removeEventListener("offline", onChange);
  };
}
