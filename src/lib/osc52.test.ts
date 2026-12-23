import { describe, it, expect, vi } from "vitest";
import { Terminal } from "@xterm/xterm";
import {
  attachOsc52Clipboard,
  decodeOsc52,
  OSC52_MAX_BASE64,
  OSC52_MIN_INTERVAL_MS,
} from "./osc52";
import { isTypedInput } from "./xtermReports";

/** base64 of the UTF-8 bytes — how a program encodes an OSC 52 payload. */
function b64(text: string): string {
  let bin = "";
  new TextEncoder().encode(text).forEach((b) => {
    bin += String.fromCharCode(b);
  });
  return btoa(bin);
}

describe("decodeOsc52", () => {
  it("decodes the payload as UTF-8, not Latin-1", () => {
    // The strings the clipboard bug report was about: accents, a dash, a box bar.
    expect(decodeOsc52(`c;${b64("información — Móvil │")}`)).toBe("información — Móvil │");
    expect(decodeOsc52(`c;${b64("中文 ✓ 🐙")}`)).toBe("中文 ✓ 🐙");
  });

  it("accepts an empty selection parameter and several selections", () => {
    expect(decodeOsc52(`;${b64("x")}`)).toBe("x");
    expect(decodeOsc52(`pc0;${b64("x")}`)).toBe("x");
  });

  it("tolerates whitespace a sender wrapped into the base64", () => {
    const enc = b64("hello world");
    expect(decodeOsc52(`c;${enc.slice(0, 4)}\n ${enc.slice(4)}`)).toBe("hello world");
  });

  it("refuses a query — the clipboard is never read back into the PTY", () => {
    expect(decodeOsc52("c;?")).toBeNull();
    expect(decodeOsc52(";?")).toBeNull();
  });

  it("refuses clears, malformed input and bad base64", () => {
    expect(decodeOsc52("c;")).toBeNull();
    expect(decodeOsc52("")).toBeNull();
    expect(decodeOsc52("c")).toBeNull();
    expect(decodeOsc52("c;%%%")).toBeNull();
    expect(decodeOsc52(`c;${btoa("")}`)).toBeNull();
  });

  it("refuses oversized payloads", () => {
    expect(decodeOsc52(`c;${"A".repeat(OSC52_MAX_BASE64 + 4)}`)).toBeNull();
  });
});

// ─── The gate, against the real xterm ─────────────────────────────
// These run the actual @xterm/xterm 5.5.0 parser, never opened into the DOM
// (the core parses, answers queries and runs write callbacks without a
// renderer), so the ordering the gate relies on — writes parsed in order, a
// write's callback after its chunk, the OSC handler fired while its chunk is
// being parsed — is the real thing, not a mock's idea of it.

const enc = (s: string) => new TextEncoder().encode(s);
/** A complete OSC 52 write sequence, ST-terminated. */
const osc52 = (text: string) => `\x1b]52;c;${b64(text)}\x1b\\`;
/** Let xterm's write loop (a setTimeout 0) run. */
const parsed = () => new Promise<void>((r) => setTimeout(r, 25));

function harness() {
  const term = new Terminal({ allowProposedApi: true });
  const copies: string[] = [];
  let allowed = true;
  const bridge = attachOsc52Clipboard(term, {
    canCopy: () => allowed,
    copy: (t) => copies.push(t),
  });
  return {
    term,
    bridge,
    copies,
    allow(v: boolean) {
      allowed = v;
    },
    cleanup() {
      bridge.dispose();
      term.dispose();
    },
  };
}

