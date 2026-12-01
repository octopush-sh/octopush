import { useCallback, useEffect, useRef, useState } from "react";
import { ipc } from "../lib/ipc";

/** The dashed outline a surface draws while a file drag is over the window:
 *  the one drop target, inset on the surface (brass-dim on a brass-faint wash). */
export const FOLDER_DROP_OUTLINE =
  "octo-fade-in pointer-events-none absolute inset-6 rounded-sheet border border-dashed border-[var(--brass-dim)] bg-[var(--brass-faint)]";

/** The rouge line for a dropped path that isn't a folder. */
export function notAFolderLine(path: string): string {
  const name = path.split("/").filter(Boolean).pop() ?? path;
  return `${name} isn't a folder. Drop a folder to open it as a project.`;
}

/**
 * A folder dropped anywhere on the window, for the surface that opens projects
 * (the Welcome screen, or the New project room).
 *
 * Tauri's drag-drop handler takes every OS drag before WKWebView sees it, so
 * DOM `drop` events never fire for files: this listens through
 * `ipc.onFileDrop` while the caller is mounted, and stops when it unmounts.
 * App never mounts the Welcome screen and the room together, so whichever is
 * on screen is the only listener and a drop is handled once.
 *
 * The first dropped path is checked with `ipc.pathIsDir`: a folder goes to
 * `onFolder`, anything else sets `dropError`. While `busy` (a clone, or a
 * project being created or opened) drops are ignored and no outline is drawn,
 * and a check that answers after work began is dropped too: the work already
 * under way wins.
 */
export function useFolderDrop(
  onFolder: (path: string) => void,
  busy: boolean,
): { dragOver: boolean; dropError: string | null; clearDropError: () => void } {
  const [dragOver, setDragOver] = useState(false);
  const [dropError, setDropError] = useState<string | null>(null);
  const onFolderRef = useRef(onFolder);
  const busyRef = useRef(busy);
  useEffect(() => {
    onFolderRef.current = onFolder;
    busyRef.current = busy;
  });

  // A line about an earlier drop is stale once other work begins.
  useEffect(() => {
    if (busy) setDropError(null);
  }, [busy]);

  useEffect(() => {
    let live = true;
    let unlisten: (() => void) | null = null;
    const accept = async (path: string) => {
      const isDir = await ipc.pathIsDir(path).catch(() => false);
      if (!live || busyRef.current) return;
      if (!isDir) {
        setDropError(notAFolderLine(path));
        return;
      }
      setDropError(null);
      onFolderRef.current(path);
    };
    ipc
      .onFileDrop((event) => {
        if (!live) return;
        if (event.type === "enter" || event.type === "over") {
          setDragOver(true);
          return;
        }
        setDragOver(false);
        if (event.type === "drop" && !busyRef.current && event.paths[0]) void accept(event.paths[0]);
      })
      .then((stop) => {
        if (live) unlisten = stop;
        else stop();
      })
      .catch(() => {
        // Outside Tauri (tests, the clips harness) there is no drag-drop
        // channel; the surface works without it.
      });
    return () => {
      live = false;
      unlisten?.();
    };
  }, []);

  const clearDropError = useCallback(() => setDropError(null), []);
  return { dragOver: dragOver && !busy, dropError, clearDropError };
}
