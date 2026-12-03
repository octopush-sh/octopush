import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("../lib/ipc", () => ({
  ipc: { aiComplete: vi.fn(), listProviders: vi.fn(), listModels: vi.fn(), suggestModel: vi.fn(), reviewRubric: vi.fn() },
}));
vi.mock("../components/Toasts", () => ({ pushToast: vi.fn() }));
import { ipc } from "../lib/ipc";
import { pushToast } from "../components/Toasts";
import { useAiReview, diffHash, reconcileAiReviewModels, _resetReconcileForTests } from "./aiReviewStore";
import { _resetHelperModelsForTests } from "../lib/helperModels";

const okJson = JSON.stringify({ summary: "s", findings: [{ severity: "high", category: "bug", title: "t", detail: "d", file: "a.ts", line: 3 }] });

beforeEach(() => {
  localStorage.clear();
  useAiReview.setState({ models: {}, reviews: {}, runGen: {} });
  (ipc.aiComplete as any).mockReset();
  (ipc.listModels as any).mockReset().mockRejectedValue(new Error("no backend"));
  (ipc.suggestModel as any).mockReset().mockRejectedValue(new Error("no backend"));
  (ipc.reviewRubric as any).mockReset().mockResolvedValue(null);
  _resetHelperModelsForTests();
});

