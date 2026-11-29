import { describe, it, expect, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { PromiseStrip } from "./PromiseStrip";
import type { Run, RunDetail } from "../lib/ipc";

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

const detail = (posture: string | null, extra: Partial<RunDetail> = {}): RunDetail => ({
  run, stages: [], firstBuild: true, posture, boundaryProof: proof, ...extra,
});

describe("PromiseStrip, live in the run header (#1318)", () => {
  it("shows the promise compactly while the build runs on its own", () => {
    const { container } = render(<PromiseStrip mode="live" run={run} detail={detail("first_build")} />);
    expect(container.querySelector('[data-tour="first-build-chip"]')).not.toBeNull();
    expect(screen.getByText("ends with a first working slice")).toBeInTheDocument();
    expect(screen.getByText("$0.31 of $2.00")).toBeInTheDocument();
    const sandbox = screen.getByText(/^sandbox proven/);
    expect(sandbox.closest("[title]")?.getAttribute("title")).toBe("connect to the internet · refused");
  });

  it("names the template's own end when the project came from one", () => {
    render(<PromiseStrip mode="live" run={run} detail={detail("first_build", { endsWith: "a page you can open" })} />);
    expect(screen.getByText("ends with a page you can open")).toBeInTheDocument();
  });

  it("reads step by step once the posture ended", () => {
    render(<PromiseStrip mode="live" run={run} detail={detail(null)} />);
    expect(screen.getByText("step by step")).toBeInTheDocument();
    expect(screen.queryByText(/sandbox proven/)).not.toBeInTheDocument();
  });
});

describe("PromiseStrip, promised under the prompt (#1318)", () => {
  const promised = (over: Partial<Parameters<typeof PromiseStrip>[0]> = {}) => (
    <PromiseStrip
      mode="promised"
      headline="A crew builds it on its own. You decide at the end."
      endsWith="a page you can open"
      budget={{ text: "2.00", onChange: vi.fn(), required: true, invalid: false, under: false }}
      estimate="est. $0.30–$0.90"
      runsIn="a sandbox on this Mac"
      disclosure={["line one", "line two"]}
      {...(over as object)}
    />
  );

  it("labels the three clauses and hides the consent until Runs in is opened", () => {
    const { container } = render(promised());
    expect(screen.getByText("Ends with")).toHaveClass("font-mono");
    expect(screen.getByLabelText("Budget for this build, in dollars")).toHaveValue("2.00");
    const consent = container.querySelector('[data-tour="first-build-consent"]')!;
    expect(consent.closest("[aria-hidden]")).toHaveAttribute("aria-hidden", "true");
    const toggle = screen.getByRole("button", { name: /a sandbox on this Mac/ });
    expect(toggle).toHaveAttribute("aria-controls", consent.id);
    fireEvent.click(toggle);
    expect(consent.closest("[aria-hidden]")).toHaveAttribute("aria-hidden", "false");
    fireEvent.click(toggle);
    expect(consent.closest("[aria-hidden]")).toHaveAttribute("aria-hidden", "true");
  });

  it("an empty budget takes the rouge border and says why", () => {
    render(promised({ budget: { text: "", onChange: vi.fn(), required: true, invalid: true, under: false } } as never));
    const field = screen.getByLabelText("Budget for this build, in dollars");
    expect(field).toHaveAttribute("aria-invalid", "true");
    const frame = field.parentElement!;
    expect(frame).toHaveClass("border-octo-rouge");
    expect(frame).toHaveAttribute("title", "A first build needs a budget");
  });

  it("with no field, At most reads what it is given, and nothing is disclosed", () => {
    render(promised({ budget: null, atMost: "no budget", disclosure: null, runsIn: "step by step", note: "a note" } as never));
    expect(screen.queryByLabelText("Budget for this build, in dollars")).not.toBeInTheDocument();
    expect(screen.getByText("no budget")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /step by step/ })).not.toBeInTheDocument();
    expect(screen.getByText("a note")).toBeInTheDocument();
  });
});
