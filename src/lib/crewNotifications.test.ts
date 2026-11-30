/** The pure notification decisions — needs-you (checkpoint) + finished. */
import { describe, it, expect } from "vitest";
import {
  decideCompletionNotification,
  decideCheckpointNotification,
  isFirstBuildReady,
} from "./crewNotifications";
import type { Run, RunStage } from "./ipc";
import { useRunsStore } from "../stores/runsStore";

const run = (status: Run["status"], over: Partial<Run> = {}): Run => ({
  id: "r1", workspaceId: "w1", pipelineId: "p", task: "Add CSV export to the reports module",
  status, costUsd: 0.42, baselineUsd: 1, referenceModel: null, linkedIssueKey: null,
  createdAt: "t", finishedAt: null, budgetUsd: null, detached: false, ...over,
});

describe("decideCheckpointNotification (needs you)", () => {
  it("knows a First build's last gate from a stop before a stage started", () => {
    const st = (id: string, position: number, startedAt: string | null) => ({ id, position, startedAt }) as unknown as RunStage;
    useRunsStore.setState({
      detailByRun: { r1: { run: null, stages: [st("a", 0, "t"), st("b", 1, "t")], firstBuild: true } },
    });
    expect(isFirstBuildReady("r1", "b")).toBe(true);
    expect(isFirstBuildReady("r1", "a")).toBe(false);
    useRunsStore.setState({ detailByRun: { r1: { run: null, stages: [st("a", 0, "t"), st("b", 1, null)], firstBuild: true } } });
    expect(isFirstBuildReady("r1", "b")).toBe(false);
    useRunsStore.setState({ detailByRun: { r1: { run: null, stages: [st("b", 1, "t")], firstBuild: false } } });
    expect(isFirstBuildReady("r1", "b")).toBe(false);
  });

  it("a First build's last gate says the build is ready to look at (#1318)", () => {
    const n = decideCheckpointNotification("decision", run("paused"), "bakery", true);
    expect(n?.title).toBe("Your first build is ready to look at.");
    expect(decideCheckpointNotification("decision", run("paused"), "bakery", false)?.title).toBe("The crew needs you");
    expect(decideCheckpointNotification("director", run("paused"), "bakery", true)).toBeNull();
  });

  it("fires for a decision park, with workspace and task", () => {
    const n = decideCheckpointNotification("decision", run("paused"), "checkout-flow");
    expect(n?.title).toBe("The crew needs you");
    expect(n?.body).toContain("checkout-flow");
    expect(n?.body).toContain("Add CSV export");
  });

  it("the director's own requested pause is NOT news", () => {
    expect(decideCheckpointNotification("director", run("paused"), "ws")).toBeNull();
  });

  it("a legacy event without a reason still pings (fail toward the gate)", () => {
    expect(decideCheckpointNotification(undefined, run("paused"), "ws")).not.toBeNull();
  });

  it("a Claude plan park that resumes on its own is a calm notice, not 'needs you'", () => {
    const at = Math.floor(Date.now() / 1000) + 3600;
    const n = decideCheckpointNotification(
      "plan_limit",
      run("paused", { planWait: { window: "five_hour", resetsAt: at - 90, resumeAt: at, resumeCount: 0, otherHold: false } }),
      "ws",
    );
    expect(n?.title).toBe("Paused by your Claude plan");
    expect(n?.body).toMatch(/· resumes at \d{2}:\d{2}$/);
  });

  it("stays silent when the run row isn't hydrated yet — silent beats wrong", () => {
    expect(decideCheckpointNotification("decision", undefined, null)).toBeNull();
  });
});

describe("decideCompletionNotification (finished)", () => {
  it("active → completed: crew finished with the cost", () => {
    const n = decideCompletionNotification("running", run("completed"), "checkout-flow");
    expect(n?.title).toBe("Crew finished");
    expect(n?.body).toContain("$0.42");
  });

  it("groups thousands in the cost", () => {
    const n = decideCompletionNotification("running", run("completed", { costUsd: 12843.27 }), "checkout-flow");
    expect(n?.body).toContain("$12,843.27");
  });

  it("aborted is the director's own hand — silence", () => {
    expect(decideCompletionNotification("running", run("aborted"), "ws")).toBeNull();
  });

  it("a paused transition is NOT completion news (checkpoints own needs-you)", () => {
    expect(decideCompletionNotification("running", run("paused"), "ws")).toBeNull();
  });

  it("first sight records but never notifies; same status is not news", () => {
    expect(decideCompletionNotification(undefined, run("completed"), "ws")).toBeNull();
    expect(decideCompletionNotification("completed", run("completed"), "ws")).toBeNull();
  });

  it("drafts becoming active are not news", () => {
    expect(decideCompletionNotification("draft", run("completed"), "ws")).toBeNull();
  });

  it("long tasks trim surrogate-safe; a missing workspace name degrades honestly", () => {
    const emojiTask = "x".repeat(69) + "🐙" + "y".repeat(50);
    const n = decideCompletionNotification("running", run("completed", { task: emojiTask }), null);
    expect(n?.body).toContain("a workspace");
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(n!.body)).toBe(false);
  });
});
