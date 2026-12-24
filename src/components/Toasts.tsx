import { useEffect, useRef, useSyncExternalStore } from "react";
import { listen } from "@tauri-apps/api/event";
import { AlertTriangle, CheckCircle, XCircle, Info, X } from "lucide-react";
import { Button, IconAction } from "./controls/Button";
import { CommandText } from "./CommandText";
import { useStatusLine } from "./StatusLine";
import { reportTime, statusReport } from "../lib/statusReport";

export type ToastLevel = "info" | "success" | "warning" | "error";

export interface Toast {
  id: string;
  level: ToastLevel;
  title: string;
  /** What it says. A long one is folded to its first lines and opens in
   *  place; give an error whole. */
  body?: string;
  /** The whole error, when `body` can only hold a part of it in a sentence:
   *  under `body` once the toast is opened, and what Copy takes. */
  detail?: string;
  /** A command `body` names, set in mono and selectable so it can be copied. */
  command?: string;
  timeout?: number;
  /** Optional primary action (e.g. "Rename"). Clicking it runs `onClick` and
   *  dismisses the toast. */
  action?: { label: string; onClick: () => void };
}

/** Each level's icon and ink. The icon carries the level as well as its
 *  ink, so it never rests on colour alone; info is quiet (mute), the rest
 *  take their status ink. */
const ICONS: Record<ToastLevel, React.ReactNode> = {
  info: <Info size={15} aria-hidden className="text-octo-mute" />,
  success: <CheckCircle size={15} aria-hidden className="text-octo-verdigris" />,
  warning: <AlertTriangle size={15} aria-hidden className="text-octo-warning" />,
  error: <XCircle size={15} aria-hidden className="text-octo-rouge" />,
};

/** A toast (Atelier, refined, #1352, spec §4.1): a `panel` card with a
 *  12px corner, lifted by `--lift-float` because it floats over the window;
 *  its edge the soft hairline, or the level's ink for a warning or an error. */
const TOAST_CARD =
  "octo-rise-in pointer-events-auto flex w-80 items-start gap-2.5 rounded-card border bg-octo-panel py-2.5 pl-3 pr-2 shadow-[var(--lift-float)]";

let toastId = 0;

// The live toasts are module state, not a container's own: the app mounts a
// different `ToastContainer` per top-level view (Welcome, New project, the
// shell), so a toast pushed while one is on screen — or before any is —
// must still be there when the next one mounts (#642).
let liveToasts: Toast[] = [];
const subscribers = new Set<() => void>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();

function setLiveToasts(next: Toast[]) {
  liveToasts = next;
  subscribers.forEach((notify) => notify());
}

function subscribe(notify: () => void) {
  subscribers.add(notify);
  return () => {
    subscribers.delete(notify);
  };
}

function removeToast(id: string) {
  const timer = timers.get(id);
  if (timer !== undefined) clearTimeout(timer);
  timers.delete(id);
  if (liveToasts.some((x) => x.id === id)) setLiveToasts(liveToasts.filter((x) => x.id !== id));
}

/** Its time starts, or starts again. */
function startTimer({ id, timeout }: Toast) {
  clearTimeout(timers.get(id));
  timers.set(
    id,
    setTimeout(() => removeToast(id), timeout ?? 5000),
  );
}

/** Keep a toast on the screen until `startTimer` or its dismissal. */
function holdToast(id: string) {
  clearTimeout(timers.get(id));
  timers.delete(id);
}

/** Show a toast in whichever `ToastContainer` is mounted, now or next. It
 *  leaves after `timeout` ms (default 5000), counted from this call, and from
 *  the last time the pointer or the focus left it. */
export function pushToast(t: Omit<Toast, "id">) {
  const toast = { ...t, id: String(++toastId) };
  setLiveToasts([...liveToasts, toast]);
  startTimer(toast);
}

/** Test-only: drop every toast and its timer. */
export function resetToastsForTest() {
  timers.forEach((timer) => clearTimeout(timer));
  timers.clear();
  setLiveToasts([]);
}

