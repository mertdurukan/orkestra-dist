---
name: dar-arama
description: Optional. Finds where code lives with a cheap read-only subagent that returns only path:line citations, so file dumps stay out of the main context. Use for cold-start orientation or cross-file search after one direct search failed; skip when the file or symbol is already named.
disable-model-invocation: true
---
# dar-arama (optional)

Goal: the main agent gets locations, not file contents. Fewer input tokens in every later turn.

## When
- Use: unknown repository, "where is X handled", a change that may reach many files, a direct Grep that found nothing.
- Skip: the user named the file or symbol; one Grep or Glob answers it.

## Steps
1. Write one localization question. Include the names, error text or behavior to find. Do not paste file contents; pass paths and terms only.
2. Start one read-only subagent with the platform's agent tool: the cheapest model, read and search tools only, no edits, no commands.
3. Give it these instructions:
   - Fan out in the first turn: several Glob, Grep and Read calls in parallel, covering different hypotheses.
   - Search broadly first, then filter. Do not walk directories one level at a time.
   - Stop as soon as the locations are known; at most 3 turns.
   - Cite only line ranges you read. Never estimate a range.
   - Reply only with lines of the form `path:START-END  reason`, at most 15 lines. Nothing found: `no relevant locations found`.
4. Read only the cited ranges, not whole files. A citation that does not match what the subagent described is wrong: drop it and search that part yourself.
5. For several independent questions, start one subagent per question in the same message.

## Do not
Let the subagent edit, run commands or propose a fix. Accept a reply that is prose instead of citations: ask once for the citation list. Search again for something the subagent already located.
