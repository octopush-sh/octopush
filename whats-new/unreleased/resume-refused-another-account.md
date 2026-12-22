---
title: A stage that began on another Claude account asks first
kind: improvement
area: app
steps:
  - open: mode/direct
    target: direct-halt-cause
    caption: Claude Code stopped because this session began on another Claude account or API key.
    action: none
  - open: mode/direct
    target: direct-halt-account-continue
    caption: Continue the same session here. Its remaining turns go to the account signed in now.
    action: none
  - open: mode/direct
    target: direct-halt-account-fresh
    caption: Or run the stage again without the session, keeping the workspace and its feedback.
    action: none
---
Claude Code 2.1.341 won't resume a session on a different account or API key. Octopush now parks
that stage without retrying it. Choose **Continue on this account**, which the journal records, or
**Start this stage fresh**.
