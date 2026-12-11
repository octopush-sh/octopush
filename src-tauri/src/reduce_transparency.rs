//! macOS "Reduce transparency" (System Settings › Accessibility › Display),
//! carried to the webview (#1355).
//!
//! WKWebView doesn't support the `prefers-reduced-transparency` media query,
//! so the CSS can't see this setting by itself. The core reads it from
//! `NSWorkspace.accessibilityDisplayShouldReduceTransparency` at launch and
//! again on every `NSWorkspaceAccessibilityDisplayOptionsDidChangeNotification`.
//! It keeps the value in [`current`] for the first paint
//! (`get_reduce_transparency`) and emits [`CHANGED_EVENT`] when the value
//! changes. The webview mirrors it as `data-reduce-transparency` on `<html>`
//! (`src/lib/reduceTransparency.ts`), and `src/styles.css` drops the sheet
//! scrim's blur and makes the scrim denser under it.
//!
//! Every other platform reports `false`: nothing there to read.

use std::sync::atomic::{AtomicBool, Ordering};

use serde::Serialize;

/// The event the webview listens to (`ipc.onReduceTransparencyChanged`).
pub const CHANGED_EVENT: &str = "octo://reduce-transparency";

/// What [`CHANGED_EVENT`] carries: `{"reduce":true}` while the setting is on.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct ReduceTransparencyPayload {
    pub reduce: bool,
}

pub fn payload(reduce: bool) -> ReduceTransparencyPayload {
    ReduceTransparencyPayload { reduce }
}

/// The payload to emit when the setting goes from `previous` to `now`.
/// `None` means nothing changed: the notification fires for every display
/// option (Increase contrast, Reduce motion…), not just this one.
pub fn transition(previous: bool, now: bool) -> Option<ReduceTransparencyPayload> {
    (previous != now).then_some(payload(now))
}

/// The last value read. Off until [`setup`] reads the real one.
static REDUCE: AtomicBool = AtomicBool::new(false);

/// The setting as last read; `false` off macOS.
pub fn current() -> bool {
    REDUCE.load(Ordering::Acquire)
}

/// Record a fresh read and, if it changed, tell every window.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn record(app: &tauri::AppHandle, now: bool) {
    let previous = REDUCE.swap(now, Ordering::AcqRel);
    if let Some(p) = transition(previous, now) {
        use tauri::Emitter;
        if let Err(e) = app.emit(CHANGED_EVENT, p) {
            tracing::warn!(error = %e, "couldn't emit the Reduce transparency setting");
        }
    }
}

/// At launch, on the main thread: read the setting now, then follow it.
pub fn setup(app: &tauri::AppHandle) {
    #[cfg(target_os = "macos")]
    macos::follow(app);
    #[cfg(not(target_os = "macos"))]
    let _ = app;
}

#[cfg(target_os = "macos")]
mod macos {
    use std::ptr::NonNull;

    use block2::RcBlock;
    use objc2_app_kit::{NSWorkspace, NSWorkspaceAccessibilityDisplayOptionsDidChangeNotification};
    use objc2_foundation::NSNotification;

    fn read() -> bool {
        NSWorkspace::sharedWorkspace().accessibilityDisplayShouldReduceTransparency()
    }

    pub(super) fn follow(app: &tauri::AppHandle) {
        super::record(app, read());

        let handle = app.clone();
        let block = RcBlock::new(move |_note: NonNull<NSNotification>| super::record(&handle, read()));
        let center = NSWorkspace::sharedWorkspace().notificationCenter();
        // SAFETY: the binding asks that `obj` be of the right type, that
        // `queue` meet its own requirements, and that the block be sendable.
        // `obj` and `queue` are `None`, so the first two have nothing to
        // check. The block is sendable: it captures only an `AppHandle`,
        // which is `Send + Sync`, and on whatever thread it runs it only
        // reads an `NSWorkspace` property, swaps an atomic and calls `emit`.
        // The name is AppKit's own constant, a valid NSString for the life
        // of the process. The block owns what it captures, so it is
        // `'static`, and the center copies it.
        let observer = unsafe {
            center.addObserverForName_object_queue_usingBlock(
                Some(NSWorkspaceAccessibilityDisplayOptionsDidChangeNotification),
                None,
                None,
                &block,
            )
        };
        // The center keeps the registration for as long as the app runs.
        // The token would only matter for removing it, and we never do.
        drop(observer);
    }
}
