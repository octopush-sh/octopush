import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent, within } from "@testing-library/react";
import { RunControlBar } from "./RunControlBar";
import type { Run, RunStage } from "../lib/ipc";
import { useRunsStore } from "../stores/runsStore";
import { useGateCommentsStore } from "../stores/gateCommentsStore";
import { gateKey } from "../lib/gateComments";

const run = (status: Run["status"]): Run => ({
  id: "r1", workspaceId: "w1", pipelineId: "p", task: "t", status,
  costUsd: 0, baselineUsd: 0, referenceModel: null, linkedIssueKey: null,
  createdAt: "t", finishedAt: null, budgetUsd: null,
  detached: false,
});

const stage = (over: Partial<RunStage>): RunStage => ({
  id: "s1", runId: "r1", position: 0, role: "code_review", agentModel: "m", substrate: "api",
  checkpoint: true, status: "awaiting_checkpoint", inputTokens: 0, outputTokens: 0, costUsd: 0,
  artifact: null, feedback: null, error: null, startedAt: "t", finishedAt: null,
  loopTargetPosition: null, loopMaxIterations: 0, loopMode: null, loopIterations: 0,
  diffSnapshot: null, maxIterations: 25, parents: [], tools: null, customName: null, instructions: null,
  sessionId: null, baselineCommit: null, escalated: false,
  ...over,
});

const handlers = () => ({
  onStart: vi.fn(), onPause: vi.fn(), onStopStage: vi.fn(), onAbort: vi.fn(), onApprove: vi.fn(),
  onReject: vi.fn(), onResume: vi.fn(), onDropCall: vi.fn(), onDiscard: vi.fn(), onSendBack: vi.fn(), onAnswerBlocker: vi.fn(),
  onContinueOnAccount: vi.fn(), onStartFresh: vi.fn(),
  onRunAgain: vi.fn(),
});

const ACCOUNT_SWITCH_ERROR =
  "This session began on another Claude account or API key, so Claude Code didn't continue it on this one.\n(halt: account_switch_refused)\nclaude stopped early (error_during_execution)\n— stderr —\nrequest timed out";

