import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, fireEvent, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { branchFloorChars, BRANCH_FLOOR_CH, ContextHeader, outsideLine, SHIPS_NOTHING_TITLE } from "./ContextHeader";
import { useWorkspaceListenersStore } from "../stores/workspaceListenersStore";
import { MidTruncate } from "./primitives/MidTruncate";
import { useIssuesStore } from "../stores/issuesStore";
import { useParentIssuesStore } from "../stores/parentIssuesStore";
import { useStartedFromStore } from "../stores/startedFromStore";
import { useStackStore } from "../stores/stackStore";
import { usePrStore } from "../stores/prStore";
import { ipc } from "../lib/ipc";
import type { Pr, Workspace } from "../lib/types";

/** The real stylesheet. Vitest blanks every CSS module (`?raw` included), so
 *  read the file itself (Vitest runs from the repo root; jsdom's `URL` can't
 *  carry a file: URL). The app ships no @types/node, hence the expect-error. */
async function readStylesCss(): Promise<string> {
  // @ts-expect-error node:fs is untyped in this project
  const fs = await import("node:fs");
  return fs.readFileSync("src/styles.css", "utf8");
}

// Stub ipc so getIssue + openFileInSystem resolve without hitting Tauri
vi.mock("../lib/ipc", () => ({
  ipc: {
    getIssue: vi.fn().mockResolvedValue(null),
    openFileInSystem: vi.fn().mockResolvedValue(undefined),
    workspacePorts: vi.fn().mockResolvedValue(null),
    getStartedFrom: vi.fn().mockResolvedValue(null),
    retargetPullRequest: vi.fn().mockResolvedValue(undefined),
  },
}));

const copyMock = vi.fn().mockResolvedValue(true);
vi.mock("../lib/clipboard", () => ({ copyToClipboard: (...args: unknown[]) => copyMock(...args) }));

const baseProps = {};

beforeEach(() => {
  useIssuesStore.setState({ issues: null, loading: false, error: null });
  useParentIssuesStore.setState({ parents: {}, loading: {} });
  copyMock.mockClear();
});

function makeWorkspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: "w1",
    projectId: "p1",
    name: "ws",
    task: "",
    branch: "feat/PROJ-123-login",
    worktreePath: null,
    setupScript: "",
    status: "active",
    createdAt: "",
    lastActive: "",
    glyph: null,
    tint: null,
    testCommand: null,
    linkedIssueKey: null,
    fromBranch: null,
    ...overrides,
  };
}

function renderHeader(props: {
  workspace: Workspace;
  issueTrackerConfigured?: boolean;
  jiraProjectKey?: string | null;
  pr?: Pr | null;
  onOpenPr?: (url: string) => void;
  openPr?: Pr | null; // legacy alias → forwarded as pr
}) {
  const prProp = props.pr ?? props.openPr ?? null;
  return render(
    <ContextHeader
      {...baseProps}
      workspaceName={props.workspace.name}
      branch={props.workspace.branch}
      gitStatus={null}
      workspace={props.workspace}
      issueTrackerConfigured={props.issueTrackerConfigured ?? false}
      jiraProjectKey={props.jiraProjectKey ?? null}
      pr={prProp}
      onOpenPr={props.onOpenPr}
    />,
  );
}

describe("branchFloorChars — the branch value's readable minimum", () => {
  it("is 8ch, or the whole branch when shorter, for a branch shown whole", () => {
    expect(BRANCH_FLOOR_CH).toBe(8);
    expect(branchFloorChars("main")).toBe(4);
    expect(branchFloorChars("fix-nav-a")).toBe(8);
    // 16 characters: still whole (MidTruncate splits past tail + 4).
    expect(branchFloorChars("feat/abcdefghijk")).toBe(8);
  });

  it("is the pinned tail, a head character and the ellipsis for a split branch", () => {
    // 17 characters: MidTruncate pins the last 12, so 8ch would cut the tail.
    expect(branchFloorChars("feat/abcdefghijkl")).toBe(14);
    expect(branchFloorChars("feat/checkout-webhooks-retry-with-exponential-backoff")).toBe(14);
  });
});

