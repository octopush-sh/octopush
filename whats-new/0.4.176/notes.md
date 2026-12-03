## Octopush 0.4.176

### Fixes

- **The stage context meter knows where Claude Code compacts** — Claude Code 2.1.334 is rolling out compaction near 400K on current 1M models, so a Direct stage's context meter now warns against that point instead of the whole window and says it "may compact near 400k"; your own `CLAUDE_CODE_AUTO_COMPACT_WINDOW` sets a point it is sure of. When Claude Code compacts a stage, its journal says so and the meter starts over.
