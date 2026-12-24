import { describe, it, expect } from "vitest";
import { turnstile } from "./turnstile";

const settle = () => new Promise((r) => setTimeout(r, 0));

describe("turnstile", () => {
  it("runs at most so many at once, and skips what was given up on before its turn", async () => {
    const inTurn = turnstile(2);
    const started: number[] = [];
    const finish: (() => void)[] = [];
    const gone = new AbortController();
    const here = new AbortController().signal;
    for (const n of [0, 1, 2, 3]) {
      void inTurn(n === 2 ? gone.signal : here, () => {
        started.push(n);
        return new Promise<void>((r) => finish.push(r));
      });
    }
    await settle();
    expect(started).toEqual([0, 1]);
    gone.abort();
    finish[0]();
    await settle();
    expect(started).toEqual([0, 1, 3]);
  });

  it("a job that fails, or throws before it starts, gives its turn back", async () => {
    const inTurn = turnstile(1);
    const { signal } = new AbortController();
    await expect(inTurn(signal, () => { throw new Error("no"); })).rejects.toThrow("no");
    await expect(inTurn(signal, () => Promise.reject(new Error("late")))).rejects.toThrow("late");
    await expect(inTurn(signal, async () => 7)).resolves.toBe(7);
  });
});
