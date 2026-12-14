---
description: Diagnose one Claude Code chat — tool errors, repeated calls, long gaps, costliest calls, cache hits — with a fix per finding (Orkestra)
argument-hint: "[session id] — empty: this chat"
disable-model-invocation: true
allowed-tools: Bash(node:*)
---
Session: the id in "$ARGUMENTS", else ${CLAUDE_SESSION_ID}.
Run `node "${CLAUDE_PLUGIN_ROOT}/launcher.mjs" --surface cli usage --session ID` once.
From its JSON, reply in the user's language with findings, most costly first, one sentence per line:
- `errors`: tool errors; group the same cause, quote its text.
- `repeats`: the same tool call with the same input 3 or more times (a loop or a missed result).
- `gaps`: pauses over 10 minutes; after a 5-minute (or 1-hour) cache lifetime the next call rewrites the context.
- `costliest`: the three most expensive calls and their context size.
- `total.cacheHit` below 0.9: name it.
After each finding give one fix that removes its cause (an earlier rule, hook or script beats a reminder).
Write no number that is not in the JSON; when the JSON shows no problem, say so in one line.
End with one line: dollars are estimates from API list prices.
