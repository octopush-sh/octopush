import { describe, it, expect } from "vitest";
import { withoutWorkspaceCd } from "./commandLabel";

const WS = "/Users/sample-person/.octopush/sketchbook";
const SPACED = "/Users/sample-person/My Projects/app";

describe("withoutWorkspaceCd (#1948)", () => {
  it.each([
    [`cd ${WS} && npm test`, "npm test"],
    [`cd ${WS}; npm test`, "npm test"],
    [`cd ${WS}\nnpm test`, "npm test"],
    [`  cd ${WS}/ &&\n  npm test && ls`, "npm test && ls"],
    [`cd "${WS}" && npm test`, "npm test"],
    [`cd '${WS}' && npm test`, "npm test"],
    // Only the first one goes: the rest is what the command does.
    [`cd ${WS} && cd src && ls`, "cd src && ls"],
  ])("drops a cd to the workspace: %j", (command, shown) => {
    expect(withoutWorkspaceCd(command, WS)).toBe(shown);
  });

  it("reads a workspace with a space, quoted or escaped", () => {
    for (const cd of [`cd "${SPACED}"`, `cd '${SPACED}'`, "cd /Users/sample-person/My\\ Projects/app"]) {
      expect(withoutWorkspaceCd(`${cd} && ls`, SPACED)).toBe("ls");
    }
  });

  it.each([
    // Another folder, one that only starts like it, one inside it or around it.
    "cd /tmp && npm test",
    `cd ${WS}-old && npm test`,
    `cd ${WS}/src && npm test`,
    "cd ~/.octopush && ls",
    "cd .. && ls",
    // Not a cd that the next command follows whatever happens.
    `cd ${WS} || npm test`,
    `cd ${WS} | cat`,
    `cd ${WS} & npm test`,
    // Nothing after it: the cd is what ran.
    `cd ${WS}`,
    `cd ${WS} &&`,
    `cd ${WS};`,
    // Not at the start, or not a plain word.
    `npm test && cd ${WS} && ls`,
    `echo cd ${WS} && ls`,
    "cd $PWD && ls",
    `cd "$HOME/.octopush/sketchbook" && ls`,
    `cd ${WS} src && ls`,
    "cd ~/.octopush/sketchbook && ls",
    "cd '~/.octopush/sketchbook' && ls",
  ])("keeps %j whole", (command) => {
    expect(withoutWorkspaceCd(command, WS)).toBe(command);
  });

  // `~` is this account's home. A workspace outside it can end the same way,
  // and dropping that `cd` would hide that the command ran somewhere else.
  it.each([
    ["cd ~/proj && rm -rf data", "/Users/Shared/proj"],
    ["cd ~/.octopush/sketchbook && ls", "/Users/another-sample/.octopush/sketchbook"],
  ])("keeps %j whole in %s", (command, workspace) => {
    expect(withoutWorkspaceCd(command, workspace)).toBe(command);
  });

  it("keeps every command whole when the workspace isn't known", () => {
    expect(withoutWorkspaceCd(`cd ${WS} && ls`)).toBe(`cd ${WS} && ls`);
    expect(withoutWorkspaceCd(`cd ${WS} && ls`, "")).toBe(`cd ${WS} && ls`);
  });
});
