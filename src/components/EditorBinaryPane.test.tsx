import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const revealInFinder = vi.fn();
const openFileInSystem = vi.fn();
const describeFileVersion = vi.fn();
const fileVersionImage = vi.fn();
vi.mock("../lib/ipc", () => ({
  ipc: {
    revealInFinder: (...a: unknown[]) => revealInFinder(...a),
    openFileInSystem: (...a: unknown[]) => openFileInSystem(...a),
    describeFileVersion: (...a: unknown[]) => describeFileVersion(...a),
    fileVersionImage: (...a: unknown[]) => fileVersionImage(...a),
  },
}));

import { EditorBinaryPane } from "./EditorBinaryPane";

const at = { mtime: 1, workspacePath: "/repo" };
const file = { id: "f1", size: 2048, kind: "PNG image", lfs: false, preview: "image", mime: "image/png", width: 40, height: 30 };
const other = { ...file, kind: "Java web archive", preview: "none", mime: null, width: null, height: null };

beforeEach(() => {
  vi.clearAllMocks();
  describeFileVersion.mockResolvedValue(other);
  fileVersionImage.mockResolvedValue(new ArrayBuffer(4));
  URL.createObjectURL = vi.fn(() => "blob:1") as typeof URL.createObjectURL;
  URL.revokeObjectURL = vi.fn();
});

describe("EditorBinaryPane", () => {
  it("shows the file name, what it is, its size and a binary message", async () => {
    render(<EditorBinaryPane path="/repo/app.war" size={2 * 1024 * 1024} reason="binary" {...at} />);
    expect(screen.getByText("app.war")).toBeInTheDocument();
    expect(screen.getByText("2.0 MB")).toBeInTheDocument();
    expect(await screen.findByText(/can't be edited as text/i)).toBeInTheDocument();
    expect(screen.getByText("Java web archive")).toBeInTheDocument();
  });

  it("shows an image as it is on disk, and reads it again when it changes (#1890)", async () => {
    describeFileVersion.mockResolvedValue(file);
    const pane = (mtime: number) => <EditorBinaryPane path="/repo/a.png" size={2048} reason="binary" workspacePath="/repo" mtime={mtime} />;
    const { rerender } = render(pane(1));
    // Never a flash of "can't be edited" on the way.
    expect(screen.queryByText(/can't be edited/)).toBeNull();
    expect(await screen.findByRole("img", { name: "a.png" })).toHaveAttribute("src", "blob:1");
    expect(screen.getByText("40 × 30")).toBeInTheDocument();
    expect(screen.queryByText(/can't be edited|Binary/)).toBeNull();
    expect(describeFileVersion).toHaveBeenCalledWith("/repo", { path: "/repo/a.png", id: null, onDisk: true });
    expect(fileVersionImage).toHaveBeenCalledWith("/repo", { path: "/repo/a.png", id: "f1", onDisk: true });
    describeFileVersion.mockResolvedValue({ ...file, id: "f2", width: 80 });
    rerender(pane(2));
    expect(await screen.findByText("80 × 30")).toBeInTheDocument();
  });

  it("falls back to the message for an image it can't decode, one too large, or one outside the workspace", async () => {
    describeFileVersion.mockResolvedValue({ ...file, kind: "HEIC image" });
    const first = render(<EditorBinaryPane path="/repo/a.heic" size={10} reason="binary" {...at} />);
    fireEvent.error(await screen.findByRole("img", { name: "a.heic" }));
    expect(screen.getByText("This Mac can't show this HEIC image.")).toBeInTheDocument();
    first.unmount();
    describeFileVersion.mockResolvedValue({ ...file, preview: "tooManyPixels", width: 60000, height: 60000 });
    const second = render(<EditorBinaryPane path="/repo/a.png" size={10} reason="binary" {...at} />);
    expect(await screen.findByText("Too large to preview (60000 × 60000).")).toBeInTheDocument();
    second.unmount();
    describeFileVersion.mockRejectedValue(new Error("refusing to touch a path outside the workspace"));
    render(<EditorBinaryPane path="/elsewhere/a.png" size={10} reason="binary" {...at} />);
    expect(await screen.findByText(/can't be edited as text/i)).toBeInTheDocument();
  });

  it("shows an encoding message for unsupportedEncoding", async () => {
    render(<EditorBinaryPane path="/repo/x.dat" size={10} reason="unsupportedEncoding" {...at} />);
    expect(await screen.findByText(/unsupported text encoding/i)).toBeInTheDocument();
  });

  it("names the pane in the label voice and casts its two actions as ghost buttons (#1352)", async () => {
    render(<EditorBinaryPane path="/repo/app.war" size={10} reason="binary" {...at} />);
    const label = await screen.findByText("Binary");
    expect(label).toHaveClass("octo-label");
    expect(label.className).not.toMatch(/brass|font-mono/);
    for (const name of [/reveal in finder/i, /open in system/i]) {
      const b = screen.getByRole("button", { name });
      expect(b).toHaveAttribute("data-variant", "ghost");
      // At rest: the focus ring's brass is the one ring every control has.
      const atRest = b.className.split(/\s+/).filter((c) => !c.startsWith("focus-visible:")).join(" ");
      expect(atRest).not.toMatch(/brass|uppercase|font-mono/);
    }
  });

  it("reveals in Finder and opens in system with the path", async () => {
    render(<EditorBinaryPane path="/repo/app.war" size={10} reason="binary" {...at} />);
    await userEvent.click(screen.getByRole("button", { name: /reveal in finder/i }));
    expect(revealInFinder).toHaveBeenCalledWith("/repo/app.war");
    await userEvent.click(screen.getByRole("button", { name: /open in system/i }));
    expect(openFileInSystem).toHaveBeenCalledWith("/repo/app.war");
  });
});
