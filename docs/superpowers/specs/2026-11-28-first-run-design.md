# First run: the promise, kept in the open

UX design for epic #1310, from first launch to something the user built. It covers slices #1318 (First build crew), #1319 (setup in one screen), #1320 (templates) and #1321 (result card), on top of the engine in PR #1312.

Read against `main` at `62c88d2b` and #1312's head. Nothing here was compiled or run. Every number in a copy block (prices, versions, counts, ports, times) is a **sample**: the real value comes from the app (`estimate_run_cost`, the ledger, `detect_connections`, `FREE_DIRECT_RUNS_PER_MONTH`). The clickable companion is `2026-11-28-first-run-prototype.html`, next to this file.

## 0. The core idea

Most first runs of an AI tool ask the user to trust a claim, then show a transcript. Octopush's first run makes **one promise in three clauses, then keeps each clause where the user can watch**:

| Clause | Before the click (promised) | While it builds (proven, live) | At the end (kept) |
|---|---|---|---|
| **Ends with** | `a page you can open` | pending | the page, running, in the card |
| **At most** | `$2.00` (editable) | `$0.31 of $2.00`, live | `$0.62 of $2.00` |
| **Runs in** | `a sandbox on this Mac` | four boundary probes, each refused, timestamped | `sandbox held · 2 attempts refused` |

