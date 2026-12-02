import { describe, it, expect } from "vitest";
import { TRAFFIC_LIGHTS_SPAN, TRAFFIC_LIGHT_MAX_H, WINDOW_CONTROLS_ROOM } from "./windowControls";
import { bars } from "./tokens";

/** The main window's config, where the traffic lights are placed. */
async function mainWindow(): Promise<Record<string, unknown>> {
  // @ts-expect-error node:fs is untyped in this project
  const fs = await import("node:fs");
  const conf = JSON.parse(fs.readFileSync("src-tauri/tauri.conf.json", "utf8"));
  return conf.app.windows.find((w: { label: string }) => w.label === "main");
}

describe("the window controls' room (#1402)", () => {
  it("is the window-controls token, as padding", () => {
    expect(WINDOW_CONTROLS_ROOM).toBe("pl-[var(--window-controls-w)]");
  });

  it("holds the traffic lights where tauri.conf.json puts them: clear of the room, inside the bar's line", async () => {
    const main = await mainWindow();
    expect(main.titleBarStyle).toBe("Overlay");
    const { x, y } = main.trafficLightPosition as { x: number; y: number };
    // `x` is the close button's left edge: the lights end before the room
    // does, with air to spare.
    expect(x + TRAFFIC_LIGHTS_SPAN).toBeLessThanOrEqual(parseFloat(bars.windowControls) - 8);
    // `y` is not their centre: tao makes the title bar that holds them
    // `button height + y` tall (`inset_traffic_lights`). That band fits
    // inside the bar's line, and every room header is that line. Whether
    // they look centred on it is a check on a real Mac.
    expect(TRAFFIC_LIGHT_MAX_H + y).toBeLessThanOrEqual(parseFloat(bars.bar));
  });
});