describe("ContextHeader", () => {
  it("renders the workspace name", () => {
    render(
      <ContextHeader
        {...baseProps}
        workspaceName="auth-refactor"
        branch="feat/auth"
        gitStatus={null}
      />,
    );
    expect(screen.getByText("auth-refactor")).toBeInTheDocument();
  });

  it("shows the mission's sandbox toggle in the eyebrow: Shield on, ShieldOff off (#1230)", () => {
    const header = (exec: string, git = "worktree") => (
      <ContextHeader {...baseProps} workspaceName="X" branch="feat/x" gitStatus={null} missionIntent="build" missionId="m1" missionExecIsolation={exec} missionGitIsolation={git} />
    );
    const { rerender } = render(header("sandbox"));
    expect(screen.getByRole("button", { name: "Sandbox on" })).toHaveAttribute("data-tour", "header-sandbox");
    rerender(header("none"));
    expect(screen.getByRole("button", { name: "Sandbox off" })).toBeInTheDocument();
    // A read-only mission forces it on, whatever its Execution axis says.
    rerender(header("none", "readonly"));
    expect(screen.getByRole("button", { name: "Sandbox on" })).toHaveAttribute("aria-disabled", "true");
  });

  it("shows the workspace's port range in the eyebrow and the provenance popover (#1219)", async () => {
    vi.mocked(ipc.workspacePorts).mockResolvedValueOnce({ base: 40020, count: 10 });
    renderHeader({ workspace: makeWorkspace({ id: "w-ports" }) });
    const chip = await waitFor(() => {
      const el = document.querySelector('[data-tour="header-ports"]');
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(vi.mocked(ipc.workspacePorts)).toHaveBeenCalledWith("w-ports");
    expect(chip).toHaveTextContent("40020–40029");
    expect(chip.getAttribute("title")).toContain("OCTOPUSH_PORT=40020");
    expect(document.getElementById("octo-branch-provenance")).toHaveTextContent("Ports40020–40029");
  });

  it("shows no port range without a workspace or when none is given", async () => {
    vi.mocked(ipc.workspacePorts).mockClear();
    render(<ContextHeader {...baseProps} workspaceName="X" branch="feat/x" gitStatus={null} />);
    expect(vi.mocked(ipc.workspacePorts)).not.toHaveBeenCalled();
    renderHeader({ workspace: makeWorkspace({ id: "w-none" }) });
    await waitFor(() => expect(vi.mocked(ipc.workspacePorts)).toHaveBeenCalledWith("w-none"));
    expect(document.querySelector('[data-tour="header-ports"]')).toBeNull();
  });

  describe("what the workspace serves (#1599)", () => {
    afterEach(() => useWorkspaceListenersStore.setState({ byWs: {} }));

    const serve = (id: string, ports: [number, boolean][]) =>
      useWorkspaceListenersStore.setState({
        byWs: { [id]: ports.map(([port, inBlock]) => ({ port, pid: port, process: "node", inBlock, terminal: null })) },
      });

    it("lists each in-block listener as a link after the range, which opens it in the browser", async () => {
      vi.mocked(ipc.workspacePorts).mockResolvedValueOnce({ base: 40020, count: 10 });
      vi.mocked(ipc.openFileInSystem).mockClear();
      serve("w-serving", [[40021, true], [40023, true]]);
      renderHeader({ workspace: makeWorkspace({ id: "w-serving" }) });
      const serving = await waitFor(() => {
        const el = document.querySelector('[data-tour="header-ports-serving"]');
        expect(el).not.toBeNull();
        return el as HTMLElement;
      });
      expect(serving).toHaveClass("octo-fade-in");
      expect(serving).toHaveTextContent(":40021:40023");
      const link = screen.getByRole("button", { name: "Open http://localhost:40021 in your browser" });
      expect(link).toHaveAttribute("title", "Open http://localhost:40021 in your browser");
      expect(document.getElementById("octo-branch-provenance")).toHaveTextContent("40020–40029:40021:40023");
      expect(screen.queryByText(/outside this workspace's ports/)).toBeNull();
      fireEvent.click(link);
      expect(vi.mocked(ipc.openFileInSystem)).toHaveBeenCalledWith("http://localhost:40021");
    });

    it("warns, in one line, about listeners outside the block", async () => {
      vi.mocked(ipc.workspacePorts).mockResolvedValueOnce({ base: 40020, count: 10 });
      serve("w-outside", [[3000, false], [40021, true]]);
      renderHeader({ workspace: makeWorkspace({ id: "w-outside" }) });
      const line = await screen.findByText(
        "Serving on :3000, outside this workspace's ports 40020–40029. Another workspace may collide.",
      );
      expect(line).toHaveClass("text-octo-warning", "octo-fade-in");
      expect(screen.queryByRole("button", { name: /localhost:3000/ })).toBeNull();
      expect(screen.getByRole("button", { name: /localhost:40021/ })).toBeInTheDocument();
    });

    it("points the tour at the warning when nothing serves in the block", async () => {
      vi.mocked(ipc.workspacePorts).mockResolvedValueOnce({ base: 40020, count: 10 });
      serve("w-only-outside", [[3000, false], [8080, false]]);
      renderHeader({ workspace: makeWorkspace({ id: "w-only-outside" }) });
      const line = await screen.findByText(/^Serving on :3000 and :8080, outside/);
      expect(line).toHaveAttribute("data-tour", "header-ports-serving");
    });

    it("shows nothing more while it serves nothing", async () => {
      vi.mocked(ipc.workspacePorts).mockResolvedValueOnce({ base: 40020, count: 10 });
      renderHeader({ workspace: makeWorkspace({ id: "w-quiet" }) });
      await waitFor(() => expect(document.querySelector('[data-tour="header-ports"]')).not.toBeNull());
      expect(document.querySelector('[data-tour="header-ports-serving"]')).toBeNull();
    });
  });

  it("words the outside line for one, two and three ports", () => {
    expect(outsideLine([3000], "40020–40029")).toBe(
      "Serving on :3000, outside this workspace's ports 40020–40029. Another workspace may collide.",
    );
    expect(outsideLine([3000, 8080], "40020–40029")).toMatch(/^Serving on :3000 and :8080, outside/);
    expect(outsideLine([3000, 5173, 8080], "40020–40029")).toMatch(/^Serving on :3000, :5173 and :8080, outside/);
  });

  it("shows no sandbox toggle without a mission", () => {
    render(<ContextHeader {...baseProps} workspaceName="X" branch="feat/x" gitStatus={null} missionExecIsolation="sandbox" />);
    expect(screen.queryByRole("button", { name: /^Sandbox/ })).not.toBeInTheDocument();
  });

  it("shows the test intent and the ship-nothing glyph, and no glyph for a read-only or delivering mission", () => {
    const { rerender } = render(
      <ContextHeader {...baseProps} workspaceName="X" branch="test/ENG-42" gitStatus={null} missionIntent="test" missionGitIsolation="ephemeral" />,
    );
    expect(screen.getByText("test")).toBeInTheDocument();
    expect(screen.getByTitle(/ships nothing/i)).toHaveAttribute("data-tour", "context-ships-nothing");
    // It says where the tools on PATH are checked, and where only git push
    // is refused (#1786): "terminal", since Talk's own bash holds it.
    const title = screen.getByTitle(/ships nothing/i).getAttribute("title");
    expect(title).toBe(SHIPS_NOTHING_TITLE);
    expect(title).toContain("In Talk, in crews and in zsh, bash, sh and dash terminals, git, gh and the publish and deploy tools found on PATH are checked too");
    expect(title).toContain("in a fish terminal, or one whose shell the barrier doesn't wrap, only git push is.");
    expect(title).toContain("or a tool called by its full path, isn't.");
    expect(title).not.toMatch(/a script finds on PATH/);
    rerender(<ContextHeader {...baseProps} workspaceName="X" branch="x" gitStatus={null} missionIntent="review" missionGitIsolation="readonly" />);
    expect(screen.queryByTitle(/ships nothing/i)).not.toBeInTheDocument();
    rerender(<ContextHeader {...baseProps} workspaceName="X" branch="x" gitStatus={null} missionIntent="build" missionGitIsolation="ephemeral" />);
    expect(screen.queryByTitle(/ships nothing/i)).not.toBeInTheDocument();
  });

  it("renders the branch on the chip and again in its provenance popover", () => {
    render(
      <ContextHeader {...baseProps} workspaceName="X" branch="feat/auth" gitStatus={null} />,
    );
    // The chip carries the (possibly elided) name; the popover carries the
    // full string, selectable. Short names appear whole in both.
    expect(screen.getByRole("button", { name: "Branch feat/auth" })).toHaveAttribute(
      "title",
      "feat/auth",
    );
    expect(screen.getAllByText("feat/auth")).toHaveLength(2);
  });

  describe("long branch names", () => {
    const LONG =
      "intermittent-component-not-found-detail-lookup-returns-a-hard-404-on-a-false-negative-empty-result-per-shard-copy-cached-empty-stale-replica-no-shard-failure-guard";

    it("middle-truncates the chip so the head AND the tail both survive", () => {
      render(<ContextHeader {...baseProps} workspaceName="X" branch={LONG} gitStatus={null} />);
      const chip = screen.getByRole("button", { name: `Branch ${LONG}` });
      // Head ellipsizes into whatever room is left; the last 12 chars are pinned.
      expect(chip.querySelector(".octo-midtrunc-head")).toHaveTextContent(LONG.slice(0, -12));
      expect(chip.querySelector(".octo-midtrunc-tail")).toHaveTextContent(LONG.slice(-12));
      // Nothing is lost: the whole string is one hover away, and in the title.
      expect(chip).toHaveAttribute("title", LONG);
    });

    it("gives the MidTruncate box a definite width to elide into: a px cap on the bar's rung", () => {
      // Regression (#400): sized from its own text alone, WebKit hard-cut the
      // branch with no ellipsis. In the window bar (#1352) the value sits in
      // `.octo-bar-branch`, whose max-width is a px cap (and a rung of the
      // bar's ladder), so a long branch elides inside a definite box.
      render(<ContextHeader {...baseProps} workspaceName="X" branch={LONG} gitStatus={null} />);
      const chip = screen.getByRole("button", { name: `Branch ${LONG}` });
      const prov = chip.closest(".octo-prov")!;
      // The wrappers shrink, but never under the fact's icon box (#1354 review:
      // the tree chip covered the branch icon): `.octo-prov` holds 32px in
      // styles.css, the button `min-w-8`.
      expect(prov).toHaveClass("pointer-events-none", "shrink");
      expect(chip).toHaveClass("pointer-events-none", "min-w-8");
      // The grown boxes draw nothing of their own…
      expect(chip.className).not.toMatch(/hover:|ring|outline-(\[|octo)/);
      expect(prov.className).not.toMatch(/hover:|ring|outline-(\[|octo)/);
      // …the fact's wash, edge and focus ring sit on the fact itself.
      const box = chip.querySelector(".octo-midtrunc")!;
      const rung = box.parentElement!;
      expect(rung).toHaveClass("octo-bar-branch");
      const fact = rung.parentElement!;
      expect(fact.parentElement).toBe(chip);
      expect(fact).toHaveClass(
        "pointer-events-auto",
        "min-w-8",
        "h-7",
        "rounded-control",
        "hover:bg-octo-panel-2",
        "hover:border-octo-hairline-soft",
        "group-focus-visible:outline-octo-brass",
      );
      expect(chip).toHaveClass("group");
      // The branch glyph sits beside the value, outside the rung, so it stays
      // when the ladder sheds the value (≤ 1340px).
      expect(fact.querySelector(":scope > svg")).toBeTruthy();
      // The popover opts back into the pointer, so its copy button works.
      expect(prov.querySelector(".octo-prov-pop")).toHaveClass("pointer-events-auto");
    });

    it("never puts a percentage max-width in the chip's width chain (E1, trap 2)", async () => {
      render(
        <ContextHeader
          {...baseProps}
          workspaceName="X"
          branch={LONG}
          gitStatus={null}
          workspace={makeWorkspace({ branch: LONG, fromBranch: "develop" })}
        />,
      );
      const chip = screen.getByRole("button", { name: `Branch ${LONG}` });
      const box = chip.querySelector(".octo-midtrunc")!;
      const chain: Element[] = [
        ...Array.from(box.querySelectorAll("*")).filter((el) => !(el instanceof SVGElement)),
      ];
      for (let el: Element | null = box; el && !el.classList.contains("octo-header"); el = el.parentElement) {
        chain.push(el);
      }
      for (const el of chain) {
        expect(el.className).not.toMatch(/max-w-(full|\[[^\]]*%[^\]]*\]|\d+\/\d+)/);
        expect((el as HTMLElement).style.maxWidth).not.toMatch(/%/);
      }
      // …and none in the stylesheet rules behind those classes.
      const css = (await readStylesCss()).replace(/\/\*[\s\S]*?\*\//g, "");
      const chainSelectors = [
        "octo-prov",
        "octo-midtrunc",
        "octo-midtrunc-whole",
        "octo-midtrunc-head",
        "octo-midtrunc-tail",
        "octo-midtrunc-lead",
      ];
      for (const name of chainSelectors) {
        const rule = new RegExp(`\\.${name}(?![\\w-])[^{]*\\{([^}]*)\\}`, "g");
        const bodies = Array.from(css.matchAll(rule), (m) => m[1]);
        expect(bodies.length, name).toBeGreaterThan(0);
        for (const body of bodies) {
          expect(body, name).not.toMatch(/max-width\s*:[^;]*%/);
        }
      }
    });

    it("never lets the branch displace the name line", () => {
      render(
        <ContextHeader
          {...baseProps}
          workspaceName="a-workspace"
          branch={LONG}
          gitStatus={null}
        />,
      );
      // The name owns its own row, so it is present and titled whatever the
      // branch does beside it.
      expect(screen.getByText("a-workspace")).toHaveAttribute("title", "a-workspace");
    });

    describe("in a pass shared with a row that can't be measured (#870)", () => {
      // The visual audit's stress data at 1024px: the active branch, and a rail
      // row WebKit couldn't measure in the same shared pass. That row's throw
      // used to strand the whole pass at `data-measuring`, so the header's head
      // sat at `text-overflow: clip` — 138px of branch hidden, no ellipsis.
      const BRANCH = "feature/JIRA-1000-production-deploy-octopush-api-";
      const BROKEN = "Ü/ñ émojis 🐙 and CJK 長い名前のパイプライン-5";
      const GLYPH = 7;
      const ELL = 9;
      let frames: FrameRequestCallback[] = [];
      const realRangeRect = Range.prototype.getBoundingClientRect;

      beforeEach(() => {
        frames = [];
        vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
        vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
          const width = this.classList.contains("octo-midtrunc-head") ? 120 : 0;
          return { left: 0, right: width, top: 0, bottom: 0, width, height: 0 } as DOMRect;
        });
        Range.prototype.getBoundingClientRect = function (this: Range) {
          if (this.startContainer.textContent?.startsWith("Ü/ñ")) throw new Error("no layout");
          const inEll = this.startContainer.parentElement?.classList.contains("octo-midtrunc-ell");
          const w = (this.endOffset - this.startOffset) * (inEll ? ELL : GLYPH);
          return { left: 0, right: w, top: 0, bottom: 0, width: w, height: 0 } as DOMRect;
        };
      });
      afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
        Range.prototype.getBoundingClientRect = realRangeRect;
      });

      it("still cuts the branch on its own ellipsis, never held at clip", () => {
        render(
          <div style={{ display: "flex" }}>
            <div style={{ display: "flex", flexGrow: 1 }}>
              <MidTruncate text={BROKEN} tail={12} />
            </div>
          </div>,
        );
        render(<ContextHeader {...baseProps} workspaceName="X" branch={BRANCH} gitStatus={null} />);
        expect(frames).toHaveLength(1); // the rail row and the chip share one pass
        act(() => frames.splice(0).forEach((cb) => cb(0)));

        const chip = screen.getByRole("button", { name: `Branch ${BRANCH}` });
        const box = chip.querySelector(".octo-midtrunc")!;
        const head = box.querySelector<HTMLElement>(":scope > .octo-midtrunc-head")!;
        expect(head).toHaveTextContent("feature/JIRA-1000-production-deploy-o");
        // Released, so the head is back on `.octo-midtrunc-head`'s ellipsis…
        expect(box).not.toHaveAttribute("data-measuring");
        expect(head.style.textOverflow).toBe("");
        // …and cut by hand: 120px less the 9px `…` keeps 15 glyphs.
        expect(box).toHaveAttribute("data-elided");
        expect(head.style.maxWidth).toBe(`${15 * GLYPH + ELL + 0.5}px`);
        expect(box.querySelector(":scope > .octo-midtrunc-tail")).toHaveTextContent("ctopush-api-");
        // The row that couldn't be measured is released too, on the CSS ellipsis.
        for (const b of document.querySelectorAll(".octo-midtrunc")) {
          expect(b).not.toHaveAttribute("data-measuring");
          expect(b.querySelector<HTMLElement>(":scope > .octo-midtrunc-head")!.style.textOverflow).toBe("");
        }
      });

      it("never clips the head from the stylesheet — the measuring hold is inline (#872)", async () => {
        const css = (await readStylesCss()).replace(/\/\*[\s\S]*?\*\//g, "");
        const rules = Array.from(css.matchAll(/([^{}]*\.octo-midtrunc-head[^{]*)\{([^}]*)\}/g));
        const clips = rules.filter((m) => /text-overflow\s*:\s*clip/.test(m[2])).map((m) => m[1].trim());
        expect(clips).toEqual([]);
        expect(css).toMatch(/\.octo-midtrunc-head\s*\{[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;/);
      });
    });
  });

  describe("branch provenance popover", () => {
    it("holds exactly what the ladder sheds — the branch and the base", () => {
      renderHeader({ workspace: makeWorkspace({ branch: "feat-x", fromBranch: "develop" }) });
      const pop = document.querySelector(".octo-prov-pop");
      expect(pop).toBeTruthy();
      expect(pop).toHaveTextContent("Branch");
      expect(pop).toHaveTextContent("Base");
      expect(pop).toHaveTextContent("develop");
    });

    it("does not repeat the changed-file count the tail already states", () => {
      render(
        <ContextHeader
          {...baseProps}
          workspaceName="X"
          branch="main"
          gitStatus={{
            branch: "main",
            changedFiles: [
              { path: "a.ts", status: "modified", staged: false, unstaged: true, conflicted: false },
            ],
            ahead: 0,
            behind: 0,
            hasUpstream: false,
            conflicted: 0,
            aheadBehindKnown: true,
            operation: null,
          }}
        />,
      );
      // One number, stated once. The popover carries only what the bar folds
      // away, never a second copy of what it still shows.
      expect(screen.getAllByTitle("1 files changed in the working tree")).toHaveLength(1);
      expect(document.querySelector(".octo-prov-pop")).not.toHaveTextContent(/unstaged|changed/);
    });

    it("copies the branch name without opening anything", async () => {
      render(
        <ContextHeader {...baseProps} workspaceName="X" branch="feat/auth" gitStatus={null} />,
      );
      await userEvent.click(screen.getByRole("button", { name: /copy branch name/i }));
      expect(copyMock).toHaveBeenCalledWith("feat/auth", "Branch name copied");
      expect(vi.mocked(ipc.openFileInSystem)).not.toHaveBeenCalled();
    });
  });

  it("renders the unstaged count when git status is provided", () => {
    render(
      <ContextHeader
        {...baseProps}
        workspaceName="X"
        branch="main"
        gitStatus={{
          branch: "main",
          changedFiles: [
            { path: "a.ts", status: "modified", staged: false, unstaged: true, conflicted: false },
            { path: "b.ts", status: "new", staged: false, unstaged: true, conflicted: false },
          ],
          ahead: 0,
          behind: 0, hasUpstream: false,
          conflicted: 0, aheadBehindKnown: true, operation: null,
        }}
      />,
    );
    // `● 2 unstaged`: the count is the floor, the word a rung of the bar's
    // ladder (≤ 1439px it goes).
    const tree = screen.getByTitle("2 files changed in the working tree");
    expect(tree).toHaveTextContent("2 unstaged");
    expect(screen.getByText(/unstaged/)).toHaveClass("octo-bar-rung", "octo-bar-rung-1439");
  });

  it("does not render the unstaged count when changedFiles is empty", () => {
    render(
      <ContextHeader
        {...baseProps}
        workspaceName="X"
        branch="main"
        gitStatus={{ branch: "main", changedFiles: [], ahead: 0, behind: 0, hasUpstream: false, conflicted: 0, aheadBehindKnown: true, operation: null }}
      />,
    );
    expect(screen.queryByText(/unstaged/)).not.toBeInTheDocument();
  });


  describe("base branch provenance", () => {
    it("puts the base in the mission popover, not on the bar (#1352)", () => {
      renderHeader({
        workspace: makeWorkspace({ branch: "feat-x", fromBranch: "develop" }),
      });
      const seg = screen.getByText("develop");
      expect(seg).toHaveAttribute(
        "title",
        "Base branch this workspace was created from",
      );
      // In the card under the branch fact, beside its key — so the bar keeps
      // its width for the name and the branch.
      expect(document.getElementById("octo-branch-provenance")!.contains(seg)).toBe(true);
      expect(seg.closest("dd")?.previousElementSibling).toHaveTextContent("Base");
    });

    it("keeps the branch chip a named, described button with a hidden glyph", () => {
      renderHeader({
        workspace: makeWorkspace({ branch: "feat-x", fromBranch: "develop" }),
      });
      const chip = screen.getByRole("button", { name: "Branch feat-x" });
      expect(chip).toHaveAttribute("aria-describedby", "octo-branch-provenance");
      expect(screen.getByRole("tooltip", { hidden: true })).toHaveAttribute(
        "id",
        "octo-branch-provenance",
      );
      expect(chip.querySelector("svg")).toHaveAttribute("aria-hidden");
    });

    it("omits the segment when fromBranch is null", () => {
      renderHeader({ workspace: makeWorkspace({ branch: "feat-x", fromBranch: null }) });
      expect(screen.queryByText(/from /)).toBeNull();
    });

    it("reads the prerequisite's branch when the mission started from it (#1595)", () => {
      const workspace = makeWorkspace({ branch: "billing", fromBranch: "main" });
      useStartedFromStore.setState({
        byWs: { [workspace.id]: { workspace: "auth-flow", branch: "auth-flow", sha: "a1b2c3d4e5f6" } },
      });
      renderHeader({ workspace });
      const seg = screen.getByText("auth-flow's branch (a1b2c3d)");
      expect(seg.closest("dd")?.previousElementSibling).toHaveTextContent("Base");
      expect(seg).toHaveAttribute("title", "Started from auth-flow's branch auth-flow at a1b2c3d");
      expect(screen.queryByText("main")).toBeNull();
      useStartedFromStore.setState({ byWs: {} });
    });

    it("omits the segment when fromBranch equals the branch itself", () => {
      renderHeader({ workspace: makeWorkspace({ branch: "main", fromBranch: "main" }) });
      expect(screen.queryByText(/from main/)).toBeNull();
    });
  });

  describe("the demotion ladder", () => {
    const issue = {
      key: "PROJ-7",
      summary: "Fix login",
      statusName: "In Progress",
      statusCategory: "inProgress" as const,
      issueType: "Story",
      priority: null,
      url: "u",
      parentKey: "EPIC-1",
      subtask: false,
      hierarchyLevel: 0,
    };

    it("is the containing block of the mission popover; the bar is the ladder's container", () => {
      const { container } = render(
        <ContextHeader {...baseProps} workspaceName="X" branch="main" gitStatus={null} />,
      );
      const header = container.querySelector(".octo-header")!;
      expect(header).toBeTruthy();
      expect(header.contains(document.querySelector(".octo-prov-pop"))).toBe(true);
    });

    it("states the ticket's status in the mission popover, in its category's ink", async () => {
      useIssuesStore.setState({ issues: [issue], loading: false, error: null });
      useParentIssuesStore.setState({
        parents: {
          "EPIC-1": {
            key: "EPIC-1", summary: "Epic", statusName: "In Progress",
            statusCategory: "inProgress", issueType: "Epic", priority: null,
            url: "u", parentKey: null, subtask: false, hierarchyLevel: 1,
          },
        },
        loading: {},
      });
      renderHeader({
        workspace: makeWorkspace({ branch: "feat/PROJ-7" }),
        issueTrackerConfigured: true,
        jiraProjectKey: "PROJ",
      });

      const status = await screen.findByText("In Progress");
      expect(status).toHaveClass("text-state-blue");
      expect(status).toHaveAttribute("title", "In Progress");
      expect(document.getElementById("octo-branch-provenance")!.contains(status)).toBe(true);
      expect(status.closest("dd")?.previousElementSibling).toHaveTextContent("Status");
    });

    it("keeps the active key on the bar and moves the chain and the base into the popover", async () => {
      useIssuesStore.setState({ issues: [issue], loading: false, error: null });
      useParentIssuesStore.setState({
        parents: {
          "EPIC-1": {
            key: "EPIC-1", summary: "Epic", statusName: "In Progress",
            statusCategory: "inProgress", issueType: "Epic", priority: null,
            url: "u", parentKey: null, subtask: false, hierarchyLevel: 1,
          },
        },
        loading: {},
      });
      renderHeader({
        workspace: makeWorkspace({ branch: "feat/PROJ-7", fromBranch: "develop" }),
        issueTrackerConfigured: true,
        jiraProjectKey: "PROJ",
      });

      const pop = document.getElementById("octo-branch-provenance")!;
      expect(pop.contains(await screen.findByText("EPIC-1"))).toBe(true);
      expect(pop.contains(screen.getByText("develop"))).toBe(true);
      // The active key is the floor: a chip before the name, on the bar, once.
      // The chip is the button; its key is a rung inside it (≤ 1599px the
      // chip is its ticket icon).
      const key = screen.getByText("PROJ-7").closest("button")!;
      expect(pop.contains(key)).toBe(false);
      expect(key).toHaveClass("bg-octo-panel-2", "rounded-control");
      expect(key.nextElementSibling).toHaveTextContent("Fix login");
    });
  });

  describe("ticket chip", () => {
    const issue = {
      key: "PROJ-123",
      summary: "Fix login",
      statusName: "In Progress",
      statusCategory: "inProgress" as const,
      issueType: "Story",
      priority: "High",
      url: "https://example.atlassian.net/browse/PROJ-123",
      parentKey: null,
      subtask: false,
      hierarchyLevel: 0,
    };

    it("renders the chip when key + issue present and tracker configured", () => {
      useIssuesStore.setState({ issues: [issue], loading: false, error: null });
      renderHeader({
        workspace: makeWorkspace({ branch: "feat/PROJ-123-login" }),
        issueTrackerConfigured: true,
        jiraProjectKey: "PROJ",
      });
      expect(screen.getByText("PROJ-123")).toBeInTheDocument();
      expect(screen.getByText(/In Progress/i)).toBeInTheDocument();
    });

    it("drops to its icon below 1599px: the key is a rung, and stays in the chip's name and title (#1354 re-review)", () => {
      useIssuesStore.setState({ issues: [issue], loading: false, error: null });
      renderHeader({
        workspace: makeWorkspace({ branch: "feat/PROJ-123-login" }),
        issueTrackerConfigured: true,
        jiraProjectKey: "PROJ",
      });
      const key = screen.getByText("PROJ-123");
      const chip = key.closest("button")!;
      // An icon, then the key as a rung the bar can shed (CSS at 1599px, or
      // earlier by the measured room).
      expect(chip.firstElementChild?.tagName.toLowerCase()).toBe("svg");
      expect(key).toHaveClass("octo-bar-rung", "octo-bar-ticket-key");
      expect(key).toHaveAttribute("data-bar-optional", "ticket");
      // Shed, the chip still names its key.
      expect(chip).toHaveAccessibleName("Open PROJ-123 in Jira");
      expect(chip.getAttribute("title")).toMatch(/^PROJ-123 · STORY · HIGH — Fix login$/);
    });

    it("does not render the chip when no issue key is detected", () => {
      useIssuesStore.setState({ issues: [issue], loading: false, error: null });
      renderHeader({
        workspace: makeWorkspace({ branch: "main" }),
        issueTrackerConfigured: true,
      });
      expect(screen.queryByText("PROJ-123")).not.toBeInTheDocument();
    });

    it("does not render the chip when tracker is not configured", () => {
      useIssuesStore.setState({ issues: [issue], loading: false, error: null });
      renderHeader({
        workspace: makeWorkspace({ branch: "feat/PROJ-123-login" }),
        issueTrackerConfigured: false,
      });
      expect(screen.queryByText("PROJ-123")).not.toBeInTheDocument();
    });

    it("does not render the chip when issue is not found in the store (and no fallback yet)", () => {
      // Store is empty (null issues), getIssue mock returns null
      useIssuesStore.setState({ issues: null, loading: false, error: null });
      renderHeader({
        workspace: makeWorkspace({ branch: "feat/PROJ-123-login" }),
        issueTrackerConfigured: true,
        jiraProjectKey: "PROJ",
      });
      // No issue resolved synchronously → chip hidden
      expect(screen.queryByText("PROJ-123")).not.toBeInTheDocument();
    });

    it("uses linkedIssueKey override when both manual link and branch key are present", async () => {
      const workspace = makeWorkspace({
        branch: "feat/IGNORED-9-foo",
        linkedIssueKey: "FORCED-1",
        fromBranch: null,
      });
      useIssuesStore.setState({
        issues: [
          { key: "FORCED-1", summary: "force", statusName: "In Progress", statusCategory: "inProgress", issueType: "Story", priority: null, url: "https://x/FORCED-1", parentKey: null, subtask: false, hierarchyLevel: 0 },
        ],
        loading: false, error: null, load: vi.fn().mockResolvedValue(undefined),
      });
      renderHeader({ workspace, issueTrackerConfigured: true });
      expect(await screen.findByText("FORCED-1")).toBeInTheDocument();
    });

    it("hides the chip when the linkage is unlinked (no manual, no branch key)", () => {
      const workspace = makeWorkspace({
        branch: "main",
        linkedIssueKey: null,
        fromBranch: null,
      });
      renderHeader({ workspace, issueTrackerConfigured: true });
      // The ◈ diamond is retired app-wide — the type-tinted key marks the ticket.
    expect(screen.queryByText(/◈/)).not.toBeInTheDocument();
    });
  });

  it("with activeIssue, renders the ticket grammar (KEY, status, summary) and no WORKSPACE label", async () => {
    const workspace = {
      id: "w1", projectId: "p1", name: "ws-name", task: "",
      branch: "feat/CLPNSNS-92",
      worktreePath: null, setupScript: "", status: "active",
      createdAt: "", lastActive: "", glyph: null, tint: null, testCommand: null,
      linkedIssueKey: null,
      fromBranch: null,
    };
    useIssuesStore.setState({
      issues: [
        {
          key: "CLPNSNS-92", summary: "Consumir notificaciones",
          statusName: "In Progress", statusCategory: "inProgress",
          issueType: "Story", priority: "High",
          url: "https://x/browse/CLPNSNS-92", parentKey: null,
          subtask: false, hierarchyLevel: 0,
        },
      ],
      loading: false, error: null, load: vi.fn().mockResolvedValue(undefined),
    });
    renderHeader({ workspace, issueTrackerConfigured: true, jiraProjectKey: "CLPNSNS" });

    expect(await screen.findByText("CLPNSNS-92")).toBeInTheDocument();
    expect(screen.getByText("In Progress")).toBeInTheDocument();
    expect(screen.getByText("Consumir notificaciones")).toBeInTheDocument();
    expect(screen.queryByText(/^Workspace$/i)).not.toBeInTheDocument();
    expect(screen.queryByText("ws-name")).not.toBeInTheDocument();
  });

  it("with linkage=linked but activeIssue null (still loading), renders the degraded WORKSPACE block", () => {
    const workspace = {
      id: "w1", projectId: "p1", name: "ws-degraded", task: "",
      branch: "feat/CLPNSNS-92",
      worktreePath: null, setupScript: "", status: "active",
      createdAt: "", lastActive: "", glyph: null, tint: null, testCommand: null,
      linkedIssueKey: null,
      fromBranch: null,
    };
    useIssuesStore.setState({
      issues: null, loading: true, error: null, load: vi.fn().mockResolvedValue(undefined),
    });
    renderHeader({ workspace, issueTrackerConfigured: true, jiraProjectKey: "CLPNSNS" });

    expect(screen.getByText(/^Workspace$/i)).toBeInTheDocument();
    expect(screen.getByText("ws-degraded")).toBeInTheDocument();
    // The ◈ diamond is retired app-wide — the type-tinted key marks the ticket.
    expect(screen.queryByText(/◈/)).not.toBeInTheDocument();
  });

  it("with linkage=unlinked, renders the degraded WORKSPACE block", () => {
    const workspace = {
      id: "w1", projectId: "p1", name: "ws-main", task: "",
      branch: "main",
      worktreePath: null, setupScript: "", status: "active",
      createdAt: "", lastActive: "", glyph: null, tint: null, testCommand: null,
      linkedIssueKey: null,
      fromBranch: null,
    };
    useIssuesStore.setState({
      issues: [], loading: false, error: null, load: vi.fn().mockResolvedValue(undefined),
    });
    renderHeader({ workspace, issueTrackerConfigured: true });

    expect(screen.getByText(/^Workspace$/i)).toBeInTheDocument();
    expect(screen.getByText("ws-main")).toBeInTheDocument();
    // The ◈ diamond is retired app-wide — the type-tinted key marks the ticket.
    expect(screen.queryByText(/◈/)).not.toBeInTheDocument();
  });

  it("clicking the ticket area calls ipc.openFileInSystem with the issue url", async () => {
    const openFileInSystemMock = vi.mocked(ipc.openFileInSystem);
    openFileInSystemMock.mockResolvedValue(undefined);
    const workspace = {
      id: "w1", projectId: "p1", name: "ws", task: "",
      branch: "feat/CLPNSNS-92",
      worktreePath: null, setupScript: "", status: "active",
      createdAt: "", lastActive: "", glyph: null, tint: null, testCommand: null,
      linkedIssueKey: null,
      fromBranch: null,
    };
    useIssuesStore.setState({
      issues: [
        {
          key: "CLPNSNS-92", summary: "Consumir notificaciones",
          statusName: "In Progress", statusCategory: "inProgress",
          issueType: "Story", priority: null,
          url: "https://acme.atlassian.net/browse/CLPNSNS-92", parentKey: null,
          subtask: false, hierarchyLevel: 0,
        },
      ],
      loading: false, error: null, load: vi.fn().mockResolvedValue(undefined),
    });
    renderHeader({ workspace, issueTrackerConfigured: true, jiraProjectKey: "CLPNSNS" });

    fireEvent.click(await screen.findByRole("button", { name: /open clpnsns-92/i }));
    expect(openFileInSystemMock).toHaveBeenCalledWith("https://acme.atlassian.net/browse/CLPNSNS-92");
  });

  it("per-key chip: clicking each ancestor opens THAT issue's url (not the active one)", async () => {
    const openFileInSystemMock = vi.mocked(ipc.openFileInSystem);
    openFileInSystemMock.mockResolvedValue(undefined);
    const workspace = makeWorkspace({ branch: "feat/CLPNSNS-92" });
    useIssuesStore.setState({
      issues: [
        {
          key: "CLPNSNS-92", summary: "Story",
          statusName: "In Progress", statusCategory: "inProgress",
          issueType: "Story", priority: null,
          url: "https://acme.atlassian.net/browse/CLPNSNS-92",
          parentKey: "EPIC-50",
          subtask: false, hierarchyLevel: 0,
        },
      ],
      loading: false, error: null, load: vi.fn().mockResolvedValue(undefined),
    });
    useParentIssuesStore.setState({
      parents: {
        "EPIC-50": {
          key: "EPIC-50", summary: "Epic summary",
          statusName: "In Progress", statusCategory: "inProgress",
          issueType: "Epic", priority: null,
          url: "https://acme.atlassian.net/browse/EPIC-50",
          parentKey: null,
          subtask: false, hierarchyLevel: 1,
        },
      },
      loading: {},
    });
    renderHeader({ workspace, issueTrackerConfigured: true, jiraProjectKey: "CLPNSNS" });

    fireEvent.click(await screen.findByRole("button", { name: /open epic-50/i }));
    expect(openFileInSystemMock).toHaveBeenLastCalledWith("https://acme.atlassian.net/browse/EPIC-50");

    fireEvent.click(screen.getByRole("button", { name: /open clpnsns-92/i }));
    expect(openFileInSystemMock).toHaveBeenLastCalledWith("https://acme.atlassian.net/browse/CLPNSNS-92");
  });

  it("Story with Epic parent: chip shows EPIC-KEY (purple) · STORY-KEY (verdigris)", async () => {
    const workspace = makeWorkspace({ branch: "feat/CLPNSNS-92" });
    useIssuesStore.setState({
      issues: [
        {
          key: "CLPNSNS-92", summary: "Story summary",
          statusName: "In Progress", statusCategory: "inProgress",
          issueType: "Story", priority: null,
          url: "u", parentKey: "EPIC-50",
          subtask: false, hierarchyLevel: 0,
        },
      ],
      loading: false, error: null, load: vi.fn().mockResolvedValue(undefined),
    });
    useParentIssuesStore.setState({
      parents: {
        "EPIC-50": {
          key: "EPIC-50", summary: "Epic summary",
          statusName: "In Progress", statusCategory: "inProgress",
          issueType: "Epic", priority: null, url: "u", parentKey: null,
          subtask: false, hierarchyLevel: 1,
        },
      },
      loading: {},
    });

    renderHeader({ workspace, issueTrackerConfigured: true, jiraProjectKey: "CLPNSNS" });

    const epicKey = await screen.findByText("EPIC-50");
    expect(epicKey).toHaveClass("text-state-purple");
    const storyKey = screen.getByText("CLPNSNS-92").closest("button");
    expect(storyKey).toHaveClass("text-octo-verdigris");
  });

  it("Sub-task with Story + Epic chain: chip shows all 3 keys colored per type", async () => {
    const workspace = makeWorkspace({ branch: "main" });
    useIssuesStore.setState({
      issues: [
        {
          key: "CLPNSNS-92.1", summary: "Sub-task",
          statusName: "To Do", statusCategory: "todo",
          issueType: "Sub-task", priority: null,
          url: "u", parentKey: "CLPNSNS-92",
          subtask: true, hierarchyLevel: -1,
        },
      ],
      loading: false, error: null, load: vi.fn().mockResolvedValue(undefined),
    });
    useParentIssuesStore.setState({
      parents: {
        "CLPNSNS-92": {
          key: "CLPNSNS-92", summary: "Story",
          statusName: "In Progress", statusCategory: "inProgress",
          issueType: "Story", priority: null, url: "u", parentKey: "EPIC-50",
          subtask: false, hierarchyLevel: 0,
        },
        "EPIC-50": {
          key: "EPIC-50", summary: "Epic",
          statusName: "In Progress", statusCategory: "inProgress",
          issueType: "Epic", priority: null, url: "u", parentKey: null,
          subtask: false, hierarchyLevel: 1,
        },
      },
      loading: {},
    });
    const workspaceWithLink = { ...workspace, linkedIssueKey: "CLPNSNS-92.1" };
    renderHeader({ workspace: workspaceWithLink, issueTrackerConfigured: true });

    expect(await screen.findByText("EPIC-50")).toHaveClass("text-state-purple");
    expect(screen.getByText("CLPNSNS-92").closest("button")).toHaveClass("text-octo-verdigris");
    expect(screen.getByText("CLPNSNS-92.1").closest("button")).toHaveClass("text-state-blue");
  });

  it("Bug with Epic parent: ticket key uses rouge", async () => {
    const workspace = makeWorkspace({ branch: "feat/CLPNSNS-101" });
    useIssuesStore.setState({
      issues: [
        {
          key: "CLPNSNS-101", summary: "Notif duplicada",
          statusName: "Done", statusCategory: "done",
          issueType: "Bug", priority: null,
          url: "u", parentKey: "EPIC-50",
          subtask: false, hierarchyLevel: 0,
        },
      ],
      loading: false, error: null, load: vi.fn().mockResolvedValue(undefined),
    });
    useParentIssuesStore.setState({
      parents: {
        "EPIC-50": {
          key: "EPIC-50", summary: "Epic",
          statusName: "x", statusCategory: "inProgress",
          issueType: "Epic", priority: null, url: "u", parentKey: null,
          subtask: false, hierarchyLevel: 1,
        },
      },
      loading: {},
    });

    renderHeader({ workspace, issueTrackerConfigured: true, jiraProjectKey: "CLPNSNS" });

    expect((await screen.findByText("CLPNSNS-101")).closest("button")).toHaveClass("text-octo-rouge");
    expect(screen.getByText("EPIC-50")).toHaveClass("text-state-purple");
  });

  it("Unmapped issueType falls back to brass on the ticket key", async () => {
    const workspace = makeWorkspace({ branch: "feat/SPIKE-1" });
    useIssuesStore.setState({
      issues: [
        {
          key: "SPIKE-1", summary: "Investigar perf",
          statusName: "In Progress", statusCategory: "inProgress",
          issueType: "Spike", priority: null,
          url: "u", parentKey: null,
          subtask: false, hierarchyLevel: 0,
        },
      ],
      loading: false, error: null, load: vi.fn().mockResolvedValue(undefined),
    });

    renderHeader({ workspace, issueTrackerConfigured: true, jiraProjectKey: "SPIKE" });

    expect((await screen.findByText("SPIKE-1")).closest("button")).toHaveClass("text-octo-brass");
  });

  it("PR chip in open state uses brass", () => {
    const workspace = makeWorkspace({ branch: "feat/x" });
    renderHeader({
      workspace,
      pr: { number: 1, url: "u", title: "t", isDraft: false, state: "open" },
    });
    expect(screen.getByText("#1")).toHaveClass("text-octo-brass");
  });

  it("PR chip in draft state uses mute", () => {
    const workspace = makeWorkspace({ branch: "feat/x" });
    renderHeader({
      workspace,
      pr: { number: 2, url: "u", title: "t", isDraft: true, state: "draft" },
    });
    expect(screen.getByText("#2")).toHaveClass("text-octo-mute");
  });

  it("PR chip in merged state uses state-purple", () => {
    const workspace = makeWorkspace({ branch: "feat/x" });
    renderHeader({
      workspace,
      pr: { number: 3, url: "u", title: "t", isDraft: false, state: "merged" },
    });
    expect(screen.getByText("#3")).toHaveClass("text-state-purple");
  });

  it("PR chip in closed state uses rouge", () => {
    const workspace = makeWorkspace({ branch: "feat/x" });
    renderHeader({
      workspace,
      pr: { number: 4, url: "u", title: "t", isDraft: false, state: "closed" },
    });
    expect(screen.getByText("#4")).toHaveClass("text-octo-rouge");
  });

  it("copy button copies the PR URL without opening it", async () => {
    const workspace = makeWorkspace({ branch: "feat/x" });
    const onOpenPr = vi.fn();
    renderHeader({
      workspace,
      pr: { number: 5, url: "https://github.com/acme/repo/pull/5", title: "t", isDraft: false, state: "open" },
      onOpenPr,
    });
    await userEvent.click(screen.getByRole("button", { name: /copy pr url/i }));
    expect(copyMock).toHaveBeenCalledWith("https://github.com/acme/repo/pull/5", "PR URL copied");
    expect(onOpenPr).not.toHaveBeenCalled();
  });

  it("clicking the PR chip text still opens the PR URL", async () => {
    const workspace = makeWorkspace({ branch: "feat/x" });
    const onOpenPr = vi.fn();
    renderHeader({
      workspace,
      pr: { number: 6, url: "https://github.com/acme/repo/pull/6", title: "t", isDraft: false, state: "open" },
      onOpenPr,
    });
    await userEvent.click(screen.getByText("#6"));
    expect(onOpenPr).toHaveBeenCalledWith("https://github.com/acme/repo/pull/6");
    expect(copyMock).not.toHaveBeenCalled();
  });

  it("status text uses the correct token per statusCategory", async () => {
    const workspace = {
      id: "w1", projectId: "p1", name: "ws", task: "",
      branch: "feat/CLPNSNS-92",
      worktreePath: null, setupScript: "", status: "active",
      createdAt: "", lastActive: "", glyph: null, tint: null, testCommand: null,
      linkedIssueKey: null,
      fromBranch: null,
    };
    const cases: Array<["todo" | "inProgress" | "done" | "unknown", string]> = [
      ["inProgress", "text-state-blue"],   // changed from text-octo-brass
      ["todo", "text-octo-mute"],
      ["done", "text-octo-verdigris"],
      ["unknown", "text-octo-sage"],
    ];
    for (const [category, expectedClass] of cases) {
      useIssuesStore.setState({
        issues: [
          {
            key: "CLPNSNS-92", summary: "x",
            statusName: category === "inProgress" ? "In Progress" : category === "done" ? "Done" : category === "todo" ? "To Do" : "Unknown",
            statusCategory: category,
            issueType: "Story", priority: null,
            url: "https://x/CLPNSNS-92", parentKey: null,
            subtask: false, hierarchyLevel: 0,
          },
        ],
        loading: false, error: null, load: vi.fn().mockResolvedValue(undefined),
      });
      const { unmount } = renderHeader({ workspace, issueTrackerConfigured: true, jiraProjectKey: "CLPNSNS" });
      const statusEl = await screen.findByText(
        category === "inProgress" ? "In Progress" : category === "done" ? "Done" : category === "todo" ? "To Do" : "Unknown",
      );
      expect(statusEl).toHaveClass(expectedClass);
      unmount();
    }
  });
});

describe("ContextHeader — PR chip checks", () => {
  const pr: Pr = { number: 7, title: "Feat", url: "https://x/7", isDraft: false, state: "open" };

  function renderWithChecks(checks: Pr["checks"], onFixChecks?: (p: Pr) => void) {
    return render(
      <ContextHeader
        workspaceName="X"
        branch="feat/x"
        gitStatus={null}
        pr={{ ...pr, checks }}
        onFixChecks={onFixChecks}
      />,
    );
  }

  it("shows no checks glyph when the checks couldn't be read", () => {
    const { container } = renderWithChecks(undefined, vi.fn());
    expect(container.querySelector('[data-tour="pr-chip-checks"]')).toBeNull();
    expect(screen.queryByRole("button", { name: "Fix failing checks…" })).not.toBeInTheDocument();
  });

  it("tints the glyph by state: sage passing, amber pending", () => {
    const { unmount } = renderWithChecks({ state: "passing", failing: [] });
    expect(screen.getByRole("img", { name: "Checks passing" })).toHaveClass("text-octo-sage");
    unmount();
    renderWithChecks({ state: "pending", failing: [] }, vi.fn());
    expect(screen.getByRole("img", { name: "Checks running" })).toHaveClass("text-octo-warning");
    expect(screen.queryByRole("button", { name: "Fix failing checks…" })).not.toBeInTheDocument();
  });

  it("on failing checks: rouge glyph naming them, and Fix failing checks… hands the PR over", async () => {
    const onFix = vi.fn();
    const checks = { state: "failing" as const, failing: [{ name: "test", runId: 3 }, { name: "lint", runId: null }] };
    renderWithChecks(checks, onFix);
    const glyph = screen.getByRole("img", { name: "Checks failing: test, lint" });
    expect(glyph).toHaveClass("text-octo-rouge");
    expect(glyph).toHaveAttribute("title", "Checks failing: test, lint");
    await userEvent.click(screen.getByRole("button", { name: "Fix failing checks…" }));
    expect(onFix).toHaveBeenCalledWith({ ...pr, checks });
    expect(ipc.openFileInSystem).not.toHaveBeenCalledWith("https://x/7");
  });

  it("while the logs load: the fix button is busy, says so, and ignores clicks", async () => {
    let finish!: () => void;
    const onFix = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    renderWithChecks({ state: "failing", failing: [{ name: "test", runId: 3 }] }, onFix);
    const button = screen.getByRole("button", { name: "Fix failing checks…" });
    expect(button).toHaveAttribute("title", "Fix failing checks…");
    expect(button).not.toBeDisabled();

    fireEvent.click(button);
    fireEvent.click(button);
    expect(onFix).toHaveBeenCalledTimes(1);
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("aria-busy", "true");
    expect(button).toHaveAttribute("title", "Reading the failed logs…");

    finish();
    await waitFor(() => expect(button).not.toBeDisabled());
    expect(button).toHaveAttribute("aria-busy", "false");
    expect(button).toHaveAttribute("title", "Fix failing checks…");
  });

  it("frees the fix button again when the handler fails", async () => {
    const onFix = vi.fn().mockRejectedValue(new Error("boom"));
    renderWithChecks({ state: "failing", failing: [{ name: "test", runId: 3 }] }, onFix);
    const button = screen.getByRole("button", { name: "Fix failing checks…" });
    fireEvent.click(button);
    await waitFor(() => expect(button).not.toBeDisabled());
    expect(button).toHaveAttribute("title", "Fix failing checks…");
  });
});

describe("ContextHeader — a stacked PR whose lower layer merged (#1767)", () => {
  const stacked: Pr = { number: 9, title: "Billing", url: "https://x/9", isDraft: false, state: "open", base: "auth-flow" };
  const ws = makeWorkspace({ id: "w-stack", worktreePath: "/wt/billing" });
  const renderChip = (pr: Pr) =>
    render(<ContextHeader workspaceName="billing" branch="billing" gitStatus={null} pr={pr} workspace={ws} />);

  beforeEach(() => {
    usePrStore.setState({ byWorkspace: {} });
    vi.mocked(ipc.retargetPullRequest).mockClear();
  });

  it("offers Retarget to main once the layer below merged, and moves only the PR's base", async () => {
    useStackStore.setState({ byWs: { "w-stack": { on: null, landed: true, startedFrom: "auth-flow", ownBase: "main" } } });
    renderChip(stacked);
    const button = screen.getByRole("button", { name: "Retarget to main" });
    expect(button).toHaveAttribute("data-tour", "pr-chip-retarget");
    expect(button).toHaveAttribute(
      "title",
      "Retarget to main: the PR from auth-flow merged, so this PR can merge into main. Nothing is rebased.",
    );
    await userEvent.click(button);
    expect(ipc.retargetPullRequest).toHaveBeenCalledWith("/wt/billing", 9, "main");
    await waitFor(() => expect(usePrStore.getState().byWorkspace["w-stack"]?.base).toBe("main"));
    expect(ipc.openFileInSystem).not.toHaveBeenCalledWith("https://x/9");
  });

  it("offers nothing while the mission is still stacked", () => {
    useStackStore.setState({
      byWs: { "w-stack": { on: { workspace: "auth", workspaceId: "w-auth", branch: "auth-flow" }, landed: false, startedFrom: "auth-flow", ownBase: "main" } },
    });
    renderChip(stacked);
    expect(screen.queryByRole("button", { name: /Retarget/ })).not.toBeInTheDocument();
  });

  it("offers nothing when the layer below was archived without merging", () => {
    useStackStore.setState({ byWs: { "w-stack": { on: null, landed: false, startedFrom: "auth-flow", ownBase: "main" } } });
    renderChip(stacked);
    expect(screen.queryByRole("button", { name: /Retarget/ })).not.toBeInTheDocument();
  });
});

describe("ContextHeader — a branch-detected Epiku story (#1283)", () => {
  const doneStory = {
    key: "ST-1.1", summary: "Sample story", statusName: "Done", statusCategory: "done" as const,
    issueType: "Story", priority: null, url: "https://epiku.example.com/?proyecto=sample-project",
    parentKey: null, subtask: false, hierarchyLevel: 0,
  };

  beforeEach(() => {
    vi.mocked(ipc.getIssue).mockReset();
    // The Companion is collapsed: no backlog list loaded.
    useIssuesStore.setState({
      issues: null, tracker: "epiku", projectId: "p1", scope: "epiku:p1",
      detailByKey: {}, detailLoadingByKey: {},
    });
  });
  afterEach(() => {
    vi.mocked(ipc.getIssue).mockReset().mockResolvedValue(null as never);
    useIssuesStore.setState({ tracker: null, projectId: null, scope: null, detailByKey: {}, detailLoadingByKey: {} });
  });

  it("shows the chip for a done story with no backlog loaded, read with the project id", async () => {
    vi.mocked(ipc.getIssue).mockResolvedValue(doneStory as never);
    renderHeader({ workspace: makeWorkspace({ branch: "feat/ST-1.1-sample" }), issueTrackerConfigured: true });
    expect(await screen.findByText("ST-1.1")).toBeInTheDocument();
    expect(screen.getByText("Sample story")).toBeInTheDocument();
    expect(ipc.getIssue).toHaveBeenCalledWith("ST-1.1", "p1");
  });

  it("links nothing for a dotted token the tracker doesn't know", async () => {
    vi.mocked(ipc.getIssue).mockRejectedValue(new Error("no_encontrada"));
    renderHeader({ workspace: makeWorkspace({ name: "sample-ws", branch: "fix/UTF-8.1-decoding" }), issueTrackerConfigured: true });
    await waitFor(() => expect(ipc.getIssue).toHaveBeenCalledWith("UTF-8.1", "p1"));
    expect(screen.queryByText("UTF-8.1")).not.toBeInTheDocument();
    expect(screen.getByText("sample-ws")).toBeInTheDocument();
  });
});

describe("ContextHeader — the window bar's identity cluster (#1352)", () => {
  it("reads `project / name` on one line: the project sage, the name ivory and titled", () => {
    render(
      <ContextHeader workspaceName="checkout-webhooks" branch="feat/x" gitStatus={null} projectName="sample-shop" />,
    );
    const project = screen.getByTitle("Project · sample-shop");
    expect(project).toHaveTextContent("sample-shop");
    expect(project).toHaveClass("text-octo-sage");
    const name = screen.getByText("checkout-webhooks");
    expect(name).toHaveAttribute("title", "checkout-webhooks");
    expect(name).toHaveClass("text-octo-ivory", "font-semibold", "truncate");
    // Sans, never the serif of the old name line.
    expect(name.className).not.toMatch(/font-serif/);
    expect(name.parentElement).toHaveTextContent("sample-shop / checkout-webhooks");
  });

  it("lets the project give way before the name, which keeps 12ch (#1354 review)", () => {
    const long = "checkout-webhooks-retry-with-exponential-backoff";
    const { rerender } = render(
      <ContextHeader workspaceName={long} branch="feat/x" gitStatus={null} projectName="octopush-enterprise-monorepo-platform" />,
    );
    // The project is a rung of the bar's ladder: whole or gone (at 1599px,
    // or first when the bar's measured room is short); its slash goes with it.
    const project = screen.getByTitle("Project · octopush-enterprise-monorepo-platform");
    const rung = project.parentElement!;
    expect(rung).toHaveClass("octo-bar-rung", "octo-bar-project");
    expect(rung).toHaveAttribute("data-bar-optional", "project");
    expect(project).toHaveClass("min-w-0", "truncate");
    expect(project).toHaveTextContent("octopush-enterprise-monorepo-platform /");
    // Project and name are siblings in the cluster, each with its own floor:
    // a shared wrapper with no floor let both collapse to nothing.
    const name = screen.getByTestId("bar-name");
    expect(name.parentElement).toBe(rung.parentElement);
    expect(name).toHaveClass("min-w-[12ch]", "truncate");
    // A name shorter than the floor keeps its own width, unpadded.
    rerender(<ContextHeader workspaceName="main" branch="main" gitStatus={null} projectName="sample-shop" />);
    expect(screen.getByTestId("bar-name")).toHaveClass("flex-none");
    expect(screen.getByTestId("bar-name")).not.toHaveClass("min-w-[12ch]");
  });

  it("marks what the bar's measured room may shed, and measures the branch value's minimum", () => {
    render(
      <ContextHeader
        workspaceName="X"
        branch="feat/checkout-webhooks-retry-with-exponential-backoff"
        gitStatus={{ branch: "b", changedFiles: [{ path: "a", status: "modified", staged: false, unstaged: true, conflicted: false }], ahead: 0, behind: 0, hasUpstream: false, conflicted: 0, aheadBehindKnown: true, operation: null } as never}
        pr={{ number: 7, url: "u", title: "T", isDraft: false, state: "open" } as never}
      />,
    );
    // "unstaged" and the PR number are one rung (meta); each eats its gap.
    expect(screen.getByText("unstaged", { exact: false })).toHaveAttribute("data-bar-optional", "meta");
    expect(screen.getByText("unstaged", { exact: false })).toHaveClass("octo-bar-unstaged");
    expect(screen.getByText("#7")).toHaveAttribute("data-bar-optional", "meta");
    expect(screen.getByText("#7")).toHaveClass("octo-bar-pr-number");
    expect(document.querySelector(".octo-bar-branch")).toHaveAttribute("data-bar-optional", "branch");
    // The probe: the value's readable minimum in its own face, out of sight.
    const probe = document.querySelector(".octo-bar-branch-probe")!;
    expect(probe).toHaveAttribute("aria-hidden", "true");
    expect(probe).toHaveClass("font-mono", "text-[11.5px]");
    expect(probe.textContent).toBe("0".repeat(14));
    // The Copy button's hover width is reserved in the measured floor.
    expect(screen.getByRole("button", { name: "Copy PR URL" })).toHaveAttribute("data-bar-reserve", "20");
  });

  it("never drags the window from the mission popover, whose text is selectable", () => {
    render(<ContextHeader workspaceName="X" branch="feat/x" gitStatus={null} />);
    expect(document.getElementById("octo-branch-provenance")).toHaveAttribute("data-tauri-drag-region", "false");
  });

  it("names the intent glyph and the PR button", () => {
    render(
      <ContextHeader
        workspaceName="X"
        branch="feat/x"
        gitStatus={null}
        missionIntent="test"
        missionId="m1"
        pr={{ number: 128, url: "u", title: "t", isDraft: false, state: "open" }}
      />,
    );
    expect(screen.getByRole("img", { name: "Mission intent: test" })).toHaveAttribute("title", "Mission intent: test");
    expect(screen.getByRole("button", { name: "Open pull request #128 (open) in the browser" })).toBeInTheDocument();
  });

  it("opens with the intent's glyph, titled, and names the intent in the mission card", () => {
    render(<ContextHeader workspaceName="X" branch="feat/x" gitStatus={null} missionIntent="fix" missionId="m1" />);
    expect(screen.getByTitle("Mission intent: fix").querySelector("svg")).toHaveAttribute("aria-hidden");
    const card = document.getElementById("octo-branch-provenance")!;
    expect(card).toHaveTextContent("Mission");
    expect(card.querySelector("dt")).toHaveTextContent("Intent");
    expect(card.querySelector("dd")).toHaveTextContent("fix");
  });

  it("names a probe mission a spike, on its glyph and in the mission card", () => {
    render(<ContextHeader workspaceName="X" branch="spike/x" gitStatus={null} missionIntent="probe" missionId="m1" missionGitIsolation="ephemeral" />);
    expect(screen.getByRole("img", { name: "Mission intent: spike" })).toHaveAttribute("title", "Mission intent: spike");
    const card = document.getElementById("octo-branch-provenance")!;
    expect(card.querySelector("dd")).toHaveTextContent("spike");
    // A spike that runs locally ships nothing.
    expect(screen.getByTitle(/ships nothing/i)).toHaveAttribute("data-tour", "context-ships-nothing");
  });

  it("puts the worktree in the mission card, selectable", () => {
    renderHeader({ workspace: makeWorkspace({ worktreePath: "~/Octopush/sample-shop-wt" }) });
    const path = screen.getByTitle("~/Octopush/sample-shop-wt");
    expect(document.getElementById("octo-branch-provenance")!.contains(path)).toBe(true);
    expect(path).toHaveClass("octo-selectable", "font-mono");
  });

  it("heads the card with what it describes: a mission, a ticket, or the workspace", () => {
    const { rerender } = render(<ContextHeader workspaceName="X" branch="main" gitStatus={null} />);
    const heading = () => document.querySelector("#octo-branch-provenance > .octo-label")!;
    expect(heading()).toHaveTextContent("Workspace");
    rerender(<ContextHeader workspaceName="X" branch="main" gitStatus={null} missionId="m1" />);
    expect(heading()).toHaveTextContent("Mission");
  });

  it("keeps the PR number and the word `unstaged` as rungs, the PR and CI glyphs as the floor", () => {
    render(
      <ContextHeader
        workspaceName="X"
        branch="feat/x"
        gitStatus={{ branch: "feat/x", changedFiles: [{ path: "a.ts", status: "modified", staged: false, unstaged: true, conflicted: false }], ahead: 0, behind: 0, hasUpstream: false, conflicted: 0, aheadBehindKnown: true, operation: null }}
        pr={{ number: 128, url: "u", title: "t", isDraft: false, state: "open", checks: { state: "passing", failing: [] } }}
      />,
    );
    expect(screen.getByText("#128")).toHaveClass("octo-bar-rung-1439");
    expect(screen.getByText(/unstaged/)).toHaveClass("octo-bar-rung-1439");
    expect(screen.getByRole("img", { name: "Checks passing" }).closest(".octo-bar-rung")).toBeNull();
    // The value of the branch is the 1340px rung; its icon stays.
    const chip = screen.getByRole("button", { name: "Branch feat/x" });
    expect(chip.querySelector(".octo-bar-branch")).not.toBeNull();
    expect(chip.querySelector(".octo-bar-branch svg")).toBeNull();
  });
});
