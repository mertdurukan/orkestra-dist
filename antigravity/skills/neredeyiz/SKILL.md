---
name: neredeyiz
description: Orientation recap for the user — goal, deliverables, done and remaining work, where and why we stopped, decisions waiting on the user (Orkestra)
disable-model-invocation: true
---

Purpose: the user comes back to this chat remembering nothing and re-orients in one read, without scrolling up. Reply in the user's language (Turkish labels below). Change nothing: no file edit, no write command, no commit.

## Gather (cheap, one round, before writing)
- Conversation: the first request, later instructions (they override earlier ones), decisions, failed attempts, unanswered questions. A handoff document or compacted start counts as the conversation; say so in one line.
- Run in one call where they exist: `git status -sb`, `git log --oneline -5`, `orkestra work show`. Use the work state's open items and results only where they belong to this chat's topic. Read nothing else unless a "done" claim needs one file to verify.
- Task list exists: it is the step list.
- Scope is this chat plus the repository and work state. If the user means another chat, say so in one line.

## Classify every item
- Done: verified by the repository, a test run or a tool result in this chat; name the evidence (commit, test count, file). Otherwise "doğrulanmadı".
- Why we stopped, the real cause, not the symptom: waiting on the user (decision, approval, access), blocked (exact error or missing piece), done, or drifted to another topic. A guess is marked "varsayım".
- A decision is one the user must make: the chat asked and got no answer, the work forks with no recorded choice, or a recorded choice conflicts with a later fact. Choices the agent can make itself are not decisions.

## Output
**Amaç:** one sentence: why this work exists, the outcome for the user. If it changed: `Başlangıç → Şimdi`, with "(konuşulmadan kaydı)" when it shifted silently.
**Çıktı hedefleri:** each deliverable or acceptance condition, one line, marked `✓` done and verified, `◐` partly, `○` not started.
**Yapılanlar:** verified results with their evidence, at most 5 lines; a failed attempt only if it shapes what follows.
**Yapılacaklar:** remaining steps in order, numbered, each with who does it (sen/ben).
**Durduğumuz yer:** where we are and the cause of stopping above.
**Karar bekleyenler:** numbered; each: its cause in one line, the options, your recommendation. None: "yok".
**Sıradaki:** one action, verb first, with who does it.

## Closing check: `$ARGUMENTS` is "kapat" or the user is closing the chat
Account for every user request of this chat, none skipped: done (evidence named, as above), dropped (the user's words), or open: partly done, not done, or waiting on a user decision. A claim without evidence is open. Replace the output above with `**Açık işler (N):**`, one line per open item without a line limit: the remaining work ending in an action, then ` — ` and in one sentence what is lost or blocked if it stays undone. None open: `Açık iş yok: sohbetteki her istek kapandı.` Start none of the open items.

Rules: facts and outcomes, no replayed reasoning; one fact per line; at most 20 lines. Under 3 exchanges: Amaç, Durduğumuz yer and Sıradaki only. No closing question. "aç" → expand any section without limit.
