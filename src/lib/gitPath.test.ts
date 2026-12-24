import { describe, expect, it } from "vitest";
import { diffHeaderPath, unquoteGitPath } from "./gitPath";

describe("unquoteGitPath", () => {
  it("reads git's quoting back, and leaves a plain path alone", () => {
    expect(unquoteGitPath('"shots/dise\\303\\261o 10.11\\342\\200\\257AM.png"')).toBe("shots/diseño 10.11\u202fAM.png");
    expect(unquoteGitPath('"a \\"b\\" \\\\ \\t.png"')).toBe('a "b" \\ \t.png');
    expect(unquoteGitPath("a/plain name.png")).toBe("a/plain name.png");
  });
});

describe("diffHeaderPath", () => {
  it("is the new side's path, quoted on either side or neither", () => {
    expect(diffHeaderPath("diff --git a/my file.ts b/my file.ts")).toBe("my file.ts");
    expect(diffHeaderPath("diff --git a/old.png b/new.png")).toBe("new.png");
    expect(diffHeaderPath('diff --git "a/caf\\303\\251.png" b/cafe.png')).toBe("cafe.png");
    expect(diffHeaderPath('diff --git a/cafe.png "b/caf\\303\\251.png"')).toBe("café.png");
    expect(diffHeaderPath("+diff --git a/x b/x")).toBeNull();
    expect(diffHeaderPath("index 1..2 100644")).toBeNull();
  });
});
