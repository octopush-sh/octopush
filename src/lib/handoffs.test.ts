/** Hand-offs from outside agents (#1686): the waiting list, and one
 *  notification per hand-off. */
import { describe, it, expect, vi, beforeEach } from "vitest";

const notify = vi.hoisted(() => ({ sendNotification: vi.fn() }));
vi.mock("@tauri-apps/plugin-notification", () => notify);

import {
  decideHandoffNotifications,
  epikuKey,
  epikuPlace,
  handoffKey,
  handoffProvenance,
  notifyHandoffs,
  resetAnnouncedForTests,
  runStatusOf,
  waitingItems,
} from "./handoffs";
import type { EpikuHandoff, HandoffChanged, HandoffRun, HandoffWorkspace, Handoffs } from "./ipc";
import { useNotifyPrefs } from "../stores/notifyPrefsStore";

const ws = (id: string, at: string, over: Partial<HandoffWorkspace> = {}): HandoffWorkspace => ({
  workspaceId: id,
  projectId: "p1",
  projectName: "sample-project",
  projectPath: "/tmp/sample-project",
  name: `mission-${id}`,
  branch: `branch-${id}`,
  preview: "Add a dark mode toggle.",
  handoffAt: at,
  ...over,
});

const run = (id: string, at: string, over: Partial<HandoffRun> = {}): HandoffRun => ({
  runId: id,
  workspaceId: "w9",
  projectId: "p1",
  projectName: "sample-project",
  projectPath: "/tmp/sample-project",
  workspaceName: "mission-w9",
  task: "Sample task",
  pipelineName: "Sample crew",
  handoffAt: at,
  ...over,
});

const list = (workspaces: HandoffWorkspace[], runs: HandoffRun[]): Handoffs => ({ workspaces, runs });

beforeEach(() => {
  notify.sendNotification.mockClear();
  resetAnnouncedForTests();
  useNotifyPrefs.setState({ crewNotifications: true });
});

describe("waitingItems", () => {
  it("lists briefs and staged runs together, oldest first", () => {
    const items = waitingItems(
      list([ws("w2", "2026-12-14T10:05:00Z"), ws("w1", "2026-12-14T10:00:00Z")], [run("r1", "2026-12-14T10:02:00Z")]),
      () => undefined,
    );
    expect(items.map((i) => i.key)).toEqual([
      "workspace:w1@2026-12-14T10:00:00Z",
      "run:r1",
      "workspace:w2@2026-12-14T10:05:00Z",
    ]);
  });

  it("drops a staged run the app has seen leave its draft", () => {
    const handoffs = list([], [run("r1", "2026-12-14T10:00:00Z"), run("r2", "2026-12-14T10:01:00Z")]);
    const status = runStatusOf({ w9: [{ id: "r1", status: "running" }, { id: "r2", status: "draft" }] });
    expect(waitingItems(handoffs, status).map((i) => i.key)).toEqual(["run:r2"]);
  });
});

