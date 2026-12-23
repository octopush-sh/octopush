# Check what git is about to send

Design for #1914: run the secret guard's scan from git's own `pre-push` step, with the commits and
the destination git gives it, instead of working both out from a command's text. It also settles
#1884 (how far to trust the local record of what a remote has). This document is a design, not
code. It ends with the slices to build, one at a time.

Status of the evidence in this document:

- **Read in the code** (main at `64d6e2c8`, v0.4.231): everything in section 1, and every function,
  table and file this design names as existing.
- **Run for this design**, on Linux with git 2.43.0, Git LFS 3.4.1 and gh 2.89.0, in throwaway
  repositories with local bare remotes, no network and no credentials: every fact of section 3
  (F1 to F24), and a shell prototype of the folder, the forwarders and the wrapper of section 4.
  gh was run only to see how it finds git. No Rust was built.
- **From the tools' release notes as the designer knows them, not run here:** which git version
  brought each feature, and how Husky, lefthook and `pre-commit` install themselves. Each is marked.
- **Only a Mac can confirm:** Apple's git, seatbelt and unix sockets, Claude Code's own shell, and
  how long GitHub keeps a waiting connection open. Each is marked "verify in slice N", and
  section 12 lists them.
- **Not studied:** other products. This comes from git's documented behaviour and what Octopush
  already has.

## 1. What is true today

| Where a push starts | What the guard does |
|---|---|
| **Talk** (the agent, a sub-agent, a `$` command) | `secret_scan::shell_plan` reads the command's text, `shell_files` works out the commits, and the secret card asks before anything runs (`chat_engine::guard_agent_command`). |
| **Push** and **Commit and push** in Review | `commands::push_branch_in` scans `secret_scan::push_files`, then runs `git push --set-upstream origin '<branch>'` in the login shell. A finding comes back as `AppError::SecretsFound` and `SecretGuardDialog` asks. |
| **A crew's Action stage**, a detached run or a Routine included | `Orchestrator::secret_gate` scans the worktree against the base before the stage starts, and parks it (`run_stages.secret_hold`). |
| **A mission that ships nothing** | No push at all (`ship_barrier`, `refuse_publish`). |

All of them decide **before** git runs, so they work from two things git would know better: the
command's words, and the repository's own record of what the remote has (`refs/remotes/*`). Both
are read with care, and both are still second-hand. When they can't settle the matter the guard
asks, which is safe, and sometimes asks about nothing.

Three existing pieces carry most of what this design needs:

- **The barrier's machinery** (`ship_barrier.rs`): a read-only folder of small scripts, checked and
  rewritten before each start (`sync_folder`), a helper mode of `octopush-mcp` that proves itself
  before anything names it (`probe`), and the finder of the real program outside the workspace
  (`RealDirs`).
- **`GIT_CONFIG_*` entries** given to every agent process, after the ones it already has
  (`talk_shell::git_config_after`).
- **The approval broker** (`ApprovalBroker`): cards that wait, Stop, a reload of the view, the
  Dock badge and the menu bar.

## 2. The design in brief

- Every process Octopush starts **for an agent**, and its own Push button, runs git with a hooks
  folder of Octopush's. It is given through the environment, per process. Nothing is written to the
  repository, to its config or to the global git config.
- When git is about to push it runs that folder's `pre-push`, with the exact commit ids and the
  exact destination. The hook hands them to the process that started the work: **the app**, or the
  detached run's **worker**. That process (the *driver* below) scans exactly those commits.
- **What the remote already has is asked of the remote**, never read from the local record.
- Clean: the person's own `pre-push` hook then runs, with the same input, and decides as always.
- Something to ask: in **Talk** git waits while the card is up, for 5 minutes at most. The **Push
  button** gets its dialog. A **crew's stage** never waits: the push is refused, the stage parks,
  and the director decides, whether or not anyone is at the Mac.
- No answer, no app, no scan: **the push is refused**, with a sentence that says why.
- The text reader stays as the first card. It stops guessing: what it can't tell, git will.

## 3. What git does

Run with git 2.43.0. "The hook" is `pre-push`.

**What the hook is given**

| | Fact |
|---|---|
| F1 | Two arguments, the remote's name and its URL (the URL twice when the push names no remote), and one line per ref on its input: local ref, local id, remote ref, remote id. The local ref is what the push named: `HEAD`, or a commit id. A new ref has zeros for the remote id: 40, or 64 in a SHA-256 repository. |
| F2 | The URL is the one in use, after `pushInsteadOf`. It carries a user and password if the config has them there. Two `pushurl`s mean two runs of the hook, one per URL. |
| F3 | The remote id comes from the remote itself, in the same connection. What the local record (`refs/remotes/*`) says makes no difference to it. |
| F4 | `--all`, `--tags`, `--mirror` and globs arrive as plain lines, one per ref (3,000 refs were 500 KB). A deletion is `(delete)` with zeros and sends no commit. A tag can be a tag object, a commit or a blob. |
| F5 | A ref git itself rejects (not a fast-forward, without force) isn't listed, and the others in that push still go out. |
| F6 | The hook runs with **no lines at all** when everything is up to date, and it also runs for `--dry-run`. |
| F7 | It starts at the top of the worktree. `GIT_DIR` is set in a linked worktree and isn't in a main checkout. |

