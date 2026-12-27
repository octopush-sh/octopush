// @vitest-environment node
// scripts/spikes/push-check-mac.sh (#1932), on the lines Linux can answer.
// Nothing is downloaded: the tools on PATH are stand-ins written here.
// @ts-expect-error node:child_process is untyped in this project
import { spawnSync } from "node:child_process";
// @ts-expect-error node:fs is untyped in this project
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
// @ts-expect-error node:os is untyped in this project
import { homedir, hostname, tmpdir, userInfo } from "node:os";
// @ts-expect-error node:path is untyped in this project
import { join } from "node:path";
// @ts-expect-error node:process is untyped in this project
import process from "node:process";
import { afterAll, expect, it } from "vitest";

const box = mkdtempSync(join(tmpdir(), "push-check-spike-"));
afterAll(() => rmSync(box, { recursive: true, force: true }));

function program(folder: string, name: string, text: string) {
  mkdirSync(join(box, folder), { recursive: true });
  writeFileSync(join(box, folder, name), `#!/bin/sh\n${text}\n`);
  chmodSync(join(box, folder, name), 0o755);
}

/** Runs it with `folders` first on PATH: the table's cells, by question. */
function run(folders: string[], ...args: string[]) {
  const home = join(box, "home");
  mkdirSync(home, { recursive: true });
  // Read by any git that found this home: a push would then go nowhere.
  writeFileSync(join(home, ".gitconfig"), "[url \"file:///nowhere\"]\n\tinsteadOf = file://\n");
  const left = (): string[] => readdirSync("/tmp").filter((name: string) => name.startsWith("spike."));
  const before = left();
  const out = spawnSync("/bin/bash", ["scripts/spikes/push-check-mac.sh", "--no-download", ...args], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, SAMPLE_TOKEN: "sample", PATH: [...folders.map((f) => join(box, f)), process.env.PATH].join(":") },
  });
  expect(out.status, out.stderr).toBe(0);
  expect(left().filter((name) => !before.includes(name))).toEqual([]);
  expect(readdirSync(home)).toEqual([".gitconfig"]);
  const lines: string[] = out.stdout.trim().split("\n");
  expect(lines.slice(0, 2)).toEqual(["| Question | Answer | Version | If not as hoped |", "|---|---|---|---|"]);
  const rows = lines.slice(2).map((line) => line.slice(2, -2).split(" | "));
  for (const row of rows) {
    expect(row).toHaveLength(4);
    expect(row.every((cell) => cell.length > 0)).toBe(true);
    // What a person's machine is called stays out of what they paste.
    for (const name of [homedir(), home, box, "/tmp/", hostname(), userInfo().username]) {
      expect(row[1] + row[2]).not.toContain(name);
    }
  }
  const answer = (question: string) => rows.find((row) => row[0].startsWith(question))?.[1];
  return { answer, said: out.stderr };
}

it("answers what Linux can, and says what it skips", { timeout: 60_000 }, () => {
  // Installs a hook as the real one does; a second hook of its own folder.
  program("tools", "pre-commit", [
    'if [ "$1" = --version ]; then echo "pre-commit 0.0.0"; exit; fi',
    "theirs=$(sed -n 's/^ *entry: //p' .pre-commit-config.yaml)",
    'printf \'#!/bin/sh\\ncat >/dev/null\\n%s\\n\' "$theirs" > .git/hooks/pre-push',
    "chmod +x .git/hooks/pre-push",
  ].join("\n"));
  const { answer } = run(["tools"]);
  expect(answer("The system's git")).toBe("yes");
  expect(answer("pre-commit")).toBe("yes");
  expect(["yes", "skipped: not installed"]).toContain(answer("Git LFS"));
  expect([answer("Husky"), answer("lefthook")]).toEqual(["skipped: --no-download", "skipped: --no-download"]);
  expect(answer("The check's socket")).toBe("skipped: macOS only");
  expect(answer("Claude Code")).toBe("skipped: not asked (--claude)");
});

it("notices a git, a hook and a Claude Code that don't do as hoped", { timeout: 60_000 }, () => {
  const git = "exec /usr/bin/git \"$@\"";
  // One that doesn't know the entries, as before 2.31.
  program("odd", "git", `unset GIT_CONFIG_COUNT\n${git}`);
  // One whose hook says yes to everything, and one that starts nothing.
  program("odd", "pre-commit", '[ "$1" = --version ] && echo "pre-commit 0.0.0"');
  program("odd", "claude", 'if [ "$1" = --version ]; then echo "0.0.0 (sample)"; else echo "no session in $HOME"; fi');
  const { answer, said } = run(["odd"], "--claude");
  expect(answer("The first git on PATH")).toBe("no; with -c, yes");
  expect(answer("pre-commit")).toBe('no: what ran was "check", not "check pre-commit"');
  expect(answer("Claude Code")).toMatch(/^couldn't tell: no session in \.\.\./);
  expect(said).toContain("This will run `claude --version`, then `claude -p` four times");
});

