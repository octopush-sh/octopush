import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Run, RunStage } from "../../lib/ipc";

const repoHooksNotice = vi.fn();
const repoHooksHaltNotice = vi.fn();
const acknowledgeRepoHooks = vi.fn();
vi.mock("../../lib/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/ipc")>();
  return {
    ...actual,
    ipc: {
      ...actual.ipc,
      repoHooksNotice: (...a: unknown[]) => repoHooksNotice(...a),
      repoHooksHaltNotice: (...a: unknown[]) => repoHooksHaltNotice(...a),
      acknowledgeRepoHooks: (...a: unknown[]) => acknowledgeRepoHooks(...a),
    },
  };
});

const { RepoHooksHalt } = await import("./RepoHooksHalt");

const run = { id: "r1", workspaceId: "w1", task: "t" } as Run;
const stage = { id: "s1", role: "implement", status: "failed", error: "x\n(halt: repo_hooks_on)" } as RunStage;
const notice = {
  hooks: [{ event: "Stop", matcher: null, kind: "command", runs: "./stop.sh" }], skillShells: [],
  servers: [{ name: "db", runs: "npx db", fields: [{ name: "headersHelper", value: "./scripts/headers.sh" }] }],
  hash: "ab".repeat(32), wontLoad: [], projectId: "p1", acknowledged: false, changedSinceAck: false,
};
const show = () => render(<RepoHooksHalt run={run} stage={stage} workspacePath="/tmp/w1" />);

beforeEach(() => {
  repoHooksNotice.mockReset().mockResolvedValue(null);
  repoHooksHaltNotice.mockReset().mockResolvedValue(notice);
  acknowledgeRepoHooks.mockReset().mockResolvedValue(undefined);
});

describe("RepoHooksHalt (#1822)", () => {
  it("offers Run with these on what the stage stopped on, then says to re-run it", async () => {
    show();
    const note = await screen.findByTestId("repo-hooks-note");
    expect(repoHooksHaltNotice).toHaveBeenCalledWith("r1", "/tmp/w1");
    expect(note).toHaveTextContent("This repo's own Claude Code config runs 1 hook and 1 MCP server.");
    // Every field of the server's entry, as in the launcher (#2092).
    expect(note.innerHTML).toContain("MCP db · npx db\n  headersHelper · ./scripts/headers.sh");
    fireEvent.click(screen.getByRole("button", { name: "Run with these" }));
    expect(acknowledgeRepoHooks).toHaveBeenCalledWith("p1", "ab".repeat(32));
    expect(await screen.findByRole("status")).toHaveTextContent("You approved this repo's hooks. Re-run the stage to go on.");
    expect(screen.queryByRole("button", { name: "Run with these" })).not.toBeInTheDocument();
  });

  it("shows nothing when nothing would run there any more", async () => {
    repoHooksHaltNotice.mockResolvedValue({ ...notice, servers: [], hooksOff: true });
    show();
    await waitFor(() => expect(repoHooksHaltNotice).toHaveBeenCalled());
    expect(screen.queryByTestId("repo-hooks-halt")).not.toBeInTheDocument();
  });

  // #2083: the run keeps off less than today's settings do, so the note lists
  // and approves what the stage asks for, not the launcher's notice.
  it("approves what the run keeps off, not what today's settings turn off", async () => {
    const shells = [{ skill: "deploy", command: "git status" }];
    repoHooksNotice.mockResolvedValue({ ...notice, skillShells: shells, skillShellsOff: true, approves: "cd".repeat(32) });
    repoHooksHaltNotice.mockResolvedValue({ ...notice, skillShells: shells, approves: "ef".repeat(32) });
    show();
    const note = await screen.findByTestId("repo-hooks-note");
    expect(note).toHaveTextContent("runs 1 hook, 1 MCP server and 1 skill shell command.");
    expect(note).not.toHaveTextContent("not part of this approval");
    fireEvent.click(screen.getByRole("button", { name: "Run with these" }));
    expect(acknowledgeRepoHooks).toHaveBeenCalledWith("p1", "ef".repeat(32));
    expect(await screen.findByRole("status")).toHaveTextContent("You approved this repo's hooks.");
    expect(repoHooksNotice).not.toHaveBeenCalled();
  });

  it("offers no Run with these when the repo's config can't be read", async () => {
    repoHooksHaltNotice.mockResolvedValue(null);
    show();
    await waitFor(() => expect(repoHooksHaltNotice).toHaveBeenCalled());
    expect(screen.queryByTestId("repo-hooks-halt")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Run with these" })).not.toBeInTheDocument();
  });
});
