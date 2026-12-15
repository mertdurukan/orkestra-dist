---
name: metin-sablonlari
description: Writes a fixed-format work text (PR text, Jira task or comment, issue, email, report) from the user's saved template. Use for any such text unless the task itself gives the format.
---
# Text templates

Templates live in the user's Orkestra settings folder: `~/.orkestra/config/sablonlar/*.md` (if `~/.orkestra/location.json` names another root: `<root>/config/sablonlar/`). `orkestra sync` carries that folder to all of the user's devices.

1. Read only the first line (`Kullanım: …`) of each file; pick the one template that fits the requested text and read only that one in full.
2. Keep the template's headings, order, blank lines and bullet marks exactly; add or drop no heading. The user pastes the text straight into Jira or the PR.
3. Fill it from evidence in the conversation and the code; never invent a field you do not know, leave `?` and say so in the reply.
4. Give the text in one code block, in the template's language.

No fitting template or no folder: write the text normally and say in one line that a new template is a `.md` file in that folder starting with a `Kullanım:` line. When the task's own text (a scheduled task, a format the user just gave) asks for another format, that format wins.