describe("RunControlBar", () => {
  it("draft: offers Begin this run and a discard — a staged run is never a dead end", () => {
    // octopush-mcp stages runs as drafts for the user to launch from DIRECT;
    // without this bar the draft's run view had no affordance at all.
    const h = handlers();
    render(<RunControlBar run={run("draft")} blockedStage={null} loopTargetRole={null} loopState={null} {...h} />);
    expect(screen.getByText("draft")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Begin this run/i }));
    expect(h.onStart).toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /Discard this draft/i }));
    expect(h.onAbort).toHaveBeenCalled();
  });

  it("a halt offers Discard only while no other stage wrote since it started, and says who did (#1944)", () => {
    const halted = (over: Partial<RunStage>) => stage({ status: "failed", error: "it broke", baselineCommit: "abc", ...over });
    const bar = (s: RunStage) => <RunControlBar run={run("paused")} blockedStage={s} loopTargetRole={null} loopState={null} {...handlers()} />;
    const { rerender } = render(bar(halted({})));
    fireEvent.click(screen.getByRole("button", { name: /why this halted/i }));
    expect(screen.getByRole("button", { name: "Discard changes" })).toBeInTheDocument();
    const coWriters = [{ stageId: "b", position: 2, name: "Build the API", beside: true }, { stageId: "c", position: 3, name: "docs", beside: false }];
    rerender(bar(halted({ coWriters })));
    expect(screen.queryByRole("button", { name: "Discard changes" })).not.toBeInTheDocument();
    expect(screen.getByText(/Discard isn't offered: Build the API \(stage 3\) and docs \(stage 4\) worked in the same worktree/)).toBeInTheDocument();
    // The reason is there without a baseline too, and nothing to say without either.
    rerender(bar(halted({ coWriters, baselineCommit: null })));
    expect(screen.getByText(/Discard isn't offered: Build the API/)).toBeInTheDocument();
    for (const over of [{ baselineCommit: null }, { startedAt: null, coWriters }]) {
      rerender(bar(halted(over)));
      expect(screen.queryByText(/Discard/)).not.toBeInTheDocument();
    }
  });

  it("beside a sibling still at work it says when you can decide, and offers only Abort (#1944)", () => {
    const h = handlers();
    const bar = (over: Partial<RunStage>, waitsFor: string[]) => (
      <RunControlBar run={run("running")} blockedStage={stage({ customName: "Docs", ...over })} waitsFor={waitsFor} beacon loopTargetRole={null} loopState={null} {...h} />
    );
    const ask = { questions: [{ question: "Which?", whyBlocked: "", recommendedDefault: "a" }], summary: "s" } as RunStage["blockedQuestions"];
    const { container, rerender } = render(bar({ status: "failed", error: "it broke" }, ["Build the API", "Tests"]));
    expect(container).toHaveTextContent("You can decide on Docs once Build the API and Tests end, or stop them now.");
    const waiting: [string, Partial<RunStage>, string[]][] = [
      ["stage halted", { status: "failed", error: "it broke" }, ["Abort", "Copy this error"]],
      ["needs you", { blockedQuestions: ask }, ["Abort"]],
      ["plan limit", { status: "failed", error: "(plan_limit)" }, ["Abort"]],
    ];
    for (const [label, over, buttons] of waiting) {
      rerender(bar(over, ["Build the API"]));
      expect(screen.getByText(label)).toBeInTheDocument();
      expect(container).toHaveTextContent("You can decide on Docs once Build the API ends, or stop it now.");
      expect(screen.getAllByRole("button").map((b) => b.getAttribute("aria-label") ?? b.textContent)).toEqual(buttons);
      expect(container.querySelector(".octo-stage-pulse")).toBeNull();
    }
    // A plan limit's marker is the app's, never the director's to read.
    rerender(bar({ status: "failed", error: "Paused by your Claude plan — the 5-hour window is used up until it resets.\n(plan_limit)" }, ["Build the API"]));
    expect(container).toHaveTextContent("Paused by your Claude plan — the 5-hour window is used up until it resets.");
    expect(container.innerHTML).not.toContain("plan_limit");
    expect(screen.getAllByRole("button").map((b) => b.getAttribute("aria-label") ?? b.textContent)).toEqual(["Abort"]);
    fireEvent.click(screen.getByRole("button", { name: "Abort" }));
    fireEvent.click(screen.getByRole("button", { name: "Abort the run" }));
    expect(h.onAbort).toHaveBeenCalled();
    rerender(bar({ status: "failed", error: "it broke" }, []));
    expect(screen.getByRole("button", { name: /^Re-run ·/ })).toBeInTheDocument();
  });

  it("beside a sibling still at work, what stopped the stage can be opened whole, selected and copied (#1898, #1944)", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const bar = (over: Partial<RunStage>) => (
      <RunControlBar run={run("running")} blockedStage={stage({ customName: "Docs", ...over })} waitsFor={["API"]} loopTargetRole={null} loopState={null} {...handlers()} />
    );
    const { container, rerender } = render(bar({ status: "failed", error: "npm error code ERESOLVE\nnpm error peer sample-widget" }));
    expect(screen.getByText("npm error code ERESOLVE")).toHaveClass("octo-selectable");
    expect(container).not.toHaveTextContent("sample-widget");
    fireEvent.click(screen.getByRole("button", { name: "Whole message" }));
    expect(container).toHaveTextContent("npm error peer sample-widget");
    fireEvent.click(screen.getByRole("button", { name: "Copy this error" }));
    expect(writeText.mock.calls[0][0]).toMatch(/^npm error code ERESOLVE\nnpm error peer sample-widget\n\nRun: t\nStage: Docs\nModel: m/);
    await screen.findByText("Copied");
    // A question it asked is read here too, and is no error to copy.
    rerender(bar({ id: "s2", blockedQuestions: { questions: [], summary: "Which port?" } }));
    expect(screen.getByText("Which port?")).toHaveClass("octo-selectable");
    expect(screen.queryByRole("button", { name: "Copy this error" })).toBeNull();
  });

  it("a stage held for files two stages changed says what to do, and only that one (#1944)", () => {
    const bar = (over: Partial<RunStage>, check: "file" | "files" | null) => (
      <RunControlBar run={run("paused")} blockedStage={stage({ customName: "Pull request", startedAt: null, ...over })} check={check} loopTargetRole={null} loopState={null} {...handlers()} />
    );
    const { container, rerender } = render(bar({ heldSameFiles: true }, "file"));
    expect(container).toHaveTextContent("Held before Pull request: check the file above, then approve to start it.");
    rerender(bar({ heldSameFiles: true }, "files"));
    expect(container).toHaveTextContent("check the files above, then approve to start it.");
    // A budget stop, or one held whose line someone has seen since.
    for (const el of [bar({}, "file"), bar({ heldSameFiles: true }, null)]) {
      rerender(el);
      expect(container).toHaveTextContent("Pull request holds the gate.");
    }
  });

  it("a gate's evidence says which stages were writing meanwhile, not those that came after (#1944)", () => {
    const evidence = { checks: [{ class: "test" as const, command: "npm test", result: "passed" as const, ms: 41_000, beforeEdit: false }], unbacked: [] };
    const coWriters = [{ stageId: "b", position: 2, name: "Build the API", beside: true }, { stageId: "c", position: 3, name: "docs", beside: false }];
    const { container } = render(
      <RunControlBar run={run("paused")} blockedStage={stage({ evidence, coWriters })} loopTargetRole={null} loopState={null} {...handlers()} />,
    );
    expect(container.querySelector('[data-tour="direct-gate-evidence"]')).toHaveTextContent(/tests ✓ 41s · side by side with Build the API \(stage 3\)$/);
  });

  it("running: renders nothing — pause / stop / abort live in the run header", () => {
    // While the run simply runs, the bar yields: the controls moved to the
    // DirectCanvas run header and the beacon sits on the running stage card.
    const h = handlers();
    const { container } = render(
      <RunControlBar run={run("running")} blockedStage={null} loopTargetRole={null} loopState={null} {...h} />,
    );
    expect(container.firstChild).toBeNull();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("checkpoint: Abort asks first — Keep the run cancels, Abort the run ends it (#849)", () => {
    const h = handlers();
    render(<RunControlBar run={run("paused")} blockedStage={stage({})} loopTargetRole={null} loopState={null} {...h} />);
    fireEvent.click(screen.getByRole("button", { name: "Abort" }));
    expect(h.onAbort).not.toHaveBeenCalled();
    expect(screen.getByText("End this run here?")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Keep the run" }));
    expect(h.onAbort).not.toHaveBeenCalled();
    expect(screen.queryByText("End this run here?")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Abort" }));
    fireEvent.click(screen.getByRole("button", { name: "Abort the run" }));
    expect(h.onAbort).toHaveBeenCalledTimes(1);
  });

  it("Abort confirm: Escape keeps the run (#891)", () => {
    const h = handlers();
    render(<RunControlBar run={run("paused")} blockedStage={stage({})} loopTargetRole={null} loopState={null} {...h} />);
    fireEvent.click(screen.getByRole("button", { name: "Abort" }));
    expect(screen.getByText("End this run here?")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByText("End this run here?")).not.toBeInTheDocument();
    expect(h.onAbort).not.toHaveBeenCalled();
  });

  it("halted stage: Abort asks first, then ends the run (#891)", () => {
    const h = handlers();
    render(<RunControlBar run={run("paused")} blockedStage={stage({ status: "failed", error: "compile error: missing semicolon" })}
      loopTargetRole={null} loopState={null} {...h} />);
    expect(screen.getByText(/stage halted/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Abort" }));
    expect(h.onAbort).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Abort the run" }));
    expect(h.onAbort).toHaveBeenCalledTimes(1);
  });

  it("terminal: offers Run it again", () => {
    const h = handlers();
    render(<RunControlBar run={run("completed")} blockedStage={null} loopTargetRole={null} loopState={null} {...h} />);
    fireEvent.click(screen.getByRole("button", { name: /Run it again/i }));
    expect(h.onRunAgain).toHaveBeenCalled();
  });

  it("checkpoint: approve, reject (with feedback), abort", async () => {
    const h = handlers();
    render(<RunControlBar run={run("paused")} blockedStage={stage({})} loopTargetRole={null} loopState={null} {...h} />);
    expect(screen.getByText(/checkpoint/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^Approve$/i }));
    expect(h.onApprove).toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /^Reject$/i }));
    // The editor crossfades in (FadeSwap holds the old view ~120ms first).
    fireEvent.change(await screen.findByRole("textbox"), { target: { value: "fix the imports" } });
    fireEvent.click(screen.getByRole("button", { name: /Re-run the stage/i }));
    // Non-failed checkpoint reject must NOT pass a turn override (FIX 3).
    expect(h.onReject).toHaveBeenCalledWith("fix the imports", undefined);
  });

  it("checkpoint: shows what the stage ran and prefills a send-back when a claim isn't backed (#1483)", async () => {
    const h = handlers();
    const evidence = {
      checks: [{ class: "build" as const, command: "npm run build", result: "passed" as const, ms: 12_000, beforeEdit: false }],
      unbacked: [{ class: "test" as const, state: "not_run" as const }],
    };
    render(<RunControlBar run={run("paused")} blockedStage={stage({ evidence })} loopTargetRole={null} loopState={null} {...h} />);
    expect(screen.getByTitle("Last run: npm run build")).toHaveTextContent("build ✓ 12s");
    expect(screen.getByText("tests — claimed, not run").closest("[data-contradicted]")).toHaveClass("text-octo-rouge");
    fireEvent.click(screen.getByRole("button", { name: /^Reject$/i }));
    expect(await screen.findByRole("textbox")).toHaveValue("Run the tests and show the result.");
  });

  it("checkpoint: asks for nothing when a claim's result is only unknown (#1483)", async () => {
    const h = handlers();
    const evidence = { checks: [], unbacked: [{ class: "test" as const, state: "unknown" as const }] };
    render(<RunControlBar run={run("paused")} blockedStage={stage({ evidence })} loopTargetRole={null} loopState={null} {...h} />);
    expect(screen.getByText("tests — claimed, result unknown").closest("[data-contradicted]")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /^Reject$/i }));
    expect(await screen.findByRole("textbox")).toHaveValue("");
  });

  it("checkpoint: the beacon pulses the primary CTA — and only when granted", () => {
    // Law 2 — the single brass beacon. With beacon the decide row pulses
    // exactly one element (Approve); without it, nothing pulses.
    const h = handlers();
    const withBeacon = render(
      <RunControlBar run={run("paused")} blockedStage={stage({})} loopTargetRole={null} loopState={null} beacon {...h} />,
    );
    expect(withBeacon.container.querySelectorAll(".octo-stage-pulse")).toHaveLength(1);
    withBeacon.unmount();

    const withoutBeacon = render(
      <RunControlBar run={run("paused")} blockedStage={stage({})} loopTargetRole={null} loopState={null} {...h} />,
    );
    expect(withoutBeacon.container.querySelectorAll(".octo-stage-pulse")).toHaveLength(0);
  });

  it("checkpoint with a loop target: offers Send back and shows loop state", async () => {
    const h = handlers();
    render(
      <RunControlBar run={run("paused")} blockedStage={stage({ loopTargetPosition: 0, loopMaxIterations: 3, loopIterations: 1 })}
        loopTargetRole="Implement" loopState={{ iteration: 1, max: 3 }} {...h} />,
    );
    expect(screen.getByText(/review loop/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Send back to Implement/i }));
    fireEvent.change(await screen.findByRole("textbox"), { target: { value: "missed a case" } });
    fireEvent.click(screen.getByRole("button", { name: /^Send back$/i }));
    expect(h.onSendBack).toHaveBeenCalledWith("missed a case");
  });

  it("hard failure (Option A): Re-run primary action, why panel reveals accept/discard", async () => {
    const h = handlers();
    render(<RunControlBar run={run("paused")} blockedStage={stage({ status: "failed", error: "compile error: missing semicolon" })}
      loopTargetRole={null} loopState={null} {...h} />);
    expect(screen.getByText(/stage halted/i)).toBeInTheDocument();
    // API substrate with no sessionId → primary action is Re-run · N turns (default 50).
    fireEvent.click(screen.getByRole("button", { name: /^Re-run · 50 turns$/i }));
    expect(h.onReject).toHaveBeenCalledWith("", 50);
    // Open the why panel to access Accept partial work.
    fireEvent.click(screen.getByRole("button", { name: /why this halted/i }));
    fireEvent.click(await screen.findByRole("button", { name: /Accept partial work/i }));
    expect(h.onApprove).toHaveBeenCalled();
  });

  it("a halted stage's notes: Re-run keeps them and its editor starts with them (#1918)", async () => {
    // Start fresh put the kept notes in the stage's prompt; the fresh run was
    // stopped before it reported a session, so Re-run is the way on.
    const notes = "Rename the column.\n\nWhich db? Director: Postgres";
    const h = handlers();
    render(<RunControlBar run={run("paused")}
      blockedStage={stage({ status: "failed", substrate: "cli", sessionId: null, error: "stopped by the director", feedback: notes })}
      loopTargetRole={null} loopState={null} {...h} />);
    const primary = screen.getByRole("button", { name: /^Re-run · 50 turns$/i });
    expect(primary).toHaveAttribute("title", "The notes the stage was given go in the prompt again");
    fireEvent.click(primary);
    expect(h.onReject).toHaveBeenCalledWith(notes, 50);
    fireEvent.click(screen.getByRole("button", { name: /^Re-run with feedback$/i }));
    const editor = await screen.findByRole("textbox");
    expect(editor).toHaveValue(notes);
    fireEvent.change(editor, { target: { value: "Rename the column." } });
    fireEvent.click(screen.getByRole("button", { name: /Re-run the stage/i }));
    expect(h.onReject).toHaveBeenLastCalledWith("Rename the column.", 50);
  });

  it("a stage that halted after a Resume: Re-run keeps the notes its session had, before its own (#1918)", async () => {
    // A review sent the stage back and the director resumed it: the findings
    // went to the session, so the row keeps them in `resumeFeedback`.
    const h = handlers();
    render(<RunControlBar run={run("paused")}
      blockedStage={stage({ status: "failed", substrate: "cli", sessionId: null, error: "stopped by the director",
        resumeFeedback: "Rename the column. ", feedback: "Which db? Director: Postgres" })}
      loopTargetRole={null} loopState={null} {...h} />);
    const both = "Rename the column.\n\nWhich db? Director: Postgres";
    const primary = screen.getByRole("button", { name: /^Re-run · 50 turns$/i });
    expect(primary).toHaveAttribute("title", "The notes the stage was given go in the prompt again");
    fireEvent.click(primary);
    expect(h.onReject).toHaveBeenCalledWith(both, 50);
    fireEvent.click(screen.getByRole("button", { name: /^Re-run with feedback$/i }));
    expect(await screen.findByRole("textbox")).toHaveValue(both);
  });

  it("failed stage reject (via Re-run button in mode=reject): passes turns override", async () => {
    const h = handlers();
    // Use a CLI substrate with a sessionId so the secondary "Re-run" button is visible.
    render(<RunControlBar run={run("paused")}
      blockedStage={stage({ status: "failed", error: "compile error: missing semicolon", maxIterations: 25, substrate: "cli", sessionId: "abc123" })}
      loopTargetRole={null} loopState={null} {...h} />);
    // The secondary Re-run button opens the reject editor (only shown when canResume=true).
    fireEvent.click(screen.getByRole("button", { name: /^Re-run$/i }));
    fireEvent.change(await screen.findByRole("textbox"), { target: { value: "fix it" } });
    fireEvent.click(screen.getByRole("button", { name: /Re-run the stage/i }));
    // Failed stage — turns override (defaultTurns = 50 for maxIterations=25) must be passed.
    expect(h.onReject).toHaveBeenCalledWith("fix it", 50);
  });

  it("hook-deferred tool gone: Re-run is primary, beside Reconnect and resume and Drop the call (#973)", () => {
    const h = handlers();
    render(<RunControlBar run={run("paused")}
      blockedStage={stage({
        status: "failed", substrate: "cli", sessionId: "abc123", maxIterations: 25,
        error: "The resumed session was waiting to run echo (MCP server srv) · hi, which isn't available anymore. Reconnect it and resume, drop the call and continue, or re-run the stage fresh.\n(terminal_reason: tool_deferred_unavailable)",
      })}
      loopTargetRole={null} loopState={null} beacon {...h} />);
    expect(screen.getByText(/waiting to run echo \(MCP server srv\) · hi, which isn't available anymore$/)).toBeInTheDocument();
    const primary = screen.getByRole("button", { name: /^Re-run · 50 turns$/i });
    expect(primary.className).toContain("octo-stage-pulse");
    expect(screen.queryByRole("button", { name: /^Resume · /i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Resume$/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^Reconnect and resume$/i }));
    expect(h.onResume).toHaveBeenCalledWith(50);
    const drop = screen.getByRole("button", { name: /^Drop the call and continue$/i });
    expect(drop).toHaveAttribute("data-tour", "direct-halt-drop-call");
    fireEvent.click(drop);
    expect(h.onDropCall).toHaveBeenCalledWith(50);
    expect(h.onResume).toHaveBeenCalledTimes(1);
    fireEvent.click(primary);
    expect(h.onReject).toHaveBeenCalledWith("", 50);
  });

  it("resume refused for another account's session: Continue on this account or Start fresh, no plain Resume (#1530)", async () => {
    const h = handlers();
    render(<RunControlBar run={run("paused")}
      blockedStage={stage({ status: "failed", substrate: "cli", sessionId: "abc123", maxIterations: 25, error: ACCOUNT_SWITCH_ERROR })}
      loopTargetRole={null} loopState={null} beacon {...h} />);
    expect(screen.getByText(/This session began on another Claude account or API key$/)).toBeInTheDocument();
    // Its stderr tail says "timed out", yet it is no retry.
    expect(screen.queryByText(/awaiting retry/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Resume/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Re-run/i })).not.toBeInTheDocument();
    const go = screen.getByRole("button", { name: "Continue on this account" });
    expect(go).toHaveAttribute("data-tour", "direct-halt-account-continue");
    expect(go.className).toContain("octo-stage-pulse");
    fireEvent.click(go);
    expect(h.onContinueOnAccount).toHaveBeenCalledWith(50);
    const fresh = screen.getByRole("button", { name: "Start this stage fresh" });
    expect(fresh).toHaveAttribute("data-tour", "direct-halt-account-fresh");
    fireEvent.click(fresh);
    expect(h.onStartFresh).toHaveBeenCalledWith(50);
    expect(h.onResume).not.toHaveBeenCalled();
    expect(h.onReject).not.toHaveBeenCalled();
    // The why panel keeps the budget and accept/discard, but no resume.
    fireEvent.click(screen.getByRole("button", { name: /why this halted/i }));
    expect(await screen.findByRole("button", { name: /Accept partial work/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Resume with/i })).not.toBeInTheDocument();
  });

  it("resume refused for another account's session, with no session left: Start fresh is the primary", () => {
    const h = handlers();
    render(<RunControlBar run={run("paused")}
      blockedStage={stage({ status: "failed", substrate: "cli", sessionId: null, maxIterations: 25, error: ACCOUNT_SWITCH_ERROR })}
      loopTargetRole={null} loopState={null} beacon {...h} />);
    expect(screen.queryByRole("button", { name: "Continue on this account" })).not.toBeInTheDocument();
    const fresh = screen.getByRole("button", { name: "Start this stage fresh" });
    expect(fresh).toHaveAttribute("data-variant", "ink");
    expect(fresh.className).toContain("octo-stage-pulse");
  });

  it("hook-deferred tool: a paused call (not a gone tool) offers no drop", () => {
    const h = handlers();
    render(<RunControlBar run={run("paused")}
      blockedStage={stage({
        status: "failed", substrate: "cli", sessionId: "abc123", maxIterations: 25,
        error: "A hook paused Bash · npm publish --tag beta before it ran. Resume once it may run, or re-run the stage.\n(terminal_reason: tool_deferred)",
      })}
      loopTargetRole={null} loopState={null} {...h} />);
    expect(screen.getByText(/A hook paused Bash · npm publish --tag beta before it ran$/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Resume$/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Drop the call/i })).not.toBeInTheDocument();
  });

  it("hook-deferred tool gone without a session: nothing to drop or resume", () => {
    const h = handlers();
    render(<RunControlBar run={run("paused")}
      blockedStage={stage({
        status: "failed", substrate: "cli", sessionId: null, maxIterations: 25,
        error: "The resumed session was waiting to run Edit, which isn't available anymore. Reconnect it and resume, drop the call and continue, or re-run the stage fresh.\n(terminal_reason: tool_deferred_unavailable)",
      })}
      loopTargetRole={null} loopState={null} {...h} />);
    expect(screen.queryByRole("button", { name: /Drop the call/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Reconnect and resume/i })).not.toBeInTheDocument();
  });

  it("hook-deferred tool: a transient-looking tool name or stderr tail keeps the halt layout", () => {
    const h = handlers();
    render(<RunControlBar run={run("paused")}
      blockedStage={stage({
        status: "failed", substrate: "cli", sessionId: "abc123", maxIterations: 25,
        error: "A hook paused mcp__cloudflare-dns__create_record before it ran. Resume once it may run, or re-run the stage.\n(terminal_reason: tool_deferred)\n— stderr —\nrequest timed out",
      })}
      loopTargetRole={null} loopState={null} {...h} />);
    expect(screen.queryByText(/awaiting retry/i)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Re-run · 50 turns$/i })).toBeInTheDocument();
  });

  it("expired sign-in: the remedy sets claude auth login in mono, selectable (#1570)", () => {
    const h = handlers();
    render(<RunControlBar run={run("paused")}
      blockedStage={stage({
        status: "failed", substrate: "cli", sessionId: "abc123", maxIterations: 25,
        error: "Claude sign-in expired: run `claude auth login`, then resume.\n(halt: sign_in_expired)\nOAuth token has expired",
      })}
      loopTargetRole={null} loopState={null} {...h} />);
    fireEvent.click(screen.getByRole("button", { name: /why this halted/i }));
    const command = screen.getByText("claude auth login");
    expect(command).toHaveClass("octo-selectable", "font-mono");
    expect(command.parentElement).toHaveTextContent(/Run claude auth login in a terminal, then resume: Resume checks the sign-in first/);
  });

  it("compaction thrash: names the files, offers Resume first, and never reads as a retry (#1455)", () => {
    const h = handlers();
    render(<RunControlBar run={run("paused")}
      blockedStage={stage({
        status: "failed", substrate: "cli", sessionId: "abc123", maxIterations: 25,
        error: "Claude Code kept compacting: its fixed context (CLAUDE.md) leaves too little room.\n(halt: compaction_thrash)\nfile: CLAUDE.md\n— stderr —\nrequest timed out",
      })}
      loopTargetRole={null} loopState={null} {...h} />);
    expect(screen.queryByText(/awaiting retry/i)).not.toBeInTheDocument();
    expect(screen.getByText(/Claude Code kept compacting: its fixed context \(CLAUDE\.md\) leaves too little room$/)).toBeInTheDocument();
    const primary = screen.getByRole("button", { name: /^Resume · 50 turns$/i });
    fireEvent.click(screen.getByRole("button", { name: /why this halted/i }));
    expect(screen.getByText(/so the run waits for you\. Trim the files it names/)).toBeInTheDocument();
    expect(screen.getByTestId("direct-halt-carry")).toHaveTextContent("Claude Code named CLAUDE.md");
    fireEvent.click(primary);
    expect(h.onResume).toHaveBeenCalledWith(50);
  });

  it("halt banner with Re-run primary: Re-run with feedback opens the editor and passes turns", async () => {
    const h = handlers();
    render(<RunControlBar run={run("paused")}
      blockedStage={stage({
        status: "failed", substrate: "cli", sessionId: "abc123", maxIterations: 25,
        error: "A hook paused Edit before it ran. Resume once it may run, or re-run the stage.\n(terminal_reason: tool_deferred)",
      })}
      loopTargetRole={null} loopState={null} {...h} />);
    fireEvent.click(screen.getByRole("button", { name: /^Re-run with feedback$/i }));
    expect(h.onReject).not.toHaveBeenCalled();
    fireEvent.change(await screen.findByRole("textbox"), { target: { value: "skip the hook" } });
    fireEvent.click(screen.getByRole("button", { name: /Re-run the stage/i }));
    expect(h.onReject).toHaveBeenCalledWith("skip the hook", 50);
  });

  it("transient halt: offers Resume in amber, not accept/re-run", () => {
    const h = handlers();
    render(<RunControlBar run={run("paused")} blockedStage={stage({ status: "failed", error: "rate limit exceeded" })}
      loopTargetRole={null} loopState={null} {...h} />);
    expect(screen.getByText(/awaiting retry/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Resume the stage/i }));
    expect(h.onResume).toHaveBeenCalled();
  });

  it("transient halt: the beacon pulses in amber, never brass (#818)", () => {
    const h = handlers();
    const { container } = render(<RunControlBar run={run("paused")} blockedStage={stage({ status: "failed", error: "rate limit exceeded" })}
      loopTargetRole={null} loopState={null} beacon {...h} />);
    const pulses = container.querySelectorAll(".octo-stage-pulse");
    expect(pulses).toHaveLength(1);
    expect(pulses[0]).toHaveTextContent("Resume the stage");
    expect(pulses[0]).toHaveClass("octo-stage-pulse-warning", "border-octo-warning");
  });

  it("brass halts and gates keep the brass pulse", () => {
    const h = handlers();
    const gate = render(<RunControlBar run={run("paused")} blockedStage={stage({})} loopTargetRole={null} loopState={null} beacon {...h} />);
    expect(gate.container.querySelector(".octo-stage-pulse")).not.toHaveClass("octo-stage-pulse-warning");
    gate.unmount();
    const halt = render(<RunControlBar run={run("paused")} blockedStage={stage({ status: "failed", error: "compile error: missing semicolon" })}
      loopTargetRole={null} loopState={null} beacon {...h} />);
    expect(halt.container.querySelector(".octo-stage-pulse")).not.toHaveClass("octo-stage-pulse-warning");
  });

  it("escape valve: renders the questions pre-filled with defaults and sends edited answers", () => {
    const h = handlers();
    const blocked = stage({
      blockedQuestions: {
        summary: "which datastore?",
        questions: [
          { question: "Postgres or SQLite?", whyBlocked: "the schema differs", recommendedDefault: "Postgres" },
          { question: "Which auth?", whyBlocked: "", recommendedDefault: "OAuth" },
        ],
      },
    });
    render(<RunControlBar run={run("paused")} blockedStage={blocked} loopTargetRole={null} loopState={null} {...h} />);
    // The answer form replaces the Approve/Reject decision.
    expect(screen.getByText(/the crew asked you/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Approve$/i })).not.toBeInTheDocument();
    expect(screen.getByText("Postgres or SQLite?")).toBeInTheDocument();
    expect(screen.getByText("the schema differs")).toBeInTheDocument();

    const inputs = screen.getAllByRole("textbox") as HTMLInputElement[];
    expect(inputs).toHaveLength(2);
    expect(inputs[0].value).toBe("Postgres"); // pre-filled with the recommended default
    expect(inputs[1].value).toBe("OAuth");

    fireEvent.change(inputs[0], { target: { value: "SQLite" } });
    fireEvent.click(screen.getByRole("button", { name: /Send answers/i }));
    expect(h.onAnswerBlocker).toHaveBeenCalledWith(["SQLite", "OAuth"]);
  });

  it("escape valve: Accept all defaults sends the recommended defaults, ignoring edits", () => {
    const h = handlers();
    const blocked = stage({
      blockedQuestions: {
        summary: "s",
        questions: [{ question: "q?", whyBlocked: "", recommendedDefault: "the default" }],
      },
    });
    render(<RunControlBar run={run("paused")} blockedStage={blocked} loopTargetRole={null} loopState={null} {...h} />);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "edited" } });
    fireEvent.click(screen.getByRole("button", { name: /Accept all defaults/i }));
    expect(h.onAnswerBlocker).toHaveBeenCalledWith(["the default"]);
  });

  it("normal gate: a stage without blockedQuestions keeps Approve/Reject, not the answer form", () => {
    const h = handlers();
    render(<RunControlBar run={run("paused")} blockedStage={stage({})} loopTargetRole={null} loopState={null} {...h} />);
    expect(screen.getByRole("button", { name: /^Approve$/i })).toBeInTheDocument();
    expect(screen.queryByText(/the crew asked you/i)).not.toBeInTheDocument();
  });
  it("secret hold: names what was found and makes approving an explicit override", () => {
    const h = handlers();
    const held = stage({
      role: "pull_request", checkpoint: false, startedAt: null,
      secretHold: { acknowledged: false, fingerprint: "f", findings: [
        { file: "tests/fixtures.ts", line: 12, rule: "github-token", kind: "GitHub token", yours: false },
      ] },
    });
    render(<RunControlBar run={run("paused")} blockedStage={held} loopTargetRole={null} loopState={null} beacon {...h} />);
    expect(screen.getByText("possible secret")).toBeInTheDocument();
    expect(screen.getByText(/possible secret · GitHub token in tests\/fixtures\.ts:12/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Approve$/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Proceed regardless" }));
    expect(h.onApprove).toHaveBeenCalled();
  });
  it("secret hold: says when nothing, or not everything, was checked", () => {
    const h = handlers();
    const unreadable = stage({
      role: "pull_request", checkpoint: false, startedAt: null,
      secretHold: { acknowledged: false, fingerprint: "unreadable", findings: [], total: 0, partial: false, unreadable: true },
    });
    const { unmount } = render(<RunControlBar run={run("paused")} blockedStage={unreadable} loopTargetRole={null} loopState={null} {...h} />);
    expect(screen.getByText(/couldn't read the worktree's changes, so nothing was checked/)).toBeInTheDocument();
    expect(screen.getByText("not fully checked")).toBeInTheDocument();
    expect(screen.queryByText("possible secret")).toBeNull();
    expect(screen.getByRole("button", { name: "Proceed regardless" })).toBeInTheDocument();
    unmount();
    const partial = stage({
      role: "pull_request", checkpoint: false, startedAt: null,
      secretHold: { acknowledged: false, fingerprint: "p", findings: [
        { file: "a.ts", line: 1, rule: "github-token", kind: "GitHub token", yours: false },
      ], total: 3, partial: true },
    });
    render(<RunControlBar run={run("paused")} blockedStage={partial} loopTargetRole={null} loopState={null} {...h} />);
    expect(screen.getByText(/GitHub token in a\.ts:1 and 2 more · the scan couldn't finish, so part of this wasn't checked/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Proceed past them" })).toBeInTheDocument();
  });

  describe("gate comments (#957)", () => {
    const gate = stage({ role: "plan", finishedAt: "f1", loopTargetPosition: 0, loopMaxIterations: 3 });
    const seed = () => {
      useGateCommentsStore.setState({ byGate: {} });
      const add = useGateCommentsStore.getState().add;
      add(gateKey(gate), "Step 3: drop the table", "Keep the data.", 40, 22);
      add(gateKey(gate), "Use Redis", "We have no Redis.", 5, 9);
    };

    it("Send back carries the comments as structured feedback and leaves clearing them to the outcome", async () => {
      seed();
      const h = handlers();
      render(<RunControlBar run={run("paused")} blockedStage={gate} loopTargetRole="Implement" loopState={{ iteration: 0, max: 3 }} nextStageLabel="Test" {...h} />);
      expect(screen.getByText(/2 comments go with your decision/)).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: /Send back to Implement/i }));
      expect(await screen.findByText(/2 comments on the output go with it, in document order/)).toBeInTheDocument();
      fireEvent.change(screen.getByRole("textbox"), { target: { value: "Otherwise good." } });
      fireEvent.click(screen.getByRole("button", { name: /^Send back$/i }));
      const fb = h.onSendBack.mock.calls[0][0] as string;
      expect(fb).toContain('1. On "Use Redis":\n   We have no Redis.');
      expect(fb.indexOf("Use Redis")).toBeLessThan(fb.indexOf("Step 3: drop the table"));
      expect(fb.endsWith("Overall note: Otherwise good.")).toBe(true);
      // Not cleared here: the send-back may still be refused (`runsStore.resolveGate`).
      expect(useGateCommentsStore.getState().byGate[gateKey(gate)]).toHaveLength(2);
    });

    it("Reject carries them too", async () => {
      seed();
      const h = handlers();
      render(<RunControlBar run={run("paused")} blockedStage={gate} loopTargetRole={null} loopState={null} {...h} />);
      fireEvent.click(screen.getByRole("button", { name: /^Reject$/i }));
      await screen.findByRole("textbox");
      fireEvent.click(screen.getByRole("button", { name: /Re-run the stage/i }));
      expect(h.onReject.mock.calls[0][0]).toMatch(/^The director commented on 2 passages/);
      expect(useGateCommentsStore.getState().byGate[gateKey(gate)]).toHaveLength(2);
    });

    it("Approve with comments hands them to the next stage; with none to take them, the bar says so before the click", () => {
      seed();
      const h = handlers();
      const { unmount } = render(
        <RunControlBar run={run("paused")} blockedStage={gate} loopTargetRole={null} loopState={null} nextStageLabel="Implement" {...h} />,
      );
      const approve = screen.getByRole("button", { name: "Approve with comments" });
      expect(approve).toHaveAttribute("title", "Your comments go to Implement as guidance");
      fireEvent.click(approve);
      expect(h.onApprove.mock.calls[0][0]).toHaveLength(2);
      unmount();

      const h2 = handlers();
      render(<RunControlBar run={run("paused")} blockedStage={gate} loopTargetRole={null} loopState={null} nextStageLabel={null} {...h2} />);
      // Visible text, not a tooltip.
      expect(screen.getByText(/2 comments\. No stage follows to take them: Approve leaves them out, Reject carries them\./)).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /^Approve$/ })).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Approve without comments" }));
      // They go with the approve; the store sets them aside once it went through.
      expect(h2.onApprove.mock.calls[0][0]).toHaveLength(2);
      expect(useGateCommentsStore.getState().byGate[gateKey(gate)]).toHaveLength(2);
    });
  });

  it("Approve waits while an approve of this gate is in flight (#957)", () => {
    const gate = stage({ role: "plan", finishedAt: "f1" });
    const h = handlers();
    useGateCommentsStore.setState({ byGate: {} });
    useRunsStore.setState({ approvingGates: { [`${gate.runId}:${gate.id}`]: true } });
    try {
      render(<RunControlBar run={run("paused")} blockedStage={gate} loopTargetRole={null} loopState={null} {...h} />);
      const approve = screen.getByRole("button", { name: /^Approve$/ });
      // Disabled says why (#1352): focusable, aria-disabled, the reason as its title.
      expect(approve).toHaveAttribute("aria-disabled", "true");
      expect(approve).toHaveAttribute("title", "Approving: the decision is on its way");
      fireEvent.click(approve);
      expect(h.onApprove).not.toHaveBeenCalled();
    } finally {
      useRunsStore.setState({ approvingGates: {} });
    }
  });

  describe("Claude plan limit", () => {
    const planStage = stage({
      role: "implement", substrate: "cli", checkpoint: false, status: "failed", sessionId: "sess-p",
      error: "Paused by your Claude plan — the 5-hour window is used up until it resets.\n(plan_limit)",
    });
    const parked = (resumeAt: number | null): Run => ({
      ...run("paused"),
      planWait: { window: "five_hour", resetsAt: Math.floor(Date.now() / 1000) + 600, resumeAt, resumeCount: resumeAt ? 0 : 3, otherHold: false },
    });

    it("scheduled: says when it resumes, offers Resume now and the opt-out, never the beacon", () => {
      const cancelPlanResume = vi.fn().mockResolvedValue(undefined);
      useRunsStore.setState({ cancelPlanResume });
      const h = handlers();
      const { container } = render(
        <RunControlBar run={parked(Math.floor(Date.now() / 1000) + 690)} blockedStage={planStage} loopTargetRole={null} loopState={null} beacon {...h} />,
      );
      expect(screen.getByText(/paused by your Claude plan · resumes at \d{2}:\d{2}/)).toBeInTheDocument();
      expect(container.querySelector(".octo-stage-pulse")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Resume now" }));
      expect(h.onResume).toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: /Don.t resume automatically/ }));
      expect(cancelPlanResume).toHaveBeenCalledWith("r1");
    });

    it("scheduled: Abort asks first, Keep the run cancels, Abort the run ends it (#891)", () => {
      const h = handlers();
      render(
        <RunControlBar run={parked(Math.floor(Date.now() / 1000) + 690)} blockedStage={planStage} loopTargetRole={null} loopState={null} {...h} />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Abort" }));
      expect(screen.getByText("End this run here?")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Keep the run" }));
      expect(h.onAbort).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Abort" }));
      fireEvent.click(screen.getByRole("button", { name: "Abort the run" }));
      expect(h.onAbort).toHaveBeenCalledTimes(1);
    });

    it("waiting for the director: Abort asks first too (#891)", () => {
      const h = handlers();
      render(<RunControlBar run={parked(null)} blockedStage={planStage} loopTargetRole={null} loopState={null} {...h} />);
      fireEvent.click(screen.getByRole("button", { name: "Abort" }));
      expect(h.onAbort).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Abort the run" }));
      expect(h.onAbort).toHaveBeenCalledTimes(1);
    });

    it("waiting for the director: Resume the stage is the decision and takes the beacon", () => {
      const h = handlers();
      const { container } = render(
        <RunControlBar run={parked(null)} blockedStage={planStage} loopTargetRole={null} loopState={null} beacon {...h} />,
      );
      expect(screen.getByText(/the 5-hour window resets at/)).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /Don.t resume automatically/ })).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Resume the stage" }));
      expect(h.onResume).toHaveBeenCalled();
      // An amber halt: the pulse follows its ink, never brass (#818).
      expect(container.querySelector(".octo-stage-pulse")).toHaveClass("octo-stage-pulse-warning");
    });
  });
});

