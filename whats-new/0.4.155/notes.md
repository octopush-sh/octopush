## Octopush 0.4.155

### Features

- **Commits can name the models that wrote them** — Turn on **Add provenance trailers** in Review's commit box, and each commit made there names every model that changed its files since the last commit, such as `Assisted-by: gpt-5.5-codex (Codex)`. Octopush never adds a Signed-off-by for an agent.
- **Talk lists the skills your MCP servers serve** — Skills that MCP servers serve over MCP's skills extension now show in the Companion's **skills** menu as `server:skill`, read in the background so no server start or turn waits for them. For now they are listed only: Talk doesn't load them yet, and no skill file is read.

### Improvements

- **A long gap opens What's new on one summary page** — After an upgrade that brings more than 12 tips, What's new opens on a summary such as **48 changes since v0.4.104**: the newest features first, each opening its own page, and the fixes folded into one line. **Walk through them** pages through every tip, and **Read the changelog** opens the full notes.

### Fixes

- **A consulted stage's spend is billed at its own model** — When a Direct API stage asks an earlier stage a question, the ledger now books the answer on the earlier stage's model, not the asking stage's, so Usage shows each model's share. An answer with no price yet is marked unpriced there and is re-priced at that model's rate once it has one; an answer from an inference geography Octopush can't price stays unpriced.
- **A Codex stage stops once at an OpenAI spend limit** — When Codex 0.172.0 or newer reports that an OpenAI spend limit is reached, the stage now stops once and names the limit: the API key's, its project's or its organization's. It doesn't escalate or run again. Raise the limit, then resume or re-run. Readiness now recommends Codex 0.172.0.
- **Talk names the budget cap that blocks it** — When a budget cap stops a Talk turn, a quiet line beside the Composer now names it, such as "Today's global cap of $0.10 is spent.", with **Raise the cap** and **Send this turn anyway**. The Companion's meter shows the same cap. A cap that isn't reached, or was reached yesterday, no longer blocks.
- **A stopped background process shows as stopped at once** — In Talk's live process panel, a process you stop now shows as stopped right away, even while the list is being read. The line a mode or mission change leaves is now one plain sentence.
- **US-only inference is priced at 1.1×** — When your Anthropic workspace keeps inference in the US, Talk, API stages and one-shot AI calls now price each response at 1.1×, as Anthropic bills it on Claude 4.6 and later. A region Octopush can't price shows as unpriced, not at the standard rate. Claude Code stages and sessions don't include it yet.
- **What's new fits after a long upgrade** — After an upgrade across many versions, the What's new dialog drew one dot per tip, and the dots ran out of the dialog and pushed **Show me** and **Next** off its edge. It now shows a short window of dots that follows the tip you're on, with a count such as **12 / 72**, and the buttons stay on one line.
