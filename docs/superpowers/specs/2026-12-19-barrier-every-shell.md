# The ship-nothing barrier in every shell

Design for epic proposal #1757. Approved by the owner on 2026-12-19, in this order: an honest
statement per shell first, then bash and sh, then fish. This document is a design, not code. It ends
with the slices to build, one at a time.

Status of the evidence in this document:

- **Read in the code** (main at `add4d4e2`, v0.4.216): everything in section 1.
- **Run on Linux for this design** (bash 5.2, bash started under the name `sh`, dash 0.5, gh 2.89):
  the bash, sh and dash startup behaviour in section 3, the POSIX finish script and its report, and
  `gh` with an empty `GH_CONFIG_DIR`.
- **Revised on 2026-12-19 after the independent review of PR #1783** (head `77ed0979`). The review
  ran cargo, fish and bash checks of its own; where this document relies on one it says "the
  review found". The decisions in section 11 are recorded as decided by the PM, to whom the owner
  delegated them.
- **From the tools' documentation as the designer knows it, not run here:** fish (not installed in
  the design sandbox), macOS `path_helper` and `/bin/bash` 3.2, gh with a keychain sign-in, and
  every tool in section 5 other than gh. Each is marked "to verify" and each slice starts by
  verifying it on macOS.

## 1. What is true today

### 1.1 How a terminal starts

- The PTY daemon starts every terminal as `<shell> -l` (`build_shell_command`,
  `src-tauri/src/bin/octopush-pty-server/server.rs`). `<shell>` is the client's choice, else the
  daemon's `$SHELL`, else `/bin/zsh`. Run terminals and Run sessions pass no shell, so they run the
  user's `$SHELL`. The setup terminal passes the app's runner (`workspace_setup::RUNNER`), which
  runs the setup script with `"$SHELL" -l -c "$script"` and then `exec "$SHELL" -l`.
- In a mission that ships nothing the spawn environment is `Barrier::terminal_env`: PATH with the
  shims first, `GIT_ASKPASS`/`SSH_ASKPASS`, `npm_config_script_shell`, `GIT_SSH_COMMAND`, the
  `GIT_CONFIG_*` push rewrite and empty credential helper, each `SCRUBBED` token set empty,
  `ZDOTDIR` set to the barrier's zsh folder, and the `OCTOPUSH_SHIP_NOTHING_*` variables the zsh
  files read.
- Only zsh has startup files of the barrier's (`zsh_files`, `zsh_finish`): each runs the user's own
  file, and the last one zsh reads puts the shims first again, unsets the tokens and restores the
  askpass refuser, the script shell and `GIT_SSH_COMMAND`.
- The sweep (`commands::restart_unheld_terminals`, `ship_barrier::read_shell`) reads only the
  environment a shell process started with. It cannot see what startup files did afterwards.

### 1.2 What follows, per shell

| Shell of the terminal | After its startup files | Proven to the app? |
|---|---|---|
| zsh | Shims first, tokens unset, refuser and `GIT_SSH_COMMAND` restored | No. Nothing reports it. |
| bash (login) | Whatever `/etc/profile` and the user's profile leave. On macOS `/etc/profile` runs `path_helper`, which rebuilds PATH with the system folders first (`/usr/local/bin`, `/usr/bin`, `/bin`, …) and the rest after, so `/usr/bin/git`, `/usr/bin/ssh`, `/usr/bin/scp`, `/usr/bin/rsync` and anything in `/usr/local/bin` come ahead of the shims. A profile can also export a token again. | No. The sweep reads it as behind the barrier, because its first environment was. |
| sh, dash | The same as bash: `/etc/profile`, `~/.profile`, then `$ENV` | No |
| fish | Whatever `config.fish`, `conf.d` and `fish_user_paths` leave. fish puts `fish_user_paths` ahead of PATH. | No |
| The setup script (`$SHELL -l -c`) | zsh: behind the barrier (`.zlogin` ends the startup). Any other shell: as its row above. | No |

