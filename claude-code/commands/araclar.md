---
description: Engelli araçlar — listele, aç, kapat, varsayılana dön (Orkestra)
argument-hint: "[aç|kapat ADI... | varsayılan]"
disable-model-invocation: true
model: claude-haiku-5-5
allowed-tools: Bash(node:*)
---
Run `node "${CLAUDE_PLUGIN_ROOT}/launcher.mjs" --surface cli tools $ARGUMENTS` once.
Reply in Turkish, at most 4 lines, from its JSON output only: `blocked` as "Engelli:", `open` as "Açık:", then `note` if present. On an error, quote the error line exactly. Run nothing else.
