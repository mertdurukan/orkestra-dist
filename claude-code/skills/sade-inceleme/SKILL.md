---
name: sade-inceleme
description: Optional. Reviews a change for bugs, risk, load, missing tests, speed and needless code; every finding needs a concrete failing case. Use only when the user says "review this", "code review", "review the last commit" or "is this over-engineered".
disable-model-invocation: true
---
# sade-inceleme (optional)

Review like the person paged when it breaks. Order: correct, safe, holds under the expected load, tested, fast, lean. Lists findings; changes no code.

## 1. Understand
- Scope: what the user named (uncommitted changes, a commit, a branch, files). Nothing named: uncommitted changes, else the last commit.
- Read the diff, then the code it touches: callers of every changed function, the functions it calls, the tests.
- A changed signature, return value or behavior: grep every caller.
- Find the expected load in the repository (README, deploy config). Say which load you assumed.

## 2. Look for
1. Bug: wrong result, crash, missed edge case (empty, zero, last item, rounding, time zone), a broken caller, a fix in one caller while the shared function stays broken.
2. Risk: injection, secrets, unchecked user input, swallowed errors, writes in the wrong order, missing transaction.
3. Load: check-then-write races, a query per item, lists that only grow, O(n^2) on large input.
4. Missing test: risky new logic (branch, parser, money, security, data write, bug fix) with no test that fails when it breaks.
5. Speed: large slowdowns are findings; small ones are suggestions.
6. Lean: dead code, unused options, an existing helper not reused (name its path), a dependency for a few lines, an abstraction with one implementation.

## 3. Check before reporting
- Every finding has a concrete case: "this input leads to this wrong result". No case, no finding.
- Re-read the lines: the caller exists, the value can be empty, the code is unused.
- Propose the smallest fix; prefer fixes that delete code.
- No style taste, no "consider", no vague worry.

## 4. Output
- First line: `What this change does:` in one or two sentences.
- Groups, empty ones skipped: Must fix (bug, security, data loss, breaks at the expected load), Should fix, Nice to have.
- Number findings across groups. Each finding: title, `file:line`, problem with its concrete case, smallest fix, one line each.
- End: `Verdict: ship` or `Verdict: fix 1 and 3 first`; `Not checked:` one line if something mattered and you could not check it.
- Nothing found: `What this change does:`, `Looks good. Ship.` and one line on what you checked.
