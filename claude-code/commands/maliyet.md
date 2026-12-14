---
description: Token and estimated dollar spend of Claude Code chats by model, day, project and session (Orkestra)
argument-hint: "[days, default 7]"
disable-model-invocation: true
model: claude-haiku-5-5
allowed-tools: Bash(node:*)
---
Run `node "${CLAUDE_PLUGIN_ROOT}/launcher.mjs" --surface cli usage --days N` once, N = the number in "$ARGUMENTS", else 7.
From its JSON only, reply in the user's language, one sentence per line:
1. Total estimated dollars and calls for the period, and the cache hit share (`cacheHit`) as a percent.
2. Model split: each model's dollars and its share of the total.
3. The three costliest sessions (`topSessions`) and the three costliest projects (`byProject`), with dollars.
4. The costliest day (`byDay`).
5. If `unpriced` is not empty, name those models: their spend is not in the totals.
End with one line: amounts are estimates from API list prices; on a subscription they are quota use, not a bill.
Write no number that is not in the JSON; give no advice.
