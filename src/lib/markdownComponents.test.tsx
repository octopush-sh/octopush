import { describe, it, expect } from "vitest";
import { render } from "@testing-library/react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { markdownComponents } from "./markdownComponents";

const DOC = ["##### Steps", "", "###### Notes", "", "| Key | Value |", "|---|---|", "| a | 1 |"].join("\n");

describe("markdownComponents — the small headings", () => {
  it("sets h5, h6 and the table header in the label voice, never a brass mono eyebrow (#1393)", () => {
    const { container } = render(
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents()}>
        {DOC}
      </ReactMarkdown>,
    );
    const h5 = container.querySelector("h5")!;
    const h6 = container.querySelector("h6")!;
    const th = container.querySelector("th")!;
    for (const el of [h5, h6, th]) {
      expect(el).toHaveClass("octo-label");
      expect(el.className).not.toMatch(/font-mono|text-octo-brass/);
    }
    // h5 and the header read in sage; h6, the last step, keeps the label's mute.
    expect(h5).toHaveClass("text-octo-sage");
    expect(th).toHaveClass("text-octo-sage");
    expect(h6.className).not.toContain("text-octo-sage");
  });
});