describe("decideHandoffNotifications", () => {
  const changed = (handoffs: Handoffs, added: string[]): HandoffChanged => ({ handoffs, added });
  const NOW = 1_000_000;
  const none = new Map<string, number>();

  it("says where and what kind, never the brief or the task", () => {
    const w = ws("w1", "2026-12-14T10:00:00Z", { preview: "secret plan" });
    const brief = decideHandoffNotifications(changed(list([w], []), [handoffKey({ kind: "brief", workspace: w })]), new Set(), none, NOW);
    expect(brief.notification).toEqual({
      title: "A mission is waiting to begin",
      body: "mission-w1 — An agent handed over a brief. It waits in Talk, unsent.",
    });
    const r = run("r1", "2026-12-14T10:01:00Z", { task: "secret task" });
    const staged = decideHandoffNotifications(changed(list([], [r]), ["run:r1"]), new Set(), none, NOW);
    expect(staged.notification?.body).toBe("mission-w9 — An agent staged a run. It waits in Direct for you to begin it.");
    expect(`${brief.notification?.body} ${staged.notification?.body}`).not.toContain("secret");
  });

  it("raises one notification naming the count when several arrive in one look", () => {
    const a = ws("w1", "2026-12-14T10:00:00Z");
    const b = ws("w2", "2026-12-14T10:00:01Z");
    const r = run("r1", "2026-12-14T10:00:02Z");
    const out = decideHandoffNotifications(
      changed(list([a, b], [r]), [handoffKey({ kind: "brief", workspace: a }), handoffKey({ kind: "brief", workspace: b }), "run:r1"]),
      new Set(),
      none,
      NOW,
    );
    expect(out.keys).toHaveLength(3);
    expect(out.notification).toEqual({
      title: "3 missions are waiting to begin",
      body: "mission-w1, mission-w2 and 1 more — An agent handed them over. They wait in Mission Control.",
    });
    expect(out.workspaceIds).toEqual(["w1", "w2", "w9"]);
  });

  it("names a workspace at most once a minute, and once per look", () => {
    const a = ws("w1", "2026-12-14T10:00:00Z");
    const key = handoffKey({ kind: "brief", workspace: a });
    const recently = new Map([["w1", NOW - 30_000]]);
    const quiet = decideHandoffNotifications(changed(list([a], []), [key]), new Set(), recently, NOW);
    expect(quiet.notification).toBeNull();
    expect(quiet.keys).toEqual([key]); // still counted as announced
    const later = decideHandoffNotifications(changed(list([a], []), [key]), new Set(), new Map([["w1", NOW - 60_000]]), NOW);
    expect(later.notification?.title).toBe("A mission is waiting to begin");
    // A brief and a run for the same workspace in one look: one mention.
    const r = run("r1", "2026-12-14T10:00:02Z", { workspaceId: "w1", workspaceName: "mission-w1" });
    const both = decideHandoffNotifications(changed(list([a], [r]), [key, "run:r1"]), new Set(), none, NOW);
    expect(both.notification?.title).toBe("A mission is waiting to begin");
    expect(both.workspaceIds).toEqual(["w1"]);
  });

  it("raises none once the window holds the cap across hand-offs, and starts no workspace's minute", () => {
    const a = ws("w1", "2026-12-14T10:00:00Z");
    const key = handoffKey({ kind: "brief", workspace: a });
    const full = decideHandoffNotifications(changed(list([a], []), [key]), new Set(), none, NOW, [NOW - 50_000, NOW - 20_000, NOW - 1_000]);
    expect(full.notification).toBeNull();
    expect(full.keys).toEqual([key]);
    expect(full.workspaceIds).toEqual([]);
    // One of them is past the window: room for one more.
    const room = decideHandoffNotifications(changed(list([a], []), [key]), new Set(), none, NOW, [NOW - 60_000, NOW - 20_000, NOW - 1_000]);
    expect(room.notification?.title).toBe("A mission is waiting to begin");
  });

  it("announces only what was added, and nothing already announced or no longer listed", () => {
    const old = ws("w1", "2026-12-14T10:00:00Z");
    const fresh = ws("w2", "2026-12-14T10:05:00Z");
    const key = handoffKey({ kind: "brief", workspace: fresh });
    const event = changed(list([old, fresh], []), [key, "run:gone"]);
    expect(decideHandoffNotifications(event, new Set(), none, NOW).keys).toEqual([key]);
    const again = decideHandoffNotifications(event, new Set([key]), none, NOW);
    expect(again.keys).toEqual([]);
    expect(again.notification).toBeNull();
  });
});

