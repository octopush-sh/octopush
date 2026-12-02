/**
 * Assistant prose rendering: GitHub-flavored Markdown must be ON — models
 * write tables, task lists and strikethrough routinely, and without GFM a
 * table collapses into one run-on paragraph (the bug this guards).
 *
 * User-turn rendering: shown as written. The Composer lets the user break
 * lines (⇧↵), indent and type bullets; without `white-space: pre-wrap` the
 * browser collapsed every newline into a space and the sent message read as
 * one run-on paragraph (the bug the second block guards). The user's text is
 * never re-parsed as Markdown — a pasted log or snippet keeps its characters.
 */
import { describe, it, expect, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { ChatMessage, usageFooter, turnTime, turnTimeFull } from "./ChatMessage";

const TABLE = [
  "Aquí están los resultados en una tabla:",
  "",
  "| Archivo | Líneas |",
  "|---------|--------|",
  "| package.json | 136 |",
  "| README.md | 197 |",
  "",
  "~~Tardó 25 s~~ Tardó 8 s.",
  "",
  "- [x] package.json",
  "- [ ] CLAUDE.md",
].join("\n");

describe("ChatMessage — GFM in assistant prose", () => {
  it("renders a GFM table as a real table, not a flattened paragraph", () => {
    const { container } = render(
      <ChatMessage message={{ role: "assistant", content: TABLE, model: "m" }} />,
    );
    const table = container.querySelector("table");
    expect(table).not.toBeNull();
    expect(container.querySelectorAll("th")).toHaveLength(2);
    expect(container.querySelectorAll("td")).toHaveLength(4);
    expect(screen.getByText("136")).toBeInTheDocument();
    // Never the raw pipe row.
    expect(container.textContent).not.toContain("|---------|");
  });

  it("sets a small heading and a table header in the label voice, not a brass mono eyebrow (#1393)", () => {
    const { container } = render(
      <ChatMessage message={{ role: "assistant", content: `### Results\n\n${TABLE}`, model: "m" }} />,
    );
    for (const el of [container.querySelector("h3")!, container.querySelector("th")!]) {
      expect(el).toHaveClass("octo-label", "text-octo-sage");
      expect(el.className).not.toMatch(/font-mono|text-octo-brass/);
    }
  });

  it("renders strikethrough and task-list checkboxes", () => {
    const { container } = render(
      <ChatMessage message={{ role: "assistant", content: TABLE, model: "m" }} />,
    );
    expect(container.querySelector("del")?.textContent).toBe("Tardó 25 s");
    const boxes = container.querySelectorAll('input[type="checkbox"]');
    expect(boxes).toHaveLength(2);
    expect((boxes[0] as HTMLInputElement).checked).toBe(true);
    expect((boxes[1] as HTMLInputElement).checked).toBe(false);
  });

  it("reads the whole answer as one sans body: the serif key phrase is retired (#1352)", () => {
    const { container } = render(
      <ChatMessage message={{ role: "assistant", content: "Perfecto! Aquí va el resto.", model: "m" }} />,
    );
    const body = container.querySelector("[data-answer-body]")!;
    expect(body.textContent).toBe("Perfecto! Aquí va el resto.");
    expect(body.className).toContain("text-[14px]");
    expect(body.className).toContain("text-octo-ivory");
    expect(container.querySelector(".font-serif")).toBeNull();
  });

  it("keeps a reply that opens with a URL whole, as one linked body", () => {
    const { container } = render(
      <ChatMessage
        message={{ role: "assistant", content: "The PR is open: https://github.com/acme/api/pull/12", model: "m" }}
      />,
    );
    const link = container.querySelector("a");
    expect(link?.getAttribute("href")).toBe("https://github.com/acme/api/pull/12");
    expect(container.textContent).toContain("The PR is open: https://github.com/acme/api/pull/12");
  });

  it("renders a lead sentence's inline code as code, not backticks", () => {
    const { container } = render(
      <ChatMessage message={{ role: "assistant", content: "Bumped `app` to v0.4.141. Tests pass.", model: "m" }} />,
    );
    const body = container.querySelector("[data-answer-body]")!;
    expect(body.textContent).toContain("Bumped app to v0.4.141. Tests pass.");
    expect(body.querySelector("code")?.textContent).toBe("app");
  });
});

const USER_TURN = [
  "Necesito entender esta parte del código antes de tocarla.",
  "",
  "1. ¿Qué esfuerzo se necesita?",
  "2. Un usuario reporta este error:",
  "   Digest: sha256:e716fb9dd11edf39b91dc9666a8fdc406b529d570457b5657ec0c93d6a0f33ab",
  "- viñeta uno",
  "- viñeta dos",
  "# not a heading, just what I typed",
].join("\n");

describe("ChatMessage — user turn is shown as written", () => {
  it("keeps the line breaks, indentation and typed bullets", () => {
    const { container } = render(<ChatMessage message={{ role: "user", content: USER_TURN }} />);
    const turn = container.querySelector('[data-role="user"]');
    expect(turn).not.toBeNull();
    // The text node still carries every newline and the leading indent…
    expect(turn!.textContent).toContain("1. ¿Qué esfuerzo se necesita?\n2. Un usuario reporta este error:\n   Digest:");
    expect(turn!.textContent).toContain("- viñeta uno\n- viñeta dos");
    // …and the content node asks the browser to honour them (the collapse
    // happened in CSS, so this is the property the regression lives in).
    const body = turn!.querySelector(".whitespace-pre-wrap");
    expect(body).not.toBeNull();
    expect(body!.textContent).toBe(USER_TURN);
  });

  it("never re-parses the user's text as Markdown", () => {
    const { container } = render(<ChatMessage message={{ role: "user", content: USER_TURN }} />);
    expect(container.querySelector("ol, ul, li, h1, h2, h3, p, code")).toBeNull();
    expect(container.textContent).toContain("# not a heading, just what I typed");
  });
});

describe("usageFooter — the honest turn figure", () => {
  it("reads the last prompt size, the cached share, the answer tokens and the cost", () => {
    expect(
      usageFooter({ role: "assistant", content: "x", inputTokens: 3_100, outputTokens: 2_100, cacheReadTokens: 200_000, cacheCreationTokens: 8_000, contextTokens: 211_000, costUsd: 0.42 }),
    ).toBe("211.0k in · 95% cached · 2.1k out · $0.42");
  });

  it("falls back to the uncached input for rows recorded before the cache split existed", () => {
    expect(usageFooter({ role: "assistant", content: "x", inputTokens: 106, outputTokens: 900 })).toBe("106 in · 900 out");
  });

  it("keeps a cheap turn visible at three decimals and omits a free one", () => {
    expect(usageFooter({ role: "assistant", content: "x", inputTokens: 10, outputTokens: 5, costUsd: 0.004 })).toBe("10 in · 5 out · $0.004");
    expect(usageFooter({ role: "assistant", content: "x", inputTokens: 10, outputTokens: 5, costUsd: 0 })).toBe("10 in · 5 out");
  });

  it("groups thousands in a large turn cost", () => {
    expect(usageFooter({ role: "assistant", content: "x", outputTokens: 5, costUsd: 1500 })).toBe("5 out · $1,500.00");
  });
});

describe("user message — skills invoked with it", () => {
  it("renders a known /skill token as a brass chip and leaves the rest as text", () => {
    render(
      <ChatMessage
        message={{ role: "user", content: "run /release and src/release now" }}
        skillNames={["release"]}
      />,
    );
    const chips = screen.getAllByTestId("skill-chip");
    expect(chips).toHaveLength(1);
    expect(chips[0]).toHaveTextContent("/release");
    expect(chips[0]).toHaveAttribute("title", "Skill invoked with this message: release");
  });

  it("renders several chips in order and keeps a sentence-ending period out of the chip", () => {
    render(
      <ChatMessage
        message={{ role: "user", content: "/code-review this, then /release." }}
        skillNames={["code-review", "release"]}
      />,
    );
    const chips = screen.getAllByTestId("skill-chip");
    expect(chips.map((c) => c.textContent)).toEqual(["/code-review", "/release"]);
  });

  it("paints no chip inside a fenced block — pasted file content is not an invocation", () => {
    render(
      <ChatMessage
        message={{ role: "user", content: "summarise\n\nCHANGELOG.md\n```\nrun /release first\n```" }}
        skillNames={["release"]}
      />,
    );
    expect(screen.queryByTestId("skill-chip")).toBeNull();
  });

  it("renders plain text when no skill names are known", () => {
    render(<ChatMessage message={{ role: "user", content: "run /release" }} />);
    expect(screen.queryByTestId("skill-chip")).toBeNull();
    expect(screen.getByText("run /release")).toBeInTheDocument();
  });
});

describe("turns read apart at a glance", () => {
  // Local time, in an earlier year, so the header shows a fixed string
  // whatever the machine's time zone or today's date.
  const SENT = new Date(2025, 11, 30, 14, 2).toISOString();

  it("sets a user turn apart: a card to the right, with the time it was sent (#1352)", () => {
    render(<ChatMessage message={{ role: "user", content: "Should it fail open?", createdAt: SENT }} />);
    const turn = screen.getByRole("article", { name: "You, Dec 30, 2025, 14:02" });
    expect(turn).toHaveAttribute("data-role", "user");
    // A card of the surface ladder on the well, edged in its quiet hairline.
    expect(turn.className).toContain("bg-octo-card");
    expect(turn.className).toContain("border-octo-card-edge");
    expect(turn.className).toContain("rounded-card");
    expect(turn.className).toContain("ml-auto");
    expect(turn.className).toContain("max-w-[84%]");
    // No eyebrow: the side says whose turn it is, and brass isn't spent on it.
    expect(within(turn).queryByText("— You")).toBeNull();
    expect(turn.querySelector(".text-octo-brass")).toBeNull();
    expect(turn).toHaveAttribute("data-tour", "talk-turn-ask");
    const stamp = turn.querySelector("time")!;
    expect(stamp).toHaveAttribute("dateTime", SENT);
    expect(stamp.textContent).toBe("Dec 30, 2025, 14:02");
    expect(stamp).toHaveAttribute("title", "Tue, Dec 30, 2025, 14:02");
  });

  it("puts a user turn's actions in its header, before the time", () => {
    render(
      <ChatMessage
        message={{ role: "user", content: "Do it", createdAt: SENT }}
        actions={<button type="button">Fork from here</button>}
      />,
    );
    const turn = screen.getByRole("article", { name: /^You/ });
    const header = turn.querySelector("[data-turn-header]")!;
    const order = Array.from(header.children).map((el) => el.tagName.toLowerCase());
    expect(order).toEqual(["div", "time"]);
    expect(within(header as HTMLElement).getByRole("button", { name: "Fork from here" })).toBeInTheDocument();
    // The actions come before the text in the DOM, so focus reaches them
    // right after the ask's own label.
    const body = turn.querySelector(".whitespace-pre-wrap")!;
    expect(header.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("names a turn without a date just 'You'", () => {
    render(<ChatMessage message={{ role: "user", content: "hi" }} />);
    expect(screen.getByRole("article", { name: "You" }).querySelector("time")).toBeNull();
  });

  it("names the model that answered in a quiet mono line: brass is not spent on meta", () => {
    render(<ChatMessage message={{ role: "assistant", content: "Done. All green.", model: "claude-opus-4-7" }} />);
    const answer = screen.getByRole("article", { name: "Opus 4.7" });
    const line = within(answer).getByText("Opus 4.7");
    expect(line).toHaveAttribute("data-answer-model");
    expect(line.className).toContain("font-mono");
    expect(line.className).toContain("text-octo-mute");
    expect(line.className).not.toContain("text-octo-brass");
  });
});

describe("turnTime", () => {
  // Literal strings on purpose: the header is UI copy, English and 24-hour on
  // every system locale, so the expectation must not be rebuilt with Intl.
  const now = new Date(2026, 10, 24, 18, 0);
  const at = (...a: [number, number, number, number, number]) => new Date(...a).toISOString();

  it("is the 24-hour clock time on the same day", () => {
    expect(turnTime(at(2026, 10, 24, 14, 2), now)).toBe("14:02");
    expect(turnTime(at(2026, 10, 24, 0, 5), now)).toBe("00:05");
  });

  it("puts the date in front on any other day", () => {
    expect(turnTime(at(2026, 10, 23, 9, 30), now)).toBe("Nov 23, 09:30");
  });

  it("adds the year for an earlier year", () => {
    expect(turnTime(at(2025, 11, 30, 14, 2), now)).toBe("Dec 30, 2025, 14:02");
  });

  it("is empty for a missing or unreadable date", () => {
    expect(turnTime(null)).toBe("");
    expect(turnTime("not a date")).toBe("");
  });

  it("stays English and 24-hour when the system locale isn't", () => {
    const real = Date.prototype.toLocaleTimeString;
    const realDate = Date.prototype.toLocaleDateString;
    // Simulate a Spanish (Colombia) default: any call that leaves the
    // locale to the system gets es-CO.
    const spy = vi.spyOn(Date.prototype, "toLocaleTimeString").mockImplementation(function (this: Date, locale, opts) {
      return real.call(this, locale ?? "es-CO", opts);
    });
    const spyDate = vi.spyOn(Date.prototype, "toLocaleDateString").mockImplementation(function (this: Date, locale, opts) {
      return realDate.call(this, locale ?? "es-CO", opts);
    });
    try {
      expect(turnTime(at(2025, 11, 30, 14, 2), now)).toBe("Dec 30, 2025, 14:02");
      expect(turnTimeFull(at(2025, 11, 30, 14, 2))).toBe("Tue, Dec 30, 2025, 14:02");
    } finally {
      spy.mockRestore();
      spyDate.mockRestore();
    }
  });
});

describe("ChatMessage — an ask sent with @ context (#1150)", () => {
  const ask = "compare @src/a.ts with @.env";
  const a = `\n\nsrc/a.ts\n\`\`\`\n${Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n")}\n\`\`\``;
  const env = "\n\n.env _(not included: possible secret)_";
  const content = ask + a + env;
  const contextBlocks = JSON.stringify([
    { token: "src/a.ts", kind: "file", label: "a.ts", tokens: 1234, start: ask.length, end: ask.length + a.length },
    { token: ".env", kind: "file", label: ".env", tokens: 9, start: ask.length + a.length, end: content.length, notIncluded: "possible secret" },
  ]);

  it("reads as typed, with chips that open a block in place", () => {
    const { container } = render(<ChatMessage message={{ role: "user", content, contextBlocks }} />);
    expect(screen.getByText(ask)).toBeInTheDocument();
    expect(container.textContent).not.toContain("line 3");
    const chip = screen.getByRole("button", { name: /a\.ts/ });
    expect(chip).toHaveTextContent("≈ 1k");
    expect(chip).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(chip);
    expect(chip).toHaveAttribute("aria-expanded", "true");
    const region = screen.getByRole("region", { name: "@src/a.ts as sent" });
    expect(region.textContent).toContain("line 19");
    const pre = region.querySelector("pre")!;
    expect(pre).toHaveClass("max-h-[256px]");
    const showFull = within(region).getByRole("button", { name: "Show full block" });
    // The label voice, ivory on hover: no mono caps, no brass (#1393).
    expect(showFull).toHaveClass("octo-label", "hover:text-octo-ivory");
    expect(showFull.className).not.toMatch(/font-mono|hover:text-octo-brass/);
    fireEvent.click(showFull);
    expect(pre).not.toHaveClass("max-h-[256px]");
    fireEvent.click(chip);
    expect(chip).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("region")).toBeNull();
    // The block the guard left out: a muted chip saying why, nothing to open.
    expect(screen.getByTitle("Not included: possible secret · @.env")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /\.env/ })).toBeNull();
  });

  it("renders a row without a record, or with one that doesn't fit, as today", () => {
    for (const record of [undefined, '[{"start": 0, "end": 99999}]']) {
      const { container, unmount } = render(<ChatMessage message={{ role: "user", content, contextBlocks: record }} />);
      expect(container.querySelector("[data-role='user'] .whitespace-pre-wrap")?.textContent).toBe(content);
      expect(screen.queryByRole("group", { name: "Context sent with this message" })).toBeNull();
      unmount();
    }
  });
});

describe("ChatMessage — quiet notes", () => {
  const note = (content: string) => ({
    id: 1, workspaceId: "ws", role: "stopped" as const, content, model: null,
    inputTokens: null, outputTokens: null, costUsd: null, createdAt: "",
  });

  it("a mode change has its own glyph, not the stop's (#1231)", () => {
    const { container, unmount } = render(<ChatMessage message={note("Mode switched to Ask first from this round on.")} />);
    const row = container.querySelector('[data-role="stopped"]');
    expect(row).toHaveAttribute("data-note", "mode");
    expect(row?.textContent?.startsWith("◐")).toBe(true);
    unmount();
    const stop = render(<ChatMessage message={note("Generation stopped.")} />).container.querySelector('[data-role="stopped"]');
    expect(stop).not.toHaveAttribute("data-note");
    expect(stop?.textContent?.startsWith("◼")).toBe(true);
  });
});
