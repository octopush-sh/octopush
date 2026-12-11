/** The webview's half of the Reduce transparency contract (#1355): the
 *  command and event names, and the payload field. The Rust side pins its
 *  half in `tests.rs` (`reduce_transparency_tests`). */
import { describe, it, expect, vi, afterEach } from "vitest";
// The inert `listen` mock from `src/test-setup.ts`, which `ipc` is bound to.
import { listen as listenFn } from "@tauri-apps/api/event";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { ipc } from "./ipc";

const listen = vi.mocked(listenFn) as unknown as ReturnType<typeof vi.fn>;
const inert = listen.getMockImplementation();
afterEach(() => {
  listen.mockReset();
  if (inert) listen.mockImplementation(inert);
  clearMocks();
});

describe("ipc Reduce transparency", () => {
  it("reads the setting with get_reduce_transparency", async () => {
    const commands: string[] = [];
    mockIPC((cmd) => {
      commands.push(cmd);
      return cmd === "get_reduce_transparency";
    });
    await expect(ipc.getReduceTransparency()).resolves.toBe(true);
    expect(commands).toEqual(["get_reduce_transparency"]);
  });

  it("follows octo://reduce-transparency and hands on payload.reduce", async () => {
    const off = vi.fn();
    listen.mockReset().mockResolvedValueOnce(off);
    const handler = vi.fn();
    await expect(ipc.onReduceTransparencyChanged(handler)).resolves.toBe(off);
    expect(listen).toHaveBeenCalledTimes(1);
    expect(listen.mock.calls[0][0]).toBe("octo://reduce-transparency");
    listen.mock.calls[0][1]({ payload: { reduce: true } });
    listen.mock.calls[0][1]({ payload: { reduce: false } });
    expect(handler.mock.calls).toEqual([[true], [false]]);
  });
});
