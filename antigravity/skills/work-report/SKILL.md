---
name: work-report
description: Full story and evidence report of one piece of work — why we started, where from, what we found, did, gained, can do now, where we stopped; root causes, data, decisions, problems in appendices (Orkestra)
argument-hint: "[work folder | work number | ticket key | kapat] — empty: this chat's work"
disable-model-invocation: true
---

Purpose: the user reads one file and masters the whole piece of work end to end, then retells it to their manager. Part A is a story a non-technical reader follows; part B is the evidence. Reply and write the file in the user's language; the Turkish labels below are the section titles.

Request: $ARGUMENTS

## Find the work
- Argument is a path: that folder. A number or ticket key: the work folder whose name carries it, under the folders the project's CLAUDE.md names for work. No argument: this chat's work; if unclear, the folder the latest commits touched. Name the folder you chose in the report's first line.

## Gather (only this work's sources; build the report from evidence that exists, run no new measurement)
1. The work folder: plan, todo, ticket draft, session list, status notes, measurement outputs.
2. Git: `git log --format="%h %ad %s" --date=format:"%d.%m.%Y %H:%M" -- <work folder> <output folders the plan names>`; in a code repository and branch the plan names: `git log` and `git status -sb` there, read only.
3. Reports or READMEs of output folders the plan or commits name.
4. Decisions: the ids the plan cites, from `orkestra work show` and the project's decision record.
5. This chat: the user's exact sentences, decisions, errors met, detours.
Read large documents in parts. No database, ticket system or tracing service calls.

## Write: file `<work folder>/is_raporu_<YYYYMMDD_HHMM>.md`, never over an older report
Header: work name and ticket key; report time; work folder; branch and last commit. If an older report exists: "Önceki rapordan bu yana", at most 5 items.

**A. Hikâye** (one page, always complete; every technical term explained in half a sentence where first used or listed in B0)
- A0 Yöneticiye üç cümle: the problem, what we did, what is gained today and what comes next. No technical terms.
- A1 Neden başladık?: the questions users asked and could not get answered, quoted; who needs to learn what.
- A2 Nereden yola çıktık?: the baseline measurement (method in one line: branch, runs, environment, time), a table Soru | Ne oluyordu, then one sentence with numbers ("5 sorunun 0'ı doğru").
- A3 Ne bulduk?: each root cause one plain line; technical detail in B2.
- A4 Ne yaptık?: timeline table Tarih saat | Adım | Sonuç, built from commit times.
- A5 Ne kazandık?: concrete outputs: numbers, files, verified results.
- A6 Artık ne yapabiliyoruz?: table Yetenek | Önce | Şimdi | İş bitince.
- A7 Nerede kaldık, sırada ne var?: done / next / after, each with who does it (sen/ben); why we stopped, the real cause: waiting on the user, blocked (exact error), done, or drifted (a guess is "varsayım"); "Senden beklenen" only what truly belongs to the user, else "şu an yok".
- A8 Karar bekleyenler: decisions only the user can make (asked and unanswered, an unrecorded fork, a recorded choice a later fact contradicts), numbered: cause in one line, the options, your recommendation. None: "yok".

**B. Ayrıntı**
- B0 Terimler: Terim | Bu işte anlamı.
- B1 Çerçeve: ticket, requester, date, the request quoted; success criterion; in and out of scope with reasons; limits (base branch, data access, push and PR rules).
- B2 Kök nedenler ve kanıtlar (required): Belirti | Neden | Kök neden | Kanıt | Kanıt dili.
- B3 Veri ve tanımlar (required): source tables and columns, grain and window, per-customer differences, formula and business rules, data quality findings.
- B4 Bilgi zinciri (conditional): Soru | Metrik | Kolon | Tool | Altın cevap.
- B5 Kararlar ve varsayımlar (required): Kimlik | Karar / varsayım | Gerekçe | Tarih | Veren | Durum.
- B6 Çözüm tasarımı: the chosen path, the rejected paths and why; components, routing, empty and error cases, answer form.
- B7 Uygulama: Commit | Tarih | Özet; division of work (main agent, sub-agent, external sub-agent).
- B8 Doğrulama ve test: expected answers (number, query, environment, time); tests, reference queries, CI; Soru | Önce | Sonra | Kaynak.
- B9 Problemler ve sapmalar (required): Problem | Neden | Çözüm | Kanıt.
- B10 Riskler ve açık sorular.
- B11 Devreye alma (conditional): PR, target branch, approval state, environment order, rollback.
- B12 Öğrenilenler (conditional: when the work closes).
- B13 Kaynaklar: documents, scripts, outputs (paths); ticket, PR, commit links.

## Closing check: the argument is "kapat" or the user is closing the chat
Write no file. Account for every user request of this chat, none skipped: done (evidence named: commit, test count, file), dropped (the user's words), or open: partly done, not done, or waiting on a user decision. A claim without evidence is open. Reply only `**Açık işler (N):**`, one line per open item without a line limit: the remaining work ending in an action, then ` — ` and in one sentence what is lost or blocked if it stays undone. None open: `Açık iş yok: sohbetteki her istek kapandı.` Start none of the open items; change nothing.

## Rules
- Every number and claim carries its source: file:line, commit hash, or query + environment + time. Evidence grade: kesin / güçlü / hipotez.
- A required section with no source: "Kaynaklarda yok." A conditional section that does not apply: "Bu işte yok." Never fill by guess; an unverified state is written "doğrulanmadı".
- Use the existing decision ids; invent none. In "Veren" write a role (kullanıcı, ekip, Claude), not a person's name.
- No secret values, no employee names. Exact terms: address, branch, table, file path, never "our server".
- Send the file to the user (SendUserFile where available). In chat: A0 and the required sections left at "Kaynaklarda yok.", nothing else. Commit only if the user asks; no push.
