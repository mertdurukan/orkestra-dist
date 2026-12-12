---
description: Hand this chat off to a new chat (Orkestra)
disable-model-invocation: true
---
A handoff runs only when the user sends this command as their own message; the Orkestra prompt hook takes it before this text. This text reached you, so no handoff happened. Tell the user in one line: the user typed it and the Orkestra hook server did not answer (`orkestra doctor` checks it), and stop.
