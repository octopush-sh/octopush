import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { CHANGELOG_URL, PAGER_DOTS, WhatsNewModal, pagerWindow, parseInline } from "./WhatsNewModal";
import { TourOverlay, placeBubble } from "./TourOverlay";
import { bars } from "../lib/tokens";
import { useWhatsNewStore } from "../stores/whatsNewStore";
import { useTourStore } from "../stores/tourStore";
import { playTour, stopTour } from "../lib/tour/runner";
import type { Tip } from "../lib/whatsNew";

vi.mock("../lib/ipc", () => ({ ipc: { openFileInSystem: vi.fn(async () => {}) } }));
import { ipc } from "../lib/ipc";

const tip = (slug: string, extra: Partial<Tip> = {}): Tip => ({
  slug,
  version: "0.4.90",
  title: `Title ${slug}`,
  kind: "feature",
  body: `Body ${slug}`,
  steps: [],
  ...extra,
});

const setReducedMotion = (on: boolean) => {
  window.matchMedia = ((q: string) => ({
    matches: on && q.includes("reduce"),
    media: q,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
};

const realRect = HTMLElement.prototype.getBoundingClientRect;
beforeEach(() => {
  setReducedMotion(false);
  HTMLElement.prototype.getBoundingClientRect = function () {
    return { x: 40, y: 40, top: 40, left: 40, right: 140, bottom: 70, width: 100, height: 30, toJSON() {} } as DOMRect;
  };
});
afterEach(() => {
  act(() => {
    stopTour();
    useWhatsNewStore.getState().close();
  });
  HTMLElement.prototype.getBoundingClientRect = realRect;
});

describe("parseInline", () => {
  it("parses bold, code and http links; leaves the rest literal", () => {
    expect(parseInline("Turn on **Sync** in `settings.json`, see [docs](https://octopush.sh). [x](javascript:alert)")).toEqual([
      { kind: "text", text: "Turn on " },
      { kind: "bold", text: "Sync" },
      { kind: "text", text: " in " },
      { kind: "code", text: "settings.json" },
      { kind: "text", text: ", see " },
      { kind: "link", text: "docs", href: "https://octopush.sh" },
      { kind: "text", text: ". [x](javascript:alert)" },
    ]);
  });
});

describe("WhatsNewModal", () => {
  it("pages with Next / Back and the arrow keys, Done closes", () => {
    render(<WhatsNewModal />);
    act(() => useWhatsNewStore.getState().open([tip("a"), tip("b"), tip("c")]));
    expect(screen.getByText("What's new")).toBeInTheDocument();
    expect(screen.getByText("Title a")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByText("Title b")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(screen.getByText("Title c")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(screen.getByText("Title b")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByText("Title a")).toBeInTheDocument();
    act(() => useWhatsNewStore.getState().goTo(2));
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(useWhatsNewStore.getState().phase).toBe("closed");
    expect(screen.queryByText("What's new")).toBeNull();
  });

  it("renders the body's inline Markdown and opens links in the browser", () => {
    render(<WhatsNewModal />);
    act(() => useWhatsNewStore.getState().open([tip("a", { body: "See **this** and [docs](https://octopush.sh/docs)." })]));
    expect(screen.getByText("this").tagName).toBe("STRONG");
    fireEvent.click(screen.getByText("docs"));
    expect(ipc.openFileInSystem).toHaveBeenCalledWith("https://octopush.sh/docs");
  });

  it("shows the version span and per-page StageDots", () => {
    render(<WhatsNewModal />);
    act(() => useWhatsNewStore.getState().open([tip("a", { version: "0.4.89" }), tip("b")]));
    expect(screen.getByText("v0.4.89 – v0.4.90")).toBeInTheDocument();
    expect(document.querySelectorAll("[data-dot]")).toHaveLength(2);
  });

  it("marks the current page as the only brass dot", () => {
    render(<WhatsNewModal />);
    act(() => useWhatsNewStore.getState().open([tip("a"), tip("b"), tip("c")]));
    act(() => useWhatsNewStore.getState().goTo(1));
    const dots = document.querySelectorAll("[data-dot]");
    const brass = document.querySelectorAll("[data-dot].bg-octo-brass");
    expect(brass).toHaveLength(1);
    expect(brass[0]).toBe(dots[1]);
    expect(dots[1].getAttribute("title")).toBe("Title b");
  });

  it("an upgrade with many tips shows a window of dots and a count, not one dot per tip", () => {
    render(<WhatsNewModal />);
    const many = Array.from({ length: 72 }, (_, i) => tip(`t${i}`));
    act(() => useWhatsNewStore.getState().open(many));
    expect(document.querySelectorAll("[data-dot]")).toHaveLength(PAGER_DOTS);
    expect(screen.getByTestId("whats-new-count")).toHaveTextContent("1 / 72");
    act(() => useWhatsNewStore.getState().goTo(40));
    expect(document.querySelectorAll("[data-dot]")).toHaveLength(PAGER_DOTS);
    const brass = document.querySelectorAll("[data-dot].bg-octo-brass");
    expect(brass).toHaveLength(1);
    expect(brass[0].getAttribute("title")).toBe("Title t40");
    expect(screen.getByTestId("whats-new-count")).toHaveTextContent("41 / 72");
  });

  it("a digest opening shows the summary first: features listed, fixes folded, each title opens its page", () => {
    render(<WhatsNewModal />);
    const many = [
      ...Array.from({ length: 10 }, (_, i) => tip(`f${i}`, { version: "0.4.105" })),
      tip("new", { version: "0.4.106" }),
      ...Array.from({ length: 3 }, (_, i) => tip(`x${i}`, { version: "0.4.106", kind: "fix" })),
    ];
    act(() => useWhatsNewStore.getState().open(many, 0, { digest: true, since: "0.4.104" }));
    expect(screen.getByRole("heading", { name: "14 changes since v0.4.104" })).toBeInTheDocument();
    const rows = document.querySelectorAll('[data-tour="whats-new-digest"] button');
    expect(rows).toHaveLength(11);
    expect(rows[0]).toHaveTextContent("Title new");
    expect(screen.getByRole("button", { name: "and 3 fixes" })).toBeInTheDocument();
    expect(document.querySelectorAll("[data-dot]")).toHaveLength(0);

    fireEvent.click(rows[0]);
    expect(screen.getByRole("heading", { name: "Title new" })).toBeInTheDocument();
    expect(useWhatsNewStore.getState().index).toBe(10);
  });

  it("Walk through them starts at the first tip; Back from it returns to the summary", () => {
    render(<WhatsNewModal />);
    act(() => useWhatsNewStore.getState().open([tip("a"), tip("b")], 0, { digest: true, since: "0.4.89" }));
    fireEvent.click(screen.getByRole("button", { name: "Walk through them" }));
    expect(screen.getByRole("heading", { name: "Title a" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByRole("heading", { name: "2 changes since v0.4.89" })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(screen.getByRole("heading", { name: "Title a" })).toBeInTheDocument();
  });

  it("Read the changelog opens the public changelog", () => {
    render(<WhatsNewModal />);
    act(() => useWhatsNewStore.getState().open([tip("a")], 0, { digest: true, since: "0.4.89" }));
    fireEvent.click(screen.getByRole("button", { name: "Read the changelog" }));
    expect(ipc.openFileInSystem).toHaveBeenCalledWith(CHANGELOG_URL);
  });

  it("a short run keeps one dot per tip and no count", () => {
    render(<WhatsNewModal />);
    act(() => useWhatsNewStore.getState().open([tip("a"), tip("b"), tip("c")]));
    expect(document.querySelectorAll("[data-dot]")).toHaveLength(3);
    expect(screen.queryByTestId("whats-new-count")).toBeNull();
  });

  it("Show me appears only with steps, runs the tour, then returns at the next tip", async () => {
    const target = document.createElement("button");
    target.setAttribute("data-tour", "about-whats-new");
    document.body.appendChild(target);
    render(
      <>
        <WhatsNewModal />
        <TourOverlay />
      </>,
    );
    act(() =>
      useWhatsNewStore.getState().open([
        tip("a", { steps: [{ target: "about-whats-new", caption: "Reopen it here." }] }),
        tip("b"),
      ]),
    );
    fireEvent.click(screen.getByRole("button", { name: "Show me" }));
    await waitFor(() => expect(screen.getByText("Reopen it here.")).toBeInTheDocument());
    expect(useWhatsNewStore.getState().phase).toBe("touring");
    expect(screen.queryByText("Title a")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.getByText("Title b")).toBeInTheDocument());
    expect(useWhatsNewStore.getState().phase).toBe("modal");
    expect(screen.queryByRole("button", { name: "Show me" })).toBeNull();
    target.remove();
  });

  it("autoplays the clip, but not under reduced motion (play control instead)", () => {
    const { unmount } = render(<WhatsNewModal />);
    act(() => useWhatsNewStore.getState().open([tip("a", { clip: "/clip.webm" })]));
    const video = document.querySelector("video")!;
    expect(video.autoplay).toBe(true);
    expect(video.muted).toBe(true);
    expect(screen.queryByRole("button", { name: "Play demo" })).toBeNull();
    unmount();
    act(() => useWhatsNewStore.getState().close());

    setReducedMotion(true);
    render(<WhatsNewModal />);
    act(() => useWhatsNewStore.getState().open([tip("a", { clip: "/clip.webm" })]));
    expect(document.querySelector("video")!.autoplay).toBe(false);
    expect(screen.getByRole("button", { name: "Play demo" })).toBeInTheDocument();
  });
});

describe("TourOverlay", () => {
  it("spotlights the target, Escape closes the tour and stops the event", async () => {
    const target = document.createElement("button");
    target.setAttribute("data-tour", "x");
    document.body.appendChild(target);
    const below = vi.fn();
    window.addEventListener("keydown", below);
    render(<TourOverlay />);
    let done = false;
    act(() => {
      void playTour([{ target: "x", caption: "Look here." }]).then(() => (done = true));
    });
    await waitFor(() => expect(screen.getByText("Look here.")).toBeInTheDocument());
    expect(screen.getByTestId("tour-spot")).toBeInTheDocument();
    expect(document.activeElement?.textContent).toBe("Done");
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(done).toBe(true));
    expect(useTourStore.getState().active).toBe(false);
    expect(below).not.toHaveBeenCalled();
    window.removeEventListener("keydown", below);
    target.remove();
  });

  it("hides the controls in record mode", async () => {
    const target = document.createElement("button");
    target.setAttribute("data-tour", "y");
    document.body.appendChild(target);
    render(<TourOverlay />);
    act(() => void playTour([{ target: "y", caption: "Recording." }], { mode: "record", stepMs: 5000 }));
    await waitFor(() => expect(screen.getByText("Recording.")).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "Done" })).toBeNull();
    target.remove();
  });
});

describe("placeBubble", () => {
  const vp = { width: 1000, height: 800 };
  const size = { width: 300, height: 100 };
  it("goes below when it fits, above near the bottom edge", () => {
    expect(placeBubble({ top: 100, left: 100, width: 50, height: 20 }, size, vp).side).toBe("below");
    expect(placeBubble({ top: 740, left: 100, width: 50, height: 20 }, size, vp).side).toBe("above");
  });
  it("clamps horizontally inside the viewport", () => {
    expect(placeBubble({ top: 100, left: 980, width: 20, height: 20 }, size, vp).left).toBe(1000 - 300 - 12);
    expect(placeBubble({ top: 100, left: 0, width: 20, height: 20 }, size, vp).left).toBe(12);
  });
  it("never lands in the traffic lights' corner (#1402)", () => {
    // A tall spot at the left leaves room neither above nor below: the
    // bubble is clamped to the top-left edge, then steps right of the lights.
    const tall = placeBubble({ top: 60, left: 0, width: 200, height: 700 }, size, vp);
    expect(tall.top).toBe(12);
    expect(tall.left).toBe(parseFloat(bars.windowControls));
    // Under the bar's line, the left edge stays where it was.
    expect(placeBubble({ top: 100, left: 0, width: 20, height: 20 }, size, vp)).toMatchObject({ top: 130, left: 12 });
  });
});

describe("pagerWindow", () => {
  it("draws every dot when they fit", () => {
    expect(pagerWindow(5, 2)).toEqual([0, 1, 2, 3, 4]);
    expect(pagerWindow(9, 8)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
  });
  it("keeps the current page inside a window pinned at the ends", () => {
    expect(pagerWindow(72, 0)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    expect(pagerWindow(72, 40)).toEqual([36, 37, 38, 39, 40, 41, 42, 43, 44]);
    expect(pagerWindow(72, 71)).toEqual([63, 64, 65, 66, 67, 68, 69, 70, 71]);
    expect(pagerWindow(10, 9)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });
});
