---
description: Card for one database object (table, column, procedure) — every claim graded KESİN / GÜÇLÜ / DOĞRULANMADI with a re-runnable source, checked by a separate reviewer (Orkestra)
argument-hint: "<table | column | procedure>"
disable-model-invocation: true
---
Object: $ARGUMENTS

Goal: every claim about the object carries its source and its certainty; what is not certain shows.

1. Narrow the request to one object. If it names several, ask which one first.
2. Read the sources in this order, all in this turn: the live database catalog and procedure body, then the repository's code, then documents and the decision record. Save the raw query output to `dokum_<object>.txt` next to the card.
3. Write the card `kart_<object>.md`. Each claim is one line: `- [GRADE] text (K1, K2)`.
   - `KESİN`: rests only on a primary source (database catalog, procedure body, code, measurement output).
   - `GÜÇLÜ`: a secondary source or an indirect inference.
   - `DOĞRULANMADI`: add indented `- Neden:` (why it is open) and `- Kapatma:` (the query or step that would settle it).
4. Bibliography at the end: `- K1: tür=…; komut=… | yol=…; ortam=…; saat=…`. A command or path must be re-runnable as written. Never write a secret's value.
5. Give the card and the dump to a separate subagent (not you) that matches each claim to its source: does the source say it, is the grade right? Fix every claim it rejects or lower it to `DOĞRULANMADI`, then ask it again until none is rejected.
6. Reply in the user's language: the object's purpose in one sentence, the count of claims per grade, the open `DOĞRULANMADI` claims with their closing step, and links to the card and the dump.
