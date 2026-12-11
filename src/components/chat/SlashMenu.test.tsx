import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { SlashMenu } from "./SlashMenu";

const REASON = "frontmatter over 64 KB: Claude Code 2.1.340+ won't load it";

describe("SlashMenu", () => {
  it("keeps a skill Claude CLI stages won't load selectable, with the reason as a mute note", () => {
    const onSelect = vi.fn();
    const huge = { name: "huge", description: "A big one.", source: "project", cliNote: REASON };
    render(
      <SlashMenu
        items={[{ name: "small", description: "", source: "project" }, huge]}
        activeIndex={0}
        onSelect={onSelect}
        onHover={vi.fn()}
      />,
    );
    const note = screen.getByText(REASON);
    expect(note).toHaveAttribute("data-tour", "talk-slash-cli-note");
    expect(note).toHaveClass("text-octo-mute");
    expect(screen.getAllByText(REASON)).toHaveLength(1);
    const row = note.closest("button")!;
    expect(row).toHaveTextContent("huge");
    fireEvent.mouseDown(row);
    expect(onSelect).toHaveBeenCalledWith(huge);
  });
});