describe("notifyHandoffs", () => {
  it("raises one notification per hand-off, even when the event repeats", () => {
    const w = ws("w1", "2026-12-14T10:00:00Z");
    const event: HandoffChanged = { handoffs: list([w], []), added: [handoffKey({ kind: "brief", workspace: w })] };
    notifyHandoffs(event, 0);
    notifyHandoffs(event, 1_000);
    expect(notify.sendNotification).toHaveBeenCalledTimes(1);
    // A newer brief on the same workspace is a new hand-off, named once its minute is over.
    const again = ws("w1", "2026-12-14T11:00:00Z");
    notifyHandoffs({ handoffs: list([again], []), added: [handoffKey({ kind: "brief", workspace: again })] }, 61_000);
    expect(notify.sendNotification).toHaveBeenCalledTimes(2);
  });

  it("several hand-offs in one look make one notification", () => {
    const a = ws("w1", "2026-12-14T10:00:00Z");
    const b = ws("w2", "2026-12-14T10:00:01Z");
    notifyHandoffs(
      { handoffs: list([a, b], []), added: [handoffKey({ kind: "brief", workspace: a }), handoffKey({ kind: "brief", workspace: b })] },
      0,
    );
    expect(notify.sendNotification).toHaveBeenCalledTimes(1);
    expect(notify.sendNotification).toHaveBeenCalledWith({
      title: "2 missions are waiting to begin",
      body: "mission-w1 and mission-w2 — An agent handed them over. They wait in Mission Control.",
    });
  });

  it("an agent creating many new workspaces raises at most three notifications a minute", () => {
    for (let i = 0; i < 10; i++) {
      const w = ws(`w${i}`, `2026-12-14T10:00:0${i}Z`);
      notifyHandoffs({ handoffs: list([w], []), added: [handoffKey({ kind: "brief", workspace: w })] }, i * 1_000);
    }
    expect(notify.sendNotification).toHaveBeenCalledTimes(3);
    // A minute after the first, the next one is announced again.
    const late = ws("w10", "2026-12-14T10:01:00Z");
    notifyHandoffs({ handoffs: list([late], []), added: [handoffKey({ kind: "brief", workspace: late })] }, 60_000);
    expect(notify.sendNotification).toHaveBeenCalledTimes(4);
  });

  it("follows the notification setting", () => {
    useNotifyPrefs.setState({ crewNotifications: false });
    const r = run("r1", "2026-12-14T10:00:00Z");
    notifyHandoffs({ handoffs: list([], [r]), added: ["run:r1"] });
    expect(notify.sendNotification).not.toHaveBeenCalled();
  });
});

// ── Hand-offs through Epiku (#1698) ─────────────────────────────────────────

const epiku = (id: string, at: string, over: Partial<EpikuHandoff> = {}): EpikuHandoff => ({
  baseUrl: "https://epiku.example.com",
  epikuProject: "sample-project",
  handoffId: id,
  title: `Sample hand-off ${id}`,
  preview: "Keep the title on one line.",
  intent: "fix",
  story: "ST-1.1",
  by: "Sample assistant",
  receivedAt: at,
  projects: [{ projectId: "p1", projectName: "sample-app", projectPath: "/tmp/sample-app" }],
  ...over,
});

describe("Epiku hand-offs in the waiting list", () => {
  it("keys them as the backend does and lists them with the rest, oldest first", () => {
    const e = epiku("ho-1", "2026-12-14T09:30:00Z");
    expect(handoffKey({ kind: "epiku", epiku: e })).toBe("epiku:https://epiku.example.com|sample-project|ho-1");
    const items = waitingItems(
      { workspaces: [ws("w1", "2026-12-14T10:00:00Z")], runs: [], epiku: [e] },
      () => undefined,
    );
    expect(items.map((i) => i.kind)).toEqual(["epiku", "brief"]);
    // An older core sends no `epiku` list: nothing breaks.
    expect(waitingItems(list([ws("w1", "2026-12-14T10:00:00Z")], []), () => undefined)).toHaveLength(1);
  });

  it("puts the ones set aside (Not now) after the others, still waiting", () => {
    const a = epiku("ho-a", "2026-12-14T08:00:00Z");
    const b = epiku("ho-b", "2026-12-14T09:00:00Z");
    const aside = new Set([epikuKey(a)]);
    const items = waitingItems({ workspaces: [ws("w1", "2026-12-14T10:00:00Z")], runs: [], epiku: [a, b] }, () => undefined, aside);
    expect(items.map((i) => i.key)).toEqual([epikuKey(b), "workspace:w1@2026-12-14T10:00:00Z", epikuKey(a)]);
    expect(items.map((i) => (i.kind === "epiku" ? i.aside : null))).toEqual([false, null, true]);
  });

  it("keeps the backend's order for hand-offs from one read, whatever their ids", () => {
    // One read, one receivedAt: the backend lists them in Epiku's created_at order.
    const first = epiku("ho-z", "2026-12-14T08:00:00Z");
    const second = epiku("ho-a", "2026-12-14T08:00:00Z");
    const items = waitingItems({ workspaces: [], runs: [], epiku: [first, second] }, () => undefined);
    expect(items.map((i) => i.key)).toEqual([epikuKey(first), epikuKey(second)]);
  });
});

