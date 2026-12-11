/** Every window follows macOS "Reduce transparency" from the start (#1355):
 *  the entry point begins following before it renders anything. */
import { describe, it, expect, vi } from "vitest";

const { followReduceTransparency, render } = vi.hoisted(() => ({
  followReduceTransparency: vi.fn(() => () => {}),
  render: vi.fn(),
}));

vi.mock("./lib/reduceTransparency", () => ({ followReduceTransparency }));
vi.mock("./lib/ipc", () => ({ ipc: { currentWindowLabel: () => "main" } }));
vi.mock("react-dom/client", () => ({ default: { createRoot: () => ({ render }) } }));

describe("main.tsx", () => {
  it("follows Reduce transparency at startup, before the first render", async () => {
    document.body.innerHTML = '<div id="root"></div>';
    await import("./main");
    expect(followReduceTransparency).toHaveBeenCalledTimes(1);
    expect(followReduceTransparency.mock.invocationCallOrder[0]).toBeLessThan(render.mock.invocationCallOrder[0]);
  });
});
