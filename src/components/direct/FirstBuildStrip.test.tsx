import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { FirstBuildStrip } from "./FirstBuildStrip";
import type { Run, RunDetail } from "../../lib/ipc";

const run: Run = {
  id: "r1", workspaceId: "w1", pipelineId: "p", task: "t", status: "running",
  costUsd: 0.31, baselineUsd: 0, referenceModel: null, linkedIssueKey: null,
  createdAt: "t", finishedAt: null, budgetUsd: 2, detached: false,
};

const proof = {
  kind: "boundary" as const,
  proven: true,
  at: "2026-11-29T14:02:11Z",
  profile: "x",
  probes: [{ probe: "connect", label: "connect to the internet", outcome: "refused" as const, at: "t" }],
};

const detail = (posture: string | null): RunDetail => ({ run, stages: [], firstBuild: true, posture, boundaryProof: proof });

describe("FirstBuildStrip (#1318)", () => {
  it("shows the promise compactly while the build runs on its own", () => {
    const { container } = render(<FirstBuildStrip run={run} detail={detail("first_build")} />);
    const strip = container.querySelector('[data-tour="first-build-chip"]');
    expect(strip).not.toBeNull();
    expect(screen.getByText("ends with a first working slice")).toBeInTheDocument();
    expect(screen.getByText("$0.31 of $2.00")).toBeInTheDocument();
    const sandbox = screen.getByText(/^sandbox proven/);
    expect(sandbox.closest("[title]")?.getAttribute("title")).toBe("connect to the internet · refused");
  });

  it("reads step by step once the posture ended", () => {
    render(<FirstBuildStrip run={run} detail={detail(null)} />);
    expect(screen.getByText("step by step")).toBeInTheDocument();
    expect(screen.queryByText(/sandbox proven/)).not.toBeInTheDocument();
  });
});
