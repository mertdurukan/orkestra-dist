---
description: Every Orkestra command and skill you can run, each with one line on what it does (Orkestra)
disable-model-invocation: true
model: claude-haiku-5-5
allowed-tools: Bash(node:*)
---
Run `node "${CLAUDE_PLUGIN_ROOT}/launcher.mjs" --surface cli commands` once. Its JSON lists what the installed package holds right now.
Reply in the user's language with every entry of the JSON, none skipped and none added, one per line, commands first, then skills:
`<name>`: what it does, in one plain sentence translated from its description (drop the trailing "(Orkestra)").
Skills run when the user asks for their task in words; commands run only when the user types them.
No other text.
