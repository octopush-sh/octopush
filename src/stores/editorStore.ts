import { create } from "zustand";
import { ipc } from "../lib/ipc";
import { hasCppSources, langForExtension, type LangId } from "../lib/editorLang";
import { getExtension } from "../lib/getExtension";
import { pushToast } from "../components/Toasts";
const LARGE_WARN_BYTES = 2 * 1024 * 1024;

export type BinaryReason = "binary" | "unsupportedEncoding";

export interface OpenFile {
  path: string;
  content: string;        // "" for binary
  savedContent: string;   // "" for binary
  lang: string;
  kind: "text" | "binary";
  binaryReason?: BinaryReason;
  mtime: number;
  size: number;
  /** Bumped whenever the buffer is replaced from disk (reload). The editor
   *  view watches this to rebuild its document state. */
  version: number;
  /** Disk changed (or file deleted) under a dirty buffer — surfaced as a
   *  quiet status-bar signal; the save guard owns the actual dialog. */
  diskStale: boolean;
  /** The editor holds keystrokes not yet copied into `content`. EditorPane
   *  syncs the text after a short pause instead of on every key; this flag is
   *  what keeps the buffer dirty (and the tab dot lit) meanwhile. */
  pendingEdit?: boolean;
}

/** Dirty = unsaved edits, whether or not they've been synced into `content`. */
export const isFileDirty = (f: OpenFile): boolean =>
  f.kind === "text" && (!!f.pendingEdit || f.content !== f.savedContent);

/** One stop in the back/forward trail: a file, its selection and scroll. */
export interface NavLocation {
  path: string;
  anchor: number;
  head: number;
  /** The editor column's scroll offset, in pixels. */
  scrollTop?: number;
}

interface NavHistory {
  back: NavLocation[];
  forward: NavLocation[];
}

/** Where the active editor is right now, or null when it shows no text file.
 *  EditorPane registers one per workspace; the store asks it on every jump. */
export type LocationProvider = () => NavLocation | null;

const NAV_HISTORY_CAP = 50;
const EMPTY_NAV: NavHistory = { back: [], forward: [] };
const locationProviders = new Map<string, LocationProvider>();

/** Each workspace's root, as last passed to `openAsJump`. */
const workspaceRoots = new Map<string, string>();
/** Per root: does the workspace hold C++ sources? Listed once per session. */
const cppHeadersByRoot = new Map<string, Promise<boolean>>();

/** A `.h` file is C++ when its workspace has C++ sources, C otherwise. */
async function headerLang(workspaceId: string, path: string): Promise<LangId> {
  const root = workspaceRoots.get(workspaceId);
  if (!root) return langForExtension(path);
  let cppHeaders = cppHeadersByRoot.get(root);
  if (!cppHeaders) {
    cppHeaders = Promise.resolve()
      .then(() => ipc.listWorkspaceFiles(root))
      .then(hasCppSources, () => false);
    cppHeadersByRoot.set(root, cppHeaders);
  }
  return langForExtension(path, { cppHeaders: await cppHeaders });
}

/** Tests: forget the remembered roots and listings. */
export function resetHeaderLangCache(): void {
  workspaceRoots.clear();
  cppHeadersByRoot.clear();
}

/** A blocked save: the disk changed or vanished under the buffer. */
export interface SaveConflict {
  workspaceId: string;
  path: string;
  kind: "changed" | "deleted";
}

/** Async confirm injected by the UI so the store stays React-free. */
export type OpenConfirm = (sizeBytes: number, path: string) => Promise<boolean>;

/** A one-shot request to place the cursor on a line once the file is the
 *  active editor buffer (e.g. diff `o` → first changed line of the hunk).
 *  EditorPane consumes it via `clearPendingReveal`. */
export interface PendingReveal {
  path: string;
  line: number; // 1-based new-file line; ignored when `restore` is set
  col?: number; // 1-based column; the line start when unset (ignored with `restore`)
  /** Back/forward: the exact selection and scroll to put back. */
  restore?: Omit<NavLocation, "path">;
}