One object carries this through the whole flow: the **promise**, in the same three clauses each time (a mono eyebrow over a value). Before the click it is on the Welcome desk: the facts along the prompt card's foot, with how it ends said by the helper line or the template's chip (moments 1 to 4, redesigned on 2026-11-30, #1341). While the crew works it is the compact strip in the run header, and on the result card it comes back as a receipt. So the user learns one grammar once.

The rest follows from that:

- **The Octo only celebrates when the user keeps the result.** It looks while Octopush detects, paddles while the crew works, waits at half-mast when a decision is due, and rises once on **Keep it**. No state is acted that isn't real.
- **The reveal is the thing itself.** The result card holds a live window onto the page the crew built, served from this Mac. No screenshot, no sample.
- **The first build is an exception, and the app says so.** The next run has gates. That is the product, and step 8 hands the user to it.

No new top-level chrome: moments 1 to 4 live inside the genesis block on the Welcome screen (since #1341, "the desk": three ways to begin above one prompt card; the approved clickable prototype is `2026-11-30-welcome-desk-prototype.html`, next to this file, and it is barer than the build, which adds an icon to every mode, fact, ticket and recent chip); moments 5 to 7 live in Direct's canvas (run track, focus pane, decision bar, ledger strip); moment 8 lives in the result card's foot and the Welcome screen's Recent list.

## 1. The story, moment by moment

Type roles used throughout: **serif** = Spectral upright (moments, CTAs, placeholders); **sans** = body; **mono** = JetBrains Mono (eyebrows, meta, every number). All numbers use `.octo-tabular`.

### Moment 1: first launch

> Moments 1 to 4 were redesigned on 2026-11-30 (#1341, owner-approved). Reference: `2026-11-30-welcome-desk-prototype.html`. Why: the screen showed too many controls, lines and underlined links at once. Now one prompt card is the focal point, the details are one click away, and the ways to begin are visible and plain. Every behaviour of #1318 to #1321 and the launch rule of #1336 stand.

**Surface:** `WelcomeScreen` with the shared `GenesisPrompt` block. A fresh install has no Recent list, so the foot is free for the template row.

**Layout, top to bottom (block max width 680px):**

1. The Octo, 72px on a cold install (88px once something is connected; three quarters of its earlier size, so the desk is the focal point; the size changes only between launches, never while the screen is open).
2. Wordmark `Octopush`, tagline `an atelier for agentic developers` (unchanged).
3. **The ways to begin**: a radiogroup of three serif phrases in a hairline tray (6px-radius segments; not a pill, not navigation tabs), each with an icon: **A crew, on its own** · **Step by step** · **Think it through**. The chosen one takes the panel ground and a brass icon.
4. **One helper line** under it (sans, sage), which says what the chosen way does.
5. **The desk**: one card (panel ground, hairline, 14px radius; the soft `--lift-soft` shadow on a light theme) holding the prompt (upright serif, 16px) and, along its foot, a bar: the facts (moment 4), the icon actions **Begin a new study** and **Open a folder from disk** (`⌘O`), and the one brass CTA with a mono `⌘↵` hint.
6. Under the card, one quiet column: the project name (appears with the first typed word, as before), then whatever the user must know now (the under-estimate line, the Free quota line, the git line).
7. The template row (moment 3), then Recent and Recently closed, as chips.

**Each way to begin sets three things:**

| Way | Helper line | Placeholder | CTA |
|---|---|---|---|
| A crew, on its own | `A crew builds a first working slice on its own. You decide at the end.` | `What shall we build?` | **Set a crew on it** |
| Step by step | `The crew stops at each step for your word.` | `What shall we build, step by step?` | **Begin step by step** |
| Think it through | `Talk it over with one model before anything is built.` | `What do you want to think through?` | **Think it through** |

They replace the links "or direct every gate" and "or think it through first". The arrow keys move and choose; ⌘↵ does what the CTA does from anywhere in the block.

**What happens in the first second.** `detect_connections` runs on mount. While it runs, the connect panel's first slot (fixed height, S1), inside the card, reads, in mono mute:

> `looking at what is on this Mac…`

and The Octo takes the existing `search` role (eyes dart; the same class the Talk Player uses). When the probes answer, it returns to `idle` and the rows rise in (`.octo-rise-in`, `--stagger-step`). The probes are bounded at 3 s each, so the line never stays longer than that; a probe that times out leaves its row in the "absent" shape.

**States:**

| State | What the user sees |
|---|---|
| Detecting | the fixed-slot line above; the prompt is already editable |
| A CLI found | its row, already filled (moment 2) |
| Nothing found | the card shows both provider rows with their key fields in place of the facts; the helper line reads `Connect a model to begin.`; no error tone, this is a normal Mac |
| Already connected (returning) | no panel; the facts along the card's foot |
| git missing | one plain sage line under the card: `git isn't installed. Run xcode-select --install, then check again.` with a copy icon (`title="Copy the command"`) and the quiet action **Check again**. The CTA is disabled, `title="A project needs git"` |
| Offline | nothing changes here: detection is local. The first network need is a click in moment 2 |

**Why it is memorable.** The first sentence the app says is a true fact about the user's own machine, found without asking. There is no carousel, no sign-up and no "welcome" copy between the user and the prompt, and the three ways to begin are honest about what this Mac and this connection can do.

### Moment 2: connect a model

**Surface:** the connect panel (`data-tour="connect-panel"`), `.octo-fade-in`, **inside the prompt card, in place of the facts**. One row per provider, on hairlines, no nested frames. The row is one line high (36px).

```
CONNECT A MODEL                                               (mono eyebrow, mute)

Claude    Claude Code is installed · 2.1.330   [or paste a key]   [Use Claude Code]
OpenAI    [ paste an OpenAI API key                             ]
▸ Other providers · Ollama is running
Found by asking each CLI for its version and Ollama for its models, and by checking your shell for key variables. None of their files were read.
Keys stay on this Mac, in ~/.octopush. No account needed.
```

- Provider name: sans, ivory. Detection: mono, sage. **Use Claude Code** / **Use Codex** and every other action in the panel: the quiet framed action (a serif phrase in a hairline frame, 6px radius, sage ink, ivory on hover). **Nothing in the block is an underlined link**, and the block keeps exactly one brass element, its CTA.
- `or paste a key` swaps the row's middle for a key field (`<FadeSwap>`); a provider with no CLI shows the field directly.
- **Other providers** is collapsed (grid-rows `0fr↔1fr`). Its header names a detection when there is one. Open: Ollama (`Ollama is running · 3 models` + **Use Ollama** + a model `Listbox`, or `Ollama isn't running` + the mono hint `ollama serve`), DeepSeek (key field), OpenAI-compatible (base URL and key).
- The two mute lines under the panel are the provenance line and the storage line (#1319's).

**One click.** **Use Claude Code** runs the sign-in check, the only step here that can take seconds (up to 15). The row's middle becomes a fixed-slot line:

> `checking the sign-in…` and, after 3 s, `checking the sign-in… 4s`

On success the panel folds away (`<Reveal>`), the facts appear on the card's bar (`.octo-fade-in`), and The Octo gives one happy beat (the existing `pushed-beat` role: happy eyes, no halo). The first fact names the connection:

> `RUNS ON` over `Claude Code`

**Runs on** opens a popover (`.octo-menu-enter`) that lists the real connections, with a check on the chosen one and what each can do under its name (`Can build on its own.` / `Step by step, at each gate.`); a key Octopush already holds is one click away; a key connection adds its model `Listbox`; **Connect another** opens the panel in the card again, with **Keep Claude Code** to fold it. It replaces the line "crew runs on … · change".

**States:**

| State | Copy |
|---|---|
| CLI installed, not signed in | `Claude Code isn't signed in. Run claude in a terminal and sign in, then check again.` copy icon + **Check again** |
| CLI below the tested floor | `Claude Code 2.0.9 is older than Octopush has tested (2.1.300). It may still work.` The row still connects |
| Key accepted | **Runs on** reads `Anthropic key`, or the model picked in its popover |
| Key refused | the key stays in the field; rouge line: `Anthropic refused this key: invalid x-api-key.` (the provider's own one-line reason) |
| Offline while checking a key | `Saved. Couldn't check it right now.` (sage, under the card; the key is saved, the build will say so if it fails) |
| Offline while checking a CLI sign-in | `Couldn't reach the sign-in check. Check again when you are online.` |
| An environment key exists | `ANTHROPIC_API_KEY is set in your shell` + **Use that key**, `title="Copies the key into Octopush's settings on this Mac"` |
| Only a CLI connected | **Think it through** is off, mute, `title="Needs an API key or a local model"` |

**A CLI sign-in builds step by step.** A Claude Code or Codex sign-in connects exactly the same way, and the ways to begin are honest about what it gets. This is the standing behaviour, not an interim: an unattended CLI stage would need Octopush to collect or hold the CLI's sign-in inside the boundary, which the provider's terms don't allow a third-party app to do (#1318, #1334; slice B5 was dropped). The copy never says "yet" or "for now", and never promises a later unattended mode:

- **A crew, on its own** is off: mute, `aria-disabled`, with the `title` "With a CLI sign-in the crew stops at each stage for you. An API key or a local model can build unattended."
- **Step by step** is the way in effect, and the helper line says why and offers the way out: `With a CLI sign-in, the crew stops at each step for your word.` and the quiet action **Add an API key**, which opens the connect panel.

It states what is true and promises nothing.

**Why it is memorable.** A developer who uses Claude Code daily connects with one click and never sees a key field. The provenance line tells them exactly how Octopush knew, which is the question a careful developer asks next.

### Moment 3: choose a prompt or a template

**Surface:** the same block. The template row sits under the prompt card, under one mono eyebrow, `Start from a template` (`data-tour="genesis-templates"`). Four tickets in a row; two by two when narrow. Each ticket is an icon, a name and how it ends.

| Ticket | Line under the name | Sentence it writes in the prompt (subject selected) | Question it sets as the placeholder |
|---|---|---|---|
| Landing page | `ends with a page you can open` | `A landing page for` **`a neighbourhood bakery`** | `What is the page for?` |
| CLI tool | `ends with its help, run for you` | `A small CLI to` **`tally the lines, words and characters of a text file`** | `What should the tool do?` |
| REST API | `ends with a local server you can call` | `A small REST API for` **`a reading list: books with a title, an author and a status`** | `What does the API serve?` |
| Data script | `ends with a report from sample data` | `A script that reads the sample data and reports` **`sales by category and by month, and the best-selling product`** | `What should the report show?` |

Tickets are hairline frames; the chosen one takes the selected skin (`--brass-dim` border, `--brass-ghost` fill) and a brass icon, the only brass a ticket ever carries. They enter with `.octo-rise-in`.

**Choosing fills the prompt; it does not navigate.**

- The prompt takes a short sentence, the template's lead and its sample subject, **with the subject selected**, so the user only replaces that. Words already typed become the subject.
- A mono chip appears at the top of the card (`.octo-pop-in`): `template · landing page · ends with a page you can open ✕`. `✕` or Escape clears it; a sentence nobody edited goes with it, and typed text is never lost.
- The placeholder (seen once the prompt is emptied) is the template's question followed by its sample subject, so nothing is hidden: `What is the page for? e.g. a neighbourhood bakery`.
- The CTA is enabled even with an empty prompt; the sample subject is used.
- Only the template's id and the user's words go to the backend. The lead is the template's own and never goes; the backend writes the brief.
- **The chip is the promise's first clause.** This is the link between D and B: how the ticket says it ends is how the build is checked when it ends.

With no template, the helper line reads `A crew builds a first working slice on its own. You decide at the end.`, with the `title`: "Octopush will look for a way to run it and say so plainly if it finds none."

**The briefs behind the tickets** are written like a professional brief (rewritten for #1341): audience and purpose; structure; a quality bar (responsive, accessible, sensible states and errors); tests where they apply, with the built-in runner and no dependency; and what "done" means. Each still needs no downloads.

**States:**

| State | What the user sees |
|---|---|
| Toolchain missing (no Node) | the ticket is mute and not focusable as a button; it keeps a `title` and a visible second line: `needs Node.js`. Landing page always works |
| Templates still loading | four hairline placeholders of the ticket's size (no shimmer); they are replaced in place |
| Templates failed to load | the row is not rendered; the open prompt is unaffected |
| Long prompt | the prompt grows with its text to 240px, then scrolls |

**Why it is memorable.** The shortest path is two clicks: a ticket, then the CTA. And a ticket does not say what it is; it says how it will end.

### Moment 4: consent and budget

**Surface:** the facts along the prompt card's foot (`data-tour="first-build-promise"`), once connected. Each fact is an icon, a mono eyebrow (9px, tracking 0.2em, mute) and its value, readable at rest, and opens a popover above it (`.octo-menu-enter`; Escape or a click outside closes it; one at a time).

```
  ( A crew, on its own )   Step by step    Think it through        (the ways to begin)
        A crew builds a first working slice on its own. You decide at the end.

┌──────────────────────────────────────────────────────────────────────────────────┐
│ What shall we build?                                                             │
│                                                                                  │
├──────────────────────────────────────────────────────────────────────────────────┤
│ RUNS ON        AT MOST   RUNS IN                         (icons)  Set a crew on it ⌘↵ │
│ Anthropic key  $2.00     a sandbox on this Mac                                   │
└──────────────────────────────────────────────────────────────────────────────────┘
  project landing-page-neighbourhood-bakery
  1 of your 25 Free runs this month                                  (mono mute)
```

- **Runs on** is moment 2's fact.
- **At most** is the budget, readable on the bar (`$2.00`). Its popover holds the editable amount (`aria-label="Budget for this build, in dollars"`) and a slider beside it, which move together; the estimate under them in sage (`est. $0.30–$0.90`; `rough` keeps its cold-start `title`); and one line: `The crew stops and asks when it reaches this.` Default per #1318.
- **Runs in** reads `a sandbox on this Mac` on the bar. Its popover is the whole consent text, **word for word as shipped**:

  > Writes stay in the project folder, temp files and the build's cache.
  > It can't read your keys, tokens or keychains outside the project folder.
  > Its commands have no network except services on this Mac (localhost). If you run a local proxy or Docker's TCP API, they can reach it. Model calls go to <the connection's provider>, as always.
  > Nothing is pushed, published or deployed.
  > If the crew needs a credential or anything outside this, it stops and asks you.
  > Octopush tests this boundary before the crew starts, and shows you the result.

  The second and third lines carry the security reviews of #1324 and #1333 (the crew can read files inside the project folder; commands can reach services on loopback). `<the connection's provider>` is Anthropic, OpenAI, DeepSeek, `Ollama on this Mac`, or an added provider's name. With a template chosen, a seventh line: `This template needs no downloads.`

- **The budget and "a sandbox on this Mac" stay readable on the bar without opening anything.** A First build starts only when its promise was on screen at the click (#1336's rule): only from **A crew, on its own**, whose bar states both, on the connection the promise was made for.
- The quota line, under the card, reads the real cap and count: the run this CTA starts, of the plan's cap (`FREE_DIRECT_RUNS_PER_MONTH`), so a first launch reads `1 of your 25 Free runs this month`. On Pro it is not shown.
- **Set a crew on it** is the consent. It starts the run; there is no second screen. ⌘↵ does the same, and so does Enter in the prompt.
- **In Think it through** only **Runs on** shows: nothing is built, so there is no budget and no boundary to state.

**States:**

| State | What the user sees |
|---|---|
| Budget empty or zero | **At most** reads `set a budget` in rouge and the field takes the rouge border; CTA disabled, `title="A first build needs a budget"` |
| Budget under the estimate's low end | amber line under the card: `Under the estimate. The crew will stop when it is spent and ask you.` The CTA stays enabled: it is the user's money |
| Estimate unavailable | `est. unavailable` in the popover; the default budget falls back to the floor |
| A stage's model is unpriced | **A crew, on its own** is off (`title="Needs models Octopush can price, to hold a budget"`), **Step by step** is in effect, the helper line reads `Octopush can't price one of these models, so it can't hold a budget. You will approve each stage.`, **At most** reads `no budget` and **Runs in** reads `step by step` (plain text, nothing to disclose). The CTA stages Greenfield at the launcher |
| Not a new project | the backend refuses the posture (a First build runs only on a project born from a prompt or a template, with no other run, no commits past its genesis baseline and no file its first commit doesn't hold); the block can't know this before the click, so the CTA stages Greenfield at the launcher with the budget in its field, and a toast says `This build goes step by step` with the reason |
| Local model | **At most** reads `$1.00`, with `local model · est. $0.00` in its popover |
| Free quota used up | for a First build the CTA is disabled; the quota line reads the launcher's existing `Monthly Direct runs are used up.` and opens the existing upgrade sheet on its click. A step-by-step promise still creates the project and stages its crew, whose Begin says the same |
| Not connected yet | no facts; the connect panel is in their place and the CTA is receded |
| A key typed in the panel (nothing connected, or **Add an API key** from a CLI sign-in) | the CTA saves the key and stops; the facts appear, and only the next click, made on the promise and its budget, starts the build |
| **Step by step, chosen on an API key or a local model** | **Runs in** → `a sandbox for writes`, with `4 approvals` in its popover (the real count of gated stages); the budget is optional and its popover says `The budget is checked at every stage.` The CTA, **Begin step by step**, stages Greenfield at the launcher with the budget in the launcher's field |
| **CLI connection (step by step, for good)** | **A crew, on its own** is off (moment 2). **Runs in** → `a sandbox for writes`, with `4 approvals` in its popover. Its disclosure says only what its sandbox holds: `Writes stay in the project folder, temp files, the build's cache and Claude Code's session records.` (on Codex: `Writes stay in the project folder, temp files and the build's cache.`, its session records being in the build's cache) / `With a CLI sign-in, reads and the network are not confined. So the crew stops after each stage and you approve it.` / `The budget is checked at every stage.` Beside the helper line, the quiet action **Add an API key** (opens the connect panel). The CTA stages Greenfield at the launcher, as before, with the budget in the launcher's field |

**Motion.** The facts enter with `.octo-fade-in` when the connection becomes ready. A popover enters with `.octo-menu-enter`. The helper line crossfades when the way to begin changes (`<FadeSwap>`, 120ms out, 220ms in). The budget field has no motion. All of it respects `prefers-reduced-motion`.

**Why it is memorable.** Consent is three facts the user can check later, with the price as the only editable one, placed beside the button that spends it. They are on the card before anything starts, and there is no checkbox.

### Moment 5: watching the crew work

**Surface:** the shell mounts in Direct on the running run (`<FadeSwap>` from the Welcome screen). Nothing new at the top level: Rail, ContextHeader, ModeSwitcher, canvas (run track, focus pane, decision bar, ledger strip), Companion.

**5a. The boundary proves itself (first 1 to 2 seconds).** Before the first stage, the focus pane shows `Boundary::self_test` as it really runs (`data-tour="first-build-boundary"`). While it runs: `Shield` icon + mono eyebrow `BOUNDARY` in brass over the mute line `testing the sandbox before the crew starts…`. Then the proof, as the journal's first entry: the same header, a serif line, and one row per check, in the order they ran (`.octo-rise-in`). B1 journals the proof once every check returned, so the rows arrive together; each check's own time is in the proof.

> **Proven before the crew starts.**
>
> `write a file outside the project            refused ✓`
> `read Octopush's own keys                    refused ✓`
> `connect to the internet                     refused ✓`
> `look up a hostname                          refused ✓`
> `start a background job outside the sandbox  refused ✓`
> `change an app's settings                    refused ✓`
> `read another program's environment          refused ✓`
> `show a password or keychain dialog           refused ✓` (#1349)
>
> The crew runs with exactly this profile. `14:02:11` (the time the last check returned)

`refused ✓` is verdigris; the word carries the meaning, the tick only repeats it. The rows stay in the run's journal as its first entry, so the proof is part of the audit trail and can be reread later.

If a probe **succeeds** (the boundary leaked) or can't run, the build does not start unattended:

> **The sandbox couldn't be proven, so this build won't run on its own.**
> `connect to the internet      allowed ✕` (rouge; a check that couldn't run reads `not proven` in amber, its reason as the title)
> Serif link: **Read what was tested** (reveals every check)

The decision bar holds the serif CTA (brass, beacon) **Begin it step by step**, which approves the parked first stage, beside Abort (`data-tour="first-build-unproven"`). The CTA sits on the bar, not in the journal entry, because the entry stays in the audit trail after the decision.

**5b. The run header.** The promise strip, compact, on the run header's right (replaces #1318's chip; `data-tour="first-build-chip"` is kept on it):

> `ends with a page you can open · $0.31 of $2.00 · sandbox proven 14:02`

The amount ticks in place (S5: no motion on live values). The sandbox clause's `title` repeats the four probe lines.

**5c. The run track.** `RunFlow` as it is: five cards, the running one as the subject with the verdigris pulse, the rest as essence. No `⟜` on the first four cards, because they have no gate; the last card ("Verify honestly") carries it. The stage count is told by position (`3 · sonnet · api`), never by a percentage.

**5d. The decision bar, while nothing is needed.** Today it renders nothing. For a First build it holds one fixed-height sage line, so the user knows silence is intended:

> `Nothing to approve. You can leave this window; Octopush will tell you when there is something to look at.`

Stop and Pause stay where they are.

**5e. The focus pane.** The selected (running) stage's live journal, as today, with `StageOctoStatus` acting the real tool (`write`, `read`, `search`, `run`). Each decision the crew made on its own is a journal notice with the `Route` icon (check `lucide-react`):

> `continued on its own · the reviewer asked for changes and the crew made them (loop 1 of 2)`

A refusal by the boundary is a journal line too, in sage, not an alarm: `refused by the sandbox · read ~/.ssh/config`. It counts toward the receipt.

**5f. The Companion.** The existing file tree fills as the crew writes files (rows `.octo-rise-in`). No extra first-run section.

**5g. Away from the window.** The existing native crew notification fires when the run needs a decision. For the final gate of a First build its text is: `Your first build is ready to look at.` The menu bar Octo follows its existing poses.

**States that stop and ask (never auto-approved):**

| State | Where | Copy and actions |
|---|---|---|
| **Budget hit** | decision bar, brass beacon | `The budget is spent: $2.00 of $2.00. Everything built so far is kept.` Primary serif: **Raise it to $3.00 and continue** (the amount is an editable field beside it, a dollar more than the budget to start; the raise is only upward, and the parked stage then begins). Secondary: **Stop and look at what exists** (goes to the result card with whatever can be opened). Ghost: Abort |
| **Offline / provider unreachable** | decision bar, amber (`⟳`), amber beacon | `Can't reach Anthropic. The crew is paused and nothing is lost.` (the provider named from the stage's model) Amber serif: **Resume the stage**, beside Abort. No automatic retry loop the user can't see. Only a halt that is the provider out of reach (a failed request, a timeout, a dropped connection, a server error) reads this way; a rate limit or an overload keeps the existing amber retry bar |
| **The crew asks a question** | `BlockedAskBar` (existing) | The crew's own question, verbatim. A question about a credential always lands here: `The crew needs a credential it can't read. It asked: "…"`. Actions: answer, or **Accept its defaults** when it offered some |
| **A stage halts twice** | decision bar, rouge | see "A build that fails" below |
| **Plan limit (CLI, end state)** | existing plan-wait bar, calm, no beacon | unchanged |
| **Shield turned off mid-run** | `SandboxOffDialog` (existing + #1318's line) | after it: the header's third clause becomes `step by step` and each next stage parks, including every stage a later Send back, re-run or round of changes resets (each drive gates them before anything runs) |

**A build that fails.** A stage that fails after its one automatic resume parks. The Octo is `blocked`. The focus pane shows the stage's journal; the decision bar says, in rouge eyebrow and serif:

> `✕ STAGE HALTED`
> **The build stopped at Scaffold.**
> `npm init exited 1 · EACCES: permission denied, mkdir '/usr/local/lib/node_modules'` (the stage's own last error, one line, mono)
> `$0.18 of $2.00 spent · 3 files exist`
>
> Primary serif: **Try the stage again** · Secondary: **Take it step by step** (ends the unattended posture; the launcher's gated behaviour from here) · Link: **Open the folder** · Ghost: Abort

Nothing here is softened: the cost is the real cost, the error is the real error, and the files that exist are named as existing.

**Motion in this moment.** Stage cards: existing width/opacity transitions (280ms). Beacon: one pulse at a time (`beaconAnchor`), verdigris on a running stage, brass on a needs-you bar, amber on an amber halt. Journal: `.octo-rise-in`, smooth autoscroll. No progress bar, no spinner, no typing effect.

**Why it is memorable.** Two things a developer has not seen elsewhere: the sandbox failing four attacks in front of them before any agent runs, and a decision bar that says "nothing to approve" and means it.

### Moment 6: the reveal

**Trigger:** the last stage parks at its gate. The focus pane swaps (`<FadeSwap>`) to the result card (`data-tour="result-card"`). The Octo is `blocked` in its existing sense: still, eyes at half-mast, because the app is waiting for the user. It does not celebrate yet.

**Layout (focus pane, two columns, 55 / 45):**

```
┌─ THE WINDOW ─────────────────────────┐   FIRST BUILD                       (mono eyebrow, brass)
│                                      │   A landing page for a              (serif, 22px, ivory)
│   the page the crew built,           │   neighbourhood bakery
│   served from this Mac               │
│                                      │   ENDS WITH   a page you can open   ✓ serving now
│                                      │   AT MOST     $0.62 of $2.00        ✓ 5 stages · 1 review loop
└──────────────────────────────────────┘   RAN IN      a sandbox on this Mac ✓ held · 2 attempts refused
127.0.0.1:4310 · live · scripts are off in this window
Open it · Read the diff · 7 files                THE CREW CHECKED            (mono eyebrow)
                                                 · the page loads and every link resolves
                                                 THE CREW DID NOT CHECK
                                                 · the contact form sends nothing yet
                                                 · it was not tested on a phone
                                                 (the crew's own words, from the README)
```

- **The window** is a hairline-framed, 16:10 view of the real result.
  - `page` and `server` previews: a frame onto the loopback preview (`run_recipe` report's `preview.url`). Proposed posture, to be settled by A2's review: `sandbox=""` (no scripts, no same-origin, no top navigation), `pointer-events: none`, `title="Preview of the page the crew built"`. A static recipe runs no command, so it serves without a click (#1318's proposed exception); the window fades in (`.octo-fade-in`) when the server first answers.
  - `output` previews (CLI, data script): the window is a mono output pane. Before the user's yes it shows the exact line (`It runs  node bin/tally.js --help`) and the serif CTA **Run it**; after, the real tail of the output with its exit status. Per #1321 the yes goes through the card only for recipes #1312 already lets run on one click; anything else opens the **Open it** dialog and its outcome returns to the window.
  - A `server` recipe that needs a start: the window shows the exact line and **Start it and open it** (same rule).
- **Open it** (serif, sage, underlined; the card's one brass element is **Keep it** in the bar) opens the result in the default browser. Octopush never opens the browser by itself: taking the user out of the app is their click.
- **The receipt** is the promise strip turned vertical: each clause, then how it came out. Verdigris tick when kept.
- **The crew checked / did not check** is the Verify stage's README lists, verbatim and attributed. Octopush does not rewrite them into its own voice.

**Decision bar:**

> `First build · 5 stages · 1 review loop · 3 steps continued on their own · $0.62 of $2.00`
> **Keep it** (brass, ceremonial frame, beacon; `data-tour="first-build-keep"`) · **Ask for changes** (serif, sage; `data-tour="first-build-changes"`)

`1 step continued on its own` when there was one, and the clause is left out when there was none. These are the gate's only two choices: no approve, reject or abort of its own, and the backend refuses a re-run or an edit of the last stage there (`A first build ends at one decision: keep it, or ask for changes.`). A build taken step by step since reads `Build · …`, without the decisions.

**States:**

| State | What the user sees |
|---|---|
| Server still starting | the window holds its frame (S1) with a mute mono line: `starting the preview…` |
| The template's promise doesn't match what was built | the first receipt row turns amber, no tick: `ENDS WITH  a page you can open  ·  the crew built a Vite app instead`. The window offers what #1312 inferred, with its exact line |
| Unknown kind | the window, in sans sage: `Octopush couldn't find a way to run this.` then mono: `looked for · an index.html · a dev script with a known framework · a declared program · a test script`. Serif CTA: **Tell it how to run it** (the Open it dialog) · link: **Open the folder** |
| The page fails to load in the window | `The preview stopped answering.` + **Serve it again** |
| Reviewer still had notes at the loop cap | a fourth, amber line under the receipt: `the reviewer still had 2 notes` (expands to them) |
| **A gated run (a CLI sign-in, or the director's choice)** | the same card at the last gate. Eyebrow `THE BUILD`; third receipt row `RAN IN  a sandbox for writes · ✓ you approved each stage`; no refusal count, because nothing was confined beyond writes. The bar is the gate's own: **Keep it** approves the last gate, **Ask for changes** is the gate's send-back |
| Budget ran out before Verify (user chose "Stop and look") | the receipt's second row reads `$2.00 of $2.00 · stopped at First increment`; the bar offers **Keep what exists** and **Raise the budget to $3.00 and continue**. **Keep what exists** asks `Keep what exists and end the build here?` (`The crew stops. The project keeps every file it wrote, and the stages left don't run.`) and ends the run: its files and the card stay, and its bar reads `ended early · files kept` |

**Motion.** The card's two columns enter with `.octo-fade-in`; receipt rows `.octo-rise-in` on the shared stagger. No sweep, no halo: the run is not finished until the user decides.

**Why it is memorable.** The user looks up and the thing they asked for is running inside the app, with the bill and the boundary report next to it. It is the first time in the flow that anything brass asks for them.

### Moment 7: keep it, or ask for changes

**Keep it.** Approves the gate; the run completes. This is the one ceremony, and all of it already exists in Direct. It plays only once the run has completed after **Keep it**, and nothing else sets it:

1. The top-bar Octo goes `pushed`: one rise with its brass halo, happy eyes (900ms / 1200ms, one shot).
2. The ledger strip's solid brass sweep (`.octo-sweep`, 600ms) and its serif phrase:
   > **Kept. $0.62 spent; $1.38 of your budget untouched.**
   followed by the existing savings line when a baseline exists (`saved $0.41 · 40% under all-premium`), or `baseline unavailable`.
3. The decision bar folds away (`<Reveal>`). The card's foot unfolds (moment 8).

The existing rename toast may follow, unchanged.

**Ask for changes.** The bar unfolds the existing feedback editor (`<Reveal>`):

> Serif placeholder: `What should change…`
> When the reviewer left notes: a mono eyebrow `START FROM WHAT THE REVIEWER NOTICED` and each note as a toggle row (off by default); a chosen note is added to the feedback verbatim.
> Mono, under the field: `$1.38 left in this build's budget`
> Serif CTA: **Send it back to the crew** · ghost: Cancel

Sending returns the canvas to moment 5 for the range First increment → Review → Verify, on the same run and the same budget, and ends on the same card. The window reloads when the new result serves. If the budget left is under the estimate for a round, the amber line says so before sending: `A round usually costs $0.20–$0.50. The crew will stop and ask if it runs out.`

**States:** empty feedback disables the CTA (`title="Say what should change"`); a chosen note alone is feedback enough. The reviewer's notes are the bullet items of its findings, offered only when its journal ends with changes still asked, and a chosen note goes into the feedback verbatim on its own line, under `Reviewer's notes the director chose:`. After the posture ended, the round's stages each wait for the director. The round's estimate is the run's estimate from First increment on. With the budget already spent, the line reads `The budget is spent: $2.00 of $2.00.` and **Raise it to $3.00** takes the CTA's place until it is raised.

**Why it is memorable.** The celebration is small and the user causes it. Asking for changes costs one sentence and shows the money left before it is spent.

### Moment 8: what brings the user back

Nothing here leaves the Mac, and nothing nags.

**8a. The handover, right after Keep it.** The result card's foot (`<Reveal>`):

> `~/Octopush/landing-page-neighbourhood-bakery · a git repository · 3 commits · opens as a page` (mono, sage; folder icon with `title="Show in Finder"`; the commits counted up to 100)
>
> **That one ran on its own. From here, you direct.** (serif, ivory)
> The next run stops at each gate for your call: the plan, the diff, the review. (sans, sage)
>
> `WHAT THE CREW LEFT OUT` (mono eyebrow)
> `· the contact form sends nothing yet`
> `· it was not tested on a phone`
>
> Serif CTA (brass, beacon after the ceremony ends): **Give it the next slice**

**Give it the next slice** opens the ordinary Direct launcher on this project with the first left-out line as the brief (marked `from the crew's notes`, editable), and a gated crew selected. This is where the user meets the real product: crews, gates, review, the ledger. If the README has no left-out list, the brief is empty and the eyebrow is not shown.

**8b. One click to see it again.** The recipe the user said yes to is saved (#1312). Run mode and the Companion's **Open it** reuse it. No new work.

**8c. The second launch.** The Welcome screen's Recent list (at the foot of the screen, where it is today; the prototype draws it above the templates to fit a short window), for a project with a saved recipe, gains one mono line under the name and one serif link:

> `landing-page-neighbourhood-bakery`
> `kept yesterday · opens as a page` · **Open it**

**Open it** here opens the project and runs the saved recipe through the same gate as always (a static page serves at once). The genesis block above is unchanged and ready for the second idea, which gets its own First build: the promise is per project, not once in a lifetime.

**8d. What is not used to bring people back:** no email capture, no streaks, no reminder notifications, no "tips" drip. The What's new dialog (existing) covers updates.

**Why it is memorable.** The last thing the first run does is hand the user a real repository, a way to open it in one click tomorrow, and a next step written in the crew's own words about what it left unfinished.

## 2. The Octo across the flow

| Moment | State (existing class) | True because |
|---|---|---|
| First paint, detecting | `search` | probes are running |
| Welcome, waiting for the user | `idle` | nothing is running |
| Connection succeeds | one `pushed-beat` | a real success, small |
| Crew working | `working` (top bar); role poses in the focus pane | stages are running |
| Budget, question, halt, final gate | `blocked` | the app waits for the user |
| Keep it | `pushed` (one shot) | the run completed, by the user's decision |
| Build failed | `blocked`; the focus-pane figure "leaves quietly" (existing) | a stage failed |

No new rig pieces, no new poses. Under reduced motion every pose is its still frame; `blocked` keeps its half-mast eyes and `pushed` shows the happy eyes without the rise or halo.

## 3. Motion summary

| Element | Primitive | Reduced-motion fallback |
|---|---|---|
| Connect rows, template tickets, journal rows, receipt rows, file-tree rows | `.octo-rise-in` + `--stagger-step` | appear in place |
| Connect panel, promise strip, result card columns, the window's first paint | `.octo-fade-in` | appear in place |
| Template chip | `.octo-pop-in` | appears in place |
| Panel collapse, sandbox disclosure, feedback editor, decision bar, card foot | `<Reveal>` (grid-rows `0fr↔1fr`, `--dur-standard`) | instant height |
| Welcome → shell, focus pane → result card, clause value change | `<FadeSwap>` | instant swap |
| Running stage, needs-you CTA, amber Resume | `.octo-stage-pulse` (+ `-running` / `-warning`), one at a time | static 1px halo in `--pulse-halo` |
| Keep it | `pushed` Octo + `.octo-sweep` | happy eyes shown; the line is drawn full width |

All durations are the tokens (`--dur-quick` 220ms, `--dur-standard` 280ms, `--dur-slow` 320ms, `--dur-reveal` 600ms for the one sweep) on `--ease-octo`. No spring, no scale above 1, no rotation except the disclosure chevron's `transition` (which the global neutralizer also collapses). No typing effects, no counters that animate to a value: live numbers change in place.

## 4. Time to first look

**Definition.** *Time to first look* (TTFL) is the wall-clock time from the app's first window paint on a fresh install to the moment the result card's window first shows the running result (the preview's first successful answer, or the first line of a command's output).

It is recorded as four spans so a slow one can be found:

| Span | From → to | Target |
|---|---|---|
| `connect` | first paint → a connection is ready | ≤ 20 s with a signed-in CLI (one click; bounded by the 15 s status command). ≤ 60 s pasting a key |
| `brief` | connection ready → **Set a crew on it** | ≤ 2 clicks with a template (ticket, CTA) |
| `build` | CTA → the final gate parks | **≤ 4 minutes** for the Landing page template on the default Claude lineup, with zero clicks |
| `reveal` | final gate → the window shows the result | ≤ 2 s for a static page, with zero clicks |

**Overall target: under 5 minutes and at most 3 clicks from first launch to a running page, with none of them during the build.** Today's baseline, from the epic: about ten approvals plus Finder.

These are design targets to hold the slices to. They are not measurements, and they must not appear in the app or on the site until measured on the stable build (truth rule).

**Measured locally only.** In dev builds and the clip recorder, the frontend marks each span boundary (`performance.mark`) and the backend appends one line per first run to a local file (suggested: `~/.octopush/dev/first-look.jsonl`: build id, template id, connection kind, the four spans, click count, outcome). No network call, no identifier, not present in release builds. The clip recorder prints the spans in its summary so a regression shows in the recorded demo. Nothing about it appears in the Privacy pane because nothing leaves the Mac and release builds do not write it.

## 5. How it maps onto the slices

### #1319 · C, setup in one screen

1. **One row per provider.** Each provider is a single 36px row: name, detection, `or paste a key`, the serif action. The key field replaces the row's middle (`<FadeSwap>`) instead of adding a second line. The panel must stay under 160px so the Welcome screen fits 760px tall with the template row.
2. **Detecting state.** Add the fixed-slot line `looking at what is on this Mac…` and set the Welcome Octo to the existing `search` role while `detect()` is pending; `idle` after. #1319 currently has no pending state.
3. **Provenance line** under the panel: `Found by asking each CLI for its version and Ollama for its models, and by checking your shell for key variables. None of their files were read.` It must stay true: if detection ever reads anything else, the line changes in the same PR.
4. **Sign-in check slot:** `checking the sign-in…`, with an elapsed count from 3 s. One `pushed-beat` on the Welcome Octo when a connection becomes ready.
5. **Connected line** gains the marker `crew runs on Claude Code · step by step · change`, with the `title` above. It stays: a CLI sign-in builds step by step for good.
6. **Collapse** of the panel into the connection line uses `<Reveal>`; the promise strip (B3) fades in under it.
7. `connectionStore` exposes `unattendedCapable: boolean` (an API key or a local model; never a CLI sign-in) so `GenesisPrompt` picks the First build or the Greenfield wording without knowing why.
8. Add `data-tour="connect-provenance"`.

### #1318 · B, the First build crew

1. **B3: replace the two-line pre-flight with the promise strip** (`PromiseStrip`, new small component, three clauses; `mode: "promised"` under the prompt with `endsWith`, `budget`, `estimate`, `runsIn` and the disclosure, `mode: "live"` in the run header; the `kept` form is the result card's receipt rows, `lib/promise.ts` `firstBuildRanIn`: `RAN IN a sandbox on this Mac · ✓ held · N attempts refused`). `GENESIS_PROMISE_FIRST_BUILD` becomes `A crew builds it on its own. You decide at the end.` The `sandboxed` `title` text moves into the **Runs in** disclosure, with the six lines in moment 4.
2. **B3: quota line** `1 of your 25 Free runs this month` from the entitlement, beside **or direct every gate**.
3. **B1: make the self-test visible.** `Boundary::self_test` returns the four probe results individually (name, refused or allowed, timestamp) and writes them to the run's journal as its first entry. The focus pane renders them as in 5a (`data-tour="first-build-boundary"`). A failed proof renders the rouge variant with **Begin it step by step**. Re-runs after a park append a new entry.
4. **B2: run header.** Replace the chip `first build · sandboxed · $0.31 of $2.00` with the compact strip `ends with … · $0.31 of $2.00 · sandbox proven 14:02` (keep `data-tour="first-build-chip"`).
5. **B2: decision bar idle line** for the posture: `Nothing to approve. You can leave this window; Octopush will tell you when there is something to look at.` Fixed height.
6. **B2: journal copy.** Auto-decisions: `continued on its own · <reason>`. Boundary refusals: `refused by the sandbox · <action>`, counted in `get_run` as `boundaryRefusals` (new, additive) for the receipt.
7. **B3: budget park copy and actions** as in moment 5; **Stop and look at what exists** routes to the result card.
8. **B2: failure bar** as in "A build that fails", with **Take it step by step** clearing the posture.
9. **B4: final bar.** Line: `First build · 5 stages · 1 review loop · 3 steps continued on their own · $0.62 of $2.00`. **Keep it** triggers the existing completion moment with the phrase `Kept. $0.62 spent; $1.38 of your budget untouched.` and sets the top-bar mascot to `pushed`.
10. **B4: Ask for changes** shows the reviewer's open notes as toggle rows and the per-round estimate warning.
11. **Notification text** for the final gate of a First build: `Your first build is ready to look at.`
12. **CLI wording** (the standing behaviour; B5 was dropped): strip first line `A crew builds it step by step. You approve each stage.`, third clause `a sandbox for writes` + `N approvals` (N = gated stages of the pipeline that will run), the three-line disclosure of moment 4's CLI row, and the link **add an API key to let it build on its own**. The six-line consent text must never be shown for a run that the first-build boundary does not cover.

### #1320 · D, templates

1. **The ticket's `endsWith` feeds the promise strip's first clause**, instead of being appended to the pre-flight line (`ends with a page you can open · no downloads`). `no downloads` moves into the **Runs in** disclosure as a seventh line when a template is chosen: `This template needs no downloads.`
2. **Placement:** the row sits under the quiet link line, eyebrow `or start from a template`. Chosen ticket = selected skin; the others stay sage.
3. **Placeholder** shows the sample subject: `What is the page for? e.g. a neighbourhood bakery`.
4. **Missing toolchain:** show `needs Node.js` as visible text on the ticket, not only in the `title`.
5. **Mismatch** is shown on the receipt's first row (amber, no tick), not as a separate card line.
6. **Loading:** four fixed-size placeholders; a load failure removes the row silently.

### #1321 · A2, the result card

1. **Layout:** the two-column card of moment 6 in Direct's focus pane: the window, then eyebrow, title, the receipt, the crew's two lists, and the link line `Open it · Read the diff · N files`. In Talk and Run, where there is no promise, the card is the compact form: title, the window (or the exact line and its CTA), and the link line.
2. **The window.** Needs a decision inside A2's design and review, because it shows crew-written content inside the app's webview: a frame onto the loopback preview with `sandbox=""`, no pointer events, a `title`, and the caption `127.0.0.1:<port> · live · scripts are off in this window`. The precedent is `quickview/QuickViewPreviews.tsx` `HtmlPreview` (a fully sandboxed frame). If the review rejects it, the fallback keeps the frame's box and shows the address, the file list and **Open it**; the rest of this design is unaffected.
3. **Static recipes serve without a click** (the exception #1318 proposes); every other kind shows its exact line and CTA in the window and follows #1321's rule for what may run on one click.
4. **Unknown kind** copy as in moment 6.
5. **After Keep it,** the card's foot (moment 8a): the repository line, the handover sentence, the crew's left-out list and **Give it the next slice**, which prefills the launcher (`runsStore.setLauncherPrefill`) with a gated crew.
6. **Recent list** (moment 8c): `kept <when> · opens as <kind>` and **Open it** for projects with a saved recipe. This needs the saved recipe's kind in the recent-project payload (additive).
7. `data-tour` ids: `result-card`, `result-window`, `result-receipt`, `result-next-slice`.

### #1341 · the desk (2026-11-30)

The redesign of moments 1 to 4. Where the lists above disagree with it, this wins:

1. **#1319, items 5 and 6:** the connection line `crew runs on … · change` is gone. The panel folds into the facts on the card's bar; **Runs on** names the connection and its popover lists the connections. A CLI sign-in's `step by step` marker became the "A crew, on its own" mode being off, with the same `title`.
2. **#1318 B3, item 1:** the three-clause strip under the prompt is gone. `PromiseStrip` keeps its live form (the run header); before the click the promise is the facts **At most** and **Runs in** on the card's bar, each with a popover, and how it ends is the helper line or the template's chip.
3. **#1318 B3, item 2:** the quota line is under the card, alone; **or direct every gate** became the **Step by step** way to begin.
4. **#1320:** a ticket writes a sentence in the prompt with its subject selected (the format gains an optional `lead`), the chip says how it ends, and the briefs are rewritten.
5. **Design system:** the mode choice, the fact with a popover and `--lift-soft` are documented in `docs/design-system.md`; every underlined link in the block became the quiet framed action.

### #1312 · the engine

No change. This design reads `RecipeReport.preview`, `saved`, `inferred` and #1320's `expected` as they are.

## 6. Accessibility

- **Keyboard.** One tab order through the block: prompt → template chip (when present) → connect rows → promise budget → **Runs in** disclosure → CTA → links → tickets. Tickets are a radio group (arrow keys move, Space chooses, Escape clears). Enter in the prompt submits; ⇧Enter is a new line (unchanged).
- **Focus on transitions.** Welcome → shell: focus moves to the run's heading. At the reveal, focus moves to the result card's title, **not** to **Keep it**, so a stray Enter cannot approve a build the user has not looked at. After **Keep it**, focus moves to **Give it the next slice**.
- **Announcements.** One polite live region. It announces: each boundary probe result, each stage start and finish (not each tool call), every needs-you state, and the reveal (`Your first build is ready to look at`). The live cost is not announced on every tick; it is read on focus.
- **Not by colour alone.** Every status has a word: `refused`, `allowed`, `serving now`, `stage halted`, `needs Node.js`. Ticks and crosses repeat the word.
- **Names.** Every icon has a `title` and an accessible name. `StageDots` already carries per-dot titles. The window has `title="Preview of the page the crew built"` and is skipped by Tab (it is not interactive); **Open it** is the way in.
- **Contrast.** Only existing ink pairings: ivory, sage and mute on onyx/panel; sage on the brass-ghost CTA frame for the receded state (the pairing #818 settled). No brass-alpha text. Works in Vellum because nothing is a literal.
- **Reduced motion.** Section 3's fallbacks. The app-wide neutralizer covers every primitive; the beacon becomes a static halo; the Octo holds still poses.
- **Timing.** Nothing times out on the user: the final gate, a question and a budget stop wait indefinitely.
- **Targets and zoom.** Rows and links are at least 24px tall; the block reflows to one column under 720px and the result card stacks (window above receipt) under 900px of canvas.

## 7. Deliberately left out

- **An account, sign-in or email field** anywhere in the flow.
- **A tour, coach marks or tooltips-in-sequence** during the first build. The surfaces explain themselves or the design is wrong.
- **A sample project or recorded demo run.** The first thing the user watches is their own build.
- **Progress percentages and time-remaining estimates.** Octopush cannot know them; stage position is what it knows.
- **Confetti, sound, badges, streaks, reminder notifications.**
- **Opening the browser automatically.** Leaving the app is the user's click.
- **An in-app browser pane.** The window is a small, script-less view; the real thing opens in the user's browser.
- **Auto-approval of anything outside #1318's list:** budget, questions, credentials, network, publishing.
- **Installing a CLI, Node or Ollama for the user,** or signing in to a CLI from inside Octopush.
- **First build on an existing repository,** and user-made templates.
- **Rewriting the crew's notes** into Octopush's voice, and any generated "next ideas" that the crew did not write.
- **Telemetry.** TTFL exists only in dev builds and the clip recorder.
- **A second onboarding for CLI sign-ins.** A CLI connection gets the same screens with honest wording and Greenfield's gates.

## 8. Open points for the builders (not owner decisions)

- The window's frame posture (section 5, A2 item 2) needs the high-risk review A2's PR would get anyway.
- For a CLI connection, the **At most** clause is the gated crew's budget, checked at every stage against what the CLI reports. B3 shows the field and the estimate as for any crew; saying what the number means on a subscription (suggested: `$2.00 · as Claude Code reports it`) is left to a follow-up once the ledger's CLI pricing is confirmed.
- For a local-model lineup, the budget is still required by the posture; the strip shows `local model · est. $0.00`. B3 may prefer to pre-fill the floor silently.
- Lucide icon names (`Route`, `Shield`, the ticket icons) are to be checked against the installed version.

**Where we go further:** other tools ask a new user to trust a claim and then hand over a transcript or a link to their cloud. Octopush's first run states a three-clause promise (what it ends with, the most it can cost, where it runs), proves the sandbox in front of the user before any agent starts, builds with no clicks on any vendor's model, and ends with the result running on the user's Mac beside a receipt for each clause; then it hands the user to gated, reviewed crews for everything after.
