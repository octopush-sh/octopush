import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";

const copyToClipboard = vi.hoisted(() => vi.fn<(text: string) => Promise<boolean>>());
vi.mock("../lib/clipboard", () => ({ copyToClipboard }));

import { StatusLine } from "./StatusLine";
import { useSelectionGuard } from "../hooks/useSelectionGuard";

const LONG = "Can't read this repo's hooks: .claude/skills/sample-ratelimit-js is a linked folder. Fix the file to run this Routine.";

/** jsdom has no layout: say whether a one-line box is narrower than its text. */
let narrow = false;
beforeEach(() => {
  narrow = false;
  copyToClipboard.mockReset().mockResolvedValue(true);
  vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(() => (narrow ? 900 : 100));
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => 100);
});
afterEach(() => {
  window.getSelection()?.removeAllRanges();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const disclosure = () => screen.queryByRole("button", { name: "Whole message" });
const whole = (text: string) => screen.getByText((_, el) => el?.classList.contains("octo-selectable") === true && el.textContent === text);

describe("StatusLine: a message that can be read whole (#1898)", () => {
  it("opens a cut line whole, in the same element, and folds it again", () => {
    narrow = true;
    vi.useFakeTimers();
    render(<StatusLine text={LONG} />);
    const line = whole(LONG);
    expect(line).toHaveClass("truncate");
    expect(line).toHaveAttribute("title", LONG);
    const button = disclosure()!;
    expect(button.tagName).toBe("BUTTON");
    expect(button).toHaveAttribute("aria-expanded", "false");
    expect(button).toHaveAttribute("aria-controls", line.id);

    fireEvent.click(button);
    expect(button).toHaveAttribute("aria-expanded", "true");
    expect(whole(LONG)).toBe(line);
    expect(line).not.toHaveClass("truncate");
    expect(line).toHaveClass("whitespace-pre-wrap", "break-words");

    fireEvent.click(button);
    expect(button).toHaveAttribute("aria-expanded", "false");
    // It stays unclamped while it glides shut, then is one line again.
    expect(line).not.toHaveClass("truncate");
    act(() => vi.advanceTimersByTime(400));
    expect(line).toHaveClass("truncate");
  });

  it("folds as soon as its glide reports its end, not a transition inside it", () => {
    narrow = true;
    render(<StatusLine text={LONG} />);
    const line = whole(LONG);
    const glide = line.closest(".grid")!;
    fireEvent.click(disclosure()!);
    fireEvent.click(disclosure()!);
    const end = (target: Element, propertyName: string) => {
      const e = new Event("transitionend", { bubbles: true });
      Object.assign(e, { propertyName });
      act(() => void target.dispatchEvent(e));
    };
    end(line, "grid-template-rows");
    end(glide, "opacity");
    expect(line).not.toHaveClass("truncate");
    end(glide, "grid-template-rows");
    expect(line).toHaveClass("truncate");
  });

  it("offers nothing to open when the whole message shows", () => {
    render(<StatusLine text="dispatched · 5m ago" />);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("shows a summary's first line however many lines it may take, and the rest once opened", () => {
    render(<StatusLine lines={3} summary text={"exit 2 · gh: command not found\nchecking…\ngh: command not found"} />);
    expect(whole("exit 2 · gh: command not found")).toBeInTheDocument();
    fireEvent.click(disclosure()!);
    expect(whole("exit 2 · gh: command not found\nchecking…\ngh: command not found")).toBeInTheDocument();
  });

  it("folds what a tool printed by height, not at its first line break", () => {
    const push = [
      "git push failed: To https://git.example.test/sample.git",
      " ! [rejected]        topic -> topic (fetch first)",
      "error: failed to push some refs to 'https://git.example.test/sample.git'",
      "hint: Updates were rejected because the remote contains work that you do not",
      "hint: have locally.",
    ].join("\n");
    render(<StatusLine role="alert" lines={3} text={push} />);
    const line = screen.getByRole("alert");
    // What is on the screen is what is announced: the rejection too.
    expect(line.textContent).toBe(push.split("\n").slice(0, 3).join("\n"));
    expect(line).toHaveClass("line-clamp-(--lines)", "whitespace-pre-wrap");
    expect(line.style.getPropertyValue("--lines")).toBe("3");
    fireEvent.click(disclosure()!);
    expect(line.textContent).toBe(push);
  });

  it("offers nothing to open when a few lines all show", () => {
    render(<StatusLine lines={3} text={"\nfatal: no remote\nhint: add one\n"} />);
    expect(whole("fatal: no remote\nhint: add one")).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("is selectable, and its cut end can't be scrolled into view by a drag", () => {
    narrow = true;
    render(<StatusLine text={LONG} />);
    const line = whole(LONG);
    expect(line).toHaveClass("octo-selectable");
    line.scrollLeft = 120;
    fireEvent.scroll(line);
    expect(line.scrollLeft).toBe(0);
  });

  it("copies the report, and announces it only once it reached the clipboard", async () => {
    let settle!: (ok: boolean) => void;
    copyToClipboard.mockReturnValue(new Promise((r) => (settle = r)));
    const { container } = render(<StatusLine text={LONG} copy={() => `${LONG}\n\nRoutine: Nightly`} />);
    const live = container.querySelector("[aria-live='polite']")!;
    const copy = screen.getByRole("button", { name: "Copy this error" });
    expect(copy).toHaveAttribute("title", "Copy this error");
    fireEvent.click(copy);
    expect(copyToClipboard).toHaveBeenCalledWith(`${LONG}\n\nRoutine: Nightly`);
    expect(live).toBeEmptyDOMElement();
    await act(async () => settle(true));
    expect(live).toHaveTextContent("Copied");
    expect(copy).toHaveAttribute("title", "Copied");
  });

  it("never says Copied when the copy failed", async () => {
    copyToClipboard.mockResolvedValue(false);
    const { container } = render(<StatusLine text={LONG} copy={() => LONG} />);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Copy this error" })));
    expect(container.querySelector("[aria-live='polite']")).toBeEmptyDOMElement();
  });

  it("takes the focus while it is open and scrolls, and only then (#2000)", () => {
    narrow = true;
    render(<StatusLine text={LONG} openClassName="max-h-32 overflow-y-auto" />);
    const line = whole(LONG);
    expect(line).not.toHaveAttribute("tabindex");
    fireEvent.click(disclosure()!);
    expect(line).toHaveAttribute("tabindex", "0");
    expect(line).toHaveClass("max-h-32", "overflow-y-auto");
    fireEvent.click(disclosure()!);
    expect(line).not.toHaveAttribute("tabindex");
  });

  it("isn't focusable open when it doesn't scroll", () => {
    narrow = true;
    render(<StatusLine text={LONG} />);
    fireEvent.click(disclosure()!);
    expect(whole(LONG)).not.toHaveAttribute("tabindex");
  });

  it("announces the line, never its buttons", () => {
    narrow = true;
    render(<StatusLine role="alert" text={LONG} copy={() => LONG} />);
    expect(screen.getByRole("alert").textContent).toBe(LONG);
    expect(screen.getByRole("alert").querySelector("button")).toBeNull();
  });
});

describe("a clickable row that holds one", () => {
  const open = vi.fn();
  function Row() {
    const guard = useSelectionGuard();
    return (
      <div data-testid="row" role="button" tabIndex={0} onMouseDown={guard.onMouseDown} onClick={(e) => !guard.selected(e) && open()}>
        <b>Sample run</b>
        <StatusLine text={LONG} copy={() => LONG} />
      </div>
    );
  }
  const select = (node: Node, from: number, to: number) => {
    const range = document.createRange();
    range.setStart(node, from);
    range.setEnd(node, to);
    const s = window.getSelection()!;
    s.removeAllRanges();
    s.addRange(range);
  };
  beforeEach(() => {
    narrow = true;
    open.mockReset();
    render(<Row />);
  });
  const row = () => screen.getByTestId("row");
  const words = () => whole(LONG).firstChild!;

  it("doesn't act when the press selected text in it", () => {
    fireEvent.mouseDown(row(), { clientX: 10, clientY: 10 });
    select(words(), 0, 20);
    fireEvent.click(row(), { clientX: 90, clientY: 10 });
    expect(open).not.toHaveBeenCalled();
    expect(window.getSelection()!.toString()).toBe(LONG.slice(0, 20));
  });

  it("doesn't act when the same words are selected again", () => {
    select(words(), 0, 20);
    fireEvent.mouseDown(row(), { clientX: 10, clientY: 10 });
    fireEvent.click(row(), { clientX: 90, clientY: 10 });
    expect(open).not.toHaveBeenCalled();
  });

  it("still acts on a plain click, also with words left selected in it or elsewhere", () => {
    const click = () => {
      fireEvent.mouseDown(row(), { clientX: 10, clientY: 10 });
      fireEvent.click(row(), { clientX: 11, clientY: 10 });
    };
    click();
    expect(open).toHaveBeenCalledTimes(1);
    select(words(), 0, 20);
    click();
    expect(open).toHaveBeenCalledTimes(2);
  });

  it("leaves a press on its text to the text, so a double-click selects a word (#2000)", () => {
    const press = (target: Element) => {
      fireEvent.mouseDown(target, { clientX: 10, clientY: 10 });
      fireEvent.click(target, { clientX: 10, clientY: 10 });
    };
    press(whole(LONG));
    press(whole(LONG));
    expect(open).not.toHaveBeenCalled();
    // Anywhere else on the row is still a press of it.
    press(screen.getByText("Sample run"));
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("keeps its buttons' presses to themselves", async () => {
    fireEvent.click(screen.getByRole("button", { name: "Whole message" }));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Copy this error" })));
    expect(open).not.toHaveBeenCalled();
  });
});
