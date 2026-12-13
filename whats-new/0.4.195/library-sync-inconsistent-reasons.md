---
title: Library sync says why it refused an inconsistent item
kind: fix
area: app
---
If the sync service refuses a pipeline or role because it had no content, or because its saved name didn't match its contents, Settings › Account › Sync now says so instead of the generic "refused by the sync service".
