// Test helper (#1402), shared by every room's tests: a room's header leaves
// the traffic lights the window bar's room and drags the window as the bar
// does. Not a test file itself; imported by them.
import { expect } from "vitest";
import { WINDOW_CONTROLS_ROOM } from "../../lib/windowControls";

/** Asserts the room under `root` heads with one `RoomHeader`: the first
 *  header in the room, a `--bar-h` line, the window controls' room (the
 *  class the bar's left track takes), a deep drag region with nothing inside
 *  that stops it. Returns the header. */
export function expectRoomHeader(root: ParentNode): HTMLElement {
  const headers = root.querySelectorAll<HTMLElement>("[data-room-header]");
  expect(headers).toHaveLength(1);
  const header = headers[0];
  expect(header.tagName).toBe("HEADER");
  expect(root.querySelector("header")).toBe(header);
  expect(header.className.split(/\s+/)).toContain(WINDOW_CONTROLS_ROOM);
  expect(header.className).toContain("min-h-[var(--bar-h)]");
  // No other left padding competes with the room's.
  expect(header.className).not.toMatch(/(^|\s)(pl|px|p)-(?!\[var\(--window-controls-w\)\])/);
  expect(header).toHaveAttribute("data-tauri-drag-region", "deep");
  for (const el of header.querySelectorAll("[data-tauri-drag-region]")) {
    expect(el.getAttribute("data-tauri-drag-region"), el.outerHTML.slice(0, 80)).toBe("false");
  }
  return header;
}