**What holds while it waits**

| | Fact |
|---|---|
| F8 | What was listed is what is sent. A commit added to the branch while the hook waited stayed here. |
| F9 | If the remote's branch moves meanwhile, the remote refuses the update. |
| F10 | Any non-zero exit refuses the whole push: nothing sent, no tracking ref, no upstream set; git prints `error: failed to push some refs to '<url>'` and exits 1. |
| F11 | Ctrl-C to the group ends git and the hook. If git alone is killed, the hook lives on and nothing is sent, whatever it answers. |
| F12 | If the remote closes the connection while the hook waits (simulated with a local stand-in for ssh), a yes comes too late: git ends with exit 141 and **prints nothing**. |

**Where git goes on without the hook, or stops badly**

| | Fact |
|---|---|
| F13 | `--no-verify` skips it. A later `--verify` in the same command brings it back. `git send-pack` runs no hook. |
| F14 | A hooks folder that isn't there, or a hook that isn't executable: git **pushes without it** (a hint in the second case only). |
| F15 | A hook whose interpreter is missing leaves `git push` **hanging**. A `/bin/sh` script that can't start its own helper exits 127, and the push is refused. |

**How a setting reaches it**

| | Fact |
|---|---|
| F16 | `core.hooksPath` from `GIT_CONFIG_COUNT`/`KEY`/`VALUE` wins over every config file. The last entry wins, and `-c` on the command line wins over the environment. |
| F17 | Both reach a push that git itself starts: an alias, `submodule foreach`, `rebase --exec`, and `--recurse-submodules=on-demand`, where the hook runs for the main repository first and then in each submodule. A submodule refused stops the main push too. Neither reaches the receiving side of a local remote. |
| F18 | Git puts its own folder first on PATH for what it starts. So a `git` inside an alias or a hook is the real one, not a wrapper's. |
| F19 | A tool that asks where hooks live (`git config core.hooksPath`, `git rev-parse --git-path hooks`) is told our folder. `git lfs install` then fails: "Hook already exists". |

**What the remote has**

| | Fact |
|---|---|
| F20 | `git fetch --negotiate-only --negotiation-tip=<commit> <url>` prints which of our commits the remote says it has. It fetches nothing and changed no file under `.git`, whatever the fetch settings. It works from inside the hook, in a linked worktree and in a shallow clone. |
| F21 | It fails (exit 128) when the two have nothing in common, an empty remote included, and under protocol v0. A commit the remote still stores but no branch reaches counts as one it has. |
| F22 | In a repository of 50,000 commits: 20 ms for a new branch of 3 commits, 0.9 s at worst (nothing in common, or 5,000 commits ahead). Local remote, so a real one adds its round trips. |
| F23 | **The hook's own values don't bound a push.** When the remote's `main` had moved on and this clone hadn't fetched, a plain `git push` of a new branch with 3 commits packed all 50,000 again (200,009 objects), because no id the remote listed was here. Asked, the remote left 3. Merging 40 commits of `main` into a pushed branch: 41 commits by the hook's values, 1 when asked. |
| F24 | In a partial clone, a file never downloaded isn't sent to the remote it came from. Pushed to another remote, git downloads it first and then sends it. A local replacement of a commit (`git replace`) changes what `git show` prints here, not what is sent. |

F12, F14, F15 and F23 were the surprises. They shape sections 4 to 7.

## 4. Attaching it

### 4.1 The ways, compared

| Way | Reaches | Costs | Verdict |
|---|---|---|---|
| **`core.hooksPath` in `GIT_CONFIG_*` entries** (documented; git 2.31, not run on older ones) | Every git the process starts, by any path, and what git starts (F17) | It takes the place of the person's hooks folder for **every** hook, so ours must hand each one on. Tools that ask get the wrong folder (F19) | **Used**, as the base |
| The same through `GIT_CONFIG_PARAMETERS` | The same | It is how git passes `-c` to its own children: no documented format | No |
| **A `git` wrapper first on PATH** | A git found by name, `gh`'s included (`gh` looked git up on PATH) | Not a git by full path, nor the one git starts (F18), nor a shell whose startup files put another folder first | **Used**, for what the environment can't do (4.4) |
| A hook in the config, `hook.<name>.command` (git 2.54, as `ship_barrier.rs` notes) | As the first row, and it adds to the person's hooks instead of replacing the folder | Only new git. Apple's is older, as far as the designer knows (slice 2 records it) | Later, when the oldest git we meet has it (slice 12) |
| A push address of ours (`pushInsteadOf`), or an ssh wrapper | — | The first can only block, and changes the address tools read. The second sees no commit ids and no https | No. They stay the ship-nothing barrier's |
| Writing into `.git/hooks`, a git template or the global config | — | Breaks the first rule | No |

