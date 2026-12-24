import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { EvidenceLine } from "./EvidenceLine";
import type { StageEvidence } from "../../lib/ipc";

const EVIDENCE: StageEvidence = {
  checks: [
    { class: "test", command: "npm test", result: "passed", ms: 41_000, beforeEdit: true },
    { class: "build", command: "npm run build", result: "unknown", ms: null, beforeEdit: false },
  ],
  unbacked: [{ class: "lint", state: "not_run" }],
};

describe("EvidenceLine", () => {
  it("says it in words, with only the time in mono", () => {
    const { container } = render(<EvidenceLine evidence={EVIDENCE} stage="Implement" tour="direct-focus-evidence" />);
    expect(container.firstElementChild).toHaveTextContent(
      "Implement ran tests ✓ 41s before the last edit · build — result unknown · lint — claimed, not run",
    );
    const mono = [...container.querySelectorAll(".font-mono")].map((el) => el.textContent);
    expect(mono).toEqual(["41s"]);
  });

  it("marks only a contradicted claim in rouge, and names each command in its tooltip", () => {
    const { container, rerender } = render(<EvidenceLine evidence={EVIDENCE} />);
    const marked = container.querySelectorAll("[data-contradicted]");
    expect([...marked].map((el) => el.textContent)).toEqual(["· lint — claimed, not run"]);
    expect(marked[0]).toHaveClass("text-octo-rouge");
    expect(screen.getByTitle("Last run: npm test")).toHaveTextContent("tests ✓ 41s");
    // A claim whose result is unknown is no accusation.
    rerender(<EvidenceLine evidence={{ checks: [], unbacked: [{ class: "test", state: "unknown" }] }} />);
    expect(container).toHaveTextContent("tests — claimed, result unknown");
    expect(container.querySelector("[data-contradicted]")).toBeNull();
    expect(container.querySelector(".text-octo-rouge")).toBeNull();
  });

  it("ends by naming the stages that were writing meanwhile (#1944)", () => {
    const { container } = render(<EvidenceLine evidence={{ checks: [EVIDENCE.checks[0]], unbacked: [] }} beside="Build the API (stage 3)" />);
    expect(container).toHaveTextContent(/tests ✓ 41s before the last edit · side by side with Build the API \(stage 3\)$/);
    expect(screen.getByTitle(/so they may have checked that work half-done/)).toBeInTheDocument();
  });

  it("draws nothing without evidence", () => {
    const { container } = render(<EvidenceLine evidence={null} />);
    expect(container).toBeEmptyDOMElement();
  });
});
