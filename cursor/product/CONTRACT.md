# Orkestra v1.1 local contract

The only product entry is Node: `node cli.mts --help` (Node.js 24 or newer). Packages invoke their
bundled copy of `v11/cli.mts`. The earlier Python copy (`python -m v11`) was moved to
`_arsiv/agenchestra/v11/` (see `_arsiv/agenchestra/MANIFEST.md`) and is not a supported entry.
`python -m v11.platforms.build` stays as the package builder only.

## Command line

Platform IDs: `claude-code`, `cursor`, `antigravity`. Any model can be selected on any platform;
there is no fixed platform-to-model-family map. A project profile may carry an optional
`allowed_models` list, and `start` refuses a model outside it. `--model` is the caller's claim.
The platform hook writes the model the platform actually reports into the task's `models` field.
A caller assertion alone is not live evidence.

Examples (stdout is JSON for task commands, stderr for errors, exit 2 on an input or policy refusal):

    node cli.mts --platform cursor --project demo --model claude-opus-5-6 start --title "Fix parser" --criterion "Reject duplicate keys"
    node cli.mts --platform cursor --project demo status TASK_ID
    node cli.mts --platform cursor --project demo checkpoint TASK_ID --note "Parser updated"
    node cli.mts --platform cursor --project demo close TASK_ID
    node cli.mts --platform cursor --project demo handoff TASK_ID

Commands: `init doctor settings-path settings-export settings-import settings-set settings-remove profile start status
checkpoint close handoff archive pause resume cancel replan approve summary continuation metrics
finding gate-verdict migrate`. `start` returns an object containing `id`; `status` returns the task and its
event history. A task has an internal UUID and a user-facing number `I-nnn` (database version 2;
older databases migrate on open). Every command accepts either identifier.

There are no record commands for the model to call. `attempt`, `diagnose`, `claim`, `renew`,
`transfer`, `usage`, `review-payload`, the task `owner` and the `lease` are gone: loops, write locks,
token usage and the actual model are recorded by the platform hooks, and the
diagnosis is `summary --field teshis`.

Evidence and checkpoints are local. Task IDs never authorize external operations. Policy comes
exclusively from the trusted config root, independent of the checkout. Config files
`config/orchestrator.yaml` and `config/device.yaml` hold policy and device mapping respectively.
State partitions are `state/PLATFORM/PROJECT/`. SQLite (`task-v1.sqlite3`) is the single source of
truth. After every change the CLI regenerates the read-only views
`state/PLATFORM/PROJECT/tasks/I-nnn/{mevcut_durum,plan,todo}.md`; they are never edited by hand.

Node boundaries for acceptance: `loadProfile(root, project)` in `policy.mts`,
`Store(root, platform, project)` in `state.mts`, and `Executor` in `execution.mts`. Connector methods
`observe(operation)`, `send(operation)` and `reconcile(operation)` return JSON-compatible data.
Reconciliation uses a durable operation ID, and an unknown result never triggers an automatic
resend. Credentials stay inside trusted transport objects; operation envelopes are data. Local
fixture injections are evidence for simulation only.

## Local setup and verification

- Node.js 24 or newer; no package install is needed for the core.
- `node cli.mts init` creates the per-user configuration with no active projects. Add a
  project following the example in the platform package.
- `node cli.mts doctor` reports the Node version, configuration, project profile and hook
  installation. It installs a missing Cursor or Antigravity plugin when that tool and the
  signed package copy are already present, and updates one whose rules are stale (ADR-0574).
  It also creates a missing configuration, connects and sends sync, completes path mappings and
  corrects the Claude Code settings; the settings page and `doctor --all` do the same (ADR-0576).
  Only moving the old AppData root needs `doctor --repair`, with the Claude sessions closed.
- `profile` displays the resolved project policy and revision before starting.
- `settings-export FILE` copies only portable policy. `settings-import FILE` previews additions and
  collisions. `--apply` adds new projects in `control` mode, keeps a different requested mode in
  `imported_mode`, and preserves existing entries. The import lock carries PID and time; a lock whose
  process is gone or that is older than ten minutes is recovered, a live one refuses.
- External writes: a connector that returns without calling the dispatch fence gets no `applied`
  result (the operation stays `uncertain`, closure waits for reconciliation) and its service is
  quarantined for the project; later writes are refused before sending until the trusted host calls
  `Executor.release(service)`.
