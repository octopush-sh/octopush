# Check what git is about to send

Design for #1914: run the secret guard's scan from git's own `pre-push` step, with the commits and
the destination git gives it, instead of working both out from a command's text. This document is a
design, not code. It ends with the slices to build, one at a time.

**Revised on 2026-12-23** after two independent reviews of PR #1931, to a smaller first version:
attached to push commands only, never keeping git waiting, asking the remote nothing. What was left
out is in slice 12, each item with its condition.

Status of the evidence in this document:

- **Read in the code** (main at `64d6e2c8`, v0.4.231): section 2, and every function, table and file
  named as existing.
- **Run for this design**, on Linux with git 2.43.0, Git LFS 3.4.1, gh 2.89.0, npm and make, in
  throwaway repositories with local remotes: section 4, with a prototype of the wrapper and the hook
  in shell and Python. No Rust was built.
- **Run on a Mac on 2026-12-27** (macOS 15.8.3, a GitHub runner), by the script of slice 0: what that
  slice lists. The answers are under its table.
- **Not studied:** other products.

## 1. What this protects against

**It is a guard against accidents, not a cage.** An agent, a script or a person in a hurry pushes a
key they didn't mean to push, and the guard stops it before it leaves. It doesn't try to hold a
process that sets out to get around it. A process like that runs as the same user, and only a
sandbox holds it.

Not covered by this check, by class:

