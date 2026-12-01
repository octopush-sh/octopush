// @vitest-environment jsdom
import { describe, it, expect, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { useOnline } from "./useOnline";

function setOnline(on: boolean) {
  Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => on });
}

afterEach(() => setOnline(true));

describe("useOnline", () => {
  it("reads the webview's network state and follows its online / offline events", () => {
    setOnline(true);
    const { result } = renderHook(() => useOnline());
    expect(result.current).toBe(true);
    act(() => {
      setOnline(false);
      window.dispatchEvent(new Event("offline"));
    });
    expect(result.current).toBe(false);
    act(() => {
      setOnline(true);
      window.dispatchEvent(new Event("online"));
    });
    expect(result.current).toBe(true);
  });
});
