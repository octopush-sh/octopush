---
title: Opus 5.6 and Sonnet 5.6 rule halts read only the API's error
kind: fix
area: app
---
A stage that failed for another reason is no longer named as refused by Opus 5.6's data-retention rule or Sonnet 5.6's thinking rule because the agent's own words or unrelated stderr lines mention them. Its real cause shows instead.
