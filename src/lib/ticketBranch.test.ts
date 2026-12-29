import { describe, expect, it } from "vitest";
import { headName, remoteCopies, ticketBranch } from "./ticketBranch";

describe("ticketBranch", () => {
  it("prefers a local branch to a remote one", () => {
    expect(ticketBranch(["main", "feat/ENG-42-login"], ["origin/ENG-42-login-v2"], "ENG-42")).toBe("feat/ENG-42-login");
    expect(ticketBranch(["main"], ["origin/dev", "origin/ENG-42-login"], "ENG-42")).toBe("origin/ENG-42-login");
  });

  it("matches the key whole", () => {
    expect(ticketBranch(["feat/ENG-4-x", "feat/ENG-420", "ENG-42.1"], ["origin/XENG-42"], "ENG-42")).toBeNull();
    expect(ticketBranch(["feat/ENG-42-x"], [], "ENG-4")).toBeNull();
    expect(ticketBranch(["feat/ENG-42.fix"], [], "ENG-42")).toBe("feat/ENG-42.fix");
  });

  it("in any case and in any place", () => {
    for (const name of ["feat/eng-42-sign-in", "Eng-42", "fix_ENG-42", "ENG-41-ENG-42-both", "release-2-eng-42"]) {
      expect(ticketBranch(["main", name], [], "ENG-42"), name).toBe(name);
      expect(ticketBranch(["main"], [`origin/${name}`], "ENG-42"), name).toBe(`origin/${name}`);
    }
  });

  it("one named for the ticket comes before one that names it after another", () => {
    expect(ticketBranch(["ENG-41-ENG-42-both"], ["origin/eng-42-sign-in"], "ENG-42")).toBe("origin/eng-42-sign-in");
  });

  it("matches an Epiku story's dotted key exactly", () => {
    expect(ticketBranch(["feat/ST-1.10-other", "feat/ST-1-other", "feat/ST-1.1-sample"], [], "ST-1.1")).toBe("feat/ST-1.1-sample");
    expect(ticketBranch(["feat/ST-1.10-other", "feat/ST-1x1"], ["origin/ST-1.1.2"], "ST-1.1")).toBeNull();
  });

  it("skips the branches of earlier tests, here and on the remote, and no other in test/", () => {
    expect(ticketBranch(["main", "test/ENG-42", "test/ENG-42-2"], ["origin/test/ENG-42", "origin/ENG-42-sign-in"], "ENG-42")).toBe("origin/ENG-42-sign-in");
    expect(ticketBranch(["test/ENG-42", "test/eng-42-3"], ["origin/test/ENG-42"], "ENG-42")).toBeNull();
    expect(ticketBranch(["test/ST-1.1", "test/ENG-42-sign-in"], [], "ENG-42")).toBe("test/ENG-42-sign-in");
  });

  it("is null when no branch carries the key", () => {
    expect(ticketBranch(["main", "dev"], ["origin/main"], "ENG-42")).toBeNull();
  });
});

describe("a branch and its remote copies", () => {
  const local = ["main", "feat/ENG-42"];
  const remote = ["origin/ENG-42", "origin/feat/ENG-42", "fork/feat/ENG-42"];
  it("are the remote-tracking ones of its whole name", () => {
    expect(remoteCopies("feat/ENG-42", local, remote)).toEqual(["origin/feat/ENG-42", "fork/feat/ENG-42"]);
    expect(remoteCopies("origin/feat/ENG-42", local, remote)).toEqual([]);
  });
  it("share the name a pull request's head has", () => {
    expect(headName("feat/ENG-42", local)).toBe("feat/ENG-42");
    expect(headName("origin/feat/ENG-42", local)).toBe("feat/ENG-42");
  });
});
