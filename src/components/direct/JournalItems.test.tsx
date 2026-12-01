/**
 * JournalItems: the one journal renderer. Under test — flat lines, tool ↔
 * result pairing, and the Claude Code sub-agent hierarchy (entries tagged
 * with `parent` indent under their spawner; a spawner's own result is not
 * mistaken for its first child's).
 */
import { describe, it, expect } from "vitest";
import { render } from "@testing-library/react";
import type { LiveEntry } from "../../lib/ipc";
import { buildJournalItems } from "./JournalItems";

function renderItems(entries: LiveEntry[]) {
  return render(<div>{buildJournalItems(entries)}</div>).container;
}

describe("JournalItems", () => {
  it("pairs a tool with the result that follows it at the same level", () => {
    const c = renderItems([
      { kind: "tool", tool: "Read", hint: "a.rs" },
      { kind: "tool_result", ok: true, detail: "12 lines" },
    ]);
    expect(c.children[0].children).toHaveLength(1);
    expect(c.textContent).toContain("Read");
    expect(c.textContent).toContain("12 lines");
  });

  it("indents a sub-agent's entries under the Agent line and keeps the spawner's result separate", () => {
    const c = renderItems([
      { kind: "tool", tool: "Agent", hint: "Check the tests", agentId: "toolu_1" },
      { kind: "text", text: "running", parent: "toolu_1" },
      { kind: "tool", tool: "Bash", hint: "npm test", parent: "toolu_1" },
      { kind: "tool_result", ok: true, detail: "12 passed", parent: "toolu_1" },
      { kind: "tool_result", ok: true, detail: "Sub-agent report", parent: undefined },
    ]);
    const rows = Array.from(c.children[0].children);
    // Agent line (unpaired — its result comes after the children), text, Bash+result, spawner's result.
    expect(rows).toHaveLength(4);
    expect(rows[0]).toHaveAttribute("data-agent-id", "toolu_1");
    expect(rows[0].className).not.toContain("border-l");
    expect(rows[1]).toHaveAttribute("data-parent", "toolu_1");
    expect(rows[1].className).toContain("border-l");
    expect(rows[2]).toHaveAttribute("data-parent", "toolu_1");
    expect(rows[2].textContent).toContain("12 passed");
    expect(rows[3].className).not.toContain("border-l");
    expect(rows[3].textContent).toContain("Sub-agent report");
  });
  it("marks a First build's own decisions and its boundary's refusals (#1318)", () => {
    const c = renderItems([
      { kind: "notice", text: "continued on its own · the review gave no verdict", firstBuild: "continued" },
      { kind: "notice", text: "refused by the sandbox · read ~/.ssh/config", firstBuild: "refused" },
      { kind: "notice", text: "budget reached" },
    ]);
    const continued = c.querySelector('[data-first-build="continued"]');
    expect(continued?.textContent).toBe("continued on its own · the review gave no verdict");
    expect(continued?.querySelector('[title="A decision the build made on its own"]')).not.toBeNull();
    expect(c.querySelector('[data-first-build="refused"]')?.className).toContain("text-octo-sage");
    // Any other notice is a mono meta line (#1352): brass is for what is live
    // or begins, not for a journal event.
    const plain = c.firstElementChild?.lastElementChild;
    expect(plain?.className).toContain("font-mono");
    expect(plain?.className).toContain("text-octo-mute");
    expect(plain?.className).not.toContain("brass");
  });

  it("draws a First build's boundary proof, each check with how it came out (#1318, moment 5a)", () => {
    const at = "2026-11-29T14:02:11Z";
    const c = renderItems([
      {
        kind: "boundary", proven: true, at, profile: "ab12",
        probes: [
          { probe: "write_outside", label: "write a file outside the project", outcome: "refused", at },
          { probe: "connect", label: "connect to the internet", outcome: "refused", at },
        ],
      },
    ]);
    const block = c.querySelector('[data-tour="first-build-boundary"]')!;
    expect(block).toHaveAttribute("data-proven", "true");
    expect(block.textContent).toContain("Proven before the crew starts.");
    const rows = block.querySelectorAll("li");
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toBe("write a file outside the projectrefused ✓");
    expect(rows[0].lastElementChild?.className).toContain("text-octo-verdigris");
    expect(block.textContent).toMatch(/The crew runs with exactly this profile\. \d\d:\d\d:\d\d/);
  });

  it("a proof that didn't hold says the build won't run on its own and shows what got through first", () => {
    const at = "2026-11-29T14:02:11Z";
    const c = renderItems([
      {
        kind: "boundary", proven: false, at, profile: "ab12",
        probes: [
          { probe: "write_outside", label: "write a file outside the project", outcome: "refused", at },
          { probe: "connect", label: "connect to the internet", outcome: "allowed", at },
          { probe: "resolve", label: "look up a hostname", outcome: "unproven", at, detail: "this Mac is offline" },
        ],
      },
    ]);
    const block = c.querySelector('[data-tour="first-build-boundary"]')!;
    expect(block.textContent).toContain("The sandbox couldn't be proven, so this build won't run on its own.");
    const shown = Array.from(block.querySelectorAll("li")).slice(0, 2);
    expect(shown[0].textContent).toBe("connect to the internetallowed ✕");
    expect(shown[0].lastElementChild?.className).toContain("text-octo-rouge");
    expect(shown[1].textContent).toBe("look up a hostnamenot proven");
    expect(shown[1]).toHaveAttribute("title", "look up a hostname: this Mac is offline");
    const read = Array.from(block.querySelectorAll("button")).find((b) => b.textContent === "Read what was tested")!;
    expect(read).toHaveAttribute("aria-expanded", "false");
    read.click();
  });
});