// Stable empty list — returning a new array per call would bust React memo
// and cause an infinite re-render loop (same trap as terminalsStore/chatStore).
const EMPTY_FILES: OpenFile[] = [];

// ─── Store interface ──────────────────────────────────────────────

interface EditorStore {
  filesByWs: Record<string, OpenFile[]>;
  activeByWs: Record<string, string | null>;
  /** Set when a save was blocked by an external change; a dialog resolves it. */
  saveConflict: SaveConflict | null;
  /** One-shot open-at-line requests, keyed by workspace. */
  pendingRevealByWs: Record<string, PendingReveal | null>;
  /** Back/forward trail of jumps, keyed by workspace. */
  navByWs: Record<string, NavHistory>;

  // Selectors
  getFiles: (workspaceId: string) => OpenFile[];
  getActivePath: (workspaceId: string) => string | null;
  isDirty: (workspaceId: string, path: string) => boolean;
  getPendingReveal: (workspaceId: string) => PendingReveal | null;

  // Actions
  /** Open `path` as a tab and activate it. `line` (optional, 1-based)
   *  additionally requests a one-shot cursor reveal at that line, at `col`
   *  (1-based) when given. */
  openFile: (
    workspaceId: string,
    path: string,
    confirm?: OpenConfirm,
    line?: number,
    col?: number,
  ) => Promise<void>;
  /** Request a one-shot cursor reveal at `line` in a file that is ALREADY open
   *  — the rendered-Markdown jump uses it. A no-op when the path isn't open,
   *  so a stale request can never point the editor at a closed buffer. */
  revealLine: (workspaceId: string, path: string, line: number) => void;
  clearPendingReveal: (workspaceId: string) => void;
  closeFile: (workspaceId: string, path: string) => void;
  setActive: (workspaceId: string, path: string) => void;
  /** Move an open tab from one position to another (drag-reorder). */
  reorderFiles: (workspaceId: string, fromIndex: number, toIndex: number) => void;
  setContent: (workspaceId: string, path: string, content: string) => void;
  /** The editor has unsynced keystrokes for `path`. Writes only on the first
   *  one, so typing doesn't re-render every subscriber per key. */
  markEdited: (workspaceId: string, path: string) => void;
  /** EditorPane tells the store where the cursor is; `null` unregisters. */
  setLocationProvider: (workspaceId: string, provider: LocationProvider | null) => void;
  /** Push where the reader is now (or `from`, when the jump began earlier)
   *  onto the back trail. Clears the forward trail, like any browser or IDE. */
  recordLocation: (workspaceId: string, from?: NavLocation) => void;
  /** `openFile` as a jump: the place it starts from (`from`, or where the
   *  reader is when it's called) joins the back trail once the file is open.
   *  Resolves false when the open was declined (an oversized file). `root`,
   *  the workspace's root, is remembered for the workspace: its file listing
   *  decides whether a `.h` file opens as C or C++. */
  openAsJump: (
    workspaceId: string,
    path: string,
    opts?: { confirm?: OpenConfirm; line?: number; col?: number; from?: NavLocation | null; root?: string },
  ) => Promise<boolean>;
  /** Return to the previous / next stop. False when the trail is empty. */
  navigateBack: (workspaceId: string) => Promise<boolean>;
  navigateForward: (workspaceId: string) => Promise<boolean>;
  saveActive: (workspaceId: string, opts?: { force?: boolean }) => Promise<void>;
  clearSaveConflict: () => void;
  /** Replace the buffer with the disk contents (clears dirty + stale).
   *  `onlyIfClean` aborts the swap (and flags diskStale) when the buffer is
   *  dirty *at resolve time* — the silent focus path uses it so keystrokes
   *  typed during the disk read are never clobbered. */
  reloadFromDisk: (
    workspaceId: string,
    path: string,
    opts?: { onlyIfClean?: boolean },
  ) => Promise<boolean>;
  /** Window-focus check: silently reload a clean stale buffer; flag a dirty one. */
  checkActiveAgainstDisk: (workspaceId: string) => Promise<void>;
}

