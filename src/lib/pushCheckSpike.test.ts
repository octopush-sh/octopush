// @vitest-environment node
// scripts/spikes/push-check-mac.sh (#1932), on the lines Linux can answer.
// Nothing is downloaded: the tools on PATH are stand-ins written here. Every
// run starts in a throwaway repository with work in it, which must be exactly
// as it was afterwards.
// @ts-expect-error node:child_process is untyped in this project
import { execFileSync, spawn } from "node:child_process";
// @ts-expect-error node:fs is untyped in this project
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
// @ts-expect-error node:http is untyped in this project
import { createServer } from "node:http";
// @ts-expect-error node:os is untyped in this project
import { homedir, hostname, tmpdir, userInfo } from "node:os";
// @ts-expect-error node:path is untyped in this project
import { join, resolve } from "node:path";
// @ts-expect-error node:process is untyped in this project
import process from "node:process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const SCRIPT: string = resolve("scripts/spikes/push-check-mac.sh");
const box: string = mkdtempSync(join(tmpdir(), "push-check-spike-"));
const home = join(box, "home");
const work = join(box, "work");
afterAll(() => rmSync(box, { recursive: true, force: true }));

function program(folder: string, name: string, text: string) {
  mkdirSync(join(box, folder), { recursive: true });
  writeFileSync(join(box, folder, name), `#!/bin/sh\n${text}\n`);
  chmodSync(join(box, folder, name), 0o755);
}

/** Every file under `folder` with its content, git's own included. */
function files(folder: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const name of readdirSync(folder, { recursive: true }) as string[]) {
    const path = join(folder, name);
    found[name] = statSync(path).isDirectory() ? "a folder" : readFileSync(path, "latin1");
  }
  return found;
}
const left = (): string[] => readdirSync("/tmp").filter((name: string) => name.startsWith("spike."));

type Run = { args?: string[]; script?: string; env?: Record<string, string>; started?: (group: number, said: string) => void };

/** Runs it with `folders` first on PATH. The person's folder and home stay as they were, and nothing is left in /tmp. */
async function run(folders: string[], { args = [], script = SCRIPT, env = {}, started }: Run = {}) {
  const before = { work: files(work), home: files(home), tmp: left() };
  const child = spawn("/bin/bash", [script, "--no-download", ...args], {
    cwd: work,
    detached: true,
    env: { ...process.env, HOME: home, SAMPLE_TOKEN: "sample", PATH: [...folders.map((f) => join(box, f)), process.env.PATH].join(":"), ...env },
  });
  let [out, said] = ["", ""];
  child.stdout.on("data", (text: string) => { out += text; });
  child.stderr.on("data", (text: string) => { said += text; started?.(child.pid, said); });
  const status: number = await new Promise((done) => child.on("close", done));
  expect({ work: files(work), home: files(home), tmp: left() }, said).toEqual(before);

  const lines = out.trim().split("\n");
  const rows = lines.slice(2).map((line) => line.slice(2, -2).split(" | "));
  if (status === 0) expect(lines.slice(0, 2)).toEqual(["| Question | Answer | Version | If not as hoped |", "|---|---|---|---|"]);
  for (const row of rows) {
    expect(row).toHaveLength(4);
    expect(row.every((cell) => cell.length > 0)).toBe(true);
    // What a person's machine is called stays out of what they paste.
    for (const name of [homedir(), home, box, resolve("."), "/tmp/", hostname(), userInfo().username]) {
      expect(row[1] + row[2]).not.toContain(name);
    }
  }
  const answers = Object.fromEntries(rows.map((row) => [row[0], row[1]]));
  const answer = (question: string) => rows.find((row) => row[0].startsWith(question))?.[1];
  return { status, answer, answers, said };
}