export function ToastContainer() {
  const toasts = useSyncExternalStore(subscribe, () => liveToasts);
  const push = pushToast;
  const dismiss = removeToast;

  // Listen for backend-emitted notification events.
  useEffect(() => {
    const unsubs: (() => void)[] = [];

    listen<{ sessionId: string; message: string }>("octopush://budget-warning", (ev) => {
      push({
        level: "warning",
        title: "Budget warning",
        body: ev.payload.message,
      });
    }).then((u) => unsubs.push(u));

    listen<{ sessionId: string; error: string }>("octopush://session-error", (ev) => {
      push({
        level: "error",
        title: "Session error",
        body: ev.payload.error,
      });
    }).then((u) => unsubs.push(u));

    listen<{ sessionId: string }>("pty://exit", (ev) => {
      push({
        level: "info",
        title: "Session exited",
        body: `Session ${ev.payload.sessionId.slice(0, 8)}… has ended.`,
      });
    }).then((u) => unsubs.push(u));

    return () => unsubs.forEach((u) => u());
  }, [push]);

  if (toasts.length === 0) return null;

  return (
    <div className="pointer-events-none fixed right-4 bottom-[calc(var(--status-h)+12px)] z-50 flex flex-col gap-2">
      {toasts.map((t) => (
        <ToastCard key={t.id} toast={t} onDismiss={() => dismiss(t.id)} />
      ))}
    </div>
  );
}

/** One toast. Its message can be read whole, selected and copied (#1898), so
 *  it doesn't leave while it is being read: not under the pointer, not with
 *  the focus in it, and not once it was opened, until it is folded again. */
function ToastCard({ toast: t, onDismiss }: { toast: Toast; onDismiss: () => void }) {
  const held = useRef({ pointer: false, focus: false, open: false });
  const hold = (by: Partial<(typeof held)["current"]>) => {
    Object.assign(held.current, by);
    const { pointer, focus, open } = held.current;
    if (pointer || focus || open) holdToast(t.id);
    else startTimer(t);
  };
  // Its container swapped with the view while it was held: the next one
  // shows it afresh, so its time starts again (never for one that has left).
  useEffect(
    () => () => {
      if (liveToasts.includes(t) && !timers.has(t.id)) startTimer(t);
    },
    [t],
  );
  // The detail only when the body doesn't already say all of it.
  const more = t.detail && !t.body?.includes(t.detail) ? t.detail : "";
  const message = [t.body, more].filter(Boolean).join("\n");
  const copies = t.level === "error" || t.level === "warning" || more !== "";
  return (
    <div
      data-level={t.level}
      onMouseEnter={() => hold({ pointer: true })}
      onMouseLeave={() => hold({ pointer: false })}
      onFocus={() => hold({ focus: true })}
      onBlur={(e) => hold({ focus: e.currentTarget.contains(e.relatedTarget) })}
      className={`${TOAST_CARD} ${
        t.level === "error"
          ? "border-octo-rouge/40"
          : t.level === "warning"
            ? "border-octo-warning/40"
            : "border-octo-hairline-soft"
      }`}
    >
      <span className="mt-[2px] shrink-0">{ICONS[t.level]}</span>
      <div className="min-w-0 flex-1 py-px">
        <ToastMessage toast={t} message={message} copies={copies} onOpenChange={(open) => hold({ open })} />
        {t.action && (
          <Button
            variant="ghost"
            className="mt-2"
            onClick={() => {
              t.action?.onClick();
              onDismiss();
            }}
          >
            {t.action.label}
          </Button>
        )}
      </div>
      <IconAction icon={X} label="Dismiss notification" onClick={onDismiss} className="-my-0.5" />
    </div>
  );
}

/** The toast's words, announced as they arrive, and beside them the buttons
 *  that open and copy them, which are not. */
function ToastMessage({
  toast: t, message, copies, onOpenChange,
}: {
  toast: Toast;
  message: string;
  copies: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const arrived = useRef(Date.now());
  const { line, actions } = useStatusLine({
    text: message,
    render: (shown) => <CommandText text={shown} command={t.command} />,
    lines: 6,
    copy: copies ? () => statusReport([t.title, message].filter(Boolean).join("\n"), [["Time", reportTime(arrived.current)]]) : undefined,
    onOpenChange,
    className: "text-[12px] leading-[1.45] text-octo-sage",
    openClassName: "max-h-[40vh] overflow-y-auto",
  });
  return (
    <div className="flex min-w-0 items-end">
      <div role={t.level === "error" ? "alert" : "status"} className="min-w-0 flex-1">
        <div className="octo-selectable cursor-text text-[12.5px] font-medium leading-[1.4] text-octo-ivory">{t.title}</div>
        {message && <div className="mt-0.5 flex min-w-0">{line}</div>}
      </div>
      {actions}
    </div>
  );
}
