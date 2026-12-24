import { useEffect, useState, type RefObject } from "react";
import { ipc, type FileVersion, type FileVersionRef } from "../lib/ipc";
import { turnstile } from "../lib/turnstile";

/** What is known of a version: still being read, read, gone (the file changed
 *  after the diff was read; the next read of the diff names another), or not
 *  readable. */
export type VersionRead = FileVersion | "reading" | "gone" | "failed";

/** One lane for every description and image, so a diff full of them never
 *  floods the backend. */
const inTurn = turnstile(4);

/** A little over one read of the diff (3 s): by then it names the version that
 *  took the place of one that was gone, or that one is back. */
const ASK_AGAIN_MS = 4000;

/** Describe a version once `on` (its card is near the screen). The answer is
 *  kept while the version stays the same, and never shown for another; only
 *  "gone" is asked again, since a file can be put back as the diff read it. */
export function useFileVersion(workspacePath: string, version: FileVersionRef | null, on: boolean, revision = 0): VersionRead | null {
  const key = version && [workspacePath, version.path, version.id, version.onDisk, revision].join("\0");
  const [read, setRead] = useState<{ key: string; answer: VersionRead; asked: number } | null>(null);
  const [ask, setAsk] = useState(0);
  const current = read !== null && read.key === key ? read : null;
  const settled = current !== null && current.asked === ask;
  useEffect(() => {
    if (!on || !version || !key || settled) return;
    const left = new AbortController();
    const answer = (a: VersionRead) => { if (!left.signal.aborted) setRead({ key, answer: a, asked: ask }); };
    inTurn(left.signal, () => ipc.describeFileVersion(workspacePath, version)).then(
      (v) => answer(v ?? "gone"),
      () => answer("failed"),
    );
    return () => left.abort();
    // `key` stands for the version and the workspace.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, on, settled, ask]);
  const gone = on && settled && current.answer === "gone";
  useEffect(() => {
    if (!gone) return;
    const timer = setTimeout(() => setAsk((n) => n + 1), ASK_AGAIN_MS);
    return () => clearTimeout(timer);
  }, [gone]);
  if (!version) return null;
  return current ? current.answer : "reading";
}

/** An object URL of a version's image while `on`, and only then: leaving
 *  revokes it, so what is far off screen holds no bytes. "failed" when the
 *  bytes couldn't be read. */
export function useVersionImage(workspacePath: string, ref: FileVersionRef | null, read: VersionRead | null, on: boolean): string | "failed" | null {
  const [shown, setShown] = useState<{ id: string; url: string } | null>(null);
  const version = typeof read === "object" && read?.preview === "image" ? read : null;
  const id = version?.id ?? null;
  useEffect(() => {
    if (!on || !ref || !version || !id) return;
    const left = new AbortController();
    let url: string | null = null;
    inTurn(left.signal, () => ipc.fileVersionImage(workspacePath, { ...ref, id })).then(
      (bytes) => {
        if (left.signal.aborted) return;
        url = URL.createObjectURL(new Blob([bytes], { type: version.mime ?? undefined }));
        setShown({ id, url });
      },
      () => { if (!left.signal.aborted) setShown({ id, url: "failed" }); },
    );
    return () => {
      left.abort();
      if (url) URL.revokeObjectURL(url);
      setShown(null);
    };
    // The content's id stands for the version.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspacePath, id, ref?.path, on]);
  return shown && shown.id === id ? shown.url : null;
}

/** How far past the diff's edges a card's images are read ahead. */
const AHEAD = "600px 0px";

/** Whether an element is on the diff's screen, or about to be. Outside a diff
 *  it always is. */
export function useNearScreen(el: RefObject<HTMLElement | null>): boolean {
  const [near, setNear] = useState(false);
  useEffect(() => {
    const root = el.current?.closest("[data-diff-scroll]");
    if (!el.current || !root || typeof IntersectionObserver === "undefined") {
      setNear(true);
      return;
    }
    const seen = new IntersectionObserver((entries) => setNear(entries[entries.length - 1].isIntersecting), { root, rootMargin: AHEAD });
    seen.observe(el.current);
    return () => seen.disconnect();
  }, [el]);
  return near;
}
