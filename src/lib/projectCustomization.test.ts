import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("./ipc", () => ({
  ipc: {
    updateProjectCustomization: vi.fn(),
    clearProjectTint: vi.fn(),
  },
}));

import { ipc } from "./ipc";
import { saveProjectCustomization } from "./projectCustomization";
import { useProjectStore } from "../stores/projectStore";
import type { ProjectInfo } from "./types";

const update = vi.mocked(ipc.updateProjectCustomization);
const clear = vi.mocked(ipc.clearProjectTint);

/** The backend's contract: `update_project_customization` leaves a null field
 *  as it is; `clear_project_tint` sets the tint back to NULL. */
function fakeBackend(rows: Record<string, { name: string; tint: string | null }>) {
  update.mockImplementation(async (id, name, tint) => {
    if (name !== null) rows[id].name = name;
    if (tint !== null) rows[id].tint = tint;
  });
  clear.mockImplementation(async (id) => {
    rows[id].tint = null;
  });
  return rows;
}

beforeEach(() => {
  vi.clearAllMocks();
  update.mockResolvedValue(undefined);
  clear.mockResolvedValue(undefined);
});

describe("saveProjectCustomization (#1352)", () => {
  it("saves a tint through update_project_customization alone", async () => {
    await saveProjectCustomization("p", "Atlas", "rouge");
    expect(update).toHaveBeenCalledWith("p", "Atlas", "rouge");
    expect(clear).not.toHaveBeenCalled();
  });

  it("clears the stored tint for No tint, after saving the name", async () => {
    const order: string[] = [];
    update.mockImplementation(async () => void order.push("update"));
    clear.mockImplementation(async () => void order.push("clear"));
    await saveProjectCustomization("p", "Atlas", null);
    expect(update).toHaveBeenCalledWith("p", "Atlas", null);
    expect(clear).toHaveBeenCalledWith("p");
    expect(order).toEqual(["update", "clear"]);
  });

  it("tinted, then No tint: the stored tint becomes null", async () => {
    const rows = fakeBackend({ p: { name: "Atlas", tint: "rouge" } });
    await saveProjectCustomization("p", "Atlas", null);
    expect(rows.p).toEqual({ name: "Atlas", tint: null });
  });

  it("untinted, saved without touching the tint: it stays null", async () => {
    const rows = fakeBackend({ p: { name: "Atlas", tint: null } });
    await saveProjectCustomization("p", "Atlas renamed", null);
    expect(rows.p).toEqual({ name: "Atlas renamed", tint: null });
  });

  it("patches the open project, so the rail shows No tint at once", async () => {
    const open: ProjectInfo = {
      id: "p", name: "Atlas", path: "/tmp/atlas", jiraProjectKey: null, pinned: false, tint: "rouge",
    };
    useProjectStore.setState({ current: open });
    await saveProjectCustomization("p", "Atlas renamed", null);
    expect(useProjectStore.getState().current).toEqual({ ...open, name: "Atlas renamed", tint: null });
  });

  it("leaves the open project alone when another project is saved", async () => {
    const open: ProjectInfo = {
      id: "q", name: "Other", path: "/tmp/other", jiraProjectKey: null, pinned: false, tint: "sage",
    };
    useProjectStore.setState({ current: open });
    await saveProjectCustomization("p", "Atlas", null);
    expect(useProjectStore.getState().current).toBe(open);
  });
});
