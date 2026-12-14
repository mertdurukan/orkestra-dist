---
name: bellek-sikistir
description: Optional. Shortens a prose file loaded into every session (CLAUDE.md, AGENTS.md, memory or rules notes) to cut input tokens; a script checks that code, paths, numbers and negations survived. Use only when the user says "compress this file", "shorten CLAUDE.md" or "cut the memory tokens".
disable-model-invocation: true
---
# bellek-sikistir (optional)

A file loaded into every session is paid for in every session. Shorten its prose; keep every fact.

## Gates (stop and tell the user if one fails)
- The user names the file. Only prose files: `.md`, `.txt`, extensionless. Never code, config, `.json`, `.yaml`, `.env`.
- The file holds no secret. If it does, stop; name the line, never the value.
- Under 400 characters of prose: not worth it, say so.

## Steps
1. Copy the original to a backup outside every folder agents load (for example `%LOCALAPPDATA%\bellek-sikistir\<parent folder>\<name>.original.md`). Never beside the source.
2. Write the shortened text to a new file next to the backup. Rules:
   - Remove: filler, pleasantries, hedging, recaps, repeated bullets saying the same thing, extra examples of one pattern.
   - Shorten: "in order to" → "to", "you should always run" → "run". Fragments are fine.
   - Keep exactly: frontmatter, headings, list and table structure, fenced code, inline code, URLs, paths, commands, names, dates, numbers, versions.
   - Keep every negation and limit: not, never, no, only, except, at most, at least. A dropped negation inverts the rule.
   - Keep the file's language.
3. Check (`scripts/` is in this skill's folder):
   ```
   python -X utf8 -I scripts/sikistir_kontrol.py <original> <shortened>
   ```
   Exit 0 and `OK` line: continue. Exit 2: the listed items changed or went missing; fix only those lines, check again, at most 2 rounds. Exit 1: input error.
4. Show the user the size line from the script and 3 sample before/after lines. Replace the original only after the user agrees.
5. If a test reads the file (grep the file name in the tests), run that test after replacing.

## Output
Path, characters and estimated tokens before → after, backup path. 3-5 lines.

## Do not
Overwrite without a backup or without the user's yes. Change meaning, order of steps, or anything inside backticks. Send the file to any outside service.
