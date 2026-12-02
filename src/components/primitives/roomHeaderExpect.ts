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
  const classes = header.className.split(/\s+/).filter(Boolean);
  expect(classes).toContain(WINDOW_CONTROLS_ROOM);
  expect(classes).toContain("min-h-[var(--bar-h)]");
  // The line is the bar's height and the room is the only left inset: no
  // height, vertical padding or other left padding of a caller's own
  // (`h-14 py-2` would take the header off the bar's line).
  const own = classes.filter((c) => c !== WINDOW_CONTROLS_ROOM && c !== "min-h-[var(--bar-h)]");
  expect(own.filter((c) => /^(h|min-h|max-h|size|p|py|pt|pb|pl|px)-/.test(c)), "a height or padding of its own").toEqual([]);
  expect(header).toHaveAttribute("data-tauri-drag-region", "deep");
  for (const el of header.querySelectorAll("[data-tauri-drag-region]")) {
    expect(el.getAttribute("data-tauri-drag-region"), el.outerHTML.slice(0, 80)).toBe("false");
  }
  return header;
}
