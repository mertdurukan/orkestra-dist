---
name: planla
description: Plan a piece of work before building it — full map, one batch of questions, a scope brief with what is out of scope, then build only after approval (Orkestra)
disable-model-invocation: true
argument-hint: <konu>
---

Topic: $ARGUMENTS (empty: the latest request in this chat).

Purpose: fix the scope before any change, so the work does not drift. The user asked for the full plan, so the short-reply limit does not apply to steps 2 and 3. Reply in the user's language (Turkish labels below). Until the user approves in step 3, change no file, run no write command and commit nothing.

## 1. Read the current state (cheap)
- Read only what the topic touches: the files and documents it names, `git status -sb`, `git log --oneline -5`, the project's rules file and decision records on the topic.
- A fact the repository or a tool can answer is looked up, not asked.

## 2. Map and questions (first reply, then stop)
**Harita:** every piece of work the topic needs, widest view, ordered from the foundation up (each item after what it depends on), numbered, one line each. Include documents, tests, data migration, rollout and cleanup where they apply. Mark each item `[gerekli]` or `[seçenek]`.
**Sorular:** every question whose answer changes the scope and that you cannot answer yourself, in one numbered batch. Each: its cause in one line, the question, your recommended answer. A question that depends on another one's answer waits for that answer; say so in one line. No questions: say so and write step 3 in the same reply.
End the reply after the questions.

## 3. Scope brief (after the answers)
Each section short; none left empty (write "yok" when there is nothing):
- **Amaç:** one sentence, the outcome for the user.
- **Problem:** what is wrong or missing, its root cause and the evidence; a guess is marked "varsayım".
- **Mevcut durum:** what exists today, with `path:line`.
- **Kapsam içi:** the map items kept, in order.
- **Kapsam dışı:** what will not be done, including tempting neighbouring work seen in step 1, each with a one-line reason.
- **Kabul ölçütleri:** checkable conditions of done, each with the command or observation that checks it.
- **Kısıtlar:** rules, platforms, budgets and deadlines that bind the work.
- **Varsayımlar:** what is assumed without evidence.
- **Riskler:** what can break and how it will be noticed.
- **Bağımlılıklar:** people, systems or other work this waits on.
- **Çıktılar:** files to create or change, and what is delivered (commit, document, message).
- **Doğrulama:** the tests and checks run before calling it done.
Then record the brief as a task in the same reply, so it survives compaction and writes stay locked until approval:
`orkestra start --model <your exact model id> --title "<Amaç>" --criterion "<each Kabul ölçütü, one flag each>" --scope <each workspace-relative file or folder under Çıktılar, one flag each> --brief "<the other sections, one line each: Problem, Mevcut durum, Kapsam dışı, Kısıtlar, Varsayımlar, Riskler, Bağımlılıklar, Doğrulama; at most 4000 characters>"`
In Cursor add `--platform cursor`. `orkestra` not on PATH: run `~/.local/bin/orkestra` (Windows: `%USERPROFILE%\.local\bin\orkestra.cmd`). If the call still fails, say so in one line and keep the brief in chat.
End with one line: building starts when the user says "onay".

## 4. Build within the brief
- After the user's "onay": `orkestra approve <task id> --note onay`. Only a turn where the user approved may run it.
- Work only on Kapsam içi and touch only the files under Çıktılar; writes outside the task scope are refused.
- Something outside the brief turns up (a bug, a cleanup, an idea): do not do it; record it with `orkestra finding add <task id> --title "<...>" --note "<...>"` and list it at the end under **Kapsam dışı bulgular**, one line each.
- Finishing needs a scope change (a missed file, a wrong assumption): stop, give the cause in one line and the changed brief lines, and wait for approval; then `orkestra replan <task id> --criterion ... --scope ... --brief ... --quote "<at least three words copied from the user's approval>"`.
- Done: check every Kabul ölçütü with its command, report geçti or geçmedi per item, then `orkestra close <task id>`.
