import { describe, it, expect } from "vitest";
import { TRAFFIC_LIGHTS_SPAN, WINDOW_CONTROLS_ROOM } from "./windowControls";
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

  it("fits where tauri.conf.json puts the traffic lights: clear of them, and centred on a bar-height line", async () => {
    const main = await mainWindow();
    expect(main.titleBarStyle).toBe("Overlay");
    const { x, y } = main.trafficLightPosition as { x: number; y: number };
    // The lights end before the room does, with air to spare.
    expect(x + TRAFFIC_LIGHTS_SPAN).toBeLessThanOrEqual(parseFloat(bars.windowControls) - 8);
    // Centred on the bar (and on every room header, which is `--bar-h`).
    expect(2 * y).toBe(parseFloat(bars.bar));
  });
});