- a git run by its full path and told to skip or replace its hooks;
- a process that starts with its environment reset, or runs on another machine;
- a push started by a program that git itself runs;
- a client that doesn't run git's hooks;
- an upload that isn't a push: a web request, a package, a file copy;
- commit and tag messages, and large files stored outside git (Git LFS): slice 12;
- a commit hidden by a wrong local record of what the remote has (#1884): slice 12.

The person's own terminals and the apps Octopush didn't start are outside it by choice (5.4).

## 2. What is true today

| Where a push starts | What the guard does |
|---|---|
| **Talk** | Reads the command's text (`secret_scan::shell_plan`), scans what it would send (`shell_files`) and shows the secret card before anything runs (`chat_engine::guard_agent_command`). |
| **Push** in Review | `commands::push_branch_in` scans `secret_scan::push_files` first; a finding returns `AppError::SecretsFound` and opens `SecretGuardDialog`. |
| **A crew's Action stage** | `Orchestrator::secret_gate` scans the worktree before the stage starts, and parks it (`run_stages.secret_hold`). |
| **A mission that ships nothing** | No push at all (`ship_barrier`). |

All of it stays, apart from the button's own estimate (slice 6). The new check comes after it, where
git knows the answer.

## 3. The design in brief

- In the processes Octopush starts for an agent, `git` is a small wrapper of ours, first on PATH.
  Every command goes straight to the real git, except a push.
- For a push, and only for that one command, the wrapper gives git a hooks folder of ours. Git runs
  its `pre-push` with the exact commits and destination, and the hook hands them to the process that
  drives the work: the app, or a detached run's worker (the **driver** below), which scans them.
- Nothing to ask about: the person's own `pre-push` runs, with the same input, and decides.
- Something to ask about: the push is **refused at once**, everywhere, and a card is left. Once the
  person approves, the same push is run again and goes through. Git never waits for a person.
- Each Talk command **proves** that `git` is our wrapper, and each stage shows whether it was used.
  Where it isn't, Octopush says so and behaves as it does today.

## 4. What was run

| | Result |
|---|---|
| **What the hook gets** | The remote's name, the address in use after any rewriting (with a user and password if the config has them), and per ref the local and remote ids. A new ref has zeros. No lines at all when everything is up to date. |
| **What was listed is what is sent** | Also when the branch moves while the hook works. A refused push sent nothing and changed no file under `.git`. |
| **Our folder is missing, or its hook isn't executable** | Git would go on without the hook. The wrapper looked first, and refused. |
| **A hook whose interpreter is missing** | Git hangs. Ours is a `/bin/sh` script; one that can't start its helper refuses the push. |
| **Aliases** | An alias of push, an alias of an alias, quoted words: attached. An alias can bring options and settings of its own, so the wrapper expands it and then reads them as the caller's. |
| **`--no-verify`** | Long, shortened, or from an alias: the check ran and the person's hook didn't. As another option's value it wasn't mistaken for the option. |
| **The caller's own `-c core.hooksPath`** | The check ran, then the hook in the caller's folder. Every other `-c` was kept. |
| **The person's hooks folder** | `.git/hooks`, Husky's relative path (also from a subfolder), a global path with `~`, a linked worktree: their hook got the same arguments and lines, and its refusal held. |
| **Everything that isn't a push** | A commit ran the person's hooks as always, and `git lfs install` worked: neither ever met our folder. |
| **Git LFS** | Its `pre-push`, which uploads the files, ran after the check, and not at all when the push was refused. |
| **A submodule pushed along with its parent** | Checked too, each with its own hook after the check. |
| **By name from npm, make and a script** | Attached. `gh` finds git on PATH as well. |
| **`reference-transaction`** | Git looks for this hook in the same folder during a push, when it updates the tracking ref. With only `pre-push` there, the person's stopped running. Handed on, it ran. |
| **What is new, by the tracking refs** | A new branch from a clone that hadn't fetched: 1 commit. After merging 50 commits of the remote's: 1, against 51 by the remote's id alone. |
| **A commit removed from the remote by a force push** | The remote still stores it and says so when asked, and no branch reaches it. By the tracking refs it counts as new, so it is scanned. |
| **The proof line of 5.4**, in one long-lived bash | Told our git from a reordered PATH, an alias, a function and a remembered path. |
| **Cost** | 1 to 2 ms on a command that isn't a push. |

## 5. Attaching it

### 5.1 The wrapper

`git`, a `/bin/sh` script. It finds the subcommand past git's global options. One of git's own
commands other than `push` becomes the real git at once, with nothing changed. Anything else goes to
a helper (`octopush-mcp push-check`, a new mode, probed before use as the barrier's is), which:

1. **Expands aliases** as git does, until it reaches a command. It asks git for each alias, with the
   caller's own global options, so included and conditional configs count. As in git, an alias named
   after one of git's commands is ignored, and an external `git-<name>` on PATH wins over an alias. A
   push goes on to step 2. Anything else, an alias that runs a shell included, becomes the real git as
   typed. When an alias can't be expanded exactly, the command also runs as typed, and counts as **not
   proven** (5.4).
2. **Takes out a `core.hooksPath` the caller gave**, and passes it to our hook in a variable of ours.
   Every other setting stays where it was.
3. **Notes `--no-verify`** for the hook and puts `--verify` last. The caller asked to skip the
   repository's hook, and it is skipped. Octopush's check isn't the repository's.
4. **Checks our folder**: the folder and the hook are there and executable. If not, it writes them
   again; if it can't, it refuses, with a message.
5. **Adds one `core.hooksPath` entry** to the command's environment (`talk_shell::git_config_after`)
   and asks git which hooks folder it will now use. If the answer isn't ours, it refuses.
6. **Runs the real git**, and passes on its output, signals and exit code. The code tells the driver
   one thing only: whether that push went through, which spends its approval (7.2).

A `--dry-run` sends nothing, so it runs as typed.

The wrapper is written by the ship-nothing barrier's code (`ship_barrier.rs`: `sync_folder`,
`RealDirs`, `probe`). It isn't the barrier's wrapper, whose rules turn hooks, aliases and credentials
off. In a mission that ships nothing the barrier's `git` is there and this one isn't.

### 5.2 The folders

In Octopush's data folder, read-only and named by a hash of their content: one with the wrapper, one
with the hooks. **They are never deleted**, so a shell or a worker from before an update keeps the
ones it started with. They are a few KB each.

The hooks folder holds two scripts. `pre-push` is the check. `reference-transaction` only hands on to
the person's own, because git looks for it there during a push (section 4). No other hook and no hook
installer ever sees this folder.

### 5.3 The person's own hook

It runs after the check, never before: it may take minutes, and Git LFS uploads from it. The hook
folder is the caller's own if they gave one, else the one git names once our entry is taken away, in
the repository being pushed (a submodule has its own). Our entry and our variables are taken out before
it runs, so a git command inside it never looks for hooks in our folder. It gets the same arguments,
folder, input and environment as without us, writes straight to the terminal, and its exit code decides. If there is
none, or it isn't executable, there is nothing to run, as in git. If the folder can't be worked out,
the push is refused: skipping the person's hook would be our mistake.

### 5.4 Where it is attached, and the proof

| | Attached | How it proves that `git` is ours |
|---|---|---|
| Talk's shell (the agent and `$`) | Slice 4 | A line run before **each** command, tagged with the shell's nonce as `Barrier::report_line` is: the name `git` is a file, not an alias or a function, and the file is ours |
| Talk's other commands (sub-agents, sandboxed, background), and a crew's API stage | 4, 7 | The same line, run once in the same environment |
| The Push button | 6 | The app writes the command, and names the wrapper by its path |
| A crew's Claude Code stage | 7 | The wrapper leaves a marker in the stage's notes folder (section 8) when it is first called. The agent's own shell decides PATH, so nothing is assumed (slice 0 measures it). A marker shows that the wrapper was used, not that every call used it: the witness (slice 8) covers the rest. No marker at the end: the journal says the check saw no git in this stage |
| Detached runs and Routines; Codex stages | 9; 10 | As a stage |
| The person's terminals, setup scripts, dev servers, MCP servers | No | — |

**Not proven:** the command's row, or the run's journal, says "The push check isn't in front of git
here", and everything goes on exactly as today. The proof is about the moment the command starts; a
command that changes PATH halfway is the text reader's, as now.

**The person's own terminal** isn't attached. It is their shell, with the git and the PATH they
chose, and the person the guard would ask is the one typing.

### 5.5 Which layer catches what

| A push | Caught by |
|---|---|
| `git push` by name, in a proven shell or stage: typed, in a script, from npm, make or gh, through an alias of a git command | The hook; in Talk, after the text reader's first card |
| The submodules such a push takes along | The hook |
| The Push button | The hook (slice 6) |
| A git run by its full path; a push started by git itself or by a program git runs (a hook, a shell alias, an external git command); anywhere not proven | No change from today: the text reader and the hold before an Action stage, as far as they see it. Slice 12a widens the hook to them |
| What section 1 lists | Not this check |

## 6. What is scanned

### 6.1 From git's lines to commits

Deletions and lines with nothing new are dropped; with no lines left the push is allowed. The
**tips** are the local ids; a tag is followed to its commit, and a tag on a file or a folder is read
as that. The range is every commit the tips reach, less the ones 6.2 leaves out:
`Range { base: RangeBase::After(held), tips }`, which `range_files` already takes. Each commit is read
as today (`add_commit`): its added lines, a merge for the lines none of its parents has, the same
rules and the same masked previews. Objects are read by id, never through a local replacement.

### 6.2 What is left out

A commit is left out only if one of these reaches it:

1. a **remote id git gave the hook**, when that commit is here;
2. a **tracking ref of this remote** (`refs/remotes/<remote>/*`), when the address git gave is the
   one the remote is fetched from. The hook asks git for that one (`git ls-remote --get-url`, which
   uses no network), and the two are compared as host and repository (`git_url::parse_git_url`), or
   as written when they don't parse.

"The remote has this object" is never a reason. A push to an address with no name, or to another
address of a named remote, has only the first. A tracking ref that is behind makes the range wider,
never narrower.

**What this still trusts:** the local record. A tracking ref that is wrong can hide a commit, as it
can today. That is #1884. Slice 12b closes it by asking the remote.

### 6.3 Limits

Today's: 2,000 commits and 16 MB of added lines, plus 60 seconds. Past one, or with an object that
can't be read (a partial clone, a SHA-256 repository), the scan is "Not fully checked" and refuses as
a finding does. A shallow clone's oldest commit is read whole. A project's very first push can pass
2,000 commits: it asks once (slice 12c).

## 7. When there is something to ask about

### 7.1 The channel

- **One fixed socket per driver**: `~/.octopush/run/app.sock` for the app, `<8 characters>.sock` for a
  worker. The folder is 0700, and the peer must be the same user. Against accidents that is enough;
  the peer's program isn't checked. The names are short because macOS allows 104 bytes for the path.
  If the home folder is too long, or another Octopush holds the socket, nothing is attached there and
  it reads as not proven.
- **The ticket** is a variable in the process's environment: the driver's name, then 128 random bits.
  It says which socket to use and which conversation, stage or click this is. The app keeps only the
  tickets' hashes, on disk in the same folder, so a Talk shell that outlives a restart still belongs
  to its conversation.
- **The message** has a version, the repository's folders, the remote's name, the address **without
  its user and password**, and git's lines. The answer is allow, or refuse with the words to print.
  Nothing sent to the socket can approve anything: approvals come only from the app's own controls.
- **Caps:** 1 MB per message (about 6,000 refs), 2 scans at once per driver with the rest waiting
  their turn, 5 cards waiting per ticket (one more is refused without a card, and says that five are
  waiting). A longer list of refs isn't refused for ever: the hook sends its
  hash, its length and the part that fits, the card says "This push sends 9,000 refs, too many to
  check", and the approval is for that hash.
- **The driver reads the repository with the library** (`git2`). It never runs git in a folder a
  message names. The hook, which already runs there, asks git what the driver needs.

### 7.2 What an approval covers

One push: the **same tips, the same address, the same remote refs and the same findings** (their keyed
hashes, as the guard makes them today). For a part that wasn't read, the tips are what pins it.

It is **spent when that push goes through**: git exits 0. A push that fails for another reason, such as
the network or an expired sign-in, can be run again without asking the same question, **3 times at
most**. That is safe because the approval fits nothing else: a new commit, another address or another
finding asks again. An unused approval is dropped when the conversation is closed or the app quits; a
crew's, when its run ends.

**The first card's approval** (the text reader's) counts for the hook only if the address and the
remote refs the hook sees are the ones that card showed, and it finds nothing the card didn't show.
So from slice 5 that card names both. If they differ, the hook refuses, and its card says "This push
goes to github.com/acme/other, not to the address you approved."

