---
name: neredeyiz
description: Orientation recap for the user — current goal, verified progress, where and why we stopped, next step (Orkestra)
disable-model-invocation: true
---

Purpose: the user re-orients in one glance without rereading the chat. Reply in the user's language (Turkish labels below).

## Gather (cheap, before writing)
- Conversation: the latest goal (later instructions override earlier ones), decisions, failed attempts, unanswered questions. If the start was compacted, say so in one line.
- Repo open: run `git status -sb` and `git log --oneline -5` in one call; use them to verify "done" claims. Read nothing else.
- Task list exists: use it as the step list.
- Scope is this conversation plus repo state. If the user means another chat, say so in one line.

## Why we stopped (root cause)
Pick one and name the real cause, not the symptom: waiting on the user (decision/approval/access), blocked (exact error or missing piece), done, or drifted to another topic. A guess is marked "varsayım".

## Output (max 8 lines)
**Hedef:** one sentence. If it changed: `Başlangıç → Şimdi`; add "(konuşulmadan kaydı)" when it shifted silently.
**Yapılan:** verified results only, ≤3 lines; a failed attempt only if it shapes the next step.
**Durduğumuz yer:** where we are + the root cause above.
**Sıradaki:** one action, verb first, with who does it (sen/ben).
**Senden:** the decision needed. Omit if none.

Rules: facts and outcomes, no replayed reasoning; unchecked claims say "doğrulanmadı". Under 3 exchanges: one sentence. No closing question. "aç" → expand without limit.
