import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import type { EpikuHandoffStatus } from "../lib/ipc";

const ipcMock = vi.hoisted(() => ({ getEpikuHandoffStatus: vi.fn() }));
vi.mock("../lib/ipc", () => ({
  ipc: ipcMock,
}));

const { ACK_READ_ONLY_LINE, JiraProjectKeyModal, RECEIVE_HANDOFFS_HELP, RECEIVE_HANDOFFS_LIMITS, handoffStatusLine } = await import(
  "./JiraProjectKeyModal"
);

describe("JiraProjectKeyModal", () => {
  it("renders with initial value pre-filled in the input", () => {
    render(
      <JiraProjectKeyModal
        initialValue="MYPROJ"
        projectName="My Project"
        onSave={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByLabelText("Jira project key")).toHaveValue("MYPROJ");
    expect(screen.getByText("My Project")).toBeInTheDocument();
  });

  it("Save calls onSave with trimmed value when non-empty", () => {
    const onSave = vi.fn();
    render(
      <JiraProjectKeyModal
        initialValue="  PROJ  "
        projectName="Test"
        onSave={onSave}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /save/i }));
    expect(onSave).toHaveBeenCalledWith("PROJ");
  });

  it("Save calls onSave(null) when value is empty after trim", () => {
    const onSave = vi.fn();
    render(
      <JiraProjectKeyModal
        initialValue=""
        projectName="Test"
        onSave={onSave}
        onClose={vi.fn()}
      />,
    );
    // Value is already empty
    fireEvent.click(screen.getByRole("button", { name: /save/i }));
    expect(onSave).toHaveBeenCalledWith(null);
  });

  it("offers Jira, Epiku and None, and saves the Epiku project", () => {
    const onSave = vi.fn();
    const tracker = { choice: null, epikuProject: null, receiveHandoffs: false, epikuDefault: "sample-project", epikuConnected: true };
    render(<JiraProjectKeyModal initialValue="" projectName="P" tracker={tracker} onSave={onSave} onClose={vi.fn()} />);
    expect(screen.getByRole("radio", { name: "Jira" })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByRole("radio", { name: "Epiku" }));
    const field = screen.getByLabelText("Epiku project");
    expect(field).toHaveAttribute("placeholder", "sample-project");
    fireEvent.change(field, { target: { value: " other-project " } });
    fireEvent.click(screen.getByRole("button", { name: /save/i }));
    expect(onSave).toHaveBeenCalledWith(null, { choice: "epiku", epikuProject: "other-project", receiveHandoffs: false });
  });

  it("leaves an untouched default unset, and None stores none", () => {
    const onSave = vi.fn();
    const tracker = { choice: null, epikuProject: null, receiveHandoffs: false, epikuDefault: null, epikuConnected: false };
    render(<JiraProjectKeyModal initialValue="OCT" projectName="P" tracker={tracker} onSave={onSave} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: /save/i }));
    expect(onSave).toHaveBeenLastCalledWith("OCT", { choice: null, epikuProject: null, receiveHandoffs: false });
    fireEvent.click(screen.getByRole("radio", { name: "None" }));
    expect(screen.getByText("This project shows no tickets and no backlog.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /save/i }));
    expect(onSave).toHaveBeenLastCalledWith("OCT", { choice: "none", epikuProject: null, receiveHandoffs: false });
  });

  // #1698: a project that reads Epiku can receive hand-offs; off by default.
  it("offers Receive hand-offs from Epiku under Epiku, off by default, with what it does", async () => {
    ipcMock.getEpikuHandoffStatus.mockResolvedValue({
      receiving: true, readAt: null, error: "Epiku rejected the token.", retryAt: null, refused: 1,
      refusedWhy: "its brief would run as a shell command in Talk",
    } satisfies EpikuHandoffStatus);
    const onSave = vi.fn();
    const tracker = { choice: "epiku" as const, epikuProject: null, receiveHandoffs: false, epikuDefault: "sample-project", epikuConnected: true };
    render(<JiraProjectKeyModal initialValue="" projectName="P" projectId="p1" tracker={tracker} onSave={onSave} onClose={vi.fn()} />);
    const toggle = screen.getByRole("switch", { name: "Receive hand-offs from Epiku" });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(screen.getByText(RECEIVE_HANDOFFS_HELP)).toBeInTheDocument();
    // Privacy copy, word for word: what is asked and what is told (#1784).
    expect(RECEIVE_HANDOFFS_HELP).toBe(
      "Octopush asks Epiku for hand-offs addressed to you and tells Epiku when it has picked one up, sending only your token, the project id and, for a pick-up, the hand-off's id and the name Octopush. Nothing is started for you.",
    );
    // Its limits: a pick-up leaves Epiku's queue; one kept out, and every one
    // under a read-only token, still counts toward the cap (#1794).
    expect(screen.getByText(RECEIVE_HANDOFFS_LIMITS)).toHaveAttribute("data-tour", "project-epiku-handoffs-limits");
    expect(RECEIVE_HANDOFFS_LIMITS).toBe(
      "Once Octopush has told Epiku it picked a hand-off up, Epiku stops listing it as queued: it no longer counts toward your limit there, and another Mac with your token gets it only if it read it before then. Epiku isn't told of a hand-off kept out, nor of any with a token that can only read: those stay queued and count toward your limit until they expire, and every Mac with that token receives them. To make room sooner, withdraw one from the assistant that handed it over.",
    );
    expect(RECEIVE_HANDOFFS_LIMITS).not.toMatch(/never tells Epiku/);
    expect(RECEIVE_HANDOFFS_LIMITS).toMatch(/kept out.*count toward your limit/);
    expect(RECEIVE_HANDOFFS_LIMITS).toMatch(/withdraw one from the assistant/);
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-checked", "true");
    // The quiet line: a failed read and a refusal, no modal.
    expect(await screen.findByText(/Couldn't read hand-offs: Epiku rejected the token\./)).toBeInTheDocument();
    expect(ipcMock.getEpikuHandoffStatus).toHaveBeenCalledWith("p1");
    fireEvent.click(screen.getByRole("button", { name: /save/i }));
    expect(onSave).toHaveBeenCalledWith(null, { choice: "epiku", epikuProject: null, receiveHandoffs: true });
  });

  it("offers no switch while Epiku isn't connected, or under Jira, and keeps the saved value there", () => {
    const onSave = vi.fn();
    const tracker = { choice: "jira" as const, epikuProject: null, receiveHandoffs: true, epikuDefault: null, epikuConnected: true };
    render(<JiraProjectKeyModal initialValue="" projectName="P" tracker={tracker} onSave={onSave} onClose={vi.fn()} />);
    expect(screen.queryByRole("switch")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /save/i }));
    expect(onSave).toHaveBeenCalledWith(null, { choice: "jira", epikuProject: null, receiveHandoffs: true });
  });

  it("saves the switch as shown: turned off under Epiku, then the tracker changed away, it saves off", () => {
    const onSave = vi.fn();
    const tracker = { choice: "epiku" as const, epikuProject: null, receiveHandoffs: true, epikuDefault: "sample-project", epikuConnected: true };
    render(<JiraProjectKeyModal initialValue="" projectName="P" tracker={tracker} onSave={onSave} onClose={vi.fn()} />);
    const toggle = screen.getByRole("switch", { name: "Receive hand-offs from Epiku" });
    expect(toggle).toHaveAttribute("aria-checked", "true");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-checked", "false");
    fireEvent.click(screen.getByRole("radio", { name: "None" }));
    expect(screen.queryByRole("switch")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /save/i }));
    expect(onSave).toHaveBeenCalledWith(null, { choice: "none", epikuProject: null, receiveHandoffs: false });
  });

  it("says when hand-offs were read and how many were kept out", () => {
    expect(handoffStatusLine(null)).toBeNull();
    expect(handoffStatusLine({ receiving: false, readAt: null, error: null, retryAt: null, refused: 0, refusedWhy: null })).toBeNull();
    const fresh = handoffStatusLine({ receiving: true, readAt: null, error: null, retryAt: null, refused: 0, refusedWhy: null });
    expect(fresh).toEqual({ text: "Hand-offs are read once a minute while Octopush is open.", failed: false });
    const read = handoffStatusLine({ receiving: true, readAt: "2026-12-15T10:00:00Z", error: null, retryAt: null, refused: 2, refusedWhy: "its text holds control or hidden characters" });
    expect(read?.failed).toBe(false);
    expect(read?.text).toMatch(/^Hand-offs read at .+\. 2 hand-offs kept out: the latest because its text holds control or hidden characters\.$/);
    const failed = handoffStatusLine({ receiving: true, readAt: null, error: "Couldn't reach Epiku: timed out", retryAt: "2026-12-15T10:05:00Z", refused: 0, refusedWhy: null });
    expect(failed?.failed).toBe(true);
    expect(failed?.text).toMatch(/^Couldn't read hand-offs: Couldn't reach Epiku: timed out\. Trying again at .+\.$/);
  });

  // #1784: a token that can only read is said once, in the quiet line, never as a failure.
  it("says once that Epiku isn't told of a pick-up when the token can only read", () => {
    const base = { receiving: true, readAt: "2026-12-15T10:00:00Z", error: null, retryAt: null, refused: 0, refusedWhy: null };
    expect(ACK_READ_ONLY_LINE).toBe("Epiku isn't told when you pick a hand-off up, because this token can only read.");
    const readOnly = handoffStatusLine({ ...base, ackReadOnly: true });
    expect(readOnly?.failed).toBe(false);
    expect(readOnly?.text).toMatch(/^Hand-offs read at .+\. Epiku isn't told when you pick a hand-off up, because this token can only read\.$/);
    expect(readOnly?.text.split(ACK_READ_ONLY_LINE)).toHaveLength(2);
    expect(handoffStatusLine({ ...base, ackReadOnly: false })?.text).not.toContain(ACK_READ_ONLY_LINE);
    // An older core sends no field: nothing is said.
    expect(handoffStatusLine(base)?.text).not.toContain(ACK_READ_ONLY_LINE);
    // Not while the switch is off.
    expect(handoffStatusLine({ ...base, receiving: false, ackReadOnly: true })).toBeNull();
  });

  it("shows the read-only line in the dialog under the switch, in the quiet voice", async () => {
    ipcMock.getEpikuHandoffStatus.mockResolvedValue({
      receiving: true, readAt: "2026-12-15T10:00:00Z", error: null, retryAt: null, refused: 0, refusedWhy: null, ackReadOnly: true,
    } satisfies EpikuHandoffStatus);
    const tracker = { choice: "epiku" as const, epikuProject: null, receiveHandoffs: true, epikuDefault: "sample-project", epikuConnected: true };
    render(<JiraProjectKeyModal initialValue="" projectName="P" projectId="p1" tracker={tracker} onSave={vi.fn()} onClose={vi.fn()} />);
    const line = await screen.findByText(/Epiku isn't told when you pick a hand-off up, because this token can only read\./);
    expect(line).toHaveAttribute("role", "status");
    expect(line).toHaveAttribute("data-tour", "project-epiku-handoffs-status");
    expect(line.className).toContain("text-octo-mute");
    expect(line.className).not.toContain("text-octo-rouge");
  });
});
