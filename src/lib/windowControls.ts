/**
 * The window controls' room (#1402).
 *
 * The windows use `titleBarStyle: Overlay`, so macOS draws the traffic lights
 * over the webview's top-left corner (`trafficLightPosition` 16 × 22 in
 * tauri.conf.json, and the same for Quick View, `file_open.rs`). Anything
 * that reaches that corner starts its content `--window-controls-w` from the
 * window's left edge, on a `--bar-h` line.
 *
 * What the position guarantees: `x` is the close button's left edge, so the
 * three lights end at `x + TRAFFIC_LIGHTS_SPAN`, inside the room. `y` is not
 * the lights' centre: tao (`inset_traffic_lights`) makes the title bar that
 * holds them `button height + y` tall, so they sit within the window's top
 * `TRAFFIC_LIGHT_MAX_H + y` px, inside the bar-height line. That they look
 * centred on it is checked by eye on a Mac, not by a test.
 *
 * One class, used by the window bar's left track, every room header
 * (`RoomHeader`) and Quick View's header, so the room can't drift between
 * them. It is padding, not a spacer: a header that wraps (the Logbook's,
 * Mission Control's) starts its next line at the same x, and the bar's
 * measured floor (`lib/barFloor.ts`) counts a track's padding.
 *
 * macOS full-screen hides the lights. The bar keeps the room there, so the
 * rooms keep it too: one rule, and nothing jumps on entering full-screen.
 */
export const WINDOW_CONTROLS_ROOM = "pl-[var(--window-controls-w)]";

/** The traffic lights' span from their x: three 14px buttons on a 20px
 *  pitch (AppKit's standard window buttons). */
export const TRAFFIC_LIGHTS_SPAN = 54;

/** The tallest an AppKit standard window button is (its frame is 14 × 16). */
export const TRAFFIC_LIGHT_MAX_H = 16;
