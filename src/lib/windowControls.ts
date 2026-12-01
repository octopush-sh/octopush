/**
 * The window controls' room (#1402).
 *
 * The windows use `titleBarStyle: Overlay`, so macOS draws the traffic lights
 * over the webview's top-left corner (`trafficLightPosition` 16 × 22 in
 * tauri.conf.json, and the same for Quick View, `file_open.rs`). Anything
 * that reaches that corner starts its content `--window-controls-w` from the
 * window's left edge, on a `--bar-h` line, where the lights sit centred.
 *
 * One class, used by the window bar's left track, every room header
 * (`RoomHeader`) and Quick View's header, so the room can't drift between
 * them. It is padding, not a spacer: a header that wraps (the Logbook's)
 * starts its next line at the same x, and the bar's measured floor
 * (`lib/barFloor.ts`) counts a track's padding.
 *
 * macOS full-screen hides the lights. The bar keeps the room there, so the
 * rooms keep it too: one rule, and nothing jumps on entering full-screen.
 */
export const WINDOW_CONTROLS_ROOM = "pl-[var(--window-controls-w)]";

/** The traffic lights' span from their x: three 14px buttons on a 20px
 *  pitch (AppKit's standard window buttons). */
export const TRAFFIC_LIGHTS_SPAN = 54;
