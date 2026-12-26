---
description: Claude Code spend by model, day, project and chat, or one chat's diagnosis — errors, repeats, gaps, costliest calls, cache hits — with a fix per finding (Orkestra)
argument-hint: "[days, default 7] | [session id | bu]"
disable-model-invocation: true
model: claude-haiku-5-5
allowed-tools: Bash(node:*)
---
Argument: "$ARGUMENTS". Empty or a number: spend mode. A session id, or "bu"/"this" (= ${CLAUDE_SESSION_ID}): diagnosis mode.
Reply in the user's language , each distinct point its own short paragraph. Write no number that is not in the JSON.

Spend mode: run `node "${CLAUDE_PLUGIN_ROOT}/launcher.mjs" --surface cli usage --days N` once, N = the number, else 7. From its JSON:
1. Total estimated dollars and calls for the period, and the cache hit share (`cacheHit`) as a percent.
2. Model split: each model's dollars and its share of the total.
3. The three costliest sessions (`topSessions`) and the three costliest projects (`byProject`), with dollars.
4. The costliest day (`byDay`).
5. If `unpriced` is not empty, name those models: their spend is not in the totals.
Give no advice.

Diagnosis mode: run `node "${CLAUDE_PLUGIN_ROOT}/launcher.mjs" --surface cli usage --session ID` once. From its JSON, findings, most costly first:
- `errors`: tool errors; group the same cause, quote its text.
- `repeats`: the same tool call with the same input 3 or more times (a loop or a missed result).
- `gaps`: pauses over 10 minutes; after a 5-minute (or 1-hour) cache lifetime the next call rewrites the context.
- `costliest`: the three most expensive calls and their context size.
- `total.cacheHit` below 0.9: name it.
After each finding give one fix that removes its cause (an earlier rule, hook or script beats a reminder). When the JSON shows no problem, say so in one line.

End with one line: dollars are estimates from API list prices; on a subscription they are quota use, not a bill.