const fileName = (path: string) => path.split("/").pop() ?? path;

// ─── Implementation ───────────────────────────────────────────────

export const useEditorStore = create<EditorStore>((set, get) => {
  /** Immutably patch one open file in one workspace. */
  const patchFile = (
    workspaceId: string,
    path: string,
    patch: (f: OpenFile) => OpenFile,
  ) =>
    set((s) => {
      const prev = s.filesByWs[workspaceId] ?? EMPTY_FILES;
      return {
        filesByWs: {
          ...s.filesByWs,
          [workspaceId]: prev.map((f) => (f.path === path ? patch(f) : f)),
        },
      };
    });

  const findFile = (workspaceId: string, path: string) =>
    (get().filesByWs[workspaceId] ?? EMPTY_FILES).find((f) => f.path === path);

  const setNav = (workspaceId: string, nav: NavHistory) =>
    set((s) => ({ navByWs: { ...s.navByWs, [workspaceId]: nav } }));

  /** Same file and caret: pushing it again would make Back a dead key. */
  const samePlace = (a: NavLocation | undefined, b: NavLocation) =>
    !!a && a.path === b.path && a.head === b.head;

  const pushCapped = (stack: NavLocation[], loc: NavLocation) =>
    samePlace(stack[stack.length - 1], loc)
      ? stack
      : [...stack, loc].slice(-NAV_HISTORY_CAP);

  /** Pop one stop off `from`, push the current place onto `to`, and go. */
  const step = async (workspaceId: string, dir: "back" | "forward") => {
    const nav = get().navByWs[workspaceId] ?? EMPTY_NAV;
    const from = dir === "back" ? nav.back : nav.forward;
    const to = dir === "back" ? nav.forward : nav.back;
    const target = from[from.length - 1];
    if (!target) return false;
    const here = locationProviders.get(workspaceId)?.() ?? null;
    const nextFrom = from.slice(0, -1);
    const nextTo = here ? pushCapped(to, here) : to;
    setNav(
      workspaceId,
      dir === "back"
        ? { back: nextFrom, forward: nextTo }
        : { back: nextTo, forward: nextFrom },
    );

    // The file may have been deleted, moved or declined since; the stop is
    // spent either way. A failed read rejects, so say which file is gone.
    try {
      await get().openFile(workspaceId, target.path);
    } catch {
      pushToast({
        level: "info",
        title: "Couldn't reopen file",
        body: `${fileName(target.path)} was moved or deleted.`,
        timeout: 4000,
      });
      return false;
    }
    // Declined without a confirm to ask: it has grown past the size limit.
    if (!findFile(workspaceId, target.path)) {
      pushToast({
        level: "info",
        title: "Couldn't reopen file",
        body: `${fileName(target.path)} is too large to open here — open it from the file tree to confirm.`,
        timeout: 4000,
      });
      return false;
    }
    const { path, ...restore } = target;
    set((s) => ({
      pendingRevealByWs: {
        ...s.pendingRevealByWs,
        [workspaceId]: { path, line: 1, restore },
      },
    }));
    return true;
  };

  return {
  filesByWs: {},
  activeByWs: {},
  saveConflict: null,
  pendingRevealByWs: {},
  navByWs: {},

  // ── Selectors ─────────────────────────────────────────────────

  getFiles: (workspaceId) => get().filesByWs[workspaceId] ?? EMPTY_FILES,

  getActivePath: (workspaceId) => {
    const byWs = get().activeByWs;
    return workspaceId in byWs ? byWs[workspaceId] : null;
  },

  getPendingReveal: (workspaceId) =>
    get().pendingRevealByWs[workspaceId] ?? null,

  isDirty: (workspaceId, path) => {
    const file = (get().filesByWs[workspaceId] ?? EMPTY_FILES).find(
      (f) => f.path === path,
    );
    return !!file && isFileDirty(file);
  },

  // ── Actions ───────────────────────────────────────────────────

  openFile: async (workspaceId, path, confirm, line, col) => {
    // Every open supersedes any previous reveal: a plain open clears a stale
    // one, an open-at-line replaces it on success below.
    const setReveal = (reveal: PendingReveal | null) =>
      set((s) => ({
        pendingRevealByWs: { ...s.pendingRevealByWs, [workspaceId]: reveal },
      }));
    setReveal(null);
    const reveal: PendingReveal | null =
      line == null ? null : col == null ? { path, line } : { path, line, col };

    const existing = (get().filesByWs[workspaceId] ?? EMPTY_FILES).find(
      (f) => f.path === path,
    );
    if (existing) {
      set((s) => ({ activeByWs: { ...s.activeByWs, [workspaceId]: path } }));
      if (reveal) setReveal(reveal);
      return;
    }

    let res = await ipc.readFileChecked(path);

    let confirmed = false;
    if (res.kind === "tooLarge") {
      const ok = confirm ? await confirm(res.size, path) : false;
      if (!ok) return;
      confirmed = true;
      res = await ipc.readFileChecked(path, Number.MAX_SAFE_INTEGER);
    }

    const lang = getExtension(path) === "h"
      ? await headerLang(workspaceId, path)
      : langForExtension(path);
    let newFile: OpenFile;
    if (res.kind === "binary" || res.kind === "unsupportedEncoding") {
      newFile = {
        path, content: "", savedContent: "", lang,
        kind: "binary",
        binaryReason: res.kind === "binary" ? "binary" : "unsupportedEncoding",
        mtime: res.mtime, size: res.size,
        version: 0, diskStale: false,
      };
    } else if (res.kind === "tooLarge") {
      return; // re-read above already handled; a second tooLarge is unreachable
    } else {
      if (!confirmed && res.size > LARGE_WARN_BYTES) {
        const ok = confirm ? await confirm(res.size, path) : false;
        if (!ok) return;
      }
      newFile = {
        path, content: res.content, savedContent: res.content,
        lang, kind: "text",
        mtime: res.mtime, size: res.size,
        version: 0, diskStale: false,
      };
    }

    set((s) => {
      const prev = s.filesByWs[workspaceId] ?? EMPTY_FILES;
      return {
        filesByWs: { ...s.filesByWs, [workspaceId]: [...prev, newFile] },
        activeByWs: { ...s.activeByWs, [workspaceId]: path },
        ...(reveal
          ? {
              pendingRevealByWs: {
                ...s.pendingRevealByWs,
                [workspaceId]: reveal,
              },
            }
          : {}),
      };
    });
  },

  revealLine: (workspaceId, path, line) => {
    if (!findFile(workspaceId, path)) return;
    // A fresh object on every call, so repeating the same jump still re-fires
    // EditorPane's reveal effect (it keys on the reveal's identity).
    const reveal: PendingReveal = { path, line: Math.max(1, Math.round(line)) };
    set((s) => ({
      pendingRevealByWs: { ...s.pendingRevealByWs, [workspaceId]: reveal },
    }));
  },

  clearPendingReveal: (workspaceId) =>
    set((s) => ({
      pendingRevealByWs: { ...s.pendingRevealByWs, [workspaceId]: null },
    })),

  closeFile: (workspaceId, path) => {
    set((s) => {
      const prev = s.filesByWs[workspaceId] ?? EMPTY_FILES;
      const remaining = prev.filter((f) => f.path !== path);

      const currentActive = s.activeByWs[workspaceId] ?? null;
      let nextActive: string | null = currentActive;

      if (currentActive === path) {
        const idx = prev.findIndex((f) => f.path === path);
        // Prefer the item after; fall back to the one before.
        nextActive = remaining[idx]?.path ?? remaining[idx - 1]?.path ?? null;
      }

      return {
        filesByWs: { ...s.filesByWs, [workspaceId]: remaining },
        activeByWs: { ...s.activeByWs, [workspaceId]: nextActive },
      };
    });
  },

  setActive: (workspaceId, path) =>
    set((s) => ({
      activeByWs: { ...s.activeByWs, [workspaceId]: path },
    })),

  reorderFiles: (workspaceId, fromIndex, toIndex) =>
    set((s) => {
      const prev = s.filesByWs[workspaceId] ?? EMPTY_FILES;
      if (
        fromIndex === toIndex ||
        fromIndex < 0 || fromIndex >= prev.length ||
        toIndex < 0 || toIndex >= prev.length
      ) {
        return {};
      }
      const next = [...prev];
      const [moved] = next.splice(fromIndex, 1);
      next.splice(toIndex, 0, moved);
      return { filesByWs: { ...s.filesByWs, [workspaceId]: next } };
    }),

  setContent: (workspaceId, path, content) =>
    set((s) => {
      const prev = s.filesByWs[workspaceId] ?? EMPTY_FILES;
      return {
        filesByWs: {
          ...s.filesByWs,
          [workspaceId]: prev.map((f) =>
            f.path === path ? { ...f, content, pendingEdit: false } : f,
          ),
        },
      };
    }),

  markEdited: (workspaceId, path) => {
    const file = findFile(workspaceId, path);
    if (!file || file.kind !== "text" || file.pendingEdit) return;
    patchFile(workspaceId, path, (f) => ({ ...f, pendingEdit: true }));
  },

  setLocationProvider: (workspaceId, provider) => {
    if (provider) locationProviders.set(workspaceId, provider);
    else locationProviders.delete(workspaceId);
  },

  recordLocation: (workspaceId, from) => {
    const here = from ?? locationProviders.get(workspaceId)?.() ?? null;
    if (!here) return;
    const nav = get().navByWs[workspaceId] ?? EMPTY_NAV;
    setNav(workspaceId, { back: pushCapped(nav.back, here), forward: [] });
  },

  openAsJump: async (workspaceId, path, opts = {}) => {
    const { confirm, line, col, root } = opts;
    if (root) workspaceRoots.set(workspaceId, root);
    // Taken now: the open may wait on the large-file confirm, and the
    // caller's own awaits (a workspace search) are already behind it.
    const origin =
      opts.from !== undefined ? opts.from : locationProviders.get(workspaceId)?.() ?? null;
    await get().openFile(workspaceId, path, confirm, line, col);
    // Declined: no stop, or Back would lead nowhere.
    if (!findFile(workspaceId, path)) return false;
    // Reopening the file already in front, with no line to go to, didn't move.
    if (origin && !(line == null && origin.path === path)) {
      get().recordLocation(workspaceId, origin);
    }
    return true;
  },

  navigateBack: (workspaceId) => step(workspaceId, "back"),
  navigateForward: (workspaceId) => step(workspaceId, "forward"),

  saveActive: async (workspaceId, opts) => {
    const activePath = get().getActivePath(workspaceId);
    if (!activePath) return;

    const file = findFile(workspaceId, activePath);
    if (!file || file.kind === "binary") return;

    try {
      // External-change guard: refuse to blind-write over a file that was
      // changed or deleted under the buffer (agents, tree file ops, conflict
      // resolutions all write directly to disk). The UI resolves the conflict
      // via a dialog and re-enters with `force`.
      if (!opts?.force) {
        const meta = await ipc.fileMeta(activePath);
        if (meta === null) {
          // Flag the buffer too: if the user dismisses the dialog ("Keep
          // editing"), the rouge status-bar chip stays as the signal.
          patchFile(workspaceId, activePath, (f) => ({ ...f, diskStale: true }));
          set({ saveConflict: { workspaceId, path: activePath, kind: "deleted" } });
          return;
        }
        if (meta.mtimeMs !== file.mtime) {
          patchFile(workspaceId, activePath, (f) => ({ ...f, diskStale: true }));
          set({ saveConflict: { workspaceId, path: activePath, kind: "changed" } });
          return;
        }
      }

      // Re-read the buffer after the await — the user may have kept typing.
      const latest = findFile(workspaceId, activePath) ?? file;
      const { mtime } = await ipc.writeFile(activePath, latest.content);
      // Only what was actually written counts as saved — keystrokes typed
      // during the write await must leave the buffer dirty.
      patchFile(workspaceId, activePath, (f) => ({
        ...f, savedContent: latest.content, mtime, diskStale: false,
      }));
      set((s) => ({
        saveConflict: s.saveConflict?.path === activePath ? null : s.saveConflict,
      }));
    } catch (e) {
      pushToast({
        level: "error",
        title: "Couldn't save file",
        body: `${fileName(activePath)}: ${e instanceof Error ? e.message : String(e)}`,
        timeout: 7000,
      });
    }
  },

  clearSaveConflict: () => set({ saveConflict: null }),

  reloadFromDisk: async (workspaceId, path, opts) => {
    const file = findFile(workspaceId, path);
    if (!file || file.kind === "binary") return false;

    try {
      const res = await ipc.readFileChecked(path);
      if (opts?.onlyIfClean) {
        // Keystroke race: the user may have typed while the read was in
        // flight. Judge dirtiness from the CURRENT state, not the snapshot.
        const current = findFile(workspaceId, path);
        if (!current || current.kind !== "text") return false;
        if (isFileDirty(current)) {
          patchFile(workspaceId, path, (f) => ({ ...f, diskStale: true }));
          return false;
        }
      }
      if (res.kind !== "text") {
        pushToast({
          level: "error",
          title: "Couldn't reload file",
          body: `${fileName(path)}: no longer readable as text.`,
          timeout: 7000,
        });
        return false;
      }
      patchFile(workspaceId, path, (f) => ({
        ...f,
        content: res.content,
        savedContent: res.content,
        mtime: res.mtime,
        size: res.size,
        diskStale: false,
        pendingEdit: false,
        version: f.version + 1,
      }));
      return true;
    } catch (e) {
      pushToast({
        level: "error",
        title: "Couldn't reload file",
        body: `${fileName(path)}: ${e instanceof Error ? e.message : String(e)}`,
        timeout: 7000,
      });
      return false;
    }
  },

  checkActiveAgainstDisk: async (workspaceId) => {
    const activePath = get().getActivePath(workspaceId);
    if (!activePath) return;

    const file = findFile(workspaceId, activePath);
    if (!file) return;

    let meta;
    try {
      meta = await ipc.fileMeta(activePath);
    } catch {
      return; // stat failure: stay quiet, the save guard will catch real trouble
    }

    // Keystroke race: the user may have typed during the stat await. Judge
    // dirtiness (and everything else) from the CURRENT state, never from the
    // pre-await snapshot.
    const fresh = findFile(workspaceId, activePath);
    if (!fresh) return;
    if (fresh.kind === "binary") {
      // Nothing to lose: an image on screen reads itself again at its new mtime.
      if (meta && meta.mtimeMs !== fresh.mtime)
        patchFile(workspaceId, activePath, (f) => ({ ...f, mtime: meta.mtimeMs, size: meta.size }));
      return;
    }

    const setStale = (stale: boolean) => {
      if (fresh.diskStale !== stale)
        patchFile(workspaceId, activePath, (f) => ({ ...f, diskStale: stale }));
    };

    if (meta === null) {
      // Deleted on disk. Never auto-close or auto-clear the buffer — flag it
      // and let the save guard prompt when the user actually saves.
      setStale(true);
      return;
    }
    if (meta.mtimeMs === fresh.mtime) {
      setStale(false); // disk matches again (e.g. checkout back)
      return;
    }

    if (isFileDirty(fresh)) {
      // Unsaved local edits + external change: quiet signal only; the
      // reload-or-overwrite dialog appears when they save.
      setStale(true);
      return;
    }

    // Clean buffer: silently refresh it from disk — but only if it is STILL
    // clean when the read resolves (the user may type meanwhile).
    const ok = await get().reloadFromDisk(workspaceId, activePath, { onlyIfClean: true });
    if (ok) {
      pushToast({
        level: "info",
        title: "Reloaded — changed on disk",
        body: fileName(activePath),
        timeout: 4000,
      });
    }
  },
  };
});
