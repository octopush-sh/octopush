/**
 * Toasts live in module state, so a toast outlives the `ToastContainer` it
 * was pushed into: the app mounts one container per top-level view (Welcome,
 * New project, the shell) and swaps them when a project opens at launch.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act, fireEvent } from "@testing-library/react";

vi.mock("@tauri-apps/api/event", () => ({
  listen: () => Promise.resolve(() => {}),
}));

import { ToastContainer, pushToast, resetToastsForTest } from "./Toasts";
import {
  SETTINGS_NOTICE_MS,
  SETTINGS_NOTICE_TITLE,
  settingsNoticeBody,
} from "../lib/settingsNotice";

/** The app's two top-level branches, each with its own container. */
function Shell({ view }: { view: "welcome" | "project" }) {
  return view === "welcome" ? (
    <div data-testid="welcome">
      <ToastContainer />
    </div>
  ) : (
    <main data-testid="project">
      <ToastContainer />
    </main>
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  resetToastsForTest();
});

afterEach(() => {
  resetToastsForTest();
  vi.useRealTimers();
});

describe("ToastContainer", () => {
  it("keeps a toast when the app swaps one container for another", () => {
    const path = "/Users/dev/.octopush/settings.json";
    const { rerender } = render(<Shell view="welcome" />);
    act(() => {
      pushToast({
        level: "error",
        title: SETTINGS_NOTICE_TITLE,
        body: settingsNoticeBody(path),
        timeout: SETTINGS_NOTICE_MS,
      });
    });
    expect(screen.getByTestId("welcome")).toHaveTextContent(SETTINGS_NOTICE_TITLE);

    // Launch restore opens the last project: the Welcome container unmounts
    // and the shell's own container mounts.
    rerender(<Shell view="project" />);
    expect(screen.queryByTestId("welcome")).toBeNull();
    expect(screen.getByTestId("project")).toHaveTextContent(SETTINGS_NOTICE_TITLE);
    expect(screen.getByTestId("project")).toHaveTextContent(path);

    // It still leaves on its own timeout, counted from the push.
    act(() => {
      vi.advanceTimersByTime(SETTINGS_NOTICE_MS - 1);
    });
    expect(screen.getByText(SETTINGS_NOTICE_TITLE)).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.queryByText(SETTINGS_NOTICE_TITLE)).toBeNull();
  });

  it("shows a toast pushed before any container is mounted", () => {
    pushToast({ level: "info", title: "Pushed early" });
    render(<ToastContainer />);
    expect(screen.getByText("Pushed early")).toBeInTheDocument();
  });

  it("dismisses for good, also after a swap", () => {
    const { rerender } = render(<Shell view="welcome" />);
    act(() => {
      pushToast({ level: "info", title: "Dismiss me", timeout: 60_000 });
    });
    fireEvent.click(screen.getByLabelText("Dismiss notification"));
    expect(screen.queryByText("Dismiss me")).toBeNull();
    rerender(<Shell view="project" />);
    expect(screen.queryByText("Dismiss me")).toBeNull();
  });

  it("lets a long body wrap instead of overflowing", () => {
    render(<ToastContainer />);
    act(() => {
      pushToast({ level: "error", title: "Long", body: "/a/very/long/path/settings.json" });
    });
    expect(screen.getByText("/a/very/long/path/settings.json")).toHaveClass("break-words");
  });

  it("sets the command a body names in mono, selectable to be copied (#1570)", () => {
    render(<ToastContainer />);
    act(() => {
      pushToast({ level: "info", title: "Signed out", body: "Run claude auth login in a terminal.", command: "claude auth login" });
    });
    const command = screen.getByText("claude auth login");
    expect(command).toHaveClass("octo-selectable", "font-mono");
    expect(command.parentElement).toHaveTextContent("Run claude auth login in a terminal.");
  });

  describe("one that can be read, selected and copied (#1898)", () => {
    const card = (title: string) => screen.getByText(title).closest("[data-level]")!;

    it("stays while the pointer or the focus is on it, and its time starts again after", () => {
      render(<ToastContainer />);
      act(() => pushToast({ level: "error", title: "Held", body: "boom" }));
      act(() => vi.advanceTimersByTime(4000));
      fireEvent.mouseEnter(card("Held"));
      act(() => vi.advanceTimersByTime(60_000));
      expect(screen.getByText("Held")).toBeInTheDocument();
      fireEvent.mouseLeave(card("Held"));
      act(() => vi.advanceTimersByTime(4999));
      expect(screen.getByText("Held")).toBeInTheDocument();
      act(() => vi.advanceTimersByTime(1));
      expect(screen.queryByText("Held")).toBeNull();
    });

    it("stays once opened, until it is folded", () => {
      render(<ToastContainer />);
      const body = ["fatal: no remote", "a", "b", "c", "d", "e", "hint: add one"].join("\n");
      act(() => pushToast({ level: "error", title: "Opened", body }));
      expect(screen.getByRole("alert")).not.toHaveTextContent("hint: add one");
      fireEvent.click(screen.getByRole("button", { name: "Whole message" }));
      expect(screen.getByRole("alert")).toHaveTextContent("hint: add one");
      act(() => vi.advanceTimersByTime(60_000));
      expect(screen.getByText("Opened")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Whole message" }));
      act(() => vi.advanceTimersByTime(5000));
      expect(screen.queryByText("Opened")).toBeNull();
    });

    it("takes the keyboard's focus once opened, so its scrolling text can be scrolled by keys (#2000)", () => {
      render(<ToastContainer />);
      const body = ["fatal: no remote", "a", "b", "c", "d", "e", "hint: add one"].join("\n");
      act(() => pushToast({ level: "error", title: "Scrolls", body }));
      const text = () => screen.getByRole("alert").querySelector(".octo-selectable:not(.font-medium)")!;
      expect(text()).not.toHaveAttribute("tabindex");
      fireEvent.click(screen.getByRole("button", { name: "Whole message" }));
      expect(text()).toHaveClass("max-h-[40vh]", "overflow-y-auto");
      expect(text()).toHaveAttribute("tabindex", "0");
      act(() => (text() as HTMLElement).focus());
      expect(document.activeElement).toBe(text());
      fireEvent.click(screen.getByRole("button", { name: "Whole message" }));
      expect(text()).not.toHaveAttribute("tabindex");
    });

    it("shows and announces a rejected push's rejection, not only its first line", () => {
      render(<ToastContainer />);
      const body = "git push failed: To https://git.example.test/sample.git\n ! [rejected]        topic -> topic (fetch first)\nerror: failed to push some refs";
      act(() => pushToast({ level: "error", title: "Couldn't push", body }));
      expect(screen.getByRole("alert")).toHaveTextContent("! [rejected] topic -> topic (fetch first)");
    });

    it("stays while the keyboard's focus is in it, also from one of its buttons to the next", () => {
      render(<ToastContainer />);
      act(() => pushToast({ level: "error", title: "Focused", body: "boom" }));
      const copy = screen.getByRole("button", { name: "Copy this error" });
      const dismiss = screen.getByRole("button", { name: "Dismiss notification" });
      act(() => copy.focus());
      act(() => vi.advanceTimersByTime(60_000));
      act(() => dismiss.focus());
      act(() => vi.advanceTimersByTime(60_000));
      expect(screen.getByText("Focused")).toBeInTheDocument();
      act(() => dismiss.blur());
      act(() => vi.advanceTimersByTime(4999));
      expect(screen.getByText("Focused")).toBeInTheDocument();
      act(() => vi.advanceTimersByTime(1));
      expect(screen.queryByText("Focused")).toBeNull();
    });

    it("leaves on its own when the view changes while the pointer is on it", () => {
      const { rerender } = render(<Shell view="welcome" />);
      act(() => pushToast({ level: "error", title: "Swapped", body: "boom" }));
      fireEvent.mouseEnter(card("Swapped"));
      rerender(<Shell view="project" />);
      expect(screen.getByText("Swapped")).toBeInTheDocument();
      act(() => vi.advanceTimersByTime(5000));
      expect(screen.queryByText("Swapped")).toBeNull();
    });

    it("announces the words and not the buttons, and offers Copy on an error or a detail", () => {
      render(<ToastContainer />);
      act(() => pushToast({ level: "error", title: "Failed", body: "boom" }));
      expect(screen.getByRole("alert").textContent).toBe("Failedboom");
      expect(screen.getAllByRole("button", { name: "Copy this error" })).toHaveLength(1);
      act(() => pushToast({ level: "info", title: "Nothing to run", body: "The window was skipped — exit 2.", detail: "exit 2\ngh: command not found" }));
      act(() => pushToast({ level: "success", title: "Pushed", body: "done" }));
      expect(screen.getAllByRole("button", { name: "Copy this error" })).toHaveLength(2);
    });
  });
});
