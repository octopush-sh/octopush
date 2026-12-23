import { useEffect, useSyncExternalStore } from "react";
import { listen } from "@tauri-apps/api/event";
import { AlertTriangle, CheckCircle, XCircle, Info, X } from "lucide-react";
import { Button, IconAction } from "./controls/Button";
import { CommandText } from "./CommandText";

export type ToastLevel = "info" | "success" | "warning" | "error";

export interface Toast {
  id: string;
  level: ToastLevel;
  title: string;
  body?: string;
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

/** Show a toast in whichever `ToastContainer` is mounted, now or next. It
 *  leaves after `timeout` ms (default 5000), counted from this call. */
export function pushToast(t: Omit<Toast, "id">) {
  const id = String(++toastId);
  setLiveToasts([...liveToasts, { ...t, id }]);
  timers.set(
    id,
    setTimeout(() => removeToast(id), t.timeout ?? 5000),
  );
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
        <div
          key={t.id}
          role={t.level === "error" ? "alert" : "status"}
          data-level={t.level}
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
            <div className="text-[12.5px] font-medium leading-[1.4] text-octo-ivory">{t.title}</div>
            {t.body && (
              <div className="mt-0.5 break-words text-[12px] leading-[1.45] text-octo-sage">
                <CommandText text={t.body} command={t.command} />
              </div>
            )}
            {t.action && (
              <Button
                variant="ghost"
                className="mt-2"
                onClick={() => {
                  t.action?.onClick();
                  dismiss(t.id);
                }}
              >
                {t.action.label}
              </Button>
            )}
          </div>
          <IconAction icon={X} label="Dismiss notification" onClick={() => dismiss(t.id)} className="-my-0.5" />
        </div>
      ))}
    </div>
  );
}
