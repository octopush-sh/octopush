import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({ save: vi.fn(), toast: vi.fn() }));
vi.mock("./ipc", () => ({ ipc: { saveRunAttestation: h.save } }));
vi.mock("../components/Toasts", () => ({ pushToast: h.toast }));

const { canExportProvenance, exportRunProvenance } = await import("./provenance");

const detail = (status: string, provenanceSubjects?: number) =>
  ({ run: { id: "r1", status }, stages: [], provenanceSubjects }) as any;

describe("canExportProvenance (#1425)", () => {
  it("needs a settled run and at least one commit to name", () => {
    expect(canExportProvenance(undefined)).toBe(false);
    expect(canExportProvenance({ run: null, stages: [] } as any)).toBe(false);
    for (const status of ["draft", "running", "paused"]) expect(canExportProvenance(detail(status, 3))).toBe(false);
    for (const status of ["completed", "aborted", "failed"]) {
      expect(canExportProvenance(detail(status, 1))).toBe(true);
      expect(canExportProvenance(detail(status, 0))).toBe(false);
      // An older backend that doesn't say: not offered.
      expect(canExportProvenance(detail(status))).toBe(false);
    }
  });
});

describe("exportRunProvenance", () => {
  beforeEach(() => {
    h.save.mockReset();
    h.toast.mockReset();
  });

  it("names the saved file", async () => {
    h.save.mockResolvedValue("/tmp/octopush-run-r1.intoto.json");
    await exportRunProvenance("r1");
    expect(h.save).toHaveBeenCalledWith("r1");
    expect(h.toast).toHaveBeenCalledWith({ level: "success", title: "Provenance saved", body: "/tmp/octopush-run-r1.intoto.json" });
  });

  it("says nothing when the dialog is cancelled", async () => {
    h.save.mockResolvedValue(null);
    await exportRunProvenance("r1");
    expect(h.toast).not.toHaveBeenCalled();
  });

  it("ignores a second click while the save dialog is open", async () => {
    let close: (path: string | null) => void = () => {};
    h.save.mockReturnValue(new Promise<string | null>((resolve) => (close = resolve)));
    const first = exportRunProvenance("r1");
    await exportRunProvenance("r1");
    expect(h.save).toHaveBeenCalledTimes(1);
    close("/tmp/a.intoto.json");
    await first;
    // Once it closed, the next click opens it again.
    h.save.mockResolvedValue(null);
    await exportRunProvenance("r1");
    expect(h.save).toHaveBeenCalledTimes(2);
  });

  it("shows the refusal whole, without the error kind (#1898)", async () => {
    h.save.mockRejectedValue("other: This run's stages made no commits, so a provenance statement has nothing to name.\nmore");
    await exportRunProvenance("r1");
    expect(h.toast).toHaveBeenCalledWith({
      level: "error",
      title: "Couldn't export the provenance",
      body: "This run's stages made no commits, so a provenance statement has nothing to name.\nmore",
    });
  });
});
