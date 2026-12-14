---
description: Every Orkestra command and skill you can run, each with one line on what it does (Orkestra)
disable-model-invocation: true
model: claude-haiku-5-5
allowed-tools: Bash(node:*)
---
Run `node "${CLAUDE_PLUGIN_ROOT}/launcher.mjs" --surface cli commands` once. Its JSON lists what the installed package holds right now.
Reply in the user's language with every entry of the JSON, none skipped and none added, in the JSON's order, one line per command:
`<name>`: what it does, in one plain sentence translated from its description (drop the trailing "(Orkestra)"), then in parentheses "only you call it" if `user_only` is true, else "you call it, the model may also call it on its own", both translated.
An entry with `same_as` is the same command under another name: write it on that command's line as `<that name>` = `<its name>`, with no line of its own.
Put the entries with `frequent` true first under a header line, then the rest under a second header line. Write both headers in the user's language too, never in English for a non-English user (Turkish: "Sık kullanılanlar" and "Diğerleri").
No other text.
