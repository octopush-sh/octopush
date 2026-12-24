import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, createEvent, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { FileVersion, FileVersionRef } from "../../lib/ipc";
import type { BinaryChange } from "../../lib/binaryChange";

const { describeFileVersion, fileVersionImage } = vi.hoisted(() => ({ describeFileVersion: vi.fn(), fileVersionImage: vi.fn() }));
vi.mock("../../lib/ipc", () => ({ ipc: { describeFileVersion, fileVersionImage } }));

import { BinaryBody } from "./BinaryBody";
import { useReviewPrefs } from "../../stores/reviewPrefsStore";

const png = (id: string, v: Partial<FileVersion> = {}): FileVersion => ({
  id, size: 1024, kind: "PNG image", lfs: false, preview: "image", mime: "image/png", width: 100, height: 50, ...v,
});
const change = (old: string | null, now: string | null, path = "a.png"): BinaryChange => ({
  old: old ? { path, id: old, onDisk: false } : null,
  new: now ? { path, id: now, onDisk: true } : null,
});
/** What the backend knows, by the id asked for. */
let known: Record<string, FileVersion | null>;

const created: Blob[] = [];
const revoked: string[] = [];
beforeEach(() => {
  known = {};
  created.length = 0;
  revoked.length = 0;
  describeFileVersion.mockReset().mockImplementation(async (_ws: string, v: FileVersionRef) => known[v.id!] ?? null);
  fileVersionImage.mockReset().mockImplementation(async () => new ArrayBuffer(4));
  URL.createObjectURL = vi.fn((b: Blob) => `blob:${created.push(b)}`) as typeof URL.createObjectURL;
  URL.revokeObjectURL = vi.fn((u: string) => void revoked.push(u));
  useReviewPrefs.setState({ imageView: "sbs" });
});
afterEach(() => vi.unstubAllGlobals());

const body = (c: BinaryChange, props: Partial<Parameters<typeof BinaryBody>[0]> = {}) => (
  <BinaryBody change={c} workspacePath="/ws" collapsed={false} {...props} />
);
const summary = () => document.querySelector('[data-tour="review-binary-summary"]');
const stage = () => screen.getByTestId("review-image-stage").style.getPropertyValue("--stage");

