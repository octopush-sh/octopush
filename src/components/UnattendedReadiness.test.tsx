import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { UnattendedReadiness } from "./UnattendedReadiness";
import { useEntitlementStore } from "../stores/entitlementStore";
import { useMissionsStore } from "../stores/missionsStore";
import { useUpgradeStore } from "../stores/upgradeStore";
import type { Mission } from "../lib/types";

vi.mock("../lib/ipc", () => ({
  ipc: {
    updateMission: vi.fn(),
    listMissions: vi.fn(),
  },
}));

vi.mock("./Toasts", () => ({ pushToast: vi.fn() }));

import { ipc } from "../lib/ipc";
import { pushToast } from "./Toasts";
const updateMissionMock = vi.mocked(ipc.updateMission);
const listMissionsMock = vi.mocked(ipc.listMissions);

function mission(execIsolation: string): Mission {
  return {
    id: "m1",
    workspaceId: "w1",
    projectId: "p1",
    intent: "build",
    title: "t",
    status: "active",
    linkedIssueKey: null,
    gitIsolation: "worktree",
    execIsolation,
    payload: "",
    createdAt: "",
    updatedAt: "",
    archivedAt: null,
  };
}

function setEntitled(features: string[]) {
  useEntitlementStore.setState({
    entitlement: { plan: features.length ? "pro" : "free", features, directRunsPerMonth: null },
    loaded: true,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  listMissionsMock.mockResolvedValue([]);
  updateMissionMock.mockResolvedValue(mission("sandbox"));
  useUpgradeStore.setState({ info: null });
  useMissionsStore.setState({ missionByWorkspaceId: { w1: mission("none") } });
});

/** Open the Runs in fact and choose one of its two values. */
function chooseRunsIn(value: "a sandbox" | "this Mac") {
  fireEvent.click(screen.getByRole("button", { name: /^Runs in: / }));
  fireEvent.click(screen.getByRole("radio", { name: new RegExp(`^${value}`) }));
}

describe("UnattendedReadiness", () => {
  it("reads Pro for a free user, whose popover opens the runs.detached upsell", () => {
    setEntitled([]);
    render(<UnattendedReadiness workspaceId="w1" />);
    const fact = screen.getByRole("button", { name: "Runs unattended: Pro" });
    fireEvent.click(fact);
    expect(screen.getByRole("dialog", { name: "Runs while you're away" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "See Pro" }));
    expect(useUpgradeStore.getState().info?.feature).toBe("runs.detached");
  });

  it("for a Pro user on an unsandboxed mission, reads 'this Mac' and turns the sandbox on in one choice", async () => {
    setEntitled(["runs.detached"]);
    useMissionsStore.setState({ missionByWorkspaceId: { w1: mission("none") } });
    render(<UnattendedReadiness workspaceId="w1" />);
    expect(screen.getByRole("group", { name: "Runs unattended" })).toHaveTextContent("Runs unattended");
    expect(screen.getByRole("button", { name: "Runs in: this Mac" })).toBeInTheDocument();
    chooseRunsIn("a sandbox");
    await waitFor(() =>
      expect(updateMissionMock).toHaveBeenCalledWith("m1", null, null, null, "sandbox"),
    );
  });

  it("says so when turning the sandbox on removed a link to the main checkout", async () => {
    setEntitled([]);
    updateMissionMock.mockResolvedValue({ ...mission("sandbox"), unlinked: ["node_modules"] });
    render(<UnattendedReadiness workspaceId="w1" />);
    chooseRunsIn("a sandbox");
    await waitFor(() => expect(pushToast).toHaveBeenCalled());
    expect(vi.mocked(pushToast).mock.calls[0][0]).toMatchObject({
      level: "success",
      title: "Sandbox enabled",
      body: expect.stringContaining("Removed the link to the main checkout's node_modules"),
    });
  });

  it("says which copied env files turning the sandbox on removed or kept", async () => {
    setEntitled([]);
    updateMissionMock.mockResolvedValue({ ...mission("sandbox"), unlinked: [], uncopied: [".env"], keptCopies: [".env.local"] });
    render(<UnattendedReadiness workspaceId="w1" />);
    chooseRunsIn("a sandbox");
    await waitFor(() => expect(pushToast).toHaveBeenCalled());
    const body = String(vi.mocked(pushToast).mock.calls[0][0].body);
    expect(body).toContain("Removed the copied .env from this mission's worktree.");
    expect(body).toContain(".env.local was changed in this mission, so it stays");
  });

  it("for a Pro user on a sandboxed mission, reads 'a sandbox', and choosing it again changes nothing", () => {
    setEntitled(["runs.detached"]);
    useMissionsStore.setState({ missionByWorkspaceId: { w1: mission("sandbox") } });
    render(<UnattendedReadiness workspaceId="w1" />);
    expect(screen.getByRole("button", { name: "Runs in: a sandbox" })).toBeInTheDocument();
    chooseRunsIn("a sandbox");
    expect(updateMissionMock).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("a FREE user still gets the sandbox (sandbox is free) beside the Pro fact", () => {
    setEntitled([]);
    useMissionsStore.setState({ missionByWorkspaceId: { w1: mission("none") } });
    render(<UnattendedReadiness workspaceId="w1" />);
    expect(screen.getByRole("button", { name: "Runs unattended: Pro" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Runs in: this Mac" })).toBeInTheDocument(); // sandbox is not gated
  });

  it("a read-only mission reads 'read-only' and offers no choice", () => {
    setEntitled([]);
    useMissionsStore.setState({ missionByWorkspaceId: { w1: { ...mission("sandbox"), gitIsolation: "readonly" } } });
    render(<UnattendedReadiness workspaceId="w1" />);
    expect(screen.getByRole("group", { name: "Runs in: read-only" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Runs in:/ })).toBeNull();
  });

  it("a sandboxed mission can be turned OFF (the escape valve for a build that needs to write out)", async () => {
    setEntitled([]);
    useMissionsStore.setState({ missionByWorkspaceId: { w1: mission("sandbox") } });
    render(<UnattendedReadiness workspaceId="w1" />);
    chooseRunsIn("this Mac");
    // It asks first, as the header's Shield does (#1230).
    expect(screen.getByRole("dialog", { name: "Turn off the sandbox" })).toBeInTheDocument();
    expect(updateMissionMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Let its agents write outside the workspace" }));
    await waitFor(() =>
      expect(updateMissionMock).toHaveBeenCalledWith("m1", null, null, null, "none"),
    );
  });

  it("keeping the sandbox from the launcher changes nothing", () => {
    setEntitled([]);
    useMissionsStore.setState({ missionByWorkspaceId: { w1: mission("sandbox") } });
    render(<UnattendedReadiness workspaceId="w1" />);
    chooseRunsIn("this Mac");
    fireEvent.click(screen.getByRole("button", { name: "Keep the sandbox" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(updateMissionMock).not.toHaveBeenCalled();
  });
});
