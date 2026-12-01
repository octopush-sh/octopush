// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import type { BoundaryProofEntry } from "../../lib/ipc";
import { BoundaryProof } from "./BoundaryProof";

const proof = (proven: boolean): BoundaryProofEntry => ({
  kind: "boundary",
  proven,
  at: "2026-11-29T14:02:11Z",
  profile: "0123456789abcdef",
  probes: [
    { probe: "write_outside", label: "write a file outside the project", outcome: "refused", at: "t" },
    { probe: "connect", label: "connect to the internet", outcome: proven ? "refused" : "allowed", at: "t" },
  ],
});

describe("BoundaryProof's label (#1352)", () => {
  it("names the proof in the label voice, never a brass mono eyebrow", () => {
    render(<BoundaryProof proof={proof(true)} />);
    const label = screen.getByText("Boundary");
    expect(label).toHaveClass("octo-label");
    expect(label.className).not.toMatch(/brass|font-mono|tracking-\[/);
  });

  it("turns rouge, a status, when the boundary didn't hold", () => {
    render(<BoundaryProof proof={proof(false)} />);
    expect(screen.getByText("Boundary")).toHaveClass("octo-label", "text-octo-rouge");
  });
});