**Can the ship-nothing wrapper carry it?** Its machinery can and does: the folder, the helper, the
probe, the finder. Its rules can't: it turns hooks, aliases, filters and credentials off, which is
right for a mission that never pushes and wrong for one that does. So this is a second, much
lighter `git` written by the same code. A process gets one or the other, never both: in a mission
that ships nothing every push is refused already, and the check isn't attached.

### 4.2 The folder

`<app data>/octopush/push-check/` holds two kinds of read-only folder, installed as the barrier's
are and checked before every start:

- `hooks-<hash>/`: one script per hook git may look for on the pushing side (4.5), `pre-push`
  among them. The hash is of the scripts' text, so an app update never changes a folder under a
  running process.
- `ws-<key>/git`: the wrapper, per workspace, since the real git must come from outside it.

`pre-push` is a `/bin/sh` script that always starts (F15), says what happened if the helper is
gone, and otherwise becomes it:

```sh
#!/bin/sh
# Octopush: checks what this push sends, then runs the repository's own hook. Written by the app; read-only.
[ -x '<helper>' ] || { echo "Octopush: the push check couldn't start, so nothing was sent. Reopen Octopush and run it again." >&2; exit 1; }
exec '<helper>' push-check hook pre-push "$@"
```

`<helper>` is `octopush-mcp`, in a new mode. It is probed first, as for the barrier.

### 4.3 The environment entry

One function, `push_check::Attachment::env`, gives a process its variables:

- the `core.hooksPath` entry, after the entries it already has;
- PATH with the wrapper's folder first;
- `OCTOPUSH_PUSH_CHECK`, the ticket that says which work this process belongs to (6.1).

Talk's shared shell gets them once its prompt is up, by the lines that already give it git's
hardening and its PATH, and again when Octopush reattaches to it.

### 4.4 The wrapper

The environment alone checks a push however git is reached. The wrapper adds what only a program
in front of git can do. It reads arguments, after the shell is done with them, never text.

| Call | What it does |
|---|---|
| `git push …` | Runs the real git as a child, with our `core.hooksPath` as `-c` **after** the caller's own, and `--verify` as the last option (before a `--`). If the caller said `--no-verify`, the hook is told to skip **the repository's hooks**. They asked for that, and they get it; Octopush's check isn't one of the repository's hooks. |
| `git push --dry-run …` | Runs it as written, with our entry hidden: nothing is sent |
| `git config`, `git rev-parse`, `git lfs` | Runs them with our entry hidden, so a tool that asks where hooks live gets the repository's answer. `git lfs install` then works (run in the prototype) |
| `git send-pack`, `git http-push` | Refuses: "Octopush can't check this. Use `git push`." |
| Anything else | Becomes the real git, our entry in place, so a push started by an alias or a hook is still checked |

Because it waits for the push to end, it can also say two things git doesn't:

- **The connection was lost while the person decided** (F12): "The remote closed the connection
  while this push waited. Nothing was sent. Run it again: your answer still stands."
- **A push ended well and the driver saw no check for it** (F14): "This push went out without
  Octopush's secret check." The conversation or the run's journal keeps the line. The wrapper also
  checks the hooks folder before each push, so this should never show; it is there because git
  would say nothing.

"Hidden" means the entry's key is renamed in place to one nothing reads (`octopush.hidden`), so no
other entry has to move.

### 4.5 The person's own hooks