- `settings-set PROJECT.FIELD VALUE` changes one profile field: validated, written atomically.
  `settings-remove PROJECT[.FIELD]` deletes a project entry or a field. In `monitor` an agent runs settings
  commands freely; in `control`, without the user's settings request in that turn, the platform asks the
  user (Cursor denies). Deleting the user's records (ledgers, handoffs, templates) follows the same rule
  (ADR-0575). An agent never writes configuration or task state files directly (hook `deny`); the user
  edits files and the panel freely.
- `node --test v11/*.test.mts v11/acceptance/*.test.mts` exercises the core and the acceptance
  fixtures. `python -B -m unittest v11.platforms.test_platforms v11.platforms.test_node_packages
  v11.acceptance.test_release_gate` covers package building and the release gate.
- `python -m v11.platforms.build PLATFORM DESTINATION` builds the local platform package. In the
  installed package use `node launcher.mjs --surface cli help`.
- `Executor.approve` is a trusted host operation. It is deliberately absent from the agent-facing task
  CLI. Bind the GitHub, Jira and PostgreSQL connectors only in a trusted host with clients bound to
  the selected project and a restricted identity. The included service implementations cover GitHub
  repository/PR reads, Jira issue reads and narrowly shaped writes (`issue_create`, `issue_comment`,
  `issue_transition`) and allowlisted PostgreSQL reads. Jira reconciliation finds a comment by the
  operation-ID property and a transition by the target status name.
- Notes are user-supplied persisted data. Before every persistent write (task row, event, view,
  archive) the core masks secrets deeply (`redactDeep`). A credential value lives only in the
  user's directory (`~/.orkestra/credentials` folder or Windows Credential Manager); the
  configuration holds a reference only. This build has no verified OS-enforced secret boundary or
  platform-managed chat transfer.

## Turn-end integration removed (ADR-0485, 2026-12-07)

- The hook no longer commits, merges or reports at Stop (ADR-0380, ADR-0410, ADR-0411, ADR-0466 are
  superseded). The agent commits, takes work onto its target and pushes by the project's own rules;
  Orkestra keeps only the boundary (`github.actions.push`, `allowed_push_branches`, force push and
  protected branches, `github.protected_branches`, ADR-0562). An older profile's `integration` section is ignored on load.