describe("aiReviewStore", () => {
  it("defaults the model to the current review tier per workspace", () => {
    expect(useAiReview.getState().modelFor("w1")).toBe("claude-sonnet-5-5");
  });
  it("an unpicked workspace reviews with the builtin tag lookup's model", async () => {
    (ipc.suggestModel as any).mockResolvedValue({ modelId: "claude-sonnet-9", provider: "anthropic", reason: "", estimatedCostTier: "medium" });
    (ipc.aiComplete as any).mockResolvedValue({ text: okJson, inputTokens: 1, outputTokens: 1, costUsd: 0 });
    await useAiReview.getState().run("w1", "DIFF");
    expect((ipc.aiComplete as any).mock.calls[0][0]).toBe("claude-sonnet-9");
    expect(ipc.suggestModel).toHaveBeenCalledWith("code_review");
    expect(useAiReview.getState().modelFor("w1")).toBe("claude-sonnet-9");
  });
  it("a picked model is used as is", async () => {
    (ipc.aiComplete as any).mockResolvedValue({ text: okJson, inputTokens: 1, outputTokens: 1, costUsd: 0 });
    useAiReview.getState().setModel("w1", "claude-opus-5-5");
    await useAiReview.getState().run("w1", "DIFF");
    expect((ipc.aiComplete as any).mock.calls[0][0]).toBe("claude-opus-5-5");
    expect(ipc.suggestModel).not.toHaveBeenCalled();
  });
  it("setModel persists per workspace", () => {
    useAiReview.getState().setModel("w1", "claude-opus-4-6");
    expect(useAiReview.getState().modelFor("w1")).toBe("claude-opus-4-6");
    expect(localStorage.getItem("octo-ai-review")).toContain("claude-opus-4-6");
  });
  it("run goes running → done and stamps the diff hash", async () => {
    (ipc.aiComplete as any).mockResolvedValue({ text: okJson, inputTokens: 1, outputTokens: 1, costUsd: 0 });
    const p = useAiReview.getState().run("w1", "DIFF");
    expect(useAiReview.getState().reviewFor("w1").status).toBe("running");
    await p;
    const r = useAiReview.getState().reviewFor("w1");
    expect(r.status).toBe("done");
    expect(r.result?.findings).toHaveLength(1);
    expect(r.diffHash).toBe(diffHash("DIFF"));
  });
  it("run attributes the spend to the workspace and requests guaranteed-shape JSON", async () => {
    (ipc.aiComplete as any).mockResolvedValue({ text: okJson, inputTokens: 1, outputTokens: 1, costUsd: 0 });
    await useAiReview.getState().run("w1", "DIFF");
    const opts = (ipc.aiComplete as any).mock.calls[0][3];
    expect(opts).toMatchObject({ workspaceId: "w1" });
    expect(opts.jsonSchema).toMatchObject({ type: "object", required: ["summary", "findings"] });
  });
  it("follows the default branch's REVIEW.md and keeps it with the result (#1361)", async () => {
    const rubric = { text: "Flag every unwrap.\n", ref: "main", sha: "abc1234def", editedInWorkspace: true, truncated: false };
    (ipc.reviewRubric as any).mockResolvedValue(rubric);
    (ipc.aiComplete as any).mockResolvedValue({ text: okJson, inputTokens: 1, outputTokens: 1, costUsd: 0 });
    await useAiReview.getState().run("w1", "DIFF");
    expect(ipc.reviewRubric).toHaveBeenCalledWith("w1");
    const [, system, prompt] = (ipc.aiComplete as any).mock.calls[0];
    expect(system).not.toContain("Flag every unwrap.");
    expect(prompt).toContain("===== BEGIN REVIEW.md =====\nFlag every unwrap.\n===== END REVIEW.md =====");
    expect(useAiReview.getState().reviewFor("w1").rubric).toEqual(rubric);
  });
  it("a rubric that can't be read leaves the review without one", async () => {
    (ipc.reviewRubric as any).mockRejectedValue(new Error("no repo"));
    (ipc.aiComplete as any).mockResolvedValue({ text: okJson, inputTokens: 1, outputTokens: 1, costUsd: 0 });
    await useAiReview.getState().run("w1", "DIFF");
    expect((ipc.aiComplete as any).mock.calls[0][2]).not.toContain("REVIEW.md");
    const r = useAiReview.getState().reviewFor("w1");
    expect(r.status).toBe("done");
    expect(r.rubric).toBeNull();
  });
  it("run sets error on ipc failure", async () => {
    (ipc.aiComplete as any).mockRejectedValue(new Error("no key"));
    await useAiReview.getState().run("w1", "DIFF");
    const r = useAiReview.getState().reviewFor("w1");
    expect(r.status).toBe("error");
    expect(r.error).toContain("no key");
  });
  describe("partial diffs (#943)", () => {
    const file = (name: string, kb: number) =>
      `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -0,0 +1 @@\n` + `+${"x".repeat(99)}\n`.repeat(kb * 10);

    it("a small diff goes as is and the result is not partial", async () => {
      (ipc.listModels as any).mockResolvedValue([{ provider: "anthropic", model: { id: "claude-opus-5-5", maxContext: 200_000 } }]);
      (ipc.aiComplete as any).mockResolvedValue({ text: okJson, inputTokens: 1, outputTokens: 1, costUsd: 0 });
      useAiReview.getState().setModel("w1", "claude-opus-5-5");
      const diff = file("a.ts", 1);
      await useAiReview.getState().run("w1", diff);
      expect((ipc.aiComplete as any).mock.calls[0][2]).toBe(`Here is the unified diff to review:\n\n${diff}`);
      expect(useAiReview.getState().reviewFor("w1").partial).toBeNull();
    });

    it("fits a diff over the model's window and records the files left out", async () => {
      (ipc.listModels as any).mockResolvedValue([{ provider: "x", model: { id: "small-32k", maxContext: 32_000 } }]);
      (ipc.aiComplete as any).mockResolvedValue({ text: okJson, inputTokens: 1, outputTokens: 1, costUsd: 0 });
      useAiReview.getState().setModel("w1", "small-32k");
      const diff = file("a.ts", 20) + file("b.ts", 20) + file("c.ts", 20) + file("d.ts", 20);
      await useAiReview.getState().run("w1", diff);
      const prompt = (ipc.aiComplete as any).mock.calls[0][2] as string;
      expect(prompt).toContain("PARTIAL");
      expect(prompt).toContain("diff --git a/a.ts b/a.ts");
      expect(prompt).not.toContain("diff --git a/d.ts b/d.ts");
      const r = useAiReview.getState().reviewFor("w1");
      expect(r.partial).toMatchObject({ totalFiles: 4 });
      expect(r.partial!.readFiles + r.partial!.omitted.length).toBe(4);
      expect(r.partial!.omitted).toContain("d.ts");
      expect(r.diffHash).toBe(diffHash(diff)); // stale check still keys on the whole diff
    });

    it("flags a diff the 1 MiB cap cut, even when the catalog is unreadable", async () => {
      (ipc.aiComplete as any).mockResolvedValue({ text: okJson, inputTokens: 1, outputTokens: 1, costUsd: 0 });
      const diff = file("a.ts", 1) + "\n... diff truncated (too large to display fully) ...\n";
      await useAiReview.getState().run("w1", diff);
      const prompt = (ipc.aiComplete as any).mock.calls[0][2] as string;
      expect(prompt).toContain("PARTIAL");
      expect(prompt).not.toContain("diff truncated (too large");
      expect(useAiReview.getState().reviewFor("w1").partial).toEqual({ readFiles: 1, totalFiles: null, omitted: [], cutFile: null });
    });

    it("fails before the call when the model's window is smaller than the reserves", async () => {
      (ipc.listModels as any).mockResolvedValue([{ provider: "x", model: { id: "tiny-8k", maxContext: 8_000 } }]);
      useAiReview.getState().setModel("w1", "tiny-8k");
      await useAiReview.getState().run("w1", file("a.ts", 1));
      expect(ipc.aiComplete).not.toHaveBeenCalled();
      const r = useAiReview.getState().reviewFor("w1");
      expect(r.status).toBe("error");
      expect(r.error).toBe("This model's context window is too small to review this change.");
      expect(r.partial).toBeNull();
    });
  });
  it("diffHash changes with the diff (freshness)", () => {
    expect(diffHash("a")).not.toBe(diffHash("b"));
  });
  describe("persisted-model reconciliation", () => {
    const catalog = [
      { name: "anthropic", enabled: true, models: [{ id: "claude-sonnet-4-6" }, { id: "claude-opus-4-6" }] },
      { name: "old-corp", enabled: false, models: [{ id: "disabled-model" }] },
    ];
    beforeEach(() => {
      _resetReconcileForTests();
      (ipc.listProviders as any).mockReset().mockResolvedValue(catalog);
      (pushToast as any).mockReset();
    });

    it("retired ids fall back to the default with a one-time info toast", async () => {
      useAiReview.setState({ models: { w1: "claude-3-retired", w2: "claude-opus-4-6" } });
      await reconcileAiReviewModels();
      expect(useAiReview.getState().models).toEqual({ w2: "claude-opus-4-6" }); // the default isn't pinned
      expect(useAiReview.getState().modelFor("w1")).toBe("claude-sonnet-5-5");
      expect(useAiReview.getState().modelFor("w2")).toBe("claude-opus-4-6"); // valid id untouched
      expect(pushToast).toHaveBeenCalledTimes(1);
      expect((pushToast as any).mock.calls[0][0]).toMatchObject({ level: "info" });
      expect((pushToast as any).mock.calls[0][0].body).toContain("claude-3-retired");
      expect((pushToast as any).mock.calls[0][0].body).toContain("using claude-sonnet-5-5");
    });

    it("models from disabled providers are treated as retired", async () => {
      useAiReview.setState({ models: { w1: "disabled-model" } });
      await reconcileAiReviewModels();
      expect(useAiReview.getState().modelFor("w1")).toBe("claude-sonnet-5-5");
    });

    it("runs once per session and never fetches when nothing is persisted", async () => {
      useAiReview.setState({ models: {} });
      await reconcileAiReviewModels();
      expect(ipc.listProviders).not.toHaveBeenCalled();
      useAiReview.setState({ models: { w1: "claude-3-retired" } });
      await reconcileAiReviewModels(); // second call — guard already latched
      expect(ipc.listProviders).not.toHaveBeenCalled();
      expect(pushToast).not.toHaveBeenCalled();
    });

    it("is quiet when every persisted id is still in the catalog", async () => {
      useAiReview.setState({ models: { w1: "claude-opus-4-6" } });
      await reconcileAiReviewModels();
      expect(useAiReview.getState().modelFor("w1")).toBe("claude-opus-4-6");
      expect(pushToast).not.toHaveBeenCalled();
    });

    it("a catalog failure re-arms the guard for a later retry", async () => {
      (ipc.listProviders as any).mockRejectedValueOnce(new Error("ipc down"));
      useAiReview.setState({ models: { w1: "claude-3-retired" } });
      await reconcileAiReviewModels();
      expect(useAiReview.getState().modelFor("w1")).toBe("claude-3-retired"); // untouched
      await reconcileAiReviewModels(); // retry succeeds
      expect(useAiReview.getState().modelFor("w1")).toBe("claude-sonnet-5-5");
    });
  });

  it("a stale run does not overwrite a newer run's result", async () => {
    const stale = JSON.stringify({ summary: "stale", findings: [] });
    const fresh = JSON.stringify({ summary: "fresh", findings: [] });
    let releaseStale!: (v: any) => void;
    const stalePromise = new Promise((res) => { releaseStale = res; });
    (ipc.aiComplete as any)
      .mockReturnValueOnce(stalePromise)                                   // first (stale) run — held open
      .mockResolvedValueOnce({ text: fresh, inputTokens: 1, outputTokens: 1, costUsd: 0 }); // second (fresh) run
    const p1 = useAiReview.getState().run("w1", "DIFF_A"); // gen 1, pending
    await useAiReview.getState().run("w1", "DIFF_B");      // gen 2, resolves and writes "fresh"
    expect(useAiReview.getState().reviewFor("w1").result?.summary).toBe("fresh");
    releaseStale({ text: stale, inputTokens: 1, outputTokens: 1, costUsd: 0 }); // stale resolves last
    await p1;
    expect(useAiReview.getState().reviewFor("w1").result?.summary).toBe("fresh"); // not overwritten
  });
});