- **Which folder.** The one git would use without us: `git rev-parse --git-path hooks` with our
  entry hidden, from where git started the hook. That covers `.git/hooks`, a relative
  `core.hooksPath` (Husky's `.husky/_`), a global one with `~`, and a linked worktree. All four
  were run in the prototype. It is read at each hook, not at the start, so hooks installed in the
  middle of the work count.
- **Order.** Ours first, then theirs. Theirs may run a test suite for minutes, and Git LFS
  **uploads files** from its `pre-push`: nothing should leave before the check.
- **The same call.** Same arguments, same folder, same `$0` form (Husky and `pre-commit` find
  their files from it), the same input again from its first byte, and output straight through.
  Their exit code decides. A hook that isn't there or isn't executable doesn't run, as in git.
- **PATH.** The wrapper goes first again for their hook, because git put its own folder there
  (F18). A `git push` inside a hook is then checked by name as well.
- **Every other hook.** Our folder has a script for each hook git can look for on this side:
  the commit, merge, rebase, checkout, rewrite, `git am`, `pre-auto-gc`, `sendemail-validate` and
  `p4-*` ones, and `reference-transaction` and `post-index-change`. Each only finds theirs and
  becomes it. The last two run several times per command, so their scripts are written only when the
  repository has such a hook. The receiving side of a push never sees our folder (F17), so its hooks
  need none. A name missing from this list would silently turn the person's hook off, so a test
  compares it with the names the git under test knows.
- **Cost.** A commit with four hook names to look up went from 9 to 41 ms in the prototype.
- **No loop.** If the folder found is ours (a tool copied the path into a config), it counts as none.

### 4.6 Which git, which tool

| | What happens |
|---|---|
| Apple's `/usr/bin/git`, Homebrew's git | Both read the entry; by name, the wrapper starts the first one on the login PATH. On a git too old for the entries the wrapper's `-c` still works. *Verify in slice 2: the versions on current Macs.* |
| `gh pr create`, `gh repo create --push` | `gh` finds git on PATH and starts it for a push, so it is checked. A pull request opened from commits the remote already has sends no commit. |
| GitHub Desktop, and any app opened from the Dock | Not started by Octopush: not checked, not changed. |
| Git LFS | Its `pre-push`, which uploads the files, runs after ours. Installing it works through the wrapper. |
| Husky | Sets `core.hooksPath` in the repository's config; ours wins and hands on to it. |
| lefthook, `pre-commit` | They ask git where hooks live, and `pre-commit` refuses to install when a hooks path is set. Through the wrapper they see the repository's. *Verify in slice 5, with the real tools.* |
| Hooks in the config (git 2.54) | Git runs them itself, beside the folder's. A `pre-push` of that kind may run before ours. *Verify in slice 12.* |

### 4.7 What it is attached to

| Started by Octopush | Attached | When there is something to ask |
|---|---|---|
| Talk: the agent, sub-agents, `$` commands, background commands | Yes | The card; git waits |
| Push, Commit and push | Yes | The dialog; the push is refused first |
| A crew's stage, whatever its role: Claude Code and API | Yes | The stage parks |
| A Codex stage | After its check on a Mac (slice 9) | The stage parks |
| A detached run, a Routine | Yes | The stage parks; nobody has to be there |
| A mission that ships nothing, a First build, an eval | No push exists there | — |
| **A terminal in the Run tab** | **No** | — |
| The setup script, a dev server, an MCP server | No | — |

**Why not the person's own terminal.** It is their shell. They expect the git, the hooks and the
PATH that Terminal.app gives them, and the person at the keyboard is the one the guard would ask.
A hooks path from Octopush would also change what their hook installers see, in a shell whose
startup files decide PATH after us. Claude Code started there by hand asks for its own permissions.
One exception is later work: a session Octopush begins **with nobody there** (begin on arrival,
#1831). It isn't the person's typing, so it should hold as a crew does (slice 12).

## 5. What is scanned

### 5.1 From git's lines to commits

1. Drop deletions, and lines whose two ids are equal. No lines left: allowed at once (F6).
2. The **tips** are the local ids. A tag object is followed to what it points at; a tag on a blob
   or a tree is read as the file or the files it is.
3. The range is every commit the tips reach, less what the remote has (5.2). There is no plan, no
   branch name and no "maybe": `Range { base: RangeBase::After(held), tips }`, which `range_files`
   already takes.
4. The commits are read as today (`add_commit`): each against its first parent, only the added
   lines, a merge for the lines none of its parents has, the same rules, the same "your own key"
   match, the same masked previews.

Reading whole files instead of added lines would be simpler, and wrong: an old finding in a file
the remote has had for years would hold every push that touches it.

### 5.2 What the remote already has

In this order:

1. **The remote's ids in git's own lines**, when that commit is here.
2. **The remote is asked** (F20), with all the tips at once, when a line has a new ref, when a
   remote id isn't here, or when the scan would otherwise ask the person. So most pushes to a
   branch that exists make no second connection, and a merge of `main` can't cause a card about
   somebody else's old commit (F23).
3. **If it can't answer that way** (F21), its list of branches and tags (`git ls-remote --heads
   --tags`) is read, and the ones that are here count. An empty list proves an empty remote.
4. **If that fails too, it has nothing**: every commit is new, up to the limits. Past them the
   scan is partial, so it asks. The message suggests a fetch only if the remote's branch isn't here.

The local record, `refs/remotes/*`, is **never** used to leave a commit out.

The hook asks, not the driver: it has the push's own environment (its ssh agent, its proxy, its
folder), it stays inside a sandboxed stage's sandbox, and the push has just reached the same address
the same way. It asks for 15 seconds at most, with no prompt on the terminal, no submodules and no
maintenance. The address is the one git gave, pinned with an entry that rewrites it to itself, so a
second rewrite can't send the question elsewhere (run). An address that isn't one of the
repository's remotes isn't asked: everything is new to it, as today.

### 5.3 What is trusted

| Trusted | Why that is enough |
|---|---|
| The lines and the URL, from git | They are what git sends (F8). |
| The commits, by id | An id fixes the content. Objects are read as they are, never through a local replacement (F24). |
| The remote, about itself | Its answer leaves commits out of a push **to that remote only**. A remote that claimed to have a commit it lacks could have it left out; it is the address the push names, and the card and the journal name it too. |

What still depends on local data, all of it:

- **How to reach the remote**: the ssh command, the proxy and the rewrites in the config. They are
  the ones the push itself is using.
- **Where a shallow clone's history stops** (`.git/shallow`). A commit cut off there is read whole,
  never skipped.
- **Which addresses are the repository's remotes.** It decides only whether the remote is asked.
- **The process keeping its environment.** This guards against mistakes, an agent's included. It
  isn't a cage: only a sandbox holds a program that sets out to leave. The command check and the
  text reader stay in front of it.

This answers #1884, which closes with slice 10.

### 5.4 Limits, and large or unusual repositories

| | |
|---|---|
| Size of a scan | Today's limits: 2,000 commits, 16 MB of added lines, plus 60 seconds. Past one it is partial and asks. |
| A branch's first push in a large repository | The new commits only (F22, F23). |
| A repository's first push | All of its history is new. Past the limits it asks once: "Not fully checked". Slice 11 reads it all. |
| A shallow clone | The remote is asked as usual, and knows the commit where history stops. |
| A partial clone | A file that isn't here is in a commit the remote has, or git is about to download it to send it (F24). In that case the hook has git fetch it, within the budget; what still can't be read is listed as not checked. |
| Linked worktrees | The driver opens the git folder, the common folder and the object folder the hook names. |
| SHA-256 repositories | Our git library, as we build it, doesn't read them: "Not fully checked", always. |

## 6. Asking while git waits

### 6.1 The channel

A unix socket, `~/.octopush/run/push-check-<pid>.sock`, in a folder only the user can open. The app
listens on one; a detached run's worker listens on its own. The PTY daemon already works this way.

- **The question.** The hook sends the ticket, the repository's folders, the remote's name, the URL
  **without its user and password**, and the lines. The driver answers `ask the remote`, `allow`,
  `waiting` (with the limit) or `refuse` (with the lines to print).
- **The driver scans.** It holds the settings, the saved keys and the install's key, and it reads
  the commits itself, so a card always shows what the driver read, never what a message claimed. The
  one thing it takes from the hook is which commits the remote said it has.
- **The ticket.** 128 random bits per conversation, stage or button press, kept in memory with what
  it belongs to. An unknown one is refused, so a question can't land in another conversation. After
  a restart the old ones are unknown; Talk's shells get new ones when Octopush reattaches.

*Rejected:* a row in the database, as the Claude Code hook signals use, since a sandboxed stage
can't write there and it can't tell a waiting process from a dead one; and a loopback port, which
any program can find and which says nothing about who is on the other end.

### 6.2 Who can answer

- **Nothing on the socket can answer.** The socket takes questions. An answer comes only from the
  card, the dialog or the decision bar, through the app's own commands to the broker or the run.
- **The hook checks who it is talking to.** The socket's folder is written into the read-only
  script, not taken from the environment. The process on the other end must belong to the same user,
  have the pid in the socket's name, and be a program from the helper's own folder (`Octopush` or
  `octopush-run-worker`). Otherwise it refuses the push.
- **An answer covers what was shown**: these findings, and these unread parts, to this destination,
  for this conversation or stage. The ids can't change under it (F8).

This stops another program from answering, by accident or on purpose, without touching Octopush's
own files. It doesn't stop a program of the same user that replaces those files. No local check
does, short of a sandbox. *Verify in slice 3: the peer's pid and program on macOS.*

### 6.3 Talk

- **The card.** The secret card that exists, with where the push goes: "git is about to send 3
  commits to github.com/acme/app, `feat/login`", then "possible secret · Anthropic API key in
  src/a.ts:3". The answers are **Leave it out** first and **Push regardless**. No "don't ask
  again", as today.
- **Not twice.** If the first card (the text reader's) was approved for this command, the hook
  doesn't ask about the same findings again. Only something new asks, and says so: "git is about to
  send more than this command showed." The driver compares finding by finding, by the keyed hashes
  it already makes, in memory only.
- **The time limit: 5 minutes**, or 10 seconds before the command's own limit if that is sooner.
  Then the push is refused and the **card stays**: "This push stopped waiting. Nothing was sent.
  Allow it, and the same push goes through when it runs again." So nobody's silence is taken as a
  no, which is the rule for every other card. The agent is told that nobody has answered yet, and
  not to push again until someone does.
- **An answer lasts 30 minutes.** The same findings to the same destination in the same
  conversation pass without a new card. This also covers a connection lost while waiting (F12).
- **Stop** interrupts the shell. git and the hook end (F11), the socket closes, and the card goes.
  If only git dies, the hook sees its parent gone and ends too.
- **The app closes** while a push waits: the socket closes, and the hook refuses. Talk's shells
  outlive the app, so a push that starts while it is closed is refused as well, until it is open
  again.
- **Two pushes at once**: each has its own question and its own card (`<call id>:push:<n>`), oldest
  first. So do two `pushurl`s, a submodule and its parent, and two commands in one line.

### 6.4 The Push button

The hook never waits here, because running a button's push again is harmless. The first run is
refused, the driver keeps what it found, and `push_branch` returns `SecretsFound` as it does now.
The dialog, **Leave it out** and **Push regardless** don't change. Confirming runs the push again
with the fingerprint, and the driver lets exactly that through. The app writes this command itself,
so it gives our hooks folder as `-c`: the login shell's PATH and environment don't matter, and it
needs no wrapper.

This removes `push_files`, the button's own guess at what will be sent, and its first scan.

### 6.5 Crews, detached runs and Routines

One behaviour for all three, with or without a person there:

1. The push is refused at once. The agent reads: "Octopush held this push: possible secret ·
   Anthropic API key in src/a.ts:3. The director decides. Stop here and say the push is held."
2. The driver records the hold (`run_stages.secret_hold`, with one new optional list: each held
   push's destination, refs and fingerprint) and journals "Held at the push to
   github.com/acme/app: possible secret · …". Several held pushes in a stage are one hold.
3. When the agent's turn ends, the stage parks as `awaiting_checkpoint` instead of completing. The
   needs-you band, the notification and the webhook come with that, as for every hold.
4. **Push regardless** in the decision bar marks the hold acknowledged and resumes the stage in its
   own session, as an answered question does ("The director approved this push. Run it again."), or
   starts it again when the session can't be resumed. The hook lets those fingerprints through. The
   other answers of the bar (send back, abort) work as on any parked stage.

The agent isn't killed: its session has to survive to be resumed. If it takes the key out of the
commits and pushes again, there is nothing left to ask, so that push goes through, the hold is
cleared and the journal says both.

- Findings the director approved **before** the stage (today's hold) aren't asked about again at the
  push: the process that drives the stage has just rescanned them, and compares.
- Each checked push gets one journal line, "secret guard: 3 commits checked before the push to
  github.com/acme/app". The provenance export can then show it.
- `waiting_on` and the Approve arm of `apply_checkpoint_action` assume a held stage never started.
  Both learn that it may have. An older build that meets such a stage shows an ordinary gate.

### 6.6 What is printed

On stderr, before git's own last line. Every one names the destination, without credentials, and
says that nothing was sent.

| When | The line |
|---|---|
| Waiting (Talk) | `Octopush is asking about this push (possible secret · …). Waiting up to 5 minutes for an answer in the app.` |
| Left out | `Octopush: this push was left out. Take the key out of the commits, or ask.` |
| Time passed | `Octopush: nobody answered in 5 minutes. The card stays open; once it is allowed, run the same push again.` |
| Held in a crew | `Octopush held this push. The director decides. Stop here and say the push is held.` |
| No app | `Octopush can't be reached, so this push wasn't checked. Open Octopush and run it again.` |
| Old ticket | `This command started before Octopush did, so its push can't be asked about. Run it again.` |

## 7. When something fails

**It is refused or it asks. It never passes.**

| What fails | What happens |
|---|---|
| The app or worker can't be reached, or isn't who it should be | Refused |
| The helper is gone | Refused (F15) |
| The person's hooks folder can't be worked out | Refused: running without their hooks would be our mistake, not their choice |
| A commit can't be read, a limit is passed | Asks, "Not fully checked"; in a crew, holds |
| The remote can't be asked | Everything is new (5.2, step 4) |
| Our hooks folder is missing or changed | It is checked before every start and before every push by name, because git would go on without it (F14) |
| The scan crashes | Counts as unread: asks, or holds |

**Turning it off.** The switch that exists, Settings › General › Safety, whose label becomes
"Guard commits and pushes against secrets". Off, nothing is attached to new processes, and a shell
that already has it is answered "off" and pushes. A crew's journal then says "secret guard off: this
push wasn't checked". There is no variable and no flag that turns it off for one push: the card is
that.

## 8. The text reader

**It stays for three things.**

1. **The first card.** It shows a finding before anything runs, which is better than stopping
   halfway through a command that also builds, tags or deploys.
2. **Commits.** `pre-push` says nothing about them. The staged scan stays as it is.
3. **Pushes that skip hooks**, as a second look beside the wrapper.

**It stops guessing** once the check is attached to the command (slice 10):

| Today it works out | After slice 10 |
|---|---|
| What an earlier part of the command moves, makes, fetches or switches to (`Before`, `Moves`, `named_commits`, `known_here`, `made_branch`) | Deleted for pushes: git lists what is sent |
| Where variables and nested text lead (`written_out`, `shell_parts`, `lift_heredocs`) | Kept for commits only, where still needed |
| What the remote has, from the local record (`held_by`, `remote_base`, `with_default_branch`, `push_base`) | Deleted with the last caller. A pull request's and a crew's own scan keep their merge base with the base branch |
| "It can't be told, so it asks" | No card. The hook will know |

What remains for a push is small: its named or current branch, against the same remote, as a hint
for the first card. If it is wrong, the hook still decides.

**When.** After slices 6, 8 and 9 have been in a stable release for two weeks with no push reported
as gone out unchecked, and with the hook's own tests covering every push form the reader's tests
have. Until then both run, and the only cost is an extra card.

## 9. What leaves the Mac

Nothing new, with one thing to say plainly. Asking the remote (5.2) sends it **commit ids**, the
ones being pushed among them, to the address the push is already talking to, with the same sign-in.
`git fetch` sends the same ids. If the person then leaves the push out, the remote has seen some
ids, never a line of content. Findings, file names and previews stay on this Mac.

The Settings row now ends "Nothing is sent anywhere." It becomes "What it finds never leaves this
Mac. To tell which commits are new, git may ask the remote you push to." The same sentence goes in
`docs/FEATURES.md`, which says today that the guard works offline.

## 10. What it covers

The commits that `git push` sends, started by anything 4.7 attaches it to, however the command was
written and whatever the configuration makes of it. Outside it are the person's terminals and the
apps Octopush didn't start (4.7). An MCP server's writes have a card of their own (#1147). Commits
the remote already has are left out on purpose: finding old ones is what **Scan this branch's
commits** is for.

One cost to know: on a branch's first push, the second connection may ask for a second touch of a
hardware key. *Verify in slice 4.*

## 11. Slices

Each is one PR of at most 800 lines, tests included, and ships on its own. None is wired to a
surface before slice 4. The tests run **real git against local bare repositories**, never a stand-in,
with every git found on the machine (on the macOS runner, Apple's and Homebrew's when both are
there; `.github/` doesn't change).

**Reviews.** Security design: each slice is reviewed by an agent that didn't write it, and slices 2,
3, 5, 6, 8 and 9 count as high-risk (`VISION.md` §8).

**Human-only areas.** Only slice 4 touches one: the Settings sentence about what leaves the Mac
(section 9) is privacy copy, so its issue needs `agent-ok`. No slice touches billing, sign-in,
signing, updates, `.github/` or the Free/Pro boundary: security stays on Free.

1. **From git's lines to a scan.** `push_check/given.rs`: the lines, the URL without credentials,
   deletions, both zero lengths, tags on anything. `push_check/remote.rs`: asking the remote and its
   fallbacks. `secret_scan::given_files`. No surface.
   *Accept:* the range is exactly the commits the remote lacks, in every case below; a local record
   changes no result. *Tests:* a new branch, a force push over a commit that isn't here, `--all`,
   `--tags`, `--mirror`, two `pushurl`s, a tag on a blob, a key added and removed again, a merge of
   `main` after the remote moved on (F23), a local record that disagrees with the remote (F3), an
   empty and an unrelated remote, protocol v0, a shallow clone, a partial clone to its own remote and
   to another, a linked worktree, a replaced commit; nothing under `.git` changes.
2. **The hooks folder, and the person's hooks.** `push_check/folder.rs`, the helper mode and its
   probe. `pre-push` allows everything for now. Tests attach it; the app doesn't.
   *Accept:* with the folder attached, every hook of the person's runs as without it: order,
   arguments, folder, `$0`, input, output, exit code. *Tests:* the four places of 4.5; not
   executable; absent; installed midway; Husky's layout; Git LFS's hook; 3,000 refs of input; a hook
   that reads none of it; the hook list against the git under test; helper gone; folder gone.
3. **The channel.** `push_check/server.rs`: the socket, tickets, the exchange of 6.1, the check of
   the peer, the messages of 6.6. Verdicts `allow` and `refuse`.
   *Accept:* no answer, a wrong peer, an unknown ticket, a closed socket and a malformed or oversized
   message all refuse; no credential and no finding's value is ever in a message or a log.
   *Tests:* each, with real git; the driver dying mid-question; git killed while the hook waits.
4. **The Push button.** Attached, with the dialog. `push_files` goes. The Settings label and
   sentence. FEATURES and a changeset. *Needs `agent-ok`.*
   *Accept:* a finding opens today's dialog; **Push regardless** sends exactly it; a key added in
   between asks again; the range is exact whatever was fetched here. *Tests:* `push_branch_in` against
   a bare remote for each; guard off; the person's hook refusing, with its own output shown.
5. **The wrapper.** 4.4, written by the barrier's code.
   *Accept:* each row of its table; the caller's exit code and signals pass through; in a
   ship-nothing mission there is still exactly one `git`, the barrier's. *Tests:* `--no-verify` and
   its short forms, a push option whose value looks like one, `--`, the caller's own `-c`;
   `git lfs install`; a connection that closes while waiting (F12); a push that ran no check.
   lefthook, `pre-commit` and Husky by hand on a Mac, noted in the PR.
6. **Talk.** Attached to the shared shell (and again on reattach), confined commands, sub-agents
   and background commands. git waits on the card. FEATURES and a changeset.
   *Accept:* 6.3, all of it, with the card's existing parts: the destination goes in its reason line.
   *Tests:* approve, leave out, time passed and then approved, Stop, two pushes at once, a first
   card's approval carried over, something new after it, an app restart, a sandboxed mission.
7. **The card says where, and that it stopped waiting.** The destination and the refs as their own
   lines, and the "stopped waiting" state, on `ApprovalCard`. FEATURES and a changeset with the tour.
   *Accept:* the state survives a reload of the view; the keys and the safe answer are unchanged.
   *Tests:* Vitest for each state, one of them with a long branch name and 40 refs.
8. **Crews.** Claude Code and API stages; the hold at the push; the decision bar; the resume.
   Old holds still load. FEATURES and a changeset.
   *Accept:* 6.5; the stage never completes over a held push; approving resumes the same session.
   *Tests:* a stage of each kind with a scripted agent; approve, send back, abort; a clean push after
   a held one; the hold approved before the stage; a hold saved by today's build.
9. **Detached runs, Routines, Codex.** The worker's own socket. Codex stages, once the Mac check of
   section 12 passes. *Accept:* with the app closed, a finding parks the run and notifies; nothing is
   sent. *Tests:* the worker driven with no app; the lease lost while a push is held; two runs at once.
10. **The text reader steps back.** Section 8's table, under its conditions. Closes #1884.
    *Accept:* no card says "can't be told" for a push that has the check attached; every push test of
    today's reader passes against the hook. *Tests:* those, moved; the reader's own shrink with it.
11. **First pushes, and every kind of file.** Read a whole first push: no commit limit, 20 seconds
    and 64 MB, each blob once; past that, **Check the rest** on the card. Every file a push adds is
    read, or is listed as not checked, whatever its type, its encoding or where it is stored.
    *Accept:* measured on a repository of 50,000 commits, the numbers in the PR; no file is left out
    without a word. *Tests:* one per kind of file; the budget passed.
12. **Later, each on its own condition.** (a) A hook in the config instead of the folder, when the
    oldest git we meet is 2.54. (b) Begin on arrival's sessions, when they ship. (c) A witness: git
    can report each command it runs to a unix socket (`GIT_TRACE2_EVENT`; run here, it lists the push
    and the hook it started). The app could then say when any git, by any path, pushed without the
    check. Only where the person hasn't set that variable, kept in memory, never stored.

## 12. To check on a Mac

| | Slice |
|---|---|
| The versions of Apple's git on current macOS, and that each reads the entries | 2 |
| The peer's pid and program over a unix socket, in a signed build | 3 |
| A second connection with the keychain, the ssh agent and a hardware key: does it prompt? | 4 |
| lefthook, `pre-commit` and Husky installing through the wrapper | 5 |
| How long GitHub keeps a push open over ssh and over https while the hook waits. If it is under 5 minutes, the limit comes down to it | 6 |
| A sandboxed command reaching the socket under `Confinement::Writes`. If it can't, the profile gets one rule, for that socket only | 6 |
| Where the wrapper sits on PATH in Claude Code's own shell, which can rebuild PATH, and whether its documented environment file puts it first. The environment entry checks the push either way; only hook installers need the wrapper | 8 |
| A push from Codex's own sandbox, and the socket from inside it. Until it passes, Codex stages aren't attached and keep what they have today | 9 |

## 13. Where we go further

- **The check sees what git will really send**, after every variable, alias, script, setting and
  submodule, for every agent and vendor that works in an Octopush workspace. Nothing is installed in
  the repository, and the next person who clones it notices nothing.
- **The remote is asked what it has.** So a branch's first push is judged on its own commits, not on
  a stale local record and not on the whole history. It is also what makes the check quiet: fewer
  cards, each about something real.
- **One question, wherever the work runs.** A person in Talk gets a card while git waits. A crew at
  three in the morning parks, with its session kept, and goes on from there when the director
  answers. No unattended run ships past a finding.
- **The person's hooks keep their place.** Same order, same input, same say. `--no-verify` still
  means "skip my hooks", and never "skip the check".
- **The proof is kept.** Every push of a crew has a line in its journal saying what was checked and
  where it went, for the provenance export and for whoever reviews an agent's work later.
- **Looking ahead:** longer unattended runs, more agents pushing at once and more vendors make
  command text a worse and worse witness. git is the one place they all pass through.

## 14. Open questions

None for the owner: no price, no legal text, no new place user data goes (section 9), and no
principle of `VISION.md` changes. The human gates of §3.1 hold, and a detached run gains one.

Decided here, and open to the independent review: terminals aren't attached (4.7); ours runs before
the person's hooks (4.5); 5 minutes to wait and 30 for an answer (6.3); a crew never waits (6.5); an
unreachable app refuses even a push that would have been clean (section 7), because a push nobody
could be asked about, and nobody will read about, isn't one an agent should make.
