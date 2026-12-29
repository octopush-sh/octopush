import { describe, expect, it } from "vitest";
import { scriptSummary } from "./setupSummary";

describe("scriptSummary", () => {
  it("is the first command, and how many lines run after it", () => {
    expect(scriptSummary("npm ci")).toEqual({ first: "npm ci", more: 0 });
    expect(scriptSummary("\n# install\n  npm ci  \n\nnpm run build\n# done\nnpm test\n")).toEqual({ first: "npm ci", more: 2 });
  });

  it("shows a script of comments, and says when there is none", () => {
    expect(scriptSummary("# nothing yet\n# later")).toEqual({ first: "# nothing yet", more: 1 });
    expect(scriptSummary("")).toBeNull();
    expect(scriptSummary(" \n\t\n")).toBeNull();
  });
});
