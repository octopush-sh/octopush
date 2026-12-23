## Octopush 0.4.231

### Improvements

- **A stage that began on another Claude account asks first** — Claude Code 2.1.341 won't resume a session on a different account or API key. Octopush now parks that stage without retrying it. Choose **Continue on this account**, which the journal records, or **Start this stage fresh**.
- **Workspaces are locked with git** — The worktrees Octopush makes for its workspaces are now locked with git, so `git worktree remove` (even with one `--force`) and `git worktree prune` from a terminal or another tool leave them alone. Archive or delete a workspace in Octopush to release its lock.

### Fixes

- **Every Claude Code sign-in hint names claude auth login** — Connecting Claude Code, a Routine held by an expired sign-in and a stage halted for one now all say to run `claude auth login`, set so you can select and copy it.
- **Codex stages on GPT-6.3 Astra are priced** — GPT-6.3 Astra, Codex's new default model, now has a price and is in the OpenAI model list. Codex stages that run on it, and Talk turns and API stages on it, count toward cost and savings instead of reading unpriced.
- **Secret guard checks the remote a push really goes to** — A `git push` typed in Talk that names a remote and also passes `--repo` is now checked against the remote it names, as git sends it there, so `git push --repo=fork origin feat` is scanned for what origin lacks.
- **Review's story of a change agrees with Changed by** — In Review, **How this change was built** now reads the same crew record as **Changed by**. It names the stages that changed files and calls only the files no agent touched hand-written, by name.
- **Routines read skills linked inside the repo** — A Routine no longer stops on a repo whose `.claude/skills` are relative links to `.agents/skills`, as skill installers lay them out: it reads them, and lists their commands with where they came from. A link that leaves the repo still stops it, and says why. The launcher lists the links and files Claude Code may load that it didn't read, and says when a repo holds more than it reads.
- **The secret guard reads a Talk push the way git sends it** — A `git push` typed in Talk is also checked for what the rest of its command adds, such as a merge or a checkout before it. A secret scan that can't finish, for a commit, a push or a pull request, now asks instead of passing, and files you resolved after a merge conflict are read. A push after rebasing on `main` no longer asks about a key that `main` already has on the remote.
- **Commands with here-documents are checked to the end** — In Talk, a command that writes a here-document with parentheses in it, followed by another line, no longer stops the conversation while its paths are checked. Commands with several here-documents, and code that reads files from one, are read more closely. If the check ever can't finish, the command asks you first, with Deny leading, and offers no lasting permission.
- **Talk's model selector names its model** — Talk's model selector now shows the model's name, such as **Claude Sonnet 5.5**, even when no enabled provider lists it. The model's id is in its tooltip.
