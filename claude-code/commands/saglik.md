---
description: Orkestra sağlık denetimi — kurulum, Claude/Cursor/Antigravity hook'ları, testler, veritabanı erişimi
disable-model-invocation: true
model: claude-haiku-5-5
allowed-tools: Bash(node:*)
---
Run `node "${CLAUDE_PLUGIN_ROOT}/launcher.mjs" --surface cli doctor --all` once (it can take a few minutes; use a 600000 ms timeout).
Then reply with its output exactly as printed, inside a code block, and nothing else: no summary, no fixes, no further commands.
