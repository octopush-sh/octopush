/**
 * The composer's `@`, `/` and `$` popovers mark the row Enter will insert
 * (#1352 review): an inset brass edge on the panel ground and ivory text,
 * where the other rows are sage with no edge. A `panel-2` fill alone read
 * at about 1.05:1 against `panel`.
 */
import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { MentionPopover } from "./MentionPopover";
import { SlashMenu } from "./SlashMenu";
import { CommandHistoryPopover } from "./CommandHistoryPopover";
import { ACTIVE_ROW } from "../../lib/menuStyles";

const noop = () => {};

function expectMarked(rows: HTMLElement[], at: number, label: (row: HTMLElement) => HTMLElement) {
  rows.forEach((row, i) => {
    const on = i === at;
    expect(row.getAttribute("aria-selected")).toBe(String(on));
    expect(row.className.includes(ACTIVE_ROW)).toBe(on);
    expect(row.className).not.toContain("bg-octo-panel-2");
    expect(label(row).className).toContain(on ? "text-octo-ivory" : "text-octo-sage");
  });
}

describe("composer popovers: the keyboard-active row", () => {
  it("@ mentions", () => {
    render(<MentionPopover items={["src/a.ts", "src/b.ts", "src/c.ts"]} activeIndex={1} onSelect={noop} onHover={noop} heading="Add context" />);
    expectMarked(screen.getAllByRole("option"), 1, (row) => row.querySelector("span:last-child") as HTMLElement);
  });

  it("/ skills", () => {
    render(
      <SlashMenu
        items={[
          { name: "release", description: "Cut a release", source: "project" },
          { name: "review", description: "Review a branch", source: "user" },
        ]}
        activeIndex={0}
        onSelect={noop}
        onHover={noop}
      />,
    );
    expectMarked(screen.getAllByRole("option"), 0, (row) => row.querySelector(".font-mono") as HTMLElement);
  });

  it("$ recent commands", () => {
    render(<CommandHistoryPopover items={["npm test", "npm run build"]} activeIndex={1} onSelect={noop} onHover={noop} />);
    expectMarked(screen.getAllByRole("option"), 1, (row) => row.querySelector(".truncate") as HTMLElement);
  });

  it("draws the marker as a 2px brass edge", () => {
    expect(ACTIVE_ROW).toBe("shadow-[inset_2px_0_0_var(--color-octo-brass)]");
  });
});