describe("RunControlBar — the decision card (Atelier, refined, #1352 PR 8)", () => {
  const variant = (name: RegExp | string) => screen.getByRole("button", { name }).getAttribute("data-variant");

  it("a gate: a card saying who holds it; Approve is ink at the right edge, Send back ghost, Reject and Abort quiet", () => {
    const h = handlers();
    const { container } = render(
      <RunControlBar run={run("paused")} blockedStage={stage({ loopTargetPosition: 0, loopMaxIterations: 3 })}
        loopTargetRole="Implement" loopState={{ iteration: 0, max: 3 }} {...h} />,
    );
    const card = container.firstElementChild!;
    expect(card).toHaveClass("rounded-card", "bg-octo-card", "border-octo-card-edge", "shadow-[var(--lift-card)]");
    expect(card.textContent).toContain("holds the gate.");
    expect(variant(/^Approve$/)).toBe("ink");
    expect(variant(/^Send back to Implement$/)).toBe("ghost");
    expect(variant(/^Reject$/)).toBe("quiet");
    expect(variant(/^Abort$/)).toBe("quiet");
    const buttons = Array.from(card.querySelectorAll("button"));
    expect(buttons.at(-1)).toHaveTextContent("Approve");
  });

  it("a halt: the stage's name and cause, an alert icon, Re-run · N turns ink, Re-run with feedback ghost", () => {
    const h = handlers();
    const { container } = render(
      <RunControlBar run={run("paused")} blockedStage={stage({ status: "failed", error: "compile error: missing semicolon" })}
        loopTargetRole={null} loopState={null} {...h} />,
    );
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.getByText("stage halted").parentElement!.querySelector("svg")).not.toBeNull();
    expect(variant(/^Re-run · 50 turns$/)).toBe("ink");
    expect(variant(/^Re-run with feedback$/)).toBe("ghost");
    expect(container.textContent).not.toContain("✕");
  });

  it("a draft begins with the ceremonial CTA, the only casting that spends brass", () => {
    const h = handlers();
    render(<RunControlBar run={run("draft")} blockedStage={null} loopTargetRole={null} loopState={null} {...h} />);
    expect(variant(/Begin this run/)).toBe("ceremonial");
  });

  it("no everyday action is serif or solid brass anymore", () => {
    const h = handlers();
    const { container } = render(
      <RunControlBar run={run("paused")} blockedStage={stage({})} loopTargetRole="Implement" loopState={{ iteration: 0, max: 3 }} {...h} />,
    );
    for (const b of Array.from(container.querySelectorAll("button"))) {
      expect(b.className).not.toMatch(/\bfont-serif\b|\bbg-octo-brass\b/);
    }
  });

  it("the terminal bar re-runs with a ghost Run it again", () => {
    const h = handlers();
    render(<RunControlBar run={run("completed")} blockedStage={null} loopTargetRole={null} loopState={null} {...h} />);
    expect(variant(/Run it again/)).toBe("ghost");
    expect(screen.getByText("completed")).toHaveClass("octo-label", "text-octo-verdigris");
  });

  it("a halt's live region is its label and sentence only: the turn stepper and the actions sit outside it", () => {
    const h = handlers();
    render(
      <RunControlBar run={run("paused")} blockedStage={stage({ status: "failed", error: "compile error: missing semicolon" })}
        loopTargetRole={null} loopState={null} {...h} />,
    );
    fireEvent.click(screen.getByRole("button", { name: /why this halted/i }));
    const alerts = screen.getAllByRole("alert");
    expect(alerts).toHaveLength(1);
    const alert = alerts[0];
    expect(alert).toHaveTextContent("stage halted");
    expect(alert).toHaveTextContent(/compile error|halted/);
    // The stepper relabels the primary on every step: never inside the alert.
    const stepper = screen.getByLabelText("Turn budget");
    expect(alert.contains(stepper)).toBe(false);
    expect(within(alert).queryAllByRole("button")).toHaveLength(0);
    fireEvent.click(within(stepper).getByLabelText("Increase"));
    expect(screen.getByRole("button", { name: /^Re-run · 55 turns$/ })).toBeInTheDocument();
    expect(alert.contains(screen.getByRole("button", { name: /^Re-run · 55 turns$/ }))).toBe(false);
  });

  it("a halt's sentence can be opened whole and copied, and its buttons are not announced (#1898)", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const error = "npm error code ERESOLVE\n— stderr —\nnpm error peer sample-widget";
    render(
      <RunControlBar run={run("paused")} blockedStage={stage({ status: "failed", error, finishedAt: "2026-12-22T13:00:00Z" })} loopTargetRole={null} loopState={null} {...handlers()} />,
    );
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Code review npm error code ERESOLVE");
    expect(within(alert).queryByRole("button")).toBeNull();
    expect(within(alert).getByText(/ERESOLVE/)).toHaveClass("octo-selectable");
    // The whole error, for "why this halted", can be selected too.
    expect(screen.getByText((_, el) => el?.tagName === "PRE" && el.textContent === error)).toHaveClass("octo-selectable");
    fireEvent.click(screen.getByRole("button", { name: "Copy this error" }));
    expect(writeText.mock.calls[0][0]).toMatch(
      /^npm error code ERESOLVE\n— stderr —\nnpm error peer sample-widget\n\nRun: t\nStage: Code review\nModel: m\nTime: 2026-12-2\d /,
    );
  });

  it("a First build's halt shows its error the same way, outside the alert's buttons (#1898)", () => {
    const firstBuild = { projectFiles: 3, onStepByStep: vi.fn(), onOpenFolder: vi.fn() };
    render(
      <RunControlBar run={run("paused")} firstBuild={firstBuild} blockedStage={stage({ status: "failed", error: "boom\nsecond line" })} loopTargetRole={null} loopState={null} {...handlers()} />,
    );
    const alert = screen.getByRole("alert");
    expect(alert).not.toHaveTextContent("second line");
    expect(within(alert).queryByRole("button")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Whole message" }));
    expect(alert).toHaveTextContent("second line");
  });

  it("a gate is no alert at all", () => {
    const h = handlers();
    render(<RunControlBar run={run("paused")} blockedStage={stage({})} loopTargetRole={null} loopState={null} {...h} />);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("names the stage by its own title, so two stages of one role read apart", () => {
    const h = handlers();
    render(
      <RunControlBar run={run("paused")} blockedStage={stage({ role: "implement", customName: "Wire the totals" })}
        loopTargetRole={null} loopState={null} {...h} />,
    );
    expect(screen.getByText("Wire the totals", { selector: "b" }).parentElement).toHaveTextContent("Wire the totals holds the gate.");
  });
});