describe("Epiku hand-off notifications", () => {
  const changedWith = (hs: EpikuHandoff[], added: string[]): HandoffChanged => ({
    handoffs: { workspaces: [], runs: [], epiku: hs },
    added,
  });

  it("says where it waits, never the title or the brief", () => {
    const e = epiku("ho-1", "2026-12-14T09:30:00Z");
    const out = decideHandoffNotifications(changedWith([e], [epikuKey(e)]), new Set(), new Map(), 1_000);
    expect(out.notification).toEqual({
      title: "A mission is waiting to begin",
      body: "sample-app — A hand-off arrived through Epiku. It waits in Mission Control.",
    });
    expect(JSON.stringify(out.notification)).not.toContain("Sample hand-off");
    expect(JSON.stringify(out.notification)).not.toContain("title on one line");
  });

  it("coalesces one read's arrivals into one notification with the count", () => {
    const hs = [epiku("ho-1", "2026-12-14T09:30:00Z"), epiku("ho-2", "2026-12-14T09:31:00Z"), epiku("ho-3", "2026-12-14T09:32:00Z")];
    const out = decideHandoffNotifications(changedWith(hs, hs.map(epikuKey)), new Set(), new Map(), 1_000);
    expect(out.keys).toHaveLength(3);
    expect(out.notification).toEqual({
      title: "3 missions are waiting to begin",
      body: "sample-app — 3 hand-offs arrived through Epiku. They wait in Mission Control.",
    });
  });

  it("names the Epiku project when two projects read it", () => {
    const e = epiku("ho-1", "2026-12-14T09:30:00Z", {
      projects: [
        { projectId: "p1", projectName: "sample-app", projectPath: "/tmp/sample-app" },
        { projectId: "p2", projectName: "sample-api", projectPath: "/tmp/sample-api" },
      ],
    });
    expect(epikuPlace(e)).toBe("sample-project");
  });

  it("announces each once, at most once a minute per Epiku project, through the same setting", () => {
    const first = epiku("ho-1", "2026-12-14T09:30:00Z");
    notifyHandoffs(changedWith([first], [epikuKey(first)]), 1_000);
    notifyHandoffs(changedWith([first], [epikuKey(first)]), 2_000);
    expect(notify.sendNotification).toHaveBeenCalledTimes(1);
    // Another one a few seconds later from the same Epiku project waits in
    // Mission Control, unannounced; a minute later it would ping.
    const second = epiku("ho-2", "2026-12-14T09:31:00Z");
    notifyHandoffs(changedWith([first, second], [epikuKey(second)]), 5_000);
    expect(notify.sendNotification).toHaveBeenCalledTimes(1);
    useNotifyPrefs.setState({ crewNotifications: false });
    const third = epiku("ho-3", "2026-12-14T09:32:00Z");
    notifyHandoffs(changedWith([first, second, third], [epikuKey(third)]), 70_000);
    expect(notify.sendNotification).toHaveBeenCalledTimes(1);
  });
});

describe("handoffProvenance", () => {
  it("says the brief came through Epiku, by whom, and that nothing is sent until you send it", () => {
    expect(handoffProvenance({ source: "epiku", by: "Sample assistant" })).toBe(
      "Handed off through Epiku by Sample assistant. Nothing is sent until you send it.",
    );
    expect(handoffProvenance({ source: "epiku", by: null })).toBe("Handed off through Epiku. Nothing is sent until you send it.");
    expect(handoffProvenance(null)).toBe("Written by an agent through Octopush's MCP server. Nothing is sent until you send it.");
    expect(handoffProvenance(undefined)).toBe(handoffProvenance(null));
  });
});
