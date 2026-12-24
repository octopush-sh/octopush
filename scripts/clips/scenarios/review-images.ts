// `review-images` — `default`, with images in the active workspace's working
// tree (#1890): a chart that changed (larger, one more bar), a new logo with a
// transparent ground, and an archive that grew. So Review shows a before and
// after, one image alone, and the summary line of any other binary.
import type { Scenario } from "./types";
import type { FileVersion, FileVersionRef } from "../../../src/lib/ipc";
import type { FileChange, GitStatus } from "../../../src/lib/types";
import { defaultScenario } from "./default";

const CHART = "docs/images/runs-by-week.png";
const LOGO = "docs/images/logo.png";
const ARCHIVE = "fixtures/sample-export.zip";

const changed = (path: string, status: FileChange["status"]): FileChange => ({ path, status, staged: false, unstaged: true, conflicted: false });
const STATUS: GitStatus = {
  ...(defaultScenario.commands.get_git_status as GitStatus),
  changedFiles: [changed(CHART, "modified"), changed(LOGO, "new"), changed(ARCHIVE, "modified")],
};

const DIFF = [
  `diff --git a/${CHART} b/${CHART}`,
  "index a1a1a1a..b2b2b2b 100644",
  `Binary files a/${CHART} and b/${CHART} differ`,
  `diff --git a/${LOGO} b/${LOGO}`,
  "new file mode 100644",
  "index 0000000..c3c3c3c",
  `Binary files /dev/null and b/${LOGO} differ`,
  `diff --git a/${ARCHIVE} b/${ARCHIVE}`,
  "index d4d4d4d..e5e5e5e 100644",
  `Binary files a/${ARCHIVE} and b/${ARCHIVE} differ`,
  "",
].join("\n");

const image = (id: string, width: number, height: number, size: number): FileVersion => ({
  id, size, kind: "PNG image", lfs: false, preview: "image", mime: "image/png", width, height,
});
const archive = (id: string, size: number): FileVersion => ({
  id, size, kind: "ZIP archive", lfs: false, preview: "none", mime: null, width: null, height: null,
});
const VERSIONS: Record<string, FileVersion> = Object.fromEntries(
  [
    image("a1a1a1a", 880, 500, 41_300),
    image("b2b2b2b", 960, 560, 52_800),
    image("c3c3c3c", 480, 300, 9_420),
    archive("d4d4d4d", 184_000),
    archive("e5e5e5e", 311_000),
  ].map((v) => [v.id, v]),
);

/** Drawn here rather than kept as a file: nothing to license, nothing to ship. */
function draw(id: string): Promise<ArrayBuffer> {
  const { width, height } = VERSIONS[id] as { width: number; height: number };
  const canvas = Object.assign(document.createElement("canvas"), { width, height });
  const ink = canvas.getContext("2d")!;
  if (id === "c3c3c3c") {
    ink.lineWidth = 34;
    ["hsl(210 45% 30%)", "hsl(28 60% 55%)"].forEach((colour, i) => {
      ink.strokeStyle = colour;
      ink.beginPath();
      ink.arc(180 + i * 120, 150, 84, 0, Math.PI * 2);
      ink.stroke();
    });
  } else {
    const after = id === "b2b2b2b";
    ink.fillStyle = "hsl(40 30% 96%)";
    ink.fillRect(0, 0, width, height);
    ink.fillStyle = "hsl(210 20% 25%)";
    ink.font = "600 34px sans-serif";
    ink.fillText("Runs by week", 48, 72);
    (after ? [150, 230, 190, 310, 370] : [150, 230, 190, 250]).forEach((h, i, bars) => {
      const step = (width - 96) / bars.length;
      ink.fillStyle = after && i >= 3 ? "hsl(152 38% 45%)" : "hsl(210 38% 58%)";
      ink.fillRect(48 + i * step, height - 48 - h, step - 28, h);
    });
  }
  return new Promise((done) => canvas.toBlob((blob) => done(blob!.arrayBuffer()), "image/png"));
}

export const reviewImages: Scenario = {
  ...defaultScenario,
  name: "review-images",
  description: "`default` with a changed image, a new one with a transparent ground, and a changed archive in the active workspace's working tree.",
  commands: {
    ...defaultScenario.commands,
    get_git_status: STATUS,
    get_git_diff: DIFF,
    describe_file_version: (a) => VERSIONS[(a.version as FileVersionRef).id ?? ""] ?? null,
    file_version_image: (a) => draw((a.version as FileVersionRef).id!),
  },
};