Going the other way, the text reader doesn't ask again about what an unspent approval from the hook
covers: the hook is about to check it exactly.

### 7.3 Talk

The push ends refused, with our line above git's own. The turn then shows the secret card that exists
today, with where the push was going: "possible secret · Anthropic API key in src/a.ts:3 · 3 commits
to github.com/acme/app, `feat/login`". It waits as every card does, without a limit, because nothing
runs behind it.

- **Push regardless:** the agent is told "The user approved this push. Run the same `git push` again,
  and only that." The rest of the command isn't repeated.
- **Leave it out:** the agent is told what was found and where, and not to retry.
- **A `$` command** opens today's dialog, then offers **Run it again**.
- **A background command** leaves its card in the conversation; the agent hears the answer on its next
  turn.
- **Stop** ends git and the hook as any command, and the card with them.

### 7.4 The Push button

The hook's refusal comes back as `SecretsFound` and opens today's dialog. **Push regardless** pushes
again with that approval. `push_files`, the button's own estimate, goes.

### 7.5 Crews

1. The push is refused. The agent reads "Octopush held this push. The director decides. Stop here and
   say the push is held."
2. The driver stores the hold (`run_stages.secret_hold`, with one new optional list: each push's
   address, refs, tips and fingerprint) and journals "Held at the push to github.com/acme/app: …".