describe("attachOsc52Clipboard — against the real xterm", () => {
  it("copies from live output and never from replayed history, even when both are queued at once", async () => {
    const h = harness();
    // What a reattach looks like: history first, live output right behind it,
    // all queued before the parser has touched any of it.
    h.bridge.write(enc(`old prompt ${osc52("stale")}`), true);
    h.bridge.write(enc(`still old ${osc52("staler")}`), true);
    h.bridge.write(enc(`new ${osc52("fresh")}`), false);
    await parsed();
    expect(h.copies).toEqual(["fresh"]);
    h.cleanup();
  });

  it("is not fooled by terminal answers or input while history is parsing", async () => {
    // Replayed scrollback can contain queries the terminal answers through
    // onData (DA1 here); nothing that happens on the way out opens the gate.
    const h = harness();
    const answers: string[] = [];
    h.term.onData((d) => answers.push(d));
    h.bridge.write(enc(`\x1b[c ${osc52("stale")}`), true);
    h.bridge.write(enc(osc52("stale too")), true);
    await parsed();
    expect(answers.length).toBeGreaterThan(0);
    expect(h.copies).toEqual([]);
    h.cleanup();
  });

  it("says marked history is being parsed exactly while xterm answers the queries in it, not live ones (#1739)", async () => {
    // A prompt's or a CLI's queries, as a reattach replays them: device
    // attributes (DA1, DA2) and a cursor-position request. xterm answers
    // each through onData while it parses the chunk that holds it.
    const h = harness();
    const answers: Array<{ data: string; marked: boolean }> = [];
    h.term.onData((data) => answers.push({ data, marked: h.bridge.inMarkedHistory() }));
    h.bridge.write(enc("\x1b[c\x1b[6n"), true, true);
    h.bridge.write(enc("\x1b[>c"), true, true);
    // Live output right behind the history: the program asks now.
    h.bridge.write(enc("\x1b[c"), false);
    expect(h.bridge.inMarkedHistory()).toBe(true);
    await parsed();
    expect(answers.map((a) => a.marked)).toEqual([true, true, true, false]);
    expect(answers[0].data).toMatch(/^\x1b\[\?[\d;]*c$/);
    expect(answers[1].data).toMatch(/^\x1b\[\d+;\d+R$/);
    expect(answers[2].data).toMatch(/^\x1b\[>[\d;]*c$/);
    expect(answers[3].data).toBe(answers[0].data);
    expect(h.bridge.inMarkedHistory()).toBe(false);
    h.cleanup();
  });

  it("never reads unmarked history as marked: a daemon from before the marker tags live output too (#1739)", async () => {
    // Such a daemon's reattached pane gets every chunk tagged as history, live
    // output included: OSC 52 stays shut there, but the live program's
    // queries must still be answered.
    const h = harness();
    const answers: Array<{ data: string; marked: boolean }> = [];
    h.term.onData((data) => answers.push({ data, marked: h.bridge.inMarkedHistory() }));
    h.bridge.write(enc(`\x1b[c\x1b[2;1H\x1b[6n ${osc52("stale")}`), true);
    expect(h.bridge.inMarkedHistory()).toBe(false);
    await parsed();
    expect(answers.map((a) => a.data)).toEqual(["\x1b[?1;2c", "\x1b[2;1R"]);
    expect(answers.every((a) => !a.marked)).toBe(true);
    expect(h.copies).toEqual([]);
    h.cleanup();
  });

  /** What reaches the PTY from `term`: everything xterm sends through
   *  `onData`, less what TerminalPane holds back there (its answers while
   *  marked history is parsed; keys and pastes always go). */
  function ptyOf(term: Terminal, bridge: { inMarkedHistory(): boolean }) {
    const pty: string[] = [];
    term.onData((data) => {
      if (!isTypedInput(data) && bridge.inMarkedHistory()) return;
      pty.push(data);
    });
    return pty;
  }

  it("keeps a fresh shell's answers to an earlier life's queries out, and answers its own at once (#1795)", async () => {
    // Opened, so xterm answers colour queries too (they need its theme).
    const host = document.createElement("div");
    document.body.appendChild(host);
    const h = harness();
    h.term.open(host);
    const answers: string[] = [];
    h.term.onData((d) => answers.push(d));
    const pty = ptyOf(h.term, h.bridge);
    // A restored terminal whose earlier life ran tmux: the backend tags the
    // log the new shell's attach replays as exact history. In it, the
    // queries tmux sent: foreground and background colour (OSC 10/11),
    // synchronized output (DECRQM 2026), device attributes (DA1, DA2).
    h.bridge.write(enc("user@host:~$ tmux\r\n\x1b]10;?\x1b\\\x1b]11;?\x07"), true, true);
    h.bridge.write(enc("\x1b[?2026$p\x1b[c\x1b[>c[detached]\r\n"), true, true);
    // The new shell's own start-up, live: it asks for the background colour.
    h.bridge.write(enc("\x1b]11;?\x07$ "), false);
    await parsed();
    // xterm answered all six queries; only the live one reached the shell.
    expect(answers).toHaveLength(6);
    expect(answers[0]).toMatch(/^\x1b\]10;rgb:/);
    expect(answers[1]).toMatch(/^\x1b\]11;rgb:/);
    expect(answers[2]).toBe("\x1b[?2026;2$y");
    expect(answers[3]).toMatch(/^\x1b\[\?[\d;]*c$/);
    expect(answers[4]).toMatch(/^\x1b\[>[\d;]*c$/);
    expect(pty).toEqual([answers[5]]);
    expect(pty[0]).toMatch(/^\x1b\]11;rgb:/);
    expect(h.bridge.inMarkedHistory()).toBe(false);
    h.cleanup();
    host.remove();
  });

  it("holds the gate for history xterm parses at once, right after a key (#1795)", async () => {
    // After a key or a paste xterm parses the next write inside the write
    // call itself (to cut input latency): a history chunk that arrives then
    // (a reconnect a keypress set off replays the output missed meanwhile)
    // must still have its answers and its OSC 52 kept back.
    const h = harness();
    const answers: string[] = [];
    h.term.onData((d) => answers.push(d));
    const pty = ptyOf(h.term, h.bridge);
    h.term.input("x", true);
    h.bridge.write(enc(`\x1b[c${osc52("stale")}`), true, true);
    // Parsed inside the call: xterm's answer is already out.
    expect(answers).toEqual(["x", "\x1b[?1;2c"]);
    expect(pty).toEqual(["x"]);
    expect(h.copies).toEqual([]);
    expect(h.bridge.inMarkedHistory()).toBe(false);
    // The gate is open again: a live program's query is answered.
    h.bridge.write(enc("\x1b[c"), false);
    await parsed();
    expect(pty).toEqual(["x", "\x1b[?1;2c"]);
    h.cleanup();
  });

  it("settles a history write that throws, exactly once (#1795)", () => {
    // A terminal whose write we script: it throws (xterm does when its
    // buffer is past its limit), or runs the callback and then throws.
    let next: (cb?: () => void) => void = () => {};
    const held: Array<() => void> = [];
    const term = {
      parser: { registerOscHandler: () => ({ dispose() {} }) },
      write: (_data: unknown, cb?: () => void) => next(cb),
    } as unknown as Terminal;
    const bridge = attachOsc52Clipboard(term, { canCopy: () => true, copy: () => {} });

    // Thrown before parsing: the gate is not left shut for good.
    next = () => {
      throw new Error("write data discarded");
    };
    expect(() => bridge.write(enc("\x1b[c"), true, true)).toThrow("write data discarded");
    expect(bridge.inMarkedHistory()).toBe(false);

    // Parsed, then thrown: settled once, not twice, so the next history
    // chunk still holds the gate while it waits.
    next = (cb) => {
      cb?.();
      throw new Error("handler failed");
    };
    expect(() => bridge.write(enc("\x1b[c"), true, true)).toThrow("handler failed");
    next = (cb) => {
      if (cb) held.push(cb);
    };
    bridge.write(enc("\x1b[c"), true, true);
    expect(bridge.inMarkedHistory()).toBe(true);
    held.shift()!();
    expect(bridge.inMarkedHistory()).toBe(false);
    bridge.dispose();
  });

  it("asks the policy at the moment the sequence arrives", async () => {
    const h = harness();
    h.allow(false);
    h.bridge.write(enc(osc52("hidden")), false);
    await parsed();
    expect(h.copies).toEqual([]);
    h.allow(true);
    h.bridge.write(enc(osc52("shown")), false);
    await parsed();
    expect(h.copies).toEqual(["shown"]);
    h.cleanup();
  });

  it("consumes queries without answering them", async () => {
    const h = harness();
    const answers: string[] = [];
    h.term.onData((d) => answers.push(d));
    h.bridge.write(enc("\x1b]52;c;?\x1b\\"), false);
    await parsed();
    expect(h.copies).toEqual([]);
    expect(answers).toEqual([]);
    h.cleanup();
  });

  it("paces program copies: the first lands at once, the rest coalesce to the newest", async () => {
    vi.useFakeTimers();
    try {
      const h = harness();
      h.bridge.write(enc(`${osc52("one")}${osc52("two")}${osc52("three")}`), false);
      await vi.advanceTimersByTimeAsync(1); // xterm parses the chunk
      expect(h.copies).toEqual(["one"]);
      await vi.advanceTimersByTimeAsync(OSC52_MIN_INTERVAL_MS - 2);
      expect(h.copies).toEqual(["one"]);
      await vi.advanceTimersByTimeAsync(2);
      expect(h.copies).toEqual(["one", "three"]);
      h.cleanup();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops listening once disposed", async () => {
    const h = harness();
    h.bridge.dispose();
    h.term.write(enc(osc52("after")));
    await parsed();
    expect(h.copies).toEqual([]);
    h.term.dispose();
  });
});