describe("BinaryBody: an image", () => {
  it("changed: both versions side by side, with their dimensions and size old → new", async () => {
    known = { "111": png("111f"), "222": png("222f", { width: 200, height: 100, size: 3072 }) };
    render(body(change("111", "222")));
    const before = await screen.findByRole("img", { name: "Before: a.png" });
    const after = await screen.findByRole("img", { name: "After: a.png" });
    expect(summary()).toHaveTextContent("PNG image100 × 50 → 200 × 100 · 1.0 KB → 3.0 KB");
    // One scale for both: half the size is half as large on screen.
    expect(before).toHaveStyle({ width: "50%", height: "50%" });
    expect(after).toHaveStyle({ width: "100%", height: "100%" });
    // The bytes are asked for by the content described, on the same side.
    expect(fileVersionImage).toHaveBeenCalledWith("/ws", { path: "a.png", id: "111f", onDisk: false });
    expect(fileVersionImage).toHaveBeenCalledWith("/ws", { path: "a.png", id: "222f", onDisk: true });
    expect(created.map((b) => b.type)).toEqual(["image/png", "image/png"]);
  });

  it("swipes: one over the other, each on its side of the divider", async () => {
    known = { "111": png("111f"), "222": png("222f") };
    render(body(change("111", "222")));
    fireEvent.click(await screen.findByRole("radio", { name: "Swipe" }));
    const slider = screen.getByRole("slider", { name: "Divider between the old and the new version" });
    const clip = (name: string) => (screen.getByRole("img", { name }).parentElement as HTMLElement).style.clipPath;
    fireEvent.change(slider, { target: { value: "30" } });
    expect(clip("Before: a.png")).toBe("inset(0px 70% 0px 0px)");
    expect(clip("After: a.png")).toBe("inset(0px 0px 0px 30%)");
    expect(slider).toHaveAttribute("aria-valuetext", "30% old, 70% new");
    // The choice is the person's, not the card's.
    expect(useReviewPrefs.getState().imageView).toBe("swipe");
  });

  it("has room for a full window's screenshot: the stage follows the card and the window, not the image", async () => {
    known = { "111": png("111f"), "222": png("222f", { width: 3000, height: 2000 }) };
    const { container, rerender } = render(body(change("111", "222")));
    const half = "clamp(368px, 36cqw, min(62vh, 760px))";
    const whole = "clamp(368px, 68cqw, min(62vh, 760px))";
    expect(container.firstElementChild).toHaveStyle({ containerType: "inline-size" });
    // The same before the images are known, and after.
    expect(stage()).toBe(half);
    await screen.findByRole("img", { name: "After: a.png" });
    expect(stage()).toBe(half);
    fireEvent.click(screen.getByRole("radio", { name: "Swipe" }));
    expect(stage()).toBe(whole);
    fireEvent.click(screen.getByRole("radio", { name: "Side by side" }));
    rerender(body(change(null, "222")));
    expect(stage()).toBe(whole);
  });

  it("what is under the pointer stays there when the other view makes the cards above taller", async () => {
    known = { "111": png("111f"), "222": png("222f") };
    render(<div data-diff-scroll>{body(change("111", "222"))}</div>);
    const scroller = document.querySelector("[data-diff-scroll]")!;
    scroller.scrollTop = 500;
    const swipe = await screen.findByRole("radio", { name: "Swipe" });
    // The cards above are 40px taller in the other view.
    screen.getByTestId("review-binary").getBoundingClientRect = () =>
      ({ top: useReviewPrefs.getState().imageView === "swipe" ? 140 : 100 }) as DOMRect;
    fireEvent.click(swipe);
    expect(scroller.scrollTop).toBe(540);
  });

  it("an icon is drawn whole times larger, with sharp pixels; beside a large version, at its scale", async () => {
    known = { "111": png("111f", { width: 16, height: 16 }), "222": png("222f", { width: 32, height: 32 }), "333": png("333f", { width: 400, height: 400 }) };
    const { rerender } = render(body(change("111", "222")));
    const after = await screen.findByRole("img", { name: "After: a.png" });
    // 4 × 32: the larger side of the pair sets the step.
    expect(after.parentElement!.style.width).toContain("128px");
    expect(after.style.imageRendering).toBe("pixelated");
    rerender(body(change("111", "333")));
    await waitFor(() => expect(screen.getByRole("img", { name: "After: a.png" }).parentElement!.style.width).toContain("400px"));
    expect(screen.getByRole("img", { name: "Before: a.png" }).style.imageRendering).toBe("");
  });

  it("new, and deleted: the one version there is, with nothing to compare", async () => {
    known = { "222": png("222f") };
    const { unmount } = render(body(change(null, "222")));
    await screen.findByRole("img", { name: "After: a.png" });
    expect(screen.queryByRole("radiogroup")).toBeNull();
    expect(screen.queryByText("Before")).toBeNull();
    expect(describeFileVersion).toHaveBeenCalledTimes(1);
    unmount();
    known = { "111": png("111f") };
    render(body(change("111", null)));
    await screen.findByRole("img", { name: "Before: a.png" });
    expect(screen.queryByRole("radiogroup")).toBeNull();
  });

  it("one the webview can't decode leaves the summary line standing in for it", async () => {
    known = { "222": png("222f", { kind: "HEIC image", mime: "image/heic" }) };
    render(body(change(null, "222", "a.heic")));
    fireEvent.error(await screen.findByRole("img"));
    expect(screen.queryByTestId("review-image-stage")).toBeNull();
    expect(summary()).toHaveTextContent("HEIC image100 × 50 · 1.0 KBThis Mac can't show this HEIC image.");
  });

  it("a photo its EXIF turns is measured upright", async () => {
    known = { "222": png("222f", { width: 400, height: 300 }) };
    render(body(change(null, "222")));
    const img = await screen.findByRole("img");
    Object.defineProperties(img, { naturalWidth: { value: 300 }, naturalHeight: { value: 400 } });
    fireEvent.load(img);
    expect(summary()).toHaveTextContent("300 × 400");
  });

  it("too large or too many pixels: said, and its bytes never asked for", async () => {
    known = {
      "111": png("", { preview: "tooLarge", size: 31 * 1024 * 1024, width: null, height: null }),
      "222": png("222f", { preview: "tooManyPixels", width: 60000, height: 60000 }),
    };
    render(body(change("111", "222")));
    await waitFor(() => expect(summary()).toHaveTextContent("Before: Too large to preview (31 MB). After: Too large to preview (60000 × 60000)."));
    expect(screen.queryByTestId("review-image-stage")).toBeNull();
    expect(fileVersionImage).not.toHaveBeenCalled();
  });

  it("with only one side to show, the other says why", async () => {
    known = { "111": png("111f", { lfs: true, preview: "none", width: null, height: null, size: 2048 }), "222": png("222f") };
    render(body(change("111", "222")));
    await screen.findByRole("img", { name: "After: a.png" });
    expect(screen.getByText("Only its LFS pointer is here, not the file.")).toBeInTheDocument();
    expect(summary()).toHaveTextContent("PNG image (LFS pointer) → PNG image");
    expect(screen.queryByRole("radiogroup")).toBeNull();
  });
});

