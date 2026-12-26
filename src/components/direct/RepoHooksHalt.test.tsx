import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Run, RunStage } from "../../lib/ipc";

const repoHooksNotice = vi.fn();
const acknowledgeRepoHooks = vi.fn();
vi.mock("../../lib/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/ipc")>();
  return {
    ...actual,
    ipc: {
      ...actual.ipc,
      repoHooksNotice: (...a: unknown[]) => repoHooksNotice(...a),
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
  repoHooksNotice.mockReset().mockResolvedValue(notice);
  acknowledgeRepoHooks.mockReset().mockResolvedValue(undefined);
});

describe("RepoHooksHalt (#1822)", () => {
  it("offers Run with these on what the stage stopped on, then says to re-run it", async () => {
    show();
    const note = await screen.findByTestId("repo-hooks-note");
    expect(repoHooksNotice).toHaveBeenCalledWith("/tmp/w1", "w1");
    expect(note).toHaveTextContent("This repo's own Claude Code config runs 1 hook and 1 MCP server.");
    // Every field of the server's entry, as in the launcher (#2092).
    expect(note.innerHTML).toContain("MCP db · npx db\n  headersHelper · ./scripts/headers.sh");
    fireEvent.click(screen.getByRole("button", { name: "Run with these" }));
    expect(acknowledgeRepoHooks).toHaveBeenCalledWith("p1", "ab".repeat(32));
    expect(await screen.findByRole("status")).toHaveTextContent("You approved this repo's hooks. Re-run the stage to go on.");
    expect(screen.queryByRole("button", { name: "Run with these" })).not.toBeInTheDocument();
  });

  it("shows nothing when nothing would run there any more", async () => {
    repoHooksNotice.mockResolvedValue({ ...notice, servers: [], hooksOff: true });
    show();
    await waitFor(() => expect(repoHooksNotice).toHaveBeenCalled());
    expect(screen.queryByTestId("repo-hooks-halt")).not.toBeInTheDocument();
  });
});
