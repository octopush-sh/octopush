/**
 * The header's sandbox toggle (#1230): turning it off asks first, turning it
 * on doesn't. Whatever the mission is for, it's the person's to choose (#2155).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, act } from "@testing-library/react";

vi.mock("../lib/ipc", () => ({ ipc: {} }));

import { useMissionsStore } from "../stores/missionsStore";
import { useFirstBuildStore } from "../stores/firstBuildStore";
import { HeaderSandbox, SANDBOX_TITLES } from "./HeaderSandbox";

const setExecIsolation = vi.fn();

beforeEach(() => {
  setExecIsolation.mockReset().mockResolvedValue({ unlinked: [], uncopied: [], keptCopies: [] });
  useMissionsStore.setState({ setExecIsolation });
});

const mount = (execIsolation: string) => render(<HeaderSandbox missionId="m1" execIsolation={execIsolation} />);

describe("HeaderSandbox", () => {
  it("turning the sandbox off asks first, and only the confirmation changes the mission", async () => {
    mount("sandbox");
    const shield = screen.getByRole("button", { name: "Sandbox on" });
    expect(shield).toHaveAttribute("title", SANDBOX_TITLES.on);
    expect(shield).toHaveAttribute("aria-pressed", "true");
    expect(shield).toHaveAttribute("data-tour", "header-sandbox");
    fireEvent.click(shield);
    const dialog = screen.getByRole("dialog", { name: "Turn off the sandbox" });
    expect(dialog).toHaveTextContent(/write outside the workspace/);
    expect(dialog).toHaveTextContent(/applies from the next Talk turn or stage/);
    expect(screen.getByRole("button", { name: "Keep the sandbox" })).toHaveFocus();
    expect(setExecIsolation).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Let its agents write outside the workspace" }));
    });
    expect(setExecIsolation).toHaveBeenCalledWith("m1", "none");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeping the sandbox, or Esc, changes nothing", () => {
    mount("sandbox");
    fireEvent.click(screen.getByRole("button", { name: "Sandbox on" }));
    fireEvent.click(screen.getByRole("button", { name: "Keep the sandbox" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Sandbox on" }));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(setExecIsolation).not.toHaveBeenCalled();
  });

  it("Enter never confirms", () => {
    mount("sandbox");
    fireEvent.click(screen.getByRole("button", { name: "Sandbox on" }));
    fireEvent.keyDown(window, { key: "Enter" });
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Enter" });
    expect(screen.getByRole("dialog", { name: "Turn off the sandbox" })).toBeInTheDocument();
    expect(setExecIsolation).not.toHaveBeenCalled();
  });

  it("a dialog opened on one mission closes on a switch, and never acts on the next one", () => {
    const view = mount("sandbox");
    fireEvent.click(screen.getByRole("button", { name: "Sandbox on" }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    view.rerender(<HeaderSandbox missionId="m2" execIsolation="sandbox" />);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("button", { name: "Let its agents write outside the workspace" })).toBeNull();
    // Back on m1, it doesn't come back by itself.
    view.rerender(<HeaderSandbox missionId="m1" execIsolation="sandbox" />);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(setExecIsolation).not.toHaveBeenCalled();
  });

  it("turning the sandbox on doesn't ask", async () => {
    mount("none");
    const off = screen.getByRole("button", { name: "Sandbox off" });
    expect(off).toHaveAttribute("title", SANDBOX_TITLES.off);
    expect(off).toHaveAttribute("aria-pressed", "false");
    await act(async () => {
      fireEvent.click(off);
    });
    expect(setExecIsolation).toHaveBeenCalledWith("m1", "sandbox");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("shows nothing without a mission", () => {
    render(<HeaderSandbox missionId={null} execIsolation="sandbox" />);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("says that turning it off ends a first build that runs on its own (#1318)", () => {
    useMissionsStore.setState({ missionByWorkspaceId: { w1: { id: "m1" } as never } });
    useFirstBuildStore.getState().note("r1", "w1", true);
    mount("sandbox");
    fireEvent.click(screen.getByRole("button", { name: "Sandbox on" }));
    expect(screen.getByRole("dialog")).toHaveTextContent("This also ends the unattended first build: every next stage will wait for you.");
    fireEvent.click(screen.getByRole("button", { name: "Keep the sandbox" }));
    // Once its posture ended, the dialog says nothing of it.
    act(() => useFirstBuildStore.getState().note("r1", "w1", false));
    fireEvent.click(screen.getByRole("button", { name: "Sandbox on" }));
    expect(screen.getByRole("dialog")).not.toHaveTextContent("first build");
  });
});