- At Stop of a registered project, `claude/…` session branches already contained in the default
  branch and checked out nowhere move to `refs/arsiv/birlesti/<branch>` silently (ADR-0427, ADR-0459).
  The sweep runs in a detached, below-normal-priority process, one per repository at a time (a pid
  lock; a dead sweep's lock is taken over), on the common git directory from a neutral folder; Stop
  returns without waiting on git. A branch found open is not checked again while its tip and the
  target's tip stay; a reused archived name gets `<branch>-<tip:12>`; failures go to
  `state/branch-archive.log`. `ORKESTRA_BRANCH_SWEEP=off` disables it (tests, CI) (ADR-0488).

## Proven done removed (ADR-0369, 2026-11-26)

There is no per-criterion proof, review or red-first rule. `verify`, `evidence` and `review` are gone,
`start` takes no `--bug` or `--critical`, and the hooks write no receipt, open no task from the request
and never block at Stop. Criteria are plan items. `close` needs stage 2 and no pending external
operation, nothing else. Older tasks keep their `evidence`, `reviews`, `red`, `files`, `critical` and
`bug` fields on disk; nothing reads them. Measurement behind the decision: native Claude Code passed
395/395 runs first time on the short, long and hard fixtures; the frame added +6.5-16.2% tokens and
+32% median time without changing acceptance (`acceptance/P13-P14.md`, live7 and live8).

## Local process sandbox removed (ADR-0371, 2026-11-26)

The AppContainer + Job Object runner (`runLocal`, `runSandboxed`) had no product caller after
`verify` was removed, so it is gone together with the `doctor` ACL check and the profile's `local`
section. An older configuration that still has `local` loads; the section is dropped. Local processes
run with the user's rights; the boundary is the hook gates, and `profile` reports local processes as
not enforced.

## Modes and default profile (I-254, 2026-11-25)

- Modes are `control` (default) and `monitor`. A missing configuration file, project entry or field
  resolves to the built-in `DEFAULT_PROFILE`; a top-level `defaults` block and the project entry
  override it field by field. `standards` holds the project's branch, commit, PR title and PR body
  templates. Default external writes are `deny`; PostgreSQL is read-only. `language: tr|en` (default
  `tr`) selects the language of hook refusal and warning texts (`messages.mts`); JSON keys and CLI
  errors stay English.
- In `control` external permissions come only from action rules. `control` starts in
  stage 1 (`analysis`): no close, external write or local write/commit.
  `approve TASK --note <onay|yap|devam|plan sağlam|approve>` opens stage 2. `monitor` is fully
  authorized (27.11.2026): it starts in stage 2, every action of every service resolves to `allow`
  whatever the profile says, every branch (main, master, dev and the default branch included) takes a
  push, and the executor opens PostgreSQL production writes. Force push and the other hook guards still hold.
- `summary TASK --field istek|teshis|sonuc|kalan --note TEXT [--field F --note TEXT ...]` keeps
  the optional work summary; one call writes several fields, all or none (ADR-0361); the handoff and
  the views read it. `archive` writes `Plan - NN (YYYY-MM-DD).md` with task id, revision and
  reason. `metrics` and `continuation --options JSON --ratio R` report acceptance, cost, duration and
  the continue/compact/handoff choice; token usage comes from the hooks.
- `start` and `summary` print a brief task on stdout: `id`, `short`, `status`, `phase`. `status`
  prints the full task (I-277, 2026-11-26).

## Platform hooks, roles and handoff (I-255, 2026-11-25)

- Packages ship hooks that run `product/hooks.mts PLATFORM EVENT`. The active task is the newest open
  task of the project whose `device.yaml` workspace contains the working directory (fallback
  `ORKESTRA_PROJECT`). A passing gate prints nothing to the model's context.
- SessionStart runs as a command hook, starts the hook server and puts an open task (title, write
  area, criteria) into the context; it also records the session's entry point (headless or not).
  UserPromptSubmit goes to the hook server over HTTP (`onFailure: continue`, ADR-0370); the server
  has no idle shutdown. A supervisor restarts a crashed server, and prompt and turn end run
  `hook-server.mts revive` in the background, so open sessions recover; PreToolUse stays fail-closed
  (ADR-0375).
  The package launcher runs the product entry in its own process. `--help` (also `task --help`
  through the launcher, no project needed) returns every command's syntax line, and an argument error
  names the syntax of the command it came from (I-270, 2026-11-25).
- Every refusal is `deny` with a reason, on all three platforms. A step that needs consent is `ask` in
  Claude Code and Antigravity and `deny` in Cursor, which does not enforce the question (ADR-0349 rev. 1).
- Blocking gates: force push guard (always denied; deletes pass, ADR-0546); recursive deletes that can take the user's own data (ADR-0589); configuration guard
  (direct writes to configuration and task state) and settings request (settings commands, and deletes of the
  user's records, need consent in `control` only, ADR-0575); write lock (stage 1 and
  turns whose prompt ends with `?`); scope (`start|replan --scope PATH`, workspace-relative prefixes;
  empty means off); write lock (one writer per file, per tree only for whole-tree git commands such
  as commit, checkout, merge; shell writes lock their targets, an unknown target the cwd tree, ADR-0438;
  held for the holder's turn: released at
  Stop, renewed by each holder event for 2 minutes, a running shell command keeps it up to 10 minutes;
  another session is denied and told to move to its own worktree, the holder's next prompt names
  another session's writes; ADR-0352, ADR-0378); loop guard (the same failed command with the same working-tree fingerprint is
  stopped at PreToolUse, ADR-0351; a failure stays recorded per tree until the command passes, so an
  A → B → A return is stopped too, ADR-0358); paused task (only reads and the CLI `status`, `metrics`,
  `cancel` run; `resume` needs the user's approval word in that turn, ADR-0358); external operation (git push, `gh pr`, Jira/GitHub/SQL MCP and
  `psql` writes follow the profile rule: `allow`, `require_approval`, `deny`).
- Loop budget (ADR-0358): the profile `limits` (`rejections` 2, `idle_calls` 40, `turn_calls` 200,
  `turn_minutes` 90, `task_tokens` 0 = off, `enforce` empty) is copied into the task at start. A gate
  outside `enforce` is in shadow and only records a `limit` event, once per gate and user turn;
  `metrics` reports them under `limits`. `rejections` counted failed reviews and has no trigger since
  ADR-0369. Enforced: `idle_calls` (tool calls since a working-tree state not seen in the session), `turn_calls` and `turn_minutes` deny every tool for the rest of the user turn; `task_tokens`
  pauses the task. With `turn_calls` enforced the Claude Code successor of a handoff starts with
  `--max-turns`. A gate moves to `enforce` only by its own ADR after shadow measurement.
- `require_approval` is a hook `ask` in Claude Code (its permission dialog) and a hook `deny` with a
  reason in Cursor and Antigravity (ADR-0349 rev. 1). It passes without asking when the user's own prompt
  in the same turn contains an approval word ("onay", "yap", "devam", "plan sağlam", "approve"). The hook
  never accepts the agent's word.
- Records without model commands: each turn end writes a git checkpoint when it changed and, on
  Claude Code and Antigravity, transcript token usage. The actual model is written to the task's `models`. A finished
  shell command feeds the loop guard with its exit code.
- Antigravity exit codes (live run 2026-11-25, `v11/acceptance/S3-ANTIGRAVITY.md`): the PostToolUse
  payload has no exit code and `error` is empty on a failed command. The exit code is read from the
  transcript line "Command exited with code N" of the same `stepIdx`. That line is written a few
  milliseconds after PostToolUse, so it is reconciled on a later hook event of the same session (Stop
  included). If the code is unknown nothing is recorded. The Antigravity `run_command`
  tool runs through PowerShell, so `cmd /c exit 3` is reported as 1.
- Handoff (ADR-0367, 2026-11-26): at each turn end, and on a prompt after the cache lifetime passed,
  `decideHandoff` compares absolute-token costs: continuing costs N calls over context C (the first
  rewrites C past the shared prefix S when the cache went cold), a handoff costs the successor base B
  written once past S and read N-1 times; a handoff must win by 5%. A headless Claude Code turn ends
  its process and the next `-p --resume` rewrites the conversation, so its turn end decides cold. Prices are in cache-read tokens from `models.json` (ratios to
  each model's own input price, source pages and check date; e.g. 40 on Opus 5.6 with the 1h cache,
  10 on Gemini 3.x implicit caching). Model names are normalized across platforms. A model without a
  profile is unpriced: no cost is guessed, only the ceiling decides, and `doctor` lists it; `doctor`
  also warns when the table is older than 90 days. An unpublished cache lifetime skips the cold check. N is
  max(4, the open task's criteria × 1) (ADR-0369). There is no handoff when no work is left, always one at
  min(400k tokens, 85% of the window), never below 100k (50k when cold). Defaults (B 34k, S 17k,
  1 call per criterion, at least 4 calls, ceiling 400k) come from the live C10 dose-response
  (ADR-0367 revision 8, `acceptance/handoff-dose-claude.json`); `handoff.json` in the store
  directory overrides them and the measured `handoff_base` median replaces B. The document
  (`handoffs/<key>.md`) is built without a model call: task, criteria, summary, checkpoint, git
  files, every user request verbatim within 14k characters (a long one keeps its head and tail;
  past the budget the first two and the latest stay) and the last answers. The task is archived
  (`devir`); the successor is named `<name>_01` (`_02`, ...). A headless Claude Code session
  (`sdk-*` entry point) starts it with `claude -n NAME -p` (on Windows the npm `.cmd` shim is
  resolved to its `.exe`; a successor that cannot start is recorded `manual`). Every handed-off
  session gives up its working-tree write lock at once. Before the document is written the hook
  commits the working tree (`Devir öncesi otomatik commit (NAME)`; ADR-0374), pushes it when the
  project's GitHub push policy allows the branch, and saves any other work trees the session wrote
  to in the same way (`session-save.mts`, ADR-0487). Claude Code's `SessionEnd` hook runs the same
  save over the session's watched trees and cwd with empty hook output (on the default branch or
  detached HEAD it writes a snapshot ref under `refs/heads/orkestra/oturum/…` without touching the
  checked-out branch or working tree); `orkestra unsaved` lists every known tree and git worktree
  with uncommitted files or unpushed commits. For an interactive
  chat, opens the successor itself: Claude Code CLI a new terminal window with `claude -n NAME`,
  the desktop app through the `orkestra-devir` mod (`platforms/claude-desktop-mod`: start_session
  from the committed branch, then archive_session self), Cursor the prompt deeplink (pre-filled,
  the user sends it), Antigravity `ConversationService.CreateConversation` with the prompt and
  `UpdateConversation archived`. A failed commit never archives; a surface that cannot be opened
  falls back to the paste text. An interactive chat shows the paste text as a user-only
  `systemMessage`, refuses later prompts before any model call with the same text, and denies tools
  until the user writes "burada devam". The successor's prompt hook reads the `Devir anahtarı:` line
  and puts the document into its context. PreCompact writes a backup document that SessionStart
  `compact` restores. In the desktop app the same mod draws a one-row band above the prompt with no
  model call: context fill and one state. Blue "Çalışıyor": a turn, subagent, background command
  or started chat runs. Red "Beklenen" (ADR-0391, no reason shown): the user owes something (the question in the model's
  last `wrap_up` box, ADR-0579; without a box the answer's own text: a question
  awaiting the user, an answer whose last line is `Açık: …`, steps, an approval or a decision
  handed to the user in the answer's closing two paragraphs, or a closing question); it outranks orange. Orange "Açık · <short reason>": nothing runs but something
  is left open (uncommitted changes, commits not on a freshly fetched `origin/main`). Green
  "Arşivlenebilir" with a button that archives the chat.
  Work of unknown size (revision 3: no task opened or no device.yaml project
  and so no store) hands off only at the quality ceiling, and only on the next request, never at
  turn end: the request is refused before any model call with the paste text (headless: the
  successor starts with it). The document then has no task part (requests verbatim, pending
  request, last answers, git). Since ADR-0369 an open task always has work left; a closed task
  leaves the chat without a task. Without a store the records
  go to `state/handoffs/<platform>/`; lock, tool denial, "burada devam" and the successor marker
  look in both places. A resumed record does not lock again.
  PreCompact writes the backup document for a chat without a task too (revision 5), in the same
  place as its records; SessionStart `compact` restores it from either place.
- Context measurement per platform (ADR-0367 revisions 4 and 7): Claude Code reads the transcript usage
  (input + cache write + cache read of the last assistant entry); Cursor uses the stop usage or
  preCompact's exact context (revision 6, below); Antigravity reads `transcript_full.jsonl` (`Stop` carries
  `transcriptPath`): the last `PLANNER_RESPONSE` step's `input_tokens` (uncached part) plus
  `cache_read_tokens`, incrementally, written before Stop
  (`v11/acceptance/S3-ANTIGRAVITY-BAGLAM.md`). Antigravity's prompt hook is `PreInvocation`
  (revision 7, live agy 1.5.18): it runs before every model call, and only `invocationNum` 0 (the
  first call of a user turn) is handled; later calls return `{}` before any state read. A handed-off
  chat's turn is refused before the model call (`injectSteps: [{errorMessage: {userMessage}}]` with
  `terminationBehavior: "terminate"`; the text reaches the user only, `-p`: stderr, exit 3); "burada
  devam" reopens it; a successor's `Devir anahtarı:` line puts the document into its context as an
  injected `systemMessage`. Its Stop output shows no message to the user and never continues the
  turn: the paste text comes with the next prompt's refusal, as on Cursor. The revision 3 handoff of
  work of unknown size runs there too. Antigravity writes no cache lifetime, so the cold check runs
  only for a model whose profile has one (Gemini: none). A user-only notice (`user_markdown`) is not
  used: its documented form makes agy drop the hook output.
  Cursor (revision 6, live capture `acceptance/cursor-hooks/`): stop sends the turn's summed usage
  (`input_tokens` includes cache reads), no window share; the context is the mean call (input over
  tool-call lines after the last user line plus one) plus output. preCompact's `context_tokens` and
  `context_window_size` are exact and win; its window stays for the same model. Otherwise the window
  comes from `model_params` context, `models.json`, else 200k. `cursor-agent -p` runs no hooks, so a
  headless Cursor chat is not measured.
- Package context (ADR-0370): packages carry no role agents, no MCP help server and no skills, so
  the plugin adds nothing to a model call's context. `build ... --skills` adds the optional skills
  (`sade-excel`, `toplu-etiketle`, `harita`, `iddia-dereceleri`, `db-olcum`). Sub-agents use the
  platform's own agent tool with its model choice. Help is `node launcher.mjs --surface cli help`.
- Release gate: `release_gate.py` marks a platform with no token source `unmeasured` and gives it no
  score; the weights are in `acceptance/calibration.json` only.