describe("BinaryBody: an image at the window's size", () => {
  const big = (id: string) => png(id, { width: 2880, height: 1800 });
  /** The card, then its sheet, opened as a click does in WebKit: with no focus. */
  const enlarge = async (c: BinaryChange, props = {}) => {
    const card = render(<div data-diff-scroll>{body(c, props)}</div>);
    const icon = await screen.findByRole("button", { name: "See it at the window's size" });
    await waitFor(() => expect(screen.getAllByRole("img")).toHaveLength([c.old, c.new].filter(Boolean).length));
    fireEvent.click(icon);
    return { card, icon, sheet: screen.getByRole("dialog") };
  };

  it("names the file and its sizes, and shows the images already loaded: nothing is read again", async () => {
    known = { "111": big("111f"), "222": png("222f", { width: 1400, height: 900, size: 3072 }) };
    const { sheet } = await enlarge(change("111", "222", "shots/a.png"));
    expect(sheet).toHaveAccessibleName("shots/a.png, 2880 × 1800 → 1400 × 900 · 1.0 KB → 3.0 KB");
    const [before, after] = ["Before", "After"].map((n) => within(sheet).getByRole("img", { name: `${n}: shots/a.png` }));
    expect([before, after].map((img) => img.getAttribute("src"))).toEqual(["blob:1", "blob:2"]);
    expect([describeFileVersion, fileVersionImage].map((f) => f.mock.calls.length)).toEqual([2, 2]);
    expect(created).toHaveLength(2);
  });

  it("has the same two views, and the swipe takes ← → as it appears", async () => {
    known = { "111": big("111f"), "222": big("222f") };
    const { sheet } = await enlarge(change("111", "222"));
    fireEvent.click(within(sheet).getByRole("radio", { name: "Swipe" }));
    expect(within(sheet).getByRole("slider")).toHaveFocus();
    expect(useReviewPrefs.getState().imageView).toBe("swipe");
    // A click elsewhere in the head leaves them there; the keyboard stays where it is.
    const actual = within(sheet).getByRole("button", { name: /^Actual size/ });
    actual.focus();
    fireEvent.click(actual, { detail: 1 });
    expect(within(sheet).getByRole("slider")).toHaveFocus();
    actual.focus();
    fireEvent.click(actual, { detail: 0 });
    expect(actual).toHaveFocus();
  });

  it("closes on Escape and on a click outside, not inside, and gives the focus back to the icon", async () => {
    known = { "111": big("111f"), "222": big("222f") };
    useReviewPrefs.setState({ imageView: "swipe" });
    const { sheet, icon } = await enlarge(change("111", "222"));
    expect(within(sheet).getByRole("slider")).toHaveFocus();
    fireEvent.click(within(sheet).getByRole("img", { name: "After: a.png" }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(icon).toHaveFocus();
    fireEvent.click(icon);
    fireEvent.click(screen.getByRole("dialog"));
    expect(screen.queryByRole("dialog")).toBeNull();
    // The card's images are still its own.
    expect(revoked).toHaveLength(0);
  });

  it("enlarges what the editor can't open: a deleted image, a version only git has", async () => {
    known = { "111": big("111f") };
    const { sheet } = await enlarge(change("111", null));
    expect(within(sheet).getByRole("img", { name: "Before: a.png" })).toBeInTheDocument();
    expect(within(sheet).queryByRole("radiogroup")).toBeNull();
    expect(within(sheet).queryByRole("button", { name: "Open in the editor" })).toBeNull();
  });

  it("keeps its images when a file added above pushes the card off screen, and gives them back once closed", async () => {
    let tell = (_: boolean) => {};
    vi.stubGlobal("IntersectionObserver", class {
      constructor(cb: (e: { isIntersecting: boolean }[]) => void) { tell = (isIntersecting) => cb([{ isIntersecting }]); }
      observe() { tell(true); }
      disconnect() {}
    });
    known = { "111": big("111f"), "222": big("222f") };
    const { sheet } = await enlarge(change("111", "222"));
    act(() => tell(false));
    expect(revoked).toHaveLength(0);
    expect(within(sheet).getAllByRole("img").map((img) => img.getAttribute("src"))).toEqual(["blob:1", "blob:2"]);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(revoked).toEqual(["blob:1", "blob:2"]);
  });

  it("while a changed file is read again, the focus stays inside; then the divider is back, in its place", async () => {
    known = { "111": big("111f"), "222": big("222f") };
    useReviewPrefs.setState({ imageView: "swipe" });
    const { card, sheet } = await enlarge(change("111", "222"));
    fireEvent.change(within(sheet).getByRole("slider"), { target: { value: "30" } });
    let answer = (_: FileVersion) => {};
    describeFileVersion.mockImplementation(() => new Promise((r) => { answer = r; }));
    card.rerender(<div data-diff-scroll>{body(change("111", "333"))}</div>);
    expect(within(sheet).queryByRole("slider")).toBeNull();
    expect(sheet).toHaveFocus();
    await waitFor(() => expect(describeFileVersion).toHaveBeenCalledTimes(3));
    await act(async () => answer(big("333f")));
    const slider = await within(sheet).findByRole("slider");
    expect(slider).toHaveValue("30");
    expect(slider).toHaveFocus();
  });

  it("opens the working copy in the editor, and leaves", async () => {
    known = { "222": big("222f") };
    const onOpen = vi.fn();
    const { sheet } = await enlarge(change(null, "222"), { onOpen });
    fireEvent.click(within(sheet).getByRole("button", { name: "Open in the editor" }));
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("at its actual size, one image pixel is one of the screen's; it is dragged, and both versions go together", async () => {
    vi.stubGlobal("devicePixelRatio", 2);
    known = { "111": big("111f"), "222": big("222f") };
    const { sheet } = await enlarge(change("111", "222"));
    const width = () => within(sheet).getByRole("img", { name: "After: a.png" }).parentElement!.style.width;
    expect(width()).toContain("--stage");
    fireEvent.click(within(sheet).getByRole("button", { name: /^Actual size/ }));
    expect(width()).toBe("1440px");
    const [one, other] = within(sheet).getAllByRole("group", { name: /actual size/ });
    // jsdom has no layout, so no scrollTo either.
    let captured: Element | null = null;
    const scrollable = (el: Element) => Object.assign(el, {
      scrollTo: (left: number, top: number) => { Object.assign(el, { scrollLeft: left, scrollTop: top }); fireEvent.scroll(el); },
      setPointerCapture: () => { captured = el; },
      hasPointerCapture: () => captured === el,
    });
    const pointer = (type: "pointerDown" | "pointerMove", el: Element, x: number, y: number) => {
      const e = createEvent[type](el);
      Object.defineProperties(e, { clientX: { value: x }, clientY: { value: y }, button: { value: 0 }, buttons: { value: 1 } });
      fireEvent(el, e);
    };
    scrollable(one);
    pointer("pointerDown", one, 600, 500);
    pointer("pointerMove", one, 450, 440);
    pointer("pointerMove", one, 300, 380);
    // As far as the hand went, and the other version with it.
    expect([one.scrollLeft, one.scrollTop, other.scrollLeft, other.scrollTop]).toEqual([300, 120, 300, 120]);
    // Let go, then pressed on the head and slid over the image: it stays.
    captured = null;
    pointer("pointerMove", one, 100, 100);
    expect(one.scrollLeft).toBe(300);
    // Over the swipe a drag is the divider's.
    fireEvent.click(within(sheet).getByRole("radio", { name: "Swipe" }));
    const room = within(sheet).getByRole("group", { name: /actual size/ });
    scrollable(room);
    const slider = within(sheet).getByRole("slider");
    expect(within(sheet).getByRole("button", { name: "Actual size: scroll to move around" })).toBeInTheDocument();
    pointer("pointerDown", slider, 600, 500);
    pointer("pointerMove", slider, 300, 500);
    expect(room.scrollLeft).toBe(0);
  });
});

describe("BinaryBody: any other binary", () => {
  it("is one line: its kind and its size, old → new", async () => {
    const zip = (size: number) => png("z", { kind: "ZIP archive", preview: "none", mime: null, width: null, height: null, size });
    known = { "111": zip(1024), "222": zip(5120) };
    render(body(change("111", "222", "a.zip")));
    await waitFor(() => expect(summary()).toHaveTextContent("ZIP archive1.0 KB → 5.0 KB"));
    expect(screen.queryByTestId("review-image-stage")).toBeNull();
    expect(fileVersionImage).not.toHaveBeenCalled();
  });

  it("says so when the file moved on, or couldn't be read", async () => {
    known = {};
    const { rerender } = render(body(change(null, "222", "a.zip")));
    await waitFor(() => expect(summary()).toHaveTextContent("The file on disk isn't the version in this diff."));
    describeFileVersion.mockRejectedValue(new Error("refused"));
    rerender(body(change(null, "333", "a.zip")));
    await waitFor(() => expect(summary()).toHaveTextContent("This version couldn't be read."));
  });
});

describe("BinaryBody: what is read, and what is let go", () => {
  it("a file put back as the diff read it is shown again", async () => {
    vi.useFakeTimers();
    try {
      render(body(change(null, "222")));
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(summary()).toHaveTextContent("The file on disk isn't the version in this diff.");
      expect(describeFileVersion).toHaveBeenCalledTimes(1);
      known = { "222": png("222f") };
      await act(() => vi.advanceTimersByTimeAsync(4000));
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(screen.getByRole("img", { name: "After: a.png" })).toBeInTheDocument();
      // Found: it is not asked again.
      await act(() => vi.advanceTimersByTimeAsync(20000));
      expect(describeFileVersion).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a version that changes while the card is open is never shown as the one before", async () => {
    known = { "111": png("111f"), "222": png("222f"), "333": png("333f", { width: 7, height: 7 }) };
    const { rerender } = render(body(change("111", "222")));
    await screen.findByRole("img", { name: "After: a.png" });
    let answer = (_: FileVersion) => {};
    describeFileVersion.mockImplementation(() => new Promise((r) => { answer = r; }));
    rerender(body(change("111", "333")));
    expect(screen.queryByRole("img", { name: "After: a.png" })).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("Reading this file…");
    // The old side didn't change: it isn't read again. The new one's URL is gone.
    expect(screen.getByRole("img", { name: "Before: a.png" })).toBeInTheDocument();
    expect(revoked).toHaveLength(1);
    await waitFor(() => expect(describeFileVersion).toHaveBeenLastCalledWith("/ws", { path: "a.png", id: "333", onDisk: true }));
    await act(async () => answer(known["333"]!));
    await screen.findByRole("img", { name: "After: a.png" });
    expect(summary()).toHaveTextContent("100 × 50 → 7 × 7");
  });

  it("reads nothing while folded, and lets go of the images when it folds", async () => {
    known = { "111": png("111f"), "222": png("222f") };
    const c = change("111", "222");
    const { rerender } = render(body(c, { collapsed: true }));
    await act(async () => {});
    expect(describeFileVersion).not.toHaveBeenCalled();
    rerender(body(c));
    await screen.findByRole("img", { name: "After: a.png" });
    expect(created).toHaveLength(2);
    rerender(body(c, { collapsed: true }));
    expect(revoked).toHaveLength(2);
  });

  it("two hundred cards read only the ones near the screen, and hold only those", async () => {
    const seen: { el: Element; tell: (near: boolean) => void; root: unknown }[] = [];
    vi.stubGlobal("IntersectionObserver", class {
      constructor(private cb: (e: { isIntersecting: boolean }[]) => void, private opts: { root: unknown }) {}
      observe(el: Element) { seen.push({ el, root: this.opts.root, tell: (isIntersecting) => this.cb([{ isIntersecting }]) }); }
      disconnect() {}
    });
    known = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`${i}`, png(`f${i}`)]));
    render(<div data-diff-scroll>{Array.from({ length: 200 }, (_, i) => <div key={i}>{body(change(null, `${i}`))}</div>)}</div>);
    await act(async () => {});
    expect(describeFileVersion).not.toHaveBeenCalled();
    // None of them speaks while it waits off screen.
    expect(screen.queryAllByRole("status")).toHaveLength(0);
    expect(seen[0].root).toBe(document.querySelector("[data-diff-scroll]"));
    act(() => seen.slice(0, 3).forEach((s) => s.tell(true)));
    expect(screen.getAllByRole("status")).toHaveLength(3);
    await waitFor(() => expect(screen.getAllByRole("img")).toHaveLength(3));
    expect(created).toHaveLength(3);
    // Scrolled past: their bytes go, what was learned of them stays, and so
    // does the room they take.
    act(() => seen.slice(0, 3).forEach((s) => s.tell(false)));
    expect(revoked).toHaveLength(3);
    expect(screen.queryAllByRole("img")).toHaveLength(0);
    expect(seen[0].el.querySelector('[data-testid="review-image-stage"]')).not.toBeNull();
    act(() => seen[0].tell(true));
    await screen.findByRole("img");
    expect(describeFileVersion).toHaveBeenCalledTimes(3);
  });

  it("an image that arrives after its card is gone makes no URL", async () => {
    known = { "222": png("222f") };
    let arrive = (_: ArrayBuffer) => {};
    fileVersionImage.mockImplementation(() => new Promise((r) => { arrive = r; }));
    const { unmount } = render(body(change(null, "222")));
    await waitFor(() => expect(fileVersionImage).toHaveBeenCalled());
    unmount();
    await act(async () => arrive(new ArrayBuffer(4)));
    expect(created).toHaveLength(0);
  });
});
