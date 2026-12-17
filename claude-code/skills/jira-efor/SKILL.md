---
name: jira-efor
description: Mert Durukan'ın günlük eforunu aktif sprintteki Jira tasklarına 08:00-17:00 arasına (12:00-13:00 yemek molası ve saat başı 5 dakikalık molalar hariç, günde 7 saat 30 dakika) worklog olarak girer. "2151 - Açılış 30dk" gibi satırlardan task, açıklama ve süreyi okur. Yalnız kullanıcı /jira-efor yazınca çalışır.
disable-model-invocation: true
---
# jira-efor

Input: lines like `2151 - Açılış 30dk`, optionally a date (`dün`, `2026-12-16`; default today). Each line becomes one worklog.

## 1. Read the current sprint (every run, sprint content changes)

- Site: `rnvanalyticsx.atlassian.net` (cloudId from `getAccessibleAtlassianResources` if needed).
- `searchJiraIssuesUsingJql`: `assignee = currentUser() AND sprint in openSprints() ORDER BY key`, fields `summary`, `status`.
- A number like `2151` is the issue number: match it to the sprint issue whose key ends in `-2151` (today the project is `PE`, so `PE-2151`). If the user writes a full key, use it. A number not in the sprint: say so and ask; never log to an issue outside the sprint without the user naming it.

## 2. Parse each line

- Text between the number and the duration (dash and spaces trimmed) is the worklog comment, exactly as written: `Açılış`.
- Duration in any form: `30dk`, `30 dakika`, `1 saat`, `1s`, `1,5 saat`, `1.5h`, `1s 30dk`, `90dk`, `2h` → Jira `timeSpent` (`30m`, `1h`, `1h 30m`, `2h`).
- A line without a duration: it shares the day's remaining time equally with the other duration-less lines (rounded to 5 minutes, remainder to the last one).

## 3. Lay out the day

- Working window 08:00-17:00, never logged: lunch 12:00-13:00 and six 5-minute breaks 08:55, 09:55, 10:55, 13:55, 14:55, 15:55 (one per hour; none before 12:00 or 17:00, those are already breaks). 7 hours 30 minutes of loggable time.
- Already logged that day: `searchJiraIssuesUsingJql` with `worklogAuthor = currentUser() AND worklogDate = "YYYY-MM-DD"`, then `listJiraIssueWorklogs` on those issues with `startedAfter`/`startedBefore` for the day (Istanbul time). Start after the last existing worklog, never overlap one.
- Fixed slots, whatever the line order: a line whose comment is `Açılış` always starts at 08:00, a line whose comment is `Kapanış` always starts at 16:30 (case-insensitive). If an existing worklog already holds that slot, or `Kapanış` is longer than 30 minutes, say so and ask.
- Place the other lines back to back in the given order from the first free minute, filling the gaps around the fixed slots. A worklog that reaches a break or lunch is split there and continues after it as another worklog with the same comment.
- Total over the free time: show the overflow and ask which line to cut; never log past 17:00. Total under: log as given and report the empty minutes.
- Weekend or a date other than today: say so in the table header.

## 4. Confirm, then write

Show one table and wait for the user's go-ahead (Jira is shared; a wrong worklog is visible to the team):

| Saat | Task | Açıklama | Süre |
|---|---|---|---|
| 08:00-08:30 | PE-2151 Sprint özeti | Açılış | 30m |

Total and free minutes under the table. After approval, for each row `executeWrite` `addOrEditJiraIssueWorklog` with `issueIdOrKey`, `timeSpent`, `comment`, `started` = `YYYY-MM-DDTHH:mm:00.000+0300`.

Report only the result: rows written, any that failed with Jira's error. A failed row is not retried blindly; fix the cause or ask.