// The lines asked here are Linux's; on a Mac the script itself is the check.
describe.runIf(process.platform === "linux")("push-check-mac.sh", { timeout: 60_000 }, () => {
  beforeAll(() => {
    for (const folder of [home, work]) mkdirSync(folder);
    // Read by any git that found this home: a push would then go nowhere.
    writeFileSync(join(home, ".gitconfig"), "[url \"file:///nowhere\"]\n\tinsteadOf = file://\n");
    const git = (...args: string[]) => execFileSync("/usr/bin/git", args, { cwd: work, env: { PATH: process.env.PATH, HOME: box, GIT_CONFIG_GLOBAL: "/dev/null" } });
    git("init", "-q", "-b", "main");
    for (const [name, text] of [["package.json", "{\"name\":\"theirs\"}\n"], [".gitignore", "theirs\n"], ["notes.txt", "theirs\n"]]) writeFileSync(join(work, name), text);
    git("add", "-A");
  });

  it("answers what Linux can, and says what it skips", async () => {
    program("tools", "pre-commit", [
      "if [ \"$1\" = --version ]; then echo \"pre-commit 0.0.0\"; exit; fi",
      "theirs=$(sed -n 's/^ *entry: //p' .pre-commit-config.yaml)",
      "printf '#!/bin/sh\\ncat >/dev/null\\n%s\\n' \"$theirs\" > .git/hooks/pre-push",
      "chmod +x .git/hooks/pre-push",
    ].join("\n"));
    const { status, answer } = await run(["tools"]);
    expect(status).toBe(0);
    expect(answer("The system's git")).toBe("yes");
    expect(answer("pre-commit")).toBe("yes");
    expect(["yes", "skipped: not installed"]).toContain(answer("Git LFS"));
    expect([answer("Husky"), answer("lefthook")]).toEqual(["skipped: --no-download", "skipped: --no-download"]);
    expect(answer("The check's socket")).toBe("skipped: macOS only");
    expect(answer("Claude Code")).toBe("skipped: not asked (--claude)");
  });

  it("notices a git, a hook and a Claude Code that don't do as hoped", async () => {
    // One that doesn't know the entries, as before 2.31; one that installs
    // nothing; and one that starts no command.
    program("odd", "git", "unset GIT_CONFIG_COUNT\nexec /usr/bin/git \"$@\"");
    program("odd", "pre-commit", "[ \"$1\" != --version ] || echo \"pre-commit 0.0.0\"");
    program("odd", "claude", "if [ \"$1\" = --version ]; then echo \"0.0.0 (sample)\"; else echo \"no session in $HOME: $SPIKE_SELF/a.sh, $SPIKE_FROM\"; fi");
    const { answer, said } = await run(["odd"], { args: ["--claude"] });
    expect(answer("The first git on PATH")).toBe("no; with -c, yes");
    expect(answer("pre-commit")).toBe('no: what ran was "check", not "check pre-commit"');
    expect(answer("Claude Code")).toBe("couldn't tell: no session in .../home-plain: .../a.sh, ...");
    expect(said).toContain("This will run `claude --version`, then `claude -p` four times");
  });

  it("runs nothing when no folder can be made", async () => {
    for (const [name, text] of [["fails", "exit 1"], ["says nothing", "exit 0"], ["names the person's folder", "pwd"], ["names what isn't there", "echo /tmp/spike.nowher"]]) {
      program(name, "mktemp", text);
      const { status, said } = await run([name]);
      expect([status, said], name).toEqual([1, "No folder could be made under /tmp. Nothing was run.\n"]);
    }
  });

  it("stops, and says it couldn't tell, when a repository can't be made", async () => {
    for (const [name, refused] of [["no bare one", "*--bare*"], ["no other", "'init -q '*"], ["none", "init*"]]) {
      program(name, "git", `case "$*" in ${name === "no other" ? "*--bare*) ;; init*" : refused}) exit 1 ;; esac\nexec /usr/bin/git "$@"`);
      program(name, "pre-commit", "echo \"pre-commit 0.0.0\"; [ \"$1\" = --version ] || touch ran-here");
      // The script asks the system's git by its path.
      const copy = join(box, `${name}.sh`);
      writeFileSync(copy, readFileSync(SCRIPT, "utf8").replaceAll("/usr/bin/git", join(box, name, "git").replaceAll(" ", "\\ ")));
      const { answers } = await run([name], { script: copy });
      const asked = Object.entries(answers).filter(([, answer]) => !answer.startsWith("skipped: macOS") && !answer.startsWith("skipped: not asked"));
      expect(asked.length, name).toBeGreaterThanOrEqual(5);
      expect(asked.map(([, answer]) => answer), name).toEqual(asked.map(() => "couldn't tell: no repository could be made"));
    }
  });

  it("asks Claude Code past no proxy of the person's", async () => {
    const asked: string[] = [];
    const proxy = createServer((request: { url: string }, reply: { end: (text: string) => void }) => { asked.push(request.url); reply.end("proxied"); });
    await new Promise<void>((done) => proxy.listen(0, "127.0.0.1", done));
    const through = `http://127.0.0.1:${proxy.address().port}`;
    const env = Object.fromEntries(["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"].map((name) => [name, through]));
    program("curls", "claude", 'curl -s -m 5 "${ANTHROPIC_BASE_URL:-http://127.0.0.1:9}/v1/other" || echo unreachable');
    try {
      const { answer } = await run(["curls"], { args: ["--claude"], env: { ...env, NO_PROXY: "", no_proxy: "" } });
      expect(answer("Claude Code")).toContain("not_found_error");
      expect(asked).toEqual([]);
    } finally {
      proxy.close();
    }
  });

  it("leaves nothing behind when it is interrupted, twice or once", async () => {
    for (const [at, signals] of [["The machine's git", 2], ["Git LFS", 1], ["The machine's git", 5]] as const) {
      let sent = 0;
      const started = (group: number, said: string) => {
        if (sent > 0 || !said.includes(at)) return;
        for (sent = 1; sent <= signals; sent++) setTimeout(() => { try { process.kill(-group, "SIGINT"); } catch { /* It ended. */ } }, sent * 15);
      };
      const { status } = await run([], { started });
      expect(status, `${signals} at ${at}`).toBe(130);
    }
  });
});