3. When the agent's turn ends the stage **parks**. It never completes over a push that was held, so
   needs-you, the notification and the webhook come as for any hold.
4. **Push regardless** resumes the stage in its own session ("The director approved this push. Run it
   again."), or starts it again when the session can't be resumed. A stage that starts again is told to
   push the commits that are already there and to make no new ones: new commits would change the tips
   and ask the director a second time.

If the agent takes the key out and pushes again, there is nothing left to ask: that push goes through,
the hold is cleared and the journal says both. Every checked push has a journal line: "secret guard:
3 commits checked before the push to github.com/acme/app". `waiting_on` and the Approve arm of
`apply_checkpoint_action` assume a held stage never started, and learn that it may have. The hold
before an Action stage stays as it is.

## 8. When the check can't run

A push through the wrapper is then refused, not let through, and says why. That is a promise about the
wrapper only; 5.5 says what the other layers do.

| What happened | Talk | A crew |
|---|---|---|
| The driver can't be reached, or doesn't answer in 90 seconds (a scan stops at 60) | The row says "Not checked, so not sent" and offers **Run it again** | The stage **parks**: "A push couldn't be checked" |
| The helper is gone, or our folder can't be put back | The same | The same |
| The person's hooks folder can't be worked out | The same, with git's error | The same |
| A scan that didn't finish | A card, "Not fully checked" | A hold, "Not fully checked" |

**How the driver learns of a refusal it never heard.** The hook leaves a one-line note: for a stage,
in a temporary folder of its own, named in its environment (a sandboxed stage can write there), which
the driver reads when the stage ends; for Talk, beside the socket.

**How often a clean push would be refused.** In Talk the app is what runs the turn, so it is there. In
a crew the driver is the app or the worker that runs the stage, so it is there too. What is left: a
background command that pushes while Octopush is closed, and the seconds of a restart or an update.
That should be rare, and slice 4 counts it before anything is ever refused.

**An app update while a worker runs.** The worker keeps the wrapper and hooks it started with (5.2).
The helper they call is the new app's. It speaks the previous version of the message too, so it
understands an older worker. While the updater swaps the app the helper can be missing: the script
tries for 10 seconds, then refuses and leaves its note, and the stage parks.

**Turning it off** is today's switch, Settings › General › Safety. Off, nothing new is attached, and
a shell that has the wrapper is told "off" and pushes. A crew's journal says so.

## 9. The text reader

It stays, and keeps asking. It is the first card, it is what checks a commit as it is made, and it
covers the pushes the hook doesn't (5.5).

**What may change, in slice 11.** When it can't tell what a command will push, it asks. It may stop
asking for **one** command, when the shell has just proven for that command that `git` is our wrapper.
What it finds, it still shows.

**The condition is measured on one Mac, with no telemetry:**

- **Parity:** every push form in the reader's tests also has a test against the hook.
- **A comparison.** From slice 4, for each Talk command the app compares the reader's plan
  with git's lines: the same, wider, narrower, another destination, or "couldn't tell". Settings ›
  General › Safety gets a quiet **Copy push check report**: counts only, kept on disk across restarts
  and updates, with no repository, branch, address, path or command in it.
- **The bar:** at least 30 commands the reader couldn't tell, git's lines seen for every one that
  pushed, every "narrower" and "another destination" explained in the PR, and no push in a proven shell
  that only the witness (slice 8) saw. It can't be read while the person sets `GIT_TRACE2_EVENT`
  themselves, and the report says so. One Mac measures one person's shell; the parity tests carry the
  rest.

## 10. What is written, and what leaves the Mac

**Nothing is written to the repository**, its config or the global git config. Octopush writes the two
folders of 5.2, the ticket hashes, Talk's notes and the report's counts in its own folders, and a stage's notes in that
stage's temporary folder.
A push that goes through writes what `git push` writes.

**Nothing new leaves the Mac** in slices 0 to 11. The check makes no connection of its own.

Slice 12b changes that: asking the remote sends it commit ids, those being pushed among them. That
slice, and not before, changes every place that describes it:

- the Settings row that ends "Nothing is sent anywhere." (`GeneralPane.tsx`);
- the Privacy pane's outbound list (`PrivacyPane.tsx`, `OUTBOUND`), which already names "your git
  remotes" and gains what is sent;
- the entry in `docs/FEATURES.md` that calls the scan local and offline;
- the site, once it is on stable: the secret guard's section of the `git-and-github` page. The privacy
  policy already names the remotes; the slice reads it again.

## 11. Slices

Each is one PR of at most 800 lines, tests included. "Real git" means local bare remotes and every git
on the machine: the macOS runner's job already runs `cargo test`, so `.github/` doesn't change. Every
user-visible slice updates FEATURES and carries a changeset. **None of slices 0 to 11 touches a
human-only area.** High-risk reviews (`VISION.md` §8) are marked **HR**; every slice is reviewed by an
agent that didn't write it.

**0. A Mac spike.** `scripts/spikes/push-check-mac.sh`: one command, throwaway folders, a short table
at the end. No product code. What it asks, and what each answer changes:

| Question | If not as hoped |
|---|---|
| Apple's git behind `/usr/bin/git`: its version, and does it read the entries (git 2.31 and later)? | The wrapper attaches with `-c` instead of an entry |
| Husky, lefthook and `pre-commit`: installed, then a push through the wrapper | That layout is handled in slice 2, or listed as not supported |
| Git LFS: does its upload run after the check? | Slice 2 waits for a fix |
| `git` in Claude Code's own shell: is it ours, and does its documented environment file make it so? | Slice 7 sets that file; if neither works, Claude Code stages stay as today and slice 7 ships API stages |
| The socket and the notes folder, from a sandboxed command | The sandbox profile gets one rule, for those two paths |

It runs on any Mac. The Claude Code question (`--claude`) is asked against a stand-in for the API, with
a home of its own, so nobody has to be signed in.

*What it said* (#1932), with Apple's git attached and every push to a local bare remote:

| Question | Answer | What it means |
|---|---|---|
| Does it read the entries? | Yes: Apple's 2.39.5 behind `/usr/bin/git`, and Homebrew's 2.56.1 | Slice 2 attaches with an entry |
| Husky 9.1.7, lefthook 2.3.3, `pre-commit` 4.7.0 | Yes. The check ran first, then the tool's hook with its refusal kept, and neither ran past a refused check. None wrote in our folder | Supported as they are |
| Git LFS 3.8.1 | Yes. It uploaded after the check, and nothing when the push was refused | Nothing to wait for |
| The socket, from a command whose writes are confined | Reached | No rule |
| The socket, from the first build's sandbox, where only the loopback is open | Refused. With `(allow network-outbound (literal "<the socket>"))`, reached | That profile gets this one rule, in slice 7 |
| A note in the stage's own temporary folder, from that stricter sandbox | Written | No rule |
| `git` in Claude Code 2.1.358's own shell | Ours. It keeps the PATH it was started with, also when startup files put another folder first. **Not** when they make `git` an alias | An alias is what slice 7 must handle |
| The same alias, and `CLAUDE_ENV_FILE` naming a file that drops it | Ours | Slice 7 sets that file |

Not covered: it was one clean GitHub runner, with zsh as Claude Code's shell, not a Mac someone works
on; the sandbox profiles were written as the app writes them, but aren't the app's own (slice 7's
tests use those); startup files other than a PATH and an alias; bash or fish; an older macOS.

**1. From git's lines to a scan.** `push_check/given.rs`, `secret_scan::given_files`. No surface.
*Real git:* new, forced, deleted, `--all`, `--tags`, `--mirror`; tags on anything; 6.2's two rules and
their limits; a key added and removed again; a merge of the remote's branch; a commit removed by a
force push; shallow, partial and linked checkouts; a custom fetch refspec and a remote with several
addresses, which may only widen the range. *Mac:* no.

**2. The wrapper, the folders, the person's hook.** Sections 5.1 to 5.3; the check allows everything.
Tests attach it, the app doesn't. *Real git:* every row of section 4; a folder put back; signals and
exit codes passed on; exactly one `git` in a ship-nothing mission; 5.1's alias rules, included and
conditional configs among them; a git command inside the person's hook; what is left when our data
folder is deleted under a live shell (Talk's proof line sees it, a stage doesn't). *Mac:* spike rows 1
to 3. **HR**

**3. The channel.** `push_check/server.rs`: 7.1, the notes, the versions. Allow and refuse only.
*Real git:* no driver, a slow one, one that dies, an unknown ticket, a message that is too long,
malformed or from another version; no credential and no finding's value in a message or a log.
*Mac:* the socket path. **HR**

**4. Talk, observing.** Attached with its proof. It scans and compares; it **never refuses** and shows
no card, and where 5.1 would refuse, the wrapper leaves a note and runs the push as typed. The report
of section 9 counts both. *Real git:* each way Talk runs a command; the proof before each; a restart;
an unreachable driver counted and let through. *Mac:* one day of real use, read in the report.

**5. Talk refuses.** 7.2, 7.3 and Talk's half of section 8. The first card names the address and the
refs. *Real git:* approve and run again; leave out; another destination than the first card's; new
commits after an approval; an approval spent by a push that went through, kept by one that failed, and
gone after 3; Stop; a sixth card; a list of refs over the cap. *Mac:* no. **HR**

**6. The Push button.** 7.4. *Real git:* a finding, the approval, a key added in between, the person's
hook refusing with its own output shown, Commit and push. *Mac:* one push by hand.

**7. Crews**, in two PRs. The refusal and the parking go together: a stage that was refused and then
completed would be worse than today.
**7a** attaches API and Claude Code stages, refuses, parks, journals; approving starts the stage again.
**7b** resumes it in the same session. *Real git:* a scripted agent of each kind; approve, send back,
abort; a clean push after a held one; an unheard refusal; not proven; a hold saved by today's build.
*Mac:* spike row 4. **HR**

**8. The witness.** Git can report the commands it runs to a socket (`GIT_TRACE2_EVENT`; run here, it
listed the push and the hook it started). The driver keeps one thing from it, in memory: a push that
ran no check. Talk's row or the run's journal then says "A push went out without the check." Not set
when the person uses that variable themselves. Those events carry each command's arguments, addresses
with credentials included: the driver reads only the event's name and the hook's, and logs nothing.
*Real git:* seen by name and by path; nobody
listening; the cost per command. *Mac:* no.

**9. Detached runs and Routines.** The worker's socket. *Real git:* the app closed; the lease lost
while a push is held; two runs at once; an update in the middle. *Mac:* one Routine overnight. **HR**

**10. Codex.** *Real git:* as 7. *Mac:* a push, the socket and the notes from inside Codex's own
sandbox. If they don't work, Codex stages stay as today and the journal says so. **HR**

**11. The reader asks less.** Section 9, when its bar is met, with the report in the PR. *Real git:* the
parity tests. *Mac:* the report. **HR**

**12. Later, each on its own condition.**

| | Condition |
|---|---|
| **a. Every git, not only by name.** The entry in the whole environment, for a full path and for what git starts. Our folder then stands in for every hook, so each must be handed on, and installers must be shown the repository's | The witness shows real pushes that go this way |
| **b. Ask the remote.** A commit is left out only if the remote says it has it **and** one of the refs it advertises reaches it. In a clone that hasn't fetched, no advertised commit is here to tell that from, so its commits (no files) are fetched into a scratch repository of ours: 140 KB for 50 commits, and nothing written in the person's. (Fetched into theirs, git wrote settings to their config.) **Closes #1884.** It changes privacy copy, so it needs `agent-ok` | Slice 5 on stable; the owner told; which hosts answer the question measured first, and an answer never judged by git's exit code |
| **c. First pushes, read whole**, with a time limit instead of 2,000 commits | The report shows them asking |
| **d. Commit and tag messages, and Git LFS files** | Slice 5 on stable |
| **e. Sessions Octopush begins on its own** (#1831) | They ship; they then hold as a crew does |
| **f. A hook in the config instead of a folder** (git 2.54) | The oldest git we meet has it |

## 12. Where we go further

- **git says what it will send**, after every variable, script and setting, for every agent and vendor
  that works through the wrapper. Nothing is installed in the repository, and nobody else who clones it
  notices anything.
- **It proves itself, or says it didn't.** Each Talk command knows whether the check was in front of
  git. A stage knows whether it was ever seen, and the witness (slice 8) reports a push that went round
  it. The person reads both where the work is.
- **One rule everywhere.** Refuse, leave a card, run it again: in Talk, on the button, and in a crew at
  three in the morning, which parks with its session kept.
- **The person's hooks keep their place**: same order, same input, same say.
- **An approval means one push**: these commits, to this place, once they get there.
- **Looking ahead:** longer unattended runs and more agents pushing at once need a record a reviewer can
  trust. Each push a crew makes through the wrapper has a journal line saying what was checked and where
  it went.

## 13. For the owner

Nothing to decide for slices 0 to 11: no price, no legal text, no new place user data goes, no
principle of `VISION.md` changed. **One line for later, with slice 12b:** to tell which commits are
new, Octopush would ask the remote you push to, which sends it commit ids and changes the sentence
"Nothing is sent anywhere."

Decided by the PM after the review: attach to push commands only; never wait; what an approval covers;
ask the remote nothing for now; no check of the peer's program; the reader keeps asking; prove, never
assume.
