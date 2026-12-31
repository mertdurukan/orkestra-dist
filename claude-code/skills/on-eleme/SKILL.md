---
name: on-eleme
description: Pre-checks design and copy against what the user liked and rejected before. Use before showing the user a screen, page, image, video, logo, slogan or marketing text you made.
---
# Pre-check of design and copy

The user's taste lives in `~/.orkestra/config/sablonlar/begeni.md` (if `~/.orkestra/location.json` names another root: `<root>/config/sablonlar/begeni.md`); `orkestra sync` carries it to all of the user's devices. No such file: do steps 2 and 3 without it.

1. Read the file. Look at the result itself (screenshot, frames, the text read aloud), not at the code, and compare it with every rejected line. Fix each match first.
2. Ask a second model for faults, in the background, from the project folder that holds the files:
   `orkestra delegate run --read-only --level moderate --task "$(cat ~/.orkestra/config/sablonlar/begeni.md) --- Look at FILES (or: read this text: TEXT). Audience: WHO. Purpose: WHAT. List only faults, worst first: which rejected line it repeats, what a first-time viewer does not understand, what looks generic. No score, no praise, no rewrite."`
3. Until the faults arrive, show no part of the work, not even as a draft: say only that the check is running. Then fix the faults that hold; one that contradicts a recorded decision or something the user approved does not. One round, no second critique. Now show the work, and name in one line a fault you left.
4. When the user reacts, add one line to the file with the Edit tool, under `Beğenilen` or `Reddedilen`: what it was, the reason in the user's words, date and project. Merge a line that repeats an older one.

Skip it for a correction the user dictated word for word, and for code, documents and ordinary replies.
