/**
 * Settings → Account › Sync — cloud sync is OPT-IN. Both toggles render off by
 * default, are actionable only for Pro, call the setter, and say plainly that
 * turning sync off doesn't delete what's already on Octopush's servers.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { act, render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import type { Entitlement } from "../../lib/ipc";
import type { SyncSummaryMachine } from "../../lib/types";

const getSyncPrefs = vi.fn();
const setSyncPref = vi.fn();
const getSyncStatus = vi.fn();
const getSyncSummary = vi.fn();
const PRO: Entitlement = {
  plan: "pro",
  features: ["history.sync", "library.sync"],
  directRunsPerMonth: null,
};
const FREE: Entitlement = { plan: "free", features: [], directRunsPerMonth: 25 };
let entitlement: Entitlement = PRO;

vi.mock("../../lib/ipc", () => ({
  ipc: {
    getSyncPrefs: (...a: unknown[]) => getSyncPrefs(...a),
    setSyncPref: (...a: unknown[]) => setSyncPref(...a),
    getSyncStatus: (...a: unknown[]) => getSyncStatus(...a),
    getSyncSummary: (...a: unknown[]) => getSyncSummary(...a),
    authStatus: () => Promise.resolve({ signedIn: true, email: "a@b.c", name: "A" }),
    authRefresh: () => Promise.resolve({ signedIn: true, email: "a@b.c", name: "A" }),
    getEntitlement: () => Promise.resolve(entitlement),
    directRunUsage: () => Promise.resolve({ used: 0, limit: null }),
  },
}));

import { AccountPane, SYNC_COPY, syncRowState } from "./AccountPane";
import { useAuthStore } from "../../stores/authStore";
import { useEntitlementStore } from "../../stores/entitlementStore";
import { useSyncPrefsStore } from "../../stores/syncPrefsStore";

function setup(plan: "pro" | "free") {
  entitlement = plan === "pro" ? PRO : FREE;
  useAuthStore.setState({
    status: { signedIn: true, email: "a@b.c", name: "A" },
    loaded: true,
  });
  useEntitlementStore.setState({ entitlement, loaded: true, usage: null });
}

beforeEach(() => {
  useSyncPrefsStore.setState({
    historySync: false,
    librarySync: false,
    loaded: false,
    saving: null,
    error: null,
    status: { history: null, library: null, libraryRejected: [] },
  });
  // A user who never chose: the backend answers off/off.
  getSyncPrefs.mockReset().mockResolvedValue({ historySync: false, librarySync: false });
  setSyncPref.mockReset();
  getSyncStatus.mockReset().mockResolvedValue({ history: null, library: null });
  // An older service, or any error: nothing to show.
  getSyncSummary.mockReset().mockResolvedValue(null);
  useSyncPrefsStore.getState().closeSummary();
  useAuthStore.setState({ error: null });
});

describe("AccountPane — plan chip", () => {
  it("sets Pro in ivory and Free in sage, through the chip's own prop", async () => {
    setup("pro");
    const { unmount } = render(<AccountPane />);
    await waitFor(() => expect(getSyncPrefs).toHaveBeenCalled());
    const pro = screen.getByTestId("account-plan");
    expect(pro).toHaveTextContent("Pro");
    expect(pro).toHaveClass("text-octo-ivory");
    expect(pro).not.toHaveClass("text-octo-sage");
    unmount();

    setup("free");
    render(<AccountPane />);
    await waitFor(() => expect(getSyncPrefs).toHaveBeenCalled());
    const free = screen.getByTestId("account-plan");
    expect(free).toHaveTextContent("Free");
    expect(free).toHaveClass("text-octo-sage");
    expect(free).not.toHaveClass("text-octo-ivory");
  });

  it("adds no new sign-in copy: signed out, the row is the existing sentence and Sign in", async () => {
    useAuthStore.setState({ status: { signedIn: false, email: null, name: null }, loaded: true });
    render(<AccountPane />);
    expect(screen.getByText("Sign-in opens your browser — create an account or sign in there, then return to Octopush.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign in" })).toBeInTheDocument();
    expect(screen.queryByText("Not signed in")).toBeNull();
  });
});

describe("AccountPane — Sync (opt-in)", () => {
  it("renders both toggles, off by default, with the exact copy", async () => {
    setup("pro");
    render(<AccountPane />);
    await waitFor(() => expect(getSyncPrefs).toHaveBeenCalled());
    expect(screen.getByText(SYNC_COPY.historyLabel)).toBeInTheDocument();
    expect(screen.getByText(SYNC_COPY.libraryLabel)).toBeInTheDocument();
    expect(screen.getByTestId("sync-history-toggle")).toHaveAttribute("aria-checked", "false");
    expect(screen.getByTestId("sync-library-toggle")).toHaveAttribute("aria-checked", "false");
    expect(screen.getByTestId("sync-note")).toHaveTextContent(
      "Turning this off stops future uploads. Data already synced stays on Octopush's servers.",
    );
    // The history description names the heavy detail honestly.
    for (const field of [
      "task",
      "status",
      "cost",
      "tokens",
      "timestamps",
      "workspace and machine name",
      "role and model",
      "journal",
      "artifacts",
      "diff snapshots",
      "500 past runs",
    ]) {
      expect(SYNC_COPY.historyDescription).toContain(field);
    }
    // The privacy sentence about credentials (#1818), word for word.
    expect(SYNC_COPY.historyDescription).toMatch(
      / Before a run is uploaded, Octopush replaces anything its Secret guard recognises as a credential\.$/,
    );
  });

  it("turning history sync on calls the setter and reflects the result", async () => {
    setup("pro");
    setSyncPref.mockResolvedValue({ historySync: true, librarySync: false });
    render(<AccountPane />);
    await waitFor(() => expect(getSyncPrefs).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId("sync-history-toggle"));
    expect(setSyncPref).toHaveBeenCalledWith("history", true);
    await waitFor(() =>
      expect(screen.getByTestId("sync-history-toggle")).toHaveAttribute("aria-checked", "true"),
    );
    expect(useSyncPrefsStore.getState().historySync).toBe(true);
  });

  it("turning library sync off calls the setter with false", async () => {
    setup("pro");
    getSyncPrefs.mockResolvedValue({ historySync: false, librarySync: true });
    setSyncPref.mockResolvedValue({ historySync: false, librarySync: false });
    render(<AccountPane />);
    await waitFor(() =>
      expect(screen.getByTestId("sync-library-toggle")).toHaveAttribute("aria-checked", "true"),
    );
    fireEvent.click(screen.getByTestId("sync-library-toggle"));
    expect(setSyncPref).toHaveBeenCalledWith("library", false);
  });

  it("Free users see the toggles disabled with a Pro hint, and clicks do nothing", async () => {
    setup("free");
    render(<AccountPane />);
    await waitFor(() => expect(getSyncPrefs).toHaveBeenCalled());
    const toggle = screen.getByTestId("sync-history-toggle");
    expect(toggle).toBeDisabled();
    expect(screen.getByTestId("sync-library-toggle")).toBeDisabled();
    expect(toggle.closest("label")).toHaveAttribute("title", SYNC_COPY.requiresPro);
    fireEvent.click(toggle);
    expect(setSyncPref).not.toHaveBeenCalled();
    expect(screen.getByText("Upgrade to Pro")).toBeInTheDocument();
  });

  it("a user who lost Pro can still turn an ON toggle OFF (never re-arms silently)", async () => {
    setup("free");
    getSyncPrefs.mockResolvedValue({ historySync: true, librarySync: false });
    setSyncPref.mockResolvedValue({ historySync: false, librarySync: false });
    render(<AccountPane />);
    const toggle = screen.getByTestId("sync-history-toggle");
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
    expect(toggle).not.toBeDisabled();
    expect(toggle.closest("label")).toHaveAttribute("title", SYNC_COPY.offOnly);
    // The OFF library toggle stays locked for a Free user.
    expect(screen.getByTestId("sync-library-toggle")).toBeDisabled();
    fireEvent.click(toggle);
    expect(setSyncPref).toHaveBeenCalledWith("history", false);
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "false"));
    expect(toggle).toBeDisabled(); // off again ⇒ locked again
  });

  it("a failed write keeps the toggle off and says why", async () => {
    setup("pro");
    setSyncPref.mockRejectedValue("offline");
    render(<AccountPane />);
    await waitFor(() => expect(getSyncPrefs).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId("sync-history-toggle"));
    await waitFor(() => expect(screen.getByText(/Couldn't change sync/)).toBeInTheDocument());
    expect(screen.getByTestId("sync-history-toggle")).toHaveAttribute("aria-checked", "false");
    // A sentence, so sans, not mono (#1638).
    const error = screen.getByTestId("sync-error");
    expect(error).toHaveTextContent("Couldn't change sync: offline");
    expect(error).toHaveClass("font-sans", "text-octo-rouge");
    expect(error).not.toHaveClass("font-mono");
  });
});

describe("syncRowState — dim only when truly unavailable (#561)", () => {
  const base = { signedIn: true, entitled: true, on: false, saving: false };

  it("an off row a signed-in Pro user can turn on is full ink, no reason", () => {
    expect(syncRowState(base)).toEqual({ disabled: false, busy: false, title: undefined });
    expect(syncRowState({ ...base, on: true })).toEqual({ disabled: false, busy: false, title: undefined });
  });

  it("a write in flight blocks clicks but never dims", () => {
    expect(syncRowState({ ...base, saving: true })).toMatchObject({ disabled: false, busy: true });
  });

  it("dims an off row without the entitlement, with the existing Pro reason", () => {
    expect(syncRowState({ ...base, entitled: false })).toEqual({
      disabled: true, busy: false, title: SYNC_COPY.requiresPro,
    });
  });

  it("dims an off row when signed out, with the existing sign-in reason", () => {
    expect(syncRowState({ ...base, signedIn: false })).toEqual({
      disabled: true, busy: false, title: SYNC_COPY.requiresSignIn,
    });
  });

  it("never dims an ON row it can't re-arm: turning off stays possible", () => {
    expect(syncRowState({ ...base, entitled: false, on: true })).toEqual({
      disabled: false, busy: false, title: SYNC_COPY.offOnly,
    });
  });
});

describe("AccountPane — Sync rows render at full ink for Pro", () => {
  it("off rows aren't dimmed or aria-disabled for a signed-in Pro user", async () => {
    setup("pro");
    render(<AccountPane />);
    await waitFor(() => expect(getSyncPrefs).toHaveBeenCalled());
    for (const id of ["sync-history-toggle", "sync-library-toggle"]) {
      const toggle = screen.getByTestId(id);
      expect(toggle).toHaveAttribute("aria-checked", "false");
      expect(toggle).not.toBeDisabled();
      const row = toggle.closest("label")!;
      expect(row).not.toHaveClass("opacity-55");
      expect(row).not.toHaveAttribute("aria-disabled");
      expect(row).not.toHaveAttribute("title");
    }
  });

  it("a second click while the first write is pending sends nothing more", async () => {
    setup("pro");
    let resolve!: (v: { historySync: boolean; librarySync: boolean }) => void;
    setSyncPref.mockImplementation(() => new Promise((r) => { resolve = r; }));
    render(<AccountPane />);
    await waitFor(() => expect(getSyncPrefs).toHaveBeenCalled());
    const toggle = screen.getByTestId("sync-history-toggle");
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toBeDisabled());
    expect(toggle.closest("label")).toHaveAttribute("aria-busy", "true");
    expect(toggle.closest("label")).not.toHaveClass("opacity-55");
    fireEvent.click(toggle);
    expect(setSyncPref).toHaveBeenCalledTimes(1);
    resolve({ historySync: true, librarySync: false });
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
    expect(setSyncPref).toHaveBeenCalledTimes(1);
  });

  it("Free users' off rows stay dimmed", async () => {
    setup("free");
    render(<AccountPane />);
    await waitFor(() => expect(getSyncPrefs).toHaveBeenCalled());
    expect(screen.getByTestId("sync-history-toggle").closest("label")).toHaveClass("opacity-55");
    expect(screen.getByTestId("sync-library-toggle").closest("label")).toHaveClass("opacity-55");
  });
});

describe("AccountPane — last sync attempt under each toggle (#518)", () => {
  const today = () => {
    const d = new Date();
    d.setHours(14, 2, 0, 0);
    return d.toISOString();
  };

  it("shows the last send under an enabled toggle, in muted mono", async () => {
    setup("pro");
    getSyncPrefs.mockResolvedValue({ historySync: true, librarySync: true });
    getSyncStatus.mockResolvedValue({
      history: { at: today(), outcome: "sent", count: 3 },
      library: { at: today(), outcome: "sent", count: 1 },
    });
    render(<AccountPane />);
    const history = await screen.findByTestId("sync-history-status");
    expect(history).toHaveTextContent("Last sent 14:02 · 3 runs");
    expect(history).toHaveClass("font-mono", "text-octo-mute");
    expect(history).toHaveAttribute("data-tour", "settings-account-sync-history-status");
    expect(await screen.findByTestId("sync-library-status")).toHaveTextContent(
      "Last sent 14:02 · 1 item",
    );
  });

  it("a failed attempt reads amber, with or without an HTTP status", async () => {
    setup("pro");
    getSyncPrefs.mockResolvedValue({ historySync: true, librarySync: true });
    getSyncStatus.mockResolvedValue({
      history: { at: today(), outcome: "failed", count: 3, httpStatus: 503 },
      library: { at: today(), outcome: "failed", count: 2 },
    });
    render(<AccountPane />);
    const history = await screen.findByTestId("sync-history-status");
    expect(history).toHaveTextContent(
      "Last attempt failed 14:02 · HTTP 503 · Octopush retries with the next run",
    );
    expect(history).toHaveClass("text-octo-warning");
    const library = await screen.findByTestId("sync-library-status");
    expect(library).toHaveTextContent(
      "Last attempt failed 14:02 · Octopush retries with the next run",
    );
    expect(library).toHaveClass("text-octo-warning");
    // A sentence, so sans; only its data, the time and the HTTP status, is
    // mono (#1638).
    for (const line of [history, library]) {
      expect(line).toHaveClass("font-sans");
      expect(line).not.toHaveClass("font-mono");
    }
    const mono = (el: HTMLElement) =>
      Array.from(el.querySelectorAll(".font-mono")).map((s) => s.textContent);
    expect(mono(history)).toEqual(["14:02", "HTTP 503"]);
    expect(mono(library)).toEqual(["14:02"]);
  });

  it("shows nothing under a toggle that is off, even with a record", async () => {
    setup("pro");
    getSyncPrefs.mockResolvedValue({ historySync: false, librarySync: true });
    getSyncStatus.mockResolvedValue({
      history: { at: today(), outcome: "sent", count: 3 },
      library: null,
    });
    render(<AccountPane />);
    await waitFor(() => expect(getSyncStatus).toHaveBeenCalled());
    await waitFor(() =>
      expect(screen.getByTestId("sync-library-toggle")).toHaveAttribute("aria-checked", "true"),
    );
    expect(screen.queryByTestId("sync-history-status")).toBeNull();
    // On, but nothing recorded yet: still nothing.
    expect(screen.queryByTestId("sync-library-status")).toBeNull();
  });

  it("an unreadable status shows nothing", async () => {
    setup("pro");
    getSyncPrefs.mockResolvedValue({ historySync: true, librarySync: false });
    getSyncStatus.mockRejectedValue(new Error("boom"));
    render(<AccountPane />);
    await waitFor(() =>
      expect(screen.getByTestId("sync-history-toggle")).toHaveAttribute("aria-checked", "true"),
    );
    expect(screen.queryByTestId("sync-history-status")).toBeNull();
  });
});

describe("AccountPane — runs the sync service refused (#1603)", () => {
  it("counts them and why, in one amber line under the run-history toggle", async () => {
    setup("pro");
    getSyncPrefs.mockResolvedValue({ historySync: true, librarySync: false });
    getSyncStatus.mockResolvedValue({
      history: null,
      library: null,
      historyRefused: [{ kind: "run", id: "run-1", reason: "invalid_value" }],
      historyDetailRefused: [{ kind: "detail", id: "run-2", reason: "too_large" }],
    });
    render(<AccountPane />);
    const line = await screen.findByTestId("sync-history-refused");
    expect(line).toHaveTextContent(
      "Not synced · 1 run (invalid cost or token count) · 1 run's journals, artifacts and diffs (over the size limit)",
    );
    expect(line).toHaveClass("font-sans", "text-octo-warning", "octo-fade-in");
    expect(line).not.toHaveClass("font-mono");
    expect(line).toHaveAttribute("data-tour", "settings-account-sync-history-refused");
    expect(line.getAttribute("title")).toContain("Run run-2, its journals, artifacts and diffs: over the size limit");
  });

  it("says how many secrets were withheld from what was uploaded, quietly (#1818)", async () => {
    setup("pro");
    getSyncPrefs.mockResolvedValue({ historySync: true, librarySync: false });
    getSyncStatus.mockResolvedValue({
      history: { at: "2026-11-09T14:02:00Z", outcome: "sent", count: 1 },
      library: null,
      historyWithheld: [{ id: "run-1", count: 2 }],
    });
    render(<AccountPane />);
    const line = await screen.findByTestId("sync-history-withheld");
    expect(line).toHaveTextContent("2 secrets withheld from 1 run");
    expect(line).toHaveClass("font-sans", "text-octo-mute", "octo-fade-in");
    expect(line).toHaveAttribute("data-tour", "settings-account-sync-history-withheld");
    expect(line.getAttribute("title")).toContain("Run run-1: 2 secrets");
    expect(screen.queryByTestId("sync-history-refused")).toBeNull();
  });

  it("says that runs wait while a saved credential can't be read", async () => {
    setup("pro");
    getSyncPrefs.mockResolvedValue({ historySync: true, librarySync: false });
    getSyncStatus.mockResolvedValue({
      history: { at: "2026-11-09T14:02:00Z", outcome: "sent", count: 1 },
      library: null,
      historyRunsHeld: true,
    });
    render(<AccountPane />);
    const line = await screen.findByTestId("sync-history-held");
    expect(line).toHaveTextContent(/couldn't be read.*wait for the next launch\.$/);
    expect(line).toHaveClass("text-octo-warning", "octo-fade-in");
    expect(line).toHaveAttribute("data-tour", "settings-account-sync-history-held");
    // What waits, all of it, and what to do.
    const title = line.getAttribute("title");
    expect(title).toContain("let it read the Keychain");
    expect(title).toMatch(/briefs and figures.*journals, artifacts and diffs/);
  });

  it("at the run cap, says how many of this Mac's runs aren't synced", async () => {
    setup("pro");
    getSyncPrefs.mockResolvedValue({ historySync: true, librarySync: false });
    getSyncStatus.mockResolvedValue({
      history: null,
      library: null,
      historyRefused: [
        { kind: "run", id: "run-1", reason: "run_cap" },
        { kind: "run", id: "run-2", reason: "run_cap" },
      ],
      historyRunCap: 10000,
    });
    render(<AccountPane />);
    const line = await screen.findByTestId("sync-history-run-cap");
    expect(line).toHaveTextContent("Your account is at its 10,000-run limit; 2 runs from this Mac aren't synced.");
    expect(line).toHaveClass("font-sans", "text-octo-warning", "octo-fade-in");
    expect(line).not.toHaveClass("font-mono");
    expect(line).toHaveAttribute("data-tour", "settings-account-sync-history-run-cap");
    expect(screen.queryByTestId("sync-history-refused")).toBeNull();
  });

  it("a detail waiting for its run says so, and one whose run is listed isn't counted again (#1624)", async () => {
    setup("pro");
    getSyncPrefs.mockResolvedValue({ historySync: true, librarySync: false });
    getSyncStatus.mockResolvedValue({
      history: null,
      library: null,
      historyRefused: [{ kind: "run", id: "run-1", reason: "run_cap" }],
      historyDetailRefused: [
        { kind: "detail", id: "run-1", reason: "unknown_run" },
        { kind: "detail", id: "run-2", reason: "unknown_run" },
      ],
      historyRunCap: 10000,
    });
    render(<AccountPane />);
    const cap = await screen.findByTestId("sync-history-run-cap");
    expect(cap).toHaveTextContent("Your account is at its 10,000-run limit; 1 run from this Mac isn't synced.");
    const line = screen.getByTestId("sync-history-refused");
    expect(line).toHaveTextContent("Not synced · 1 run's journals, artifacts and diffs (waiting for its run)");
    expect(line.getAttribute("title")).toBe("Run run-2, its journals, artifacts and diffs: waiting for its run");
  });

  it("an older status with no refusals or cap shows neither line", async () => {
    setup("pro");
    getSyncPrefs.mockResolvedValue({ historySync: true, librarySync: false });
    getSyncStatus.mockResolvedValue({
      history: { at: "2026-11-09T14:02:00Z", outcome: "sent", count: 3 },
      library: null,
    });
    render(<AccountPane />);
    await screen.findByTestId("sync-history-status");
    expect(screen.queryByTestId("sync-history-run-cap")).toBeNull();
    expect(screen.queryByTestId("sync-history-refused")).toBeNull();
    expect(screen.queryByTestId("sync-history-withheld")).toBeNull();
  });

  it("shows nothing when run-history sync is off", async () => {
    setup("pro");
    getSyncPrefs.mockResolvedValue({ historySync: false, librarySync: false });
    getSyncStatus.mockResolvedValue({
      history: null,
      library: null,
      historyRefused: [
        { kind: "run", id: "run-1", reason: "too_large" },
        { kind: "run", id: "run-2", reason: "run_cap" },
      ],
      historyRunCap: 10000,
    });
    render(<AccountPane />);
    await waitFor(() => expect(getSyncStatus).toHaveBeenCalled());
    expect(screen.queryByTestId("sync-history-refused")).toBeNull();
    expect(screen.queryByTestId("sync-history-run-cap")).toBeNull();
  });
});

describe("AccountPane — library items the sync service refused (#799)", () => {
  it("names the unsent items and why, in one amber line under the library toggle", async () => {
    setup("pro");
    getSyncPrefs.mockResolvedValue({ historySync: false, librarySync: true });
    getSyncStatus.mockResolvedValue({
      history: null,
      library: null,
      libraryRejected: [
        { kind: "pipeline", id: "p1", reason: "oversize", name: "Big crew" },
        { kind: "role", id: "r1", reason: "future_stamp", name: "Strict reviewer" },
        { kind: "pipeline", id: "p2", reason: "bad_stamp", name: "Third" },
      ],
    });
    render(<AccountPane />);
    const line = await screen.findByTestId("sync-library-unsent");
    expect(line).toHaveTextContent(
      'Not synced · pipeline "Big crew" (over the 64,000-byte limit) · role "Strict reviewer" (edit time over a day ahead of the sync service) · +1 more',
    );
    expect(line).toHaveClass("font-sans", "text-octo-warning", "octo-fade-in");
    expect(line).not.toHaveClass("font-mono");
    expect(line).toHaveAttribute("data-tour", "settings-account-sync-library-unsent");
    expect(line.getAttribute("title")).toContain('Pipeline "Third": unreadable edit time');
  });

  it("shows nothing when nothing is unsent, or when library sync is off", async () => {
    setup("pro");
    getSyncPrefs.mockResolvedValue({ historySync: false, librarySync: false });
    getSyncStatus.mockResolvedValue({
      history: null,
      library: null,
      libraryRejected: [{ kind: "pipeline", id: "p1", reason: "oversize", name: "Big crew" }],
    });
    render(<AccountPane />);
    await waitFor(() => expect(getSyncStatus).toHaveBeenCalled());
    expect(screen.queryByTestId("sync-library-unsent")).toBeNull();
  });
});

describe("AccountPane — what Octopush's servers hold (#1633)", () => {
  const newest = () => {
    const d = new Date();
    d.setHours(9, 15, 0, 0);
    return d.toISOString();
  };
  const held = (runs: number, details: number, items: number) => ({
    runs: { count: runs, details, lastUpdatedAt: runs > 0 ? newest() : null },
    library: { count: items, lastUpdatedAt: null },
  });
  const today = () => new Date().toLocaleDateString("en-US", { month: "short", day: "numeric" });

  it("reads it once on opening, with run-history sync on, and says it in one muted sentence", async () => {
    setup("pro");
    getSyncPrefs.mockResolvedValue({ historySync: true, librarySync: false });
    getSyncSummary.mockResolvedValue(held(312, 290, 14));
    render(<AccountPane />);
    const line = await screen.findByTestId("sync-summary");
    expect(line).toHaveTextContent(
      `On Octopush's servers: 312 runs (290 with details), 14 pipelines & roles · newest run ${today()}`,
    );
    expect(line).toHaveClass("font-sans", "text-octo-mute", "octo-fade-in");
    expect(line).not.toHaveClass("font-mono");
    expect(line).toHaveAttribute("data-tour", "settings-account-sync-summary");
    const data = Array.from(line.querySelectorAll("span.font-mono")).map((s) => s.textContent);
    expect(data).toEqual(["312", "290", "14", today()]);
    expect(getSyncSummary).toHaveBeenCalledOnce();
  });

  it("with both syncs off, it is never read or shown (the privacy policy: only once you turn sync on)", async () => {
    setup("pro");
    getSyncSummary.mockResolvedValue(held(3, 3, 1));
    render(<AccountPane />);
    await waitFor(() => expect(getSyncPrefs).toHaveBeenCalled());
    await waitFor(() => expect(getSyncStatus).toHaveBeenCalled());
    expect(getSyncSummary).not.toHaveBeenCalled();
    expect(screen.queryByTestId("sync-summary")).toBeNull();
  });

  it("library sync on alone is enough", async () => {
    setup("pro");
    getSyncPrefs.mockResolvedValue({ historySync: false, librarySync: true });
    getSyncSummary.mockResolvedValue(held(0, 0, 14));
    render(<AccountPane />);
    expect(await screen.findByTestId("sync-summary")).toHaveTextContent(
      "On Octopush's servers: no runs, 14 pipelines & roles",
    );
    expect(getSyncSummary).toHaveBeenCalledOnce();
  });

  it("an account whose Pro lapsed with a sync still on reads it too", async () => {
    setup("free");
    getSyncPrefs.mockResolvedValue({ historySync: true, librarySync: false });
    getSyncSummary.mockResolvedValue(held(2, 2, 0));
    render(<AccountPane />);
    expect(await screen.findByTestId("sync-summary")).toHaveTextContent(
      `On Octopush's servers: 2 runs (all with details), no pipelines or roles · newest run ${today()}`,
    );
  });

  it("turning the last sync off clears the line and reads nothing more", async () => {
    setup("pro");
    getSyncPrefs.mockResolvedValue({ historySync: true, librarySync: false });
    setSyncPref.mockResolvedValue({ historySync: false, librarySync: false });
    getSyncSummary.mockResolvedValue(held(3, 3, 1));
    render(<AccountPane />);
    await screen.findByTestId("sync-summary");
    fireEvent.click(screen.getByTestId("sync-history-toggle"));
    await waitFor(() => expect(screen.queryByTestId("sync-summary")).toBeNull());
    expect(useSyncPrefsStore.getState().summary).toBeNull();
    expect(getSyncSummary).toHaveBeenCalledOnce();
  });

  it("an account holding nothing reads naturally", async () => {
    setup("pro");
    getSyncPrefs.mockResolvedValue({ historySync: true, librarySync: true });
    getSyncSummary.mockResolvedValue(held(0, 0, 0));
    render(<AccountPane />);
    expect(await screen.findByTestId("sync-summary")).toHaveTextContent("On Octopush's servers: nothing stored yet");
  });

  it("an older service or an error shows nothing, and the pane still renders", async () => {
    setup("pro");
    getSyncPrefs.mockResolvedValue({ historySync: true, librarySync: false });
    getSyncSummary.mockRejectedValue(new Error("offline"));
    render(<AccountPane />);
    await waitFor(() => expect(getSyncSummary).toHaveBeenCalled());
    expect(screen.getByTestId("sync-history-toggle")).toBeInTheDocument();
    expect(screen.queryByTestId("sync-summary")).toBeNull();
  });

  it("signed out, it is never read or shown", async () => {
    useAuthStore.setState({ status: { signedIn: false, email: null, name: null }, loaded: true });
    getSyncPrefs.mockResolvedValue({ historySync: true, librarySync: true });
    getSyncSummary.mockResolvedValue(held(3, 3, 1));
    render(<AccountPane />);
    await waitFor(() => expect(getSyncPrefs).toHaveBeenCalled());
    expect(getSyncSummary).not.toHaveBeenCalled();
    expect(screen.queryByTestId("sync-summary")).toBeNull();
  });

  it("closing the pane forgets it", async () => {
    setup("pro");
    getSyncPrefs.mockResolvedValue({ historySync: true, librarySync: false });
    getSyncSummary.mockResolvedValue(held(3, 3, 1));
    const { unmount } = render(<AccountPane />);
    await screen.findByTestId("sync-summary");
    unmount();
    expect(useSyncPrefsStore.getState().summary).toBeNull();
  });
});

describe("AccountPane — the Macs the runs came from (#1940)", () => {
  const mac = (machineId: string, machineName: string | null, count: number, thisMac = false) => ({
    machineId, machineName, count, details: 0, newestCreatedAt: "2025-03-02T12:00:00Z", thisMac,
  });
  const held = (machines: SyncSummaryMachine[], machinesMore = 0) => ({
    runs: { count: 9, details: 0, lastUpdatedAt: null, machines, machinesMore },
    library: { count: 0, lastUpdatedAt: null },
  });
  const open = async (summary: unknown) => {
    setup("pro");
    getSyncPrefs.mockResolvedValue({ historySync: true, librarySync: false });
    getSyncSummary.mockResolvedValue(summary);
    render(<AccountPane />);
    await screen.findByTestId("sync-summary");
  };
  const HOW = "Each Mac stops sending when you turn history sync off on it.";

  it("lists them with this one marked, and says how to stop another", async () => {
    await open(held([mac("a", "Sample Laptop", 1200, true), mac("b", null, 1)], 3));
    const list = screen.getByTestId("sync-macs");
    expect(list).toHaveAttribute("data-tour", "settings-account-sync-macs");
    expect(list).toHaveClass("octo-fade-in", "text-octo-mute");
    expect(screen.getAllByRole("listitem", { hidden: false }).filter((li) => list.contains(li)).map((li) => li.textContent)).toEqual([
      "Sample Laptop· this Mac · 1,200 runs · newest run Mar 2, 2025",
      "A Mac with no name· 1 run · newest run Mar 2, 2025",
      "+3 more",
    ]);
    expect(list).toHaveTextContent(HOW);
    expect(screen.getByText("Sample Laptop")).toHaveAttribute("title", "Sample Laptop");
    expect(within(list).getByTitle("Other Macs these runs came from")).toHaveTextContent("+3 more");
  });

  it("with this Mac alone, has nothing to say about another", async () => {
    await open(held([mac("a", "Sample Laptop", 9, true)]));
    expect(screen.getByTestId("sync-macs")).toHaveTextContent("this Mac");
    expect(screen.getByTestId("sync-macs")).not.toHaveTextContent(HOW);
  });

  it("with every Mac listed, has no line for more", async () => {
    await open(held([mac("a", "Sample Laptop", 9, true), mac("b", "Old work Mac", 2)], 0));
    const list = screen.getByTestId("sync-macs");
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    expect(list).not.toHaveTextContent(/\+|more/);
  });

  it.each([
    ["signed out", { signedIn: false, historySync: true }],
    ["both syncs off", { signedIn: true, historySync: false }],
  ])("%s, isn't shown, whatever was read before", async (_, { signedIn, historySync }) => {
    setup("pro");
    if (!signedIn) useAuthStore.setState({ status: { signedIn: false, email: null, name: null }, loaded: true });
    getSyncPrefs.mockResolvedValue({ historySync, librarySync: false });
    useSyncPrefsStore.setState({ summary: held([mac("a", "Sample Laptop", 9, true)]) });
    render(<AccountPane />);
    await waitFor(() => expect(getSyncPrefs).toHaveBeenCalled());
    await act(async () => {});
    expect(useSyncPrefsStore.getState().summary).not.toBeNull();
    expect(screen.queryByTestId("sync-macs")).toBeNull();
    expect(screen.queryByTestId("sync-summary")).toBeNull();
  });

  it("shows nothing when the service doesn't say", async () => {
    await open({ runs: { count: 9, details: 0, lastUpdatedAt: null }, library: { count: 0, lastUpdatedAt: null } });
    expect(screen.queryByTestId("sync-macs")).toBeNull();
  });
});

describe("AccountPane — the sign-in error (#1642)", () => {
  it("is a sentence: sans 12px rouge, not mono", async () => {
    useAuthStore.setState({
      status: { signedIn: false, email: null, name: null },
      loaded: true,
      error: "Sign-in timed out. Try again.",
    });
    render(<AccountPane />);
    const error = screen.getByTestId("account-error");
    expect(error).toHaveTextContent("Sign-in timed out. Try again.");
    expect(error).toHaveClass("font-sans", "text-[12px]", "text-octo-rouge", "octo-fade-in");
    expect(error).not.toHaveClass("font-mono");
  });
});