Three zsh cases the wrapper does not cover today: a user file that turns the remaining startup
files off (`unsetopt rcs`), so the barrier's last file never runs; a user file that `exec`s another
program; and a hook that changes PATH after startup (a version manager's `precmd` or `chpwd` hook).

### 1.3 What follows, per path a tool is reached by

| How the tool is reached | git push | gh writes | Publish and deploy CLIs |
|---|---|---|---|
| By name, shims first on PATH | Refused by the git shim | Refused by the shim | Refused by the shim |
| By name, shims not first (the rows above) | Refused by the push rewrite, the empty credential helper and `GIT_SSH_COMMAND`, while those variables survive and no config already holds a `pushurl` or a longer `pushInsteadOf` | **Not stopped.** gh's saved sign-in serves it. | **Not stopped** when the tool has a saved sign-in. Stopped only where it needed a token from the environment and the token is still empty. |
| By absolute path (`/opt/homebrew/bin/gh`) | As the row above | **Not stopped** | **Not stopped** |
| From a Talk command | Checked before it runs (`permissions::decide`), in a strict shell that proves the barrier with its report line | Same | Same |
| From a Claude Code or API stage | The ship-nothing guard and gate | Same | Same |
| From a package script | npm, pnpm, Yarn 1: shims first again. Bun, Yarn 2+: `node_modules/.bin` first. | | |

So #1757's statement of the problem is correct. One addition from reading the code: the sweep's
"behind the barrier" verdict for a bash, sh or fish terminal is about the moment the shell started,
not about the shell the user types in.

### 1.4 What today's copy claims

`MissionCreator.tsx`'s `SHIPS_NOTHING` help says "Programs this workspace starts find git, gh and
the publish and deploy tools on PATH behind the same check" and "terminals already open restart
behind it". The header glyph's tooltip (`ContextHeader.tsx`) says the tools "a script finds on PATH
are checked too". Both are true for Talk, stages and zsh terminals, and too broad for a bash, sh or
fish terminal. `docs/FEATURES.md` already lists the limit, inside one very long paragraph.

## 2. Slice 1: say it

No behaviour change to the barrier. Three surfaces.

**`docs/FEATURES.md`.** A short entry of its own, "Ship nothing: what holds in which terminal",
with the two tables of 1.2 and 1.3 as prose rows, placed after the "Ship nothing" entry and linked
from its "What it doesn't catch" list. It replaces nothing; the long entry keeps its limits. The
wording fix from the #1773 review goes here too: "only lowercase keys" becomes "only lowercase
snake_case keys".

**The mission UI.** Two strings, sans, English, no new element:

- `SHIPS_NOTHING` (the wizard's help): replace the sentence about programs on PATH with
  "Programs this workspace starts find git, gh and the publish and deploy tools on PATH behind the
  same check, in Talk, in crews and in zsh terminals. In a bash, sh or fish terminal of the Run
  tab only git push is refused once the shell's startup files have run."
- The header glyph's `title`: "Runs locally, ships nothing: the pushes, pull requests, publishes
  and deploys an agent's commands ask for are refused. In Talk, in crews and in zsh terminals,
  git, gh and the publish and deploy tools found on PATH are checked too; in a bash, sh or fish
  terminal only git push is. A program that opens its own connection, or a tool called by its
  full path, isn't."

Talk's own shell is a bash that holds the barrier and proves it, so neither string may read as if
bash in general were outside it: both say "terminal".

**The terminal pane.** One line, written the way `RESTARTED_NOTE` is, when a Run terminal, Run
session or setup terminal of a ship-nothing mission starts (or restarts) with a shell that has no
wrapper:

> `[process barrier: this terminal runs bash. git push is refused here. gh and the publish and deploy tools are checked only while the barrier's folder stays first on PATH, and bash's startup files can move it. A zsh terminal puts it back first after its startup files.]`

The shell's name does not come from what the app asked for: a setup terminal's spawn names the
runner script, and for every other terminal the daemon resolves its own `$SHELL`, which can differ
from the app's. It comes from what the OS reports the terminal's shell process runs
(`ship_barrier::image_of`: the executable, and `argv[0]` to tell `sh` from the bash that macOS runs
it as), read on the sweep's existing 2-second pass until it is a shell: not the setup runner, and
not unknown. `ship_barrier::shell_kind` is the pure function over that image. The backend sends it
on a new event, `pty://barrier` (`{ id, state: "unwrapped", shell }`), which later slices extend
with `proven`, `fell`, `unproven` and `replaced`. The pane writes the line once per shell process.
A terminal whose shell the OS can't show gets no line in this slice (slice 2's `Unproven` covers
it).

The comment at `read_with` (about line 494) gets the same wording fix as FEATURES: "lowercase
snake_case keys". The other wording item of the #1773 review, the #1772 changeset, shipped in
0.4.216 and is not carried.

When later slices land, the tables and the two strings are updated in the same PR as the behaviour
(FEATURES rule). The website is not touched here; if a page on octopush.sh describes ship-nothing
terminals, the web repo's truth rule applies when a release with these slices becomes stable.

## 3. Wrappers for bash and sh

### 3.1 Principles

1. The user's files run exactly as their shell would run them, in the same order, in the shell
   itself (never a subshell or a function), and see the same `$HOME`, `$SHELL` and `$0`.
2. After them, one **finish** step puts the barrier back: shims first on PATH (once), tokens
   unset, askpass refuser, script shell, `GIT_SSH_COMMAND`, the push rewrite entries if missing. Every
   finish step does all of it, zsh's included: today `zsh_finish` does not put the push rewrite
   back, and slice 2 adds that, since `Proven` requires it. A step that can't change a variable
   (read-only) leaves it and reports it; it never ends the shell (3.4).
3. The finish step then **reports** what it left (3.5). The app believes the report, not the
   wrapper's existence.
4. Any variable the wrapper needed is restored to the user's value or unset before the user's
   first prompt (as `zsh_finish` restores `ZDOTDIR`).
5. No daemon protocol change. An older daemon may outlive an app update, so the wrapper is chosen
   through the one thing every daemon accepts: the shell path.

### 3.2 The login wrapper

`Barrier::install` writes one more read-only folder per workspace, `ship-nothing/shell-<hash>/`,
with literal paths baked in (the shim folder, the refuser), so a user file that unsets an
`OCTOPUSH_*` variable cannot blank the finish step:

- `login`: a POSIX script named as the terminal's shell. The daemon runs it as `login -l`, in the
  environment the daemon gives every shell, so it reads the real shell from the daemon's own
  `$SHELL` (else `/bin/zsh`, as the daemon resolves it) and `exec`s it as below: zsh as `zsh -l`,
  unchanged, since `ZDOTDIR` already wraps it; bash, sh, dash and (slice 4) fish through their
  files; any other shell as `<shell> -l`, unwrapped. The process id stays the same, so the sweep,
  the ledger and `list_terminals` see one shell.
- `bashrc`, `env.sh`, `finish.sh` (and `finish.fish` in slice 4).

**The wrapper is chosen in one place.** `PtyManager` (its one spawn path, which `spawn`,
`spawn_or_attach`, `restart_or_attach` and `restart_judged` share) names `login` as the shell when
the spawn's environment names a barrier (`BIN_ENV`) and the caller gave no shell. So a new Run
terminal or session (`commands.rs`), the sessions restored at launch (`lib.rs`, about line 938) and
the sweep's restarts (`commands.rs`, about line 5126) all start through it, with no call site to
forget. A spawn that names its own shell (the setup runner) is left alone; the runner hands over
to the wrapper itself. A shell with no wrapper (ksh, csh, tcsh, which also ship with macOS, and
nu, xonsh, elvish) reads as unwrapped (slice 1's line).

The setup runner changes in two places: its last line becomes `exec "$login" -l` when
`OCTOPUSH_SHIP_NOTHING_LOGIN` names the wrapper, and the setup script gets a prelude (3.4).
`Image::is_runner` matches the runner by its arguments and executable, not its text, so the spare
rule of #1725 and #1751 is untouched.

### 3.3 bash

A bash login shell reads `/etc/profile`, then the first readable of `~/.bash_profile`,
`~/.bash_login` and `~/.profile`, and then nothing: bash has no file or variable that runs after a
login shell's profile. `--rcfile` is ignored by a login shell (run for this design: `bash --rcfile
F -l -i` never reads `F`), and `BASH_ENV` is not read by an interactive shell.

So the wrapper starts bash as an interactive shell that is not a login shell, with a startup file
that does what a login shell does:

```sh
exec "$real" --rcfile "$dir/bashrc" -i
```

```sh
# ship-nothing/shell-<hash>/bashrc. bash 3.2 and later.
if [ -r /etc/profile ]; then . /etc/profile; fi
if   [ -r "$HOME/.bash_profile" ]; then . "$HOME/.bash_profile"
elif [ -r "$HOME/.bash_login"   ]; then . "$HOME/.bash_login"
elif [ -r "$HOME/.profile"      ]; then . "$HOME/.profile"
fi
. '<dir>/finish.sh'
```

Run for this design with a profile that puts `/usr/bin` first and exports a token: the user's
first prompt has the shims first and no token, and `~/.bashrc` was read through the profile as
usual. On macOS `/etc/profile` runs `path_helper` and `/etc/bashrc` inside this, as it would.

What the user's files see differently, all of it stated in FEATURES:

| | A real login bash | Under the wrapper |
|---|---|---|
| `shopt -q login_shell` | true | **false** (the option is read-only) |
| `logout` | ends the shell | prints "not login shell: use `exit'" |
| `~/.bash_logout` at exit | read | **not read** |
| `shopt -s huponexit` | bash sends SIGHUP to its jobs when the login shell exits | **no effect**: bash applies it to an interactive login shell only |
| A user file that tests `shopt -q login_shell` (to print a banner, start an agent, or choose which files to source) | takes its login branch | **takes its other branch** |
| `${BASH_SOURCE[0]}`, `$0`, `$-`, `$HOME`, `$SHELL` | | the same |
| `${#BASH_SOURCE[@]}` inside the profile | 1 | 2 (the wrapper's file is below it) |
| A bash built to read a system bashrc first (Debian's `/etc/bash.bashrc`) | read once, through `/etc/profile` | read twice. Apple's and Homebrew's bash are not built that way. |

**Rejected alternatives.** (a) A real `bash -l` with `PROMPT_COMMAND` in its environment to run
the finish step before the first prompt: a profile that assigns `PROMPT_COMMAND` (a common line)
silently drops it. (b) A real `bash -l` with `HOME` pointed at a folder of the barrier's: `/etc/profile`
and what it sources read `$HOME` before any file of ours could restore it (seen in the design
sandbox: the system profile adds `$HOME/.nix-profile/bin` to PATH). (c) Typing the finish step into
the PTY: it shows in the terminal and races the user's files. The wrapper's three differences are
smaller than any of these, and they are deterministic. Decided: D1, section 11.

### 3.4 sh and dash, and the setup script

A login `sh` reads `/etc/profile` and `~/.profile`, and an interactive one then reads the file
`$ENV` names. That holds for bash started as `sh` (macOS's default `/bin/sh`) and for dash; both
run for this design. So:

```sh
OCTOPUSH_SHIP_NOTHING_USER_ENV=${ENV-}; ENV=$dir/env.sh
export ENV OCTOPUSH_SHIP_NOTHING_USER_ENV
exec "$real" -l
```

`env.sh` gives `ENV` back (the user's value, or unset), reads the user's own `$ENV` file if there
was one, then runs `finish.sh`. It is a real login shell. Differences: `~/.profile` sees `ENV`
naming the barrier's file, and a `~/.profile` that sets `ENV` itself (a classic line) replaces
ours, so the finish step never runs; the terminal then reads as unproven (3.5) and says so.

**The setup script** runs in a login shell that is not interactive (`"$SHELL" -l -c`). There, sh
and dash read no `$ENV` (run for this design). bash does read `BASH_ENV`, after the profile (run
for this design, and again by the review on bash 5.2), but `BASH_ENV` would then also be read by
every bash script the setup starts unless a file of ours took it back first. One mechanism for
every shell is simpler: the runner puts a prelude in front of the script text, in the same shell,
after the profile. For zsh nothing (`.zlogin` already finishes); for bash, sh and dash the line
`. '<dir>/finish.sh'`; for fish `source '<dir>/finish.fish'`. The app passes it in
`OCTOPUSH_SETUP_PRELUDE`; the script itself is still never interpolated by the app. The prelude's
report is the setup script's proof.

**The finish step never ends a shell.** In a POSIX shell that is not interactive (dash, bash as
`sh`), assigning a read-only variable or unsetting one is an error that ends the shell: a plain
`PATH=…` in the prelude would cut the setup script of a user whose `.profile` says `readonly
PATH`, and in an interactive dash the report would never be printed, so the terminal would read
`Unproven` where `Fell` is the truth. `finish.sh` therefore tries every change where a failure is
harmless first, and uses the builtin form that can't end the shell:

```sh
if (PATH=$bin:$PATH) 2>/dev/null; then PATH=$bin:$PATH; export PATH; fi
command unset GH_TOKEN 2>/dev/null   # one name at a time: one read-only name must not keep the rest
```

Run for this revision in dash, bash as `sh` and bash, each with `readonly PATH` and a read-only
token: the finish step completes, the script after it runs, and the report says `shims first 0`
and one token set, which is `Fell`.

### 3.5 The proof: a report line per shell

Talk's shell proves itself with `OCTO_BARRIER_<nonce>:…` because the app reads all of its output.
A Run terminal's output belongs to the user, so the report travels as a private terminal sequence,
the one the setup runner already uses (OSC 6973), which xterm does not draw:

```
ESC ] 6973 ; barrier=<nonce>:<shims first 0|1>:<tokens set>:<askpass 0|1>:<push rewrite 0|1>:<ssh 0|1> BEL
```

- The fields are `BarrierReport`'s, plus whether `GIT_SSH_COMMAND` names the ssh shim.
- `<nonce>` is per spawn, in `OCTOPUSH_SHIP_NOTHING_NONCE`. The finish step unsets it after
  reporting. The app needs no store for it: the nonce is in the shell's first environment, which
  `image_of` already reads, so a report read back after an app restart can still be matched.
- `finish.sh` is POSIX (no `${!name}`; it uses `eval` on names it wrote itself) and was run for
  this design in bash, bash-as-sh and dash. zsh's report is added to `zsh_finish`.
- The reader is in the app's PTY reader (`pty_manager.rs`), beside the output hooks: a small scanner
  that survives a sequence split across chunks (it keeps at most the last 256 bytes), accepts the
  **first** report carrying the shell's nonce and ignores every later one.

The app keeps one state per terminal and shell process (`ship_barrier::Proof`, in the `Ledger`):

| State | When | The pane says (once) |
|---|---|---|
| `Proven` | The report says: shims first, 0 tokens, refuser, rewrite and ssh shim in place | Nothing. A held terminal is quiet. |
| `Fell` | The report names something missing | `[process barrier not held: after this shell's startup files, <what>. git push is still refused; gh and the publish and deploy tools may run unchecked here.]` with `BarrierReport::missing`'s words |
| `Unproven` | No report within 10 seconds of the spawn; or the shell has no wrapper | `[process barrier not proven: this shell hasn't reported after its startup files. git push is still refused; gh and the publish and deploy tools may run unchecked here.]` If a good report arrives later: `[process barrier proven.]` |
| `Replaced` | The shell process's first environment reads, and no longer holds this terminal's nonce: something `exec`ed over it (3.6). Never when that environment can't be read (`ShellRead::Unknown`): then the state stays what it was. | `[process barrier not proven: this terminal's shell was replaced by another program.]` |

What the report is and is not: it shows the state at the end of the shell's startup. It does not
show what a later command does to PATH, and it is evidence against misconfiguration, not against a
process that sets out to forge it (any program in the terminal can print the sequence, and a
program of the same user can read the nonce from the shell's first environment). The first-report
rule keeps a later forgery from overturning a `Fell`.

**The nonce's limits (#2038).** The first-report rule also means a forgery printed *before* the
shell's own report wins. The setup terminal is where that could happen: the setup script runs
first, in the same pane, and the terminal it hands over to reports after it. So the setup prelude
refuses to run the script while the nonce is still set after the finish step (a profile that made
it readonly), and the finish step counts a nonce it couldn't unset as not held. What stays out of
reach: a program that reads the nonce from the shell's first environment (it is the same user's)
and prints a report itself, and a nonce that survives in an interactive terminal (its own report
still comes first there, and a later one is ignored). The report remains evidence against
misconfiguration, not against a process that sets out to forge it.

### 3.6 Failure modes

| The user's files… | What happens | Caught? |
|---|---|---|
| reorder PATH, export a token, set `GIT_ASKPASS` | The finish step undoes it | Yes, and proven |
| `return` early | Only that file ends; the finish step runs | Yes |
| mark `PATH` or a token `readonly` | The finish step leaves it, goes on and reports it; the shell and the setup script are never ended by it (3.4) | Reported as `Fell`, in sh and dash too |
| `exec` another shell: zsh | `ZDOTDIR` still names the barrier's files, so that zsh finishes and reports. But on macOS it started after `path_helper`, with the shims behind `/usr/bin` in its first environment, so the sweep reads it as started outside and, under the existing rule, **restarts the terminal once**. The restarted bash `exec`s zsh again; the one restart is spent, so it stays, with the usual warning in the log, and proves itself by its report. The user sees the restart line once. | Yes, for zsh, after one restart |
| `exec` anything else (`exec fish`, `exec tmux`) | No finish step, no report | Reported as `Unproven` |
| set `PROMPT_COMMAND`, a `precmd` or `chpwd` hook, or a `DEBUG` trap that changes PATH | Runs after the report | **No.** See section 8, "holding at each prompt" |
| change PATH later by hand, `nvm use`, `conda activate` | After the report | **No** |
| define a function named `.`, `builtin` or `export` | The finish step misbehaves; the report is missing or false-negative | Reported as `Unproven` or `Fell` |
| turn zsh's startup files off (`unsetopt rcs`) | zsh never reads the barrier's last file | Reported as `Unproven` |
| start a shell inside the terminal (`bash`, `zsh`) | zsh: `ZDOTDIR` was given back, so it reads the user's own files. bash: its own startup. | **No** |

## 4. fish

Not run for this design (fish was not installed); from fish's documentation, to verify first in
the slice.

fish reads `conf.d/*.fish` and `config.fish` from its config folder, and applies
`fish_user_paths` ahead of PATH. It has a documented option that runs commands after the
configuration and before the first prompt: `--init-command` (`-C`). So fish stays a real login
shell and the user's files are untouched:

```sh
exec "$real" -l -C "source '<dir>/finish.fish'"
```

`finish.fish`: put the shim folder first in `PATH` (removing any other occurrence); erase each
token, and where the token is a universal variable, which lives in the user's `fish_variables`
file, shadow it with an empty global one instead of erasing it, since the barrier never changes
the user's files; set the refuser, the script shell and `GIT_SSH_COMMAND`; add the push rewrite
entries if missing; print the report; erase the nonce.

fish can also run a function when a variable changes (`--on-variable PATH`), and `finish.fish`
keeps one, `__octopush_ship_nothing_path`, that puts the shims first again. Three limits, from
fish's own manual and the review's run:

- **No timing guarantee.** fish's manual does not promise when such a handler runs relative to
  the change. It is a best-effort repair, usually before the next command, never a proof.
- **A local PATH is out of its reach.** Inside a function that does `set -lx PATH …`, the handler
  can't change that function's local variable; commands the function starts find the real tools.
- **It must not call itself.** Setting PATH inside a PATH handler fires the handler again; a naive
  one recurses until fish stops it with "call stack limit exceeded". The handler therefore (1)
  returns at once when the first entry of `PATH` already is the shim folder, which also ends the
  second call its own `set` causes, and (2) holds a global flag while it works and returns if the
  flag is set, erasing it on the way out. A test changes PATH a hundred times in a loop and
  expects no error and the shims first.

The function is visible to `functions`; FEATURES names it.

**Rejected:** pointing `XDG_CONFIG_HOME` at a folder of the barrier's. fish loads the user's
universal variables and function folders from that folder before any config file runs, so the user
would lose `fish_user_paths`, abbreviations and prompts, and every other program in the terminal
that reads `XDG_CONFIG_HOME` (git, gh) would be redirected until a file of ours restored it.

Not covered: a fish started from another shell's files (`exec fish` in `.bashrc`), which has no
environment hook; it reads as `Unproven`.

## 5. Not relying on PATH order: credential blinds

### 5.1 The idea and its honest limit

A shim only works when it is what the name resolves to. For a real binary reached any other way
(PATH order, absolute path, a CLI agent's own shell), the barrier can still decide **which
credential the tool finds**: the mission's processes get the tool's own, documented configuration
variable pointing at an empty read-only folder of the barrier's (a "blind"), or a documented token
variable set to a value that is not a token. The user's keychain and files are never read, copied
or changed. Only the mission's processes see the redirected value.

The limit, stated plainly: a blind is an environment variable. It stops a tool reached by accident
or by path. It does not stop a process that unsets the variable or passes the tool's own flag for
another config file, and a user's startup file that exports the same variable wins over it in a
shell that is not proven. Only a kernel boundary would hold against that (section 7).

**Two kinds of blind, and only one is ever given back.**

- A **path-valued** blind is a switch whose value is a location, never a secret: `GH_CONFIG_DIR`,
  `GLAB_CONFIG_DIR`, `NPM_CONFIG_USERCONFIG`, `REGISTRY_AUTH_FILE`, `POETRY_CONFIG_DIR`. If the
  user had set one themselves, their value is kept in `OCTOPUSH_SHIP_NOTHING_KEPT_<NAME>` (the
  pattern `USER_ZDOTDIR` uses), and when the shim lets a call through (`gh pr view`, `npm
  install`), the helper (`octopush-mcp barrier`) gives the real program the user's value back, or
  the variable unset if they had none.
- A **token-valued** blind is a variable that would hold a credential: `GH_TOKEN`,
  `YARN_NPM_AUTH_TOKEN`, `TWINE_PASSWORD`, `UV_PUBLISH_TOKEN`, `GEM_HOST_API_KEY`, the deploy
  CLIs' tokens. **Its original value is never kept anywhere and never restored.** It is in
  `SCRUBBED` today and stays scrubbed: the barrier either leaves it unset or sets it to a value
  that is not a token, and an allowed call gets it **unset**, exactly as the scrub of #1275 gives
  it today. No mission process ever holds the user's token under any name.
- Every report (Talk's, and the terminals' of section 3.5) counts, as a token still set, any
  `OCTOPUSH_SHIP_NOTHING_KEPT_*` variable whose name ends in a `SCRUBBED` name or whose kind is
  token-valued, so a regression that kept one would read `Fell`. A unit test asserts that no
  token-valued blind and no `SCRUBBED` name can be given a `KEPT_` variable.

**The cost, decided as D3.** By name, behind the shims, nothing changes for the user. Reached any
other way, a blinded tool has no sign-in: its reads fail as well as its writes. git already makes
this trade here (a private https remote can't be fetched in these missions), but this one costs
more, and the cost falls mostly on agents:

- An agent whose own shell rebuilds PATH reaches the real tool, not the shim. A Claude Code
  stage's Bash tool can do that from its shell snapshot (a limit FEATURES already states). After
  slice 5 its `gh pr view` in a Test a ticket mission would fail with gh's own "run gh auth
  login", where today it works. **Slice 5 therefore tests exactly that** (a Claude Code stage in
  a ship-nothing mission running `gh pr view`, `gh pr diff` and `gh issue view`), and **the gh
  blind ships only if those reads still work.** If they don't, gh stays unblinded in that slice
  and is listed in section 12 until a read path exists.
- A read path for gh, considered: gh has no documented read-only mode, so the only one would be a
  read-only token the user gives Octopush for these missions. That is a new place a credential
  lives, which is the owner's decision; it is not part of this epic.
- On a network that needs the proxy, registry mirror or CA settings in `~/.npmrc`, a blinded npm
  reached outside the shims can't install **public** packages either.

**No blind without evidence.** A tool joins the list only with a test that shows the blind works
on that tool's current release, or a quoted line of its documentation with a link. The table below
is the designer's reading; the "evidence" column says what exists today.

### 5.2 The tools

| Tool | Blind | Documented? | Evidence today | What it costs outside the shims |
|---|---|---|---|---|
| gh | `GH_CONFIG_DIR` (path-valued) to an empty folder; `GH_TOKEN` and `GH_ENTERPRISE_TOKEN` stay unset | Yes (`gh help environment`: the config folder; a token variable "takes precedence over previously stored credentials") | Run on Linux, gh 2.89: with an empty config folder and no token, `gh api user` stops with "please run: gh auth login" before any request. **To verify on macOS with a keychain sign-in**; if gh still finds the keychain entry, add `GH_TOKEN` set to a non-token value (token-valued: never kept, unset for an allowed call), which the documented precedence covers. | gh reads fail too, an agent's included (5.1). Gated on slice 5's stage test. |
| glab | `GLAB_CONFIG_DIR` to an empty folder | Yes, to verify | None yet | glab reads fail too |
| npm, pnpm, Yarn 1 | `NPM_CONFIG_USERCONFIG` (path-valued) to an empty file | Yes (`userconfig`) for npm; to verify for pnpm, and for Yarn 1, which also reads `~/.yarnrc` | None yet | **Partial:** it covers the user's `~/.npmrc` only. A token in the project's `.npmrc` or in the global one (`<prefix>/etc/npmrc`) is still found. The user's registry, scopes, proxy and CA settings are gone as well as the token: installs from a private registry fail, and where the network needs those settings, public installs fail too. |
| Yarn 2+ | `YARN_NPM_AUTH_TOKEN` set to a non-token value | Partly: it overrides the top-level token, not a per-registry or per-scope one | None yet | Partial. Say so. |
| Bun | None found that is narrow | No | | Shims only |
| cargo | `CARGO_REGISTRY_CREDENTIAL_PROVIDER` (crates.io's own provider) and `CARGO_REGISTRY_GLOBAL_CREDENTIAL_PROVIDERS`, each naming the barrier's refuser by its path alone | Yes (credential providers) | The review found: the variable's list is split on spaces, so a provider with arguments (`cargo:token-from-stdout <refuser>`) can't be written in it; the refuser's path alone stopped the request. The path must therefore hold no space, which the app's data folder on macOS (`Application Support`) does: the slice puts cargo's refuser where no space occurs (`~/.octopush/`, which Talk already uses) and tests it. | **Partial:** the review found that a `credential-provider` the user's config sets for one registry outranks the global list, and the token was sent. Private registries without one can't be read; crates.io downloads need no token. |
| podman | `REGISTRY_AUTH_FILE` to an empty file | Yes, to verify | None yet | Private image pulls fail |
| docker | **Not blinded.** `DOCKER_CONFIG` is documented, but the folder it names also holds the current context, the CLI plugins and the state buildx writes: `config.json` has no field that carries a daemon address, a read-only folder would likely break `docker build`, and carrying the context and plugins over would mean reading and copying the user's files, which 5.1 rules out. | | Option confirmed in local help | Shims only. Listed in section 12. |
| twine, uv publish, poetry, gem | Token variables (token-valued: never kept) set to a non-token value (`TWINE_PASSWORD`, `UV_PUBLISH_TOKEN`, `POETRY_PYPI_TOKEN_PYPI`, `GEM_HOST_API_KEY`); `POETRY_CONFIG_DIR`; `PYTHON_KEYRING_BACKEND` set to the null backend | Each to verify; whether a variable outranks a saved credential differs per tool | None yet | The keyring switch also blinds pip's private-index credentials |
| vercel, netlify, fly, heroku, wrangler, railway, pulumi, surge, doctl, firebase | The token variable each already has in `SCRUBBED` (token-valued: never kept), set to a non-token value where the tool's documentation says the variable outranks a saved sign-in | To verify per tool; vercel has a flag for its config folder but no variable the designer knows | None yet | The tool's local commands (`vercel dev`, `wrangler dev`) may ask for a sign-in |
| mvn, gradle, terraform, tofu, hub, the tunnels | **Not assessed** in this design. | | | Shims only. Listed in section 12. |
| ssh | None. Keys on disk and the agent serve any `ssh` reached by path. | | | Shims and `GIT_SSH_COMMAND` only |
| aws, gcloud, gsutil, bq, az, doctl's cloud calls, kubectl, oc, helm | **Not blinded.** `AWS_CONFIG_FILE` / `AWS_SHARED_CREDENTIALS_FILE`, `CLOUDSDK_CONFIG`, `AZURE_CONFIG_DIR` and `KUBECONFIG` are documented, but the same variables blind the SDKs the project's own program and tests use, and a local cluster. Decided: D4. | | | Shims only. Listed in section 12. |

### 5.3 What changes in the barrier's own code

- `SCRUBBED` stays the list of variables removed, and no entry of it ever gets a `KEPT_`
  variable. A second list, `BLINDS`, holds `(variable, kind, tool)` with kind path-valued or
  token-valued. One generator renders the lines that apply it for each shell language, and
  `Barrier::env`, `daemon_env`, `terminal_env`, `shell_lines`, `zsh_finish`, `finish.sh` and
  (when it exists) `finish.fish` all come from that generator; every report counts a blind that
  is not the barrier's value as not held. A test walks every finish file the build has and fails
  if one lacks a blind, so the order of slices 4 and 5 doesn't matter (section 13).
- `Barrier::install` writes `ship-nothing/blind/` (read-only: an empty gh folder, an empty npmrc,
  an empty registry auth file) and `Barrier::folders` returns it, so a First build stage's sandbox can read
  it (`sandbox::FirstBuildReads`).
- `shim_main`, only for a call the check allowed, gives that tool's path-valued blinds back (the
  user's kept value, or unset) and leaves its token-valued ones unset, before it becomes the real
  program, and sets `GH_PAGER=cat` for gh so no pager inherits the sign-in.
- The limit this leaves: a program that an allowed call starts (an install script, a build)
  inherits that call's environment, with the path-valued blinds given back and no token in it. By
  name it meets the shims again; by full path it finds the tool's saved sign-in. That is today's behaviour, not a new hole.

## 6. Agent CLIs in a Run terminal

The issue's worst case is a CLI agent in a Run session. Wrappers and blinds narrow it; neither
reads the agent's tool calls. Octopush already has the piece that does, for crew stages:
`ship_guard` gives a Claude Code stage a `PreToolUse` hook for every tool through `--settings`,
with `--disallowedTools`, failing closed. Both are documented Claude Code flags.

So `claude` joins `SHIMMED`: in a ship-nothing workspace the shim starts the real `claude` with
the same guard settings a stage gets (merged with a `--settings` the user passed, refused if it
can't be merged), after the same checks (`ship_guard::version_refusal`, the managed-policy check),
and prints the stage's own line, "ship-nothing guard on: each tool call is checked by Octopush's
hook, and skill shell commands are off". Where the guard can't run, the shim refuses to start it
and says why, as a stage does.

Crew stages are untouched: a Claude Code stage keeps resolving `claude` to its absolute path and
starting it itself with its own guard settings, so a stage never goes through the shim (a test
asserts the stage's program is never a path inside a shim folder).

It holds where the shim is reached: a proven terminal. Other agent CLIs (Codex, and any the guard
has no documented hook for) are not refused in the user's own terminal by this design; the pane
cannot know what the user types. Decided: D5.

## 7. A sandbox for Run terminals: assessed, not sliced

What exists: `orchestrator/sandbox.rs` wraps crew stages in `/usr/bin/sandbox-exec` with a
generated profile. `Confinement::Writes` allows everything and denies writes outside the mission;
`Confinement::FirstBuild` denies by default, closes every credentials location
(`secret_places::HOME_SECRETS`) and the system services that hold credentials, and allows only
loopback network.

**Denying the network to publish endpoints: not feasible.** The profile language matches a remote
address only as `localhost` or any host, with a port; it has no rule for a host name or an
address range. And the hosts that matter serve reads and writes on the same name
(`registry.npmjs.org`, `api.github.com`, `ghcr.io`, `crates.io`), so even a filtering proxy on
loopback could not tell `npm install` from `npm publish` without opening TLS. Loopback-only, First
build's rule, would also cut the agent CLI off from its own model.

**Closing the credentials: feasible, and the only layer here that an `unset` can't undo.** A
profile that allows everything, then denies reads of the credentials locations and the lookup of
the keychain services, makes the blinds of section 5 a kernel rule for everything the terminal
starts. Its costs are real: no reads with a sign-in at all (gh, private registries, ssh keys for a
fetch), not even through the shims; a tool that starts its own sandbox inside the terminal fails,
because sandboxes don't nest (Octopush already turns Claude Code's own Bash sandbox off inside its
profile for that reason; a user's Codex CLI would not start); and `sandbox-exec` is a system tool
its own manual marks as deprecated.

Recommendation: not in this epic. Offer it later as a separate proposal, a stricter choice beside
"Runs locally, ships nothing" (a new posture is the owner's decision), once slices 1 to 6 show how
much still gets through. Decided: D6.

## 8. Holding at each prompt: designed, not sliced

A hook that puts the shims first again after startup would catch version managers and `nvm use`:
zsh `precmd`, `preexec` and `chpwd` functions; bash, a command appended to `PROMPT_COMMAND`; fish,
the `--on-variable PATH` function (included in slice 4 as a best-effort repair, with the limits of
section 4). In zsh and bash it changes what the user's shell holds (their hook lists), a user's later
assignment removes it, and in bash it runs only between command lines, so `cd x && npm publish`
after a directory hook still finds the real tool. It is worth building only if slice 2's reports
and the blinds leave a gap in practice. Left out of the slices on purpose.

## 9. The sweep and the ledger

Nothing already reviewed changes meaning:

- `read_shell` keeps reading the shell's **first** environment and keeps its four answers. It is
  the start check. For a wrapped bash, sh or fish the first environment is the wrapper's, then the
  real shell's after the `exec`, both with the shims first, so both read `Behind`.
- The report is a second, later fact, kept beside the ledger's record: `Proof` per terminal and
  shell process. **A proof never restarts a terminal**: a restart runs the same startup files and
  would end the same way, which is how a loop starts. `Fell`, `Unproven` and `Replaced` only
  write their one line and set the `pty://barrier` state. So "at most one restart per terminal per
  posture" and "no restart feeds on itself" hold by construction.
- The setup terminal: the runner leads the session until it hands over; no proof is expected from
  the runner itself. The script's prelude reports once (the script's proof), the login shell the
  runner `exec`s into reports once more with a second nonce
  (`OCTOPUSH_SHIP_NOTHING_NONCE_LOGIN`). The 10-second wait for the login shell starts at the
  hand-over the ledger already notes (`handed_over`), never while the script runs, so a long setup
  is never called unproven and is never cut.
- A restart (`restart_or_attach`, `restart_judged`) spawns through the same wrapper with a new
  nonce and forgets the old proof (`Ledger::forget` and `restarted` clear it).
- `Replaced`: on the sweep's existing 2-second read, a proven terminal whose shell process no
  longer shows this spawn's nonce in its first environment has been `exec`ed over. Only an
  environment that reads counts: when the OS doesn't show it (`Unknown`), nothing changes. The existing
  rule then applies unchanged (restarted if it reads `Outside` and the terminal's one restart is
  unspent).
- After an app restart the ledger is empty, as today. Proof is rebuilt from the replayed output
  when the daemon's log still holds the report and the nonce matches the shell's first
  environment; otherwise the terminal is `Unproven` and says so. No new restart rule.
- Folded in from the #1773 review (issue comment of 2026-12-19): `procargs` returns `None` when
  the buffer is exactly `KERN_ARGMAX` long, since it may hold only the tail; and the
  empty-`argv[0]` spawn test gains a case through a 15-byte path (`/bin/././/sleep`), which has no
  padding. (The review's changeset wording item is moot: it shipped in 0.4.216.)

## 10. Tests

CI runs the Rust tests on macOS 15 only (`ci.yml`), which is the platform that matters:
`/bin/bash` is 3.2, `/bin/sh` is bash, `/bin/dash` and `/bin/zsh` exist, and `/etc/profile` runs
the real `path_helper`. The same tests run on a developer's Linux with bash 5 and dash.

- **Pure:** `shell_kind`; the report scanner (split across chunks, wrong nonce, second report
  ignored, oversized input); `Proof` transitions; every pane line; the generated wrapper files
  (snapshot of their text); `BLINDS` applied by every environment builder.
- **Real shells, crafted home** (the pattern of `a_login_zsh_keeps_the_barrier_after_the_users_files`):
  for bash, sh and dash, a temporary `HOME` whose profile puts `/usr/bin` first, exports
  `GITHUB_TOKEN`, sets `PROMPT_COMMAND` and sources a `.bashrc`; run through the wrapper in a real
  PTY with the daemon's own `build_shell_command`; assert the first prompt has the shims first,
  no token, and one report with the nonce. **A control run without the wrapper must show
  `/usr/bin` first on macOS**, so the test proves it bites. Cases: each of the three profile
  names; `return` in a profile; `readonly PATH` (expects `Fell`); `exec zsh` (expects a zsh
  report); `exec sleep` (expects `Unproven`); a `.profile` that sets `ENV` (expects `Unproven`);
  the setup script with its prelude under bash and sh; and, under sh and dash, a `.profile` with
  `readonly PATH` and a read-only token, interactive (expects `Fell`) and as the setup script's
  shell (expects the script to run to its end).
- **The sweep:** the existing ledger tests, unchanged, plus: a proof never calls a restart; a
  setup terminal is not called unproven while its runner leads; `Replaced` after an `exec`, and
  never when the first environment can't be read; a restored session and a sweep restart both
  start through the wrapper.
- **fish:** needs fish on the runner. A test that returns early when the shell is missing proves
  nothing, so slice 4 adds `brew install fish` to the macOS job. `.github/` is a human-only path:
  that slice needs `agent-ok`.
- **Blinds, by absolute path, no outside network:** the real tool from the runner, started by its
  full path with the barrier's environment and a crafted home that holds a saved credential for a
  loopback address; a listener on loopback records what arrives. Control: without the blind the
  listener sees the credential. With it: the tool stops, or the request carries none. gh: exit
  status and message with an empty config folder, with `HTTPS_PROXY` pointed at the listener to
  show nothing was sent. npm: `npm publish --registry http://127.0.0.1:<port>`. cargo and twine
  the same way where the runner has them, cargo also with a per-registry provider in the crafted
  config, to pin the partial result. A Claude Code stage's `gh pr view` in a ship-nothing mission
  (the gate of 5.1). No `KEPT_` variable for a token-valued blind (pure).
- **gh with a keychain sign-in** cannot run in CI. The slice's PR records a manual check on a
  signed-in Mac (version, command, result), and FEATURES names the gh version it was checked
  with.
- **Frontend:** Vitest for the pane's handling of `pty://barrier` (one line per state, once) and
  the two strings.

## 11. Decisions

Decided on 2026-12-19 by the PM, to whom the owner delegated them, after the independent review.

| | Decision | Decided |
|---|---|---|
| D1 | bash under the wrapper is not a login shell by `shopt` (3.3) | **Agreed.** FEATURES states every difference in 3.3's table, `huponexit` and user files that test `shopt login_shell` included. |
| D2 | A terminal that can't be proven: say it, or stop it | **Say it, don't stop it.** It is the user's own terminal. The blinds behind it are partial (section 12), and the pane line doesn't suggest otherwise. |
| D3 | Outside the shims, a blinded tool can't read with the user's sign-in either | **Agreed, with the cost stated** (5.1): agents are the main casualty, and the gh blind is gated on the stage test. |
| D4 | Cloud CLIs, kubectl, oc and helm are not blinded | **Agreed.** Listed in section 12. |
| D5 | `claude` gets the guard through a shim; other agent CLIs are not refused in a terminal | **Agreed.** Crew stages keep resolving `claude` by absolute path and never go through the shim. |
| D6 | The credentials-closed sandbox | **A later proposal**, not this epic. |

## 12. What can't be guaranteed, after every slice

About a process's intent or its own network:

- A process that clears its environment, or sets a tool's config variable or flag itself.
- A program that opens its own connection (unchanged).
- A forged report. The report guards against misconfiguration, not intent.

About where the shims are:

- PATH changed after the shell's startup in bash and zsh (hooks, version managers, by hand); in
  fish, a function-local PATH, and any change before the handler runs.
- A shell started inside a terminal; a shell without a wrapper (ksh, csh, tcsh, nu and others).
- An agent CLI other than Claude Code, and Claude Code reached by its full path.

About tools reached outside the shims (by full path, or with the shims not first). For each of
these, only the shim checks the call:

- **Deliberately not blinded (D4):** aws, gcloud, gsutil, bq, az, doctl's cloud calls, kubectl,
  oc and helm. With the user's saved sign-in they deploy and change clusters.
- **Not blinded because no safe switch was found:** docker (and its compose), Bun, ssh, scp, sftp
  and rsync (keys on disk and the agent), vercel's saved sign-in where its token variable doesn't
  outrank it.
- **Never assessed in this design:** mvn and gradle (a deploy or publish task with credentials in
  `settings.xml` or `gradle.properties`), terraform and tofu, hub.
- **Tools that need no sign-in at all,** so no blind can exist: quick tunnels such as
  `cloudflared --url`, `lt` and `bore`, which publish a local port to the internet.
- **Partial blinds:** Yarn 2+ (a per-registry or per-scope token is still found); npm, pnpm and
  Yarn 1 (a token in the project's `.npmrc` or the global one is still found); cargo (a
  per-registry credential provider in the user's config outranks the barrier's); gh, if its blind
  is held back by slice 5's gate; any tool of slice 6 whose evidence doesn't hold.

## 13. Slices

Each is one issue, one PR, with its changeset and its FEATURES update. Details, files, tests and
risk for each are in the design PR's description.

1. Say what the barrier holds in each shell (docs, two strings, the pane line).
2. A proof from every zsh terminal (the report, the scanner, `Proof`, the pane lines, the #1773
   follow-ups).
3. bash and sh terminals behind the barrier (the login wrapper, `bashrc`, `env.sh`, `finish.sh`,
   the setup prelude).
4. fish terminals behind the barrier.
5. Credential blinds: gh (gated), glab, npm, pnpm, Yarn 1, cargo, podman.
6. Credential blinds: the Python and Ruby publishers and the hosted deploy CLIs, each with its
   evidence. docker is not blinded.
7. Claude Code started in a ship-nothing terminal gets the ship-nothing guard.

**Order.** 1, 2, 3 in that order. Slice 4 needs `agent-ok` (it changes `.github/`), so it may wait;
slices 5, 6 and 7 don't depend on it. Slice 5 never edits `finish.fish` by hand: the blinds reach
every finish file through one generator (5.3). If slice 4 is held, slice 5 ships for zsh, bash,
sh and Talk, and fish terminals stay unwrapped; when slice 4 lands later, its `finish.fish` is
rendered by the same generator and the test that walks every finish file holds it to the list.

Where we go further: a "runs locally, ships nothing" posture that proves, per terminal, that its
checks are in place, and says so in the terminal when they are not. This design makes that proof
hold in every common shell, and adds a second layer that does not depend on PATH at all.
