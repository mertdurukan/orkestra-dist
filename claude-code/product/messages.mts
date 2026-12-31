// Gate messages; none comes from a model. JSON keys and CLI errors stay English. Audience decides the
// language (ADR-0386): text only the user reads (USER_FACING) follows the profile language; everything the
// model reads (deny reasons, context, rules) is English, so `tr` holds only the USER_FACING keys (ADR-0398).
// Topic notices (ADR-0377): arg JSON {key?, label, minutes, snippet?, path?}; shown to the user only.
const named = (c: any) => c.label + (c.snippet ? ' («' + c.snippet + '»)' : '');
const ago = (c: any, tr: boolean) => c.minutes < 1 ? (tr ? 'az önce' : 'just now') : c.minutes + (tr ? ' dk önce' : ' min ago');
const shownKey = (key: string) => key.replace(/^(?:konu|is):/, '');
type Text = (arg: string) => string;
// ADR-0434: the block a handed-off chat writes; `handoff.mts` takes it from the heading on.
export const STATE_HEADING = '# Handoff state';
const STATE_BLOCK = STATE_HEADING + '\n## Decisions\n- each decision made or approved, with its reason; approaches tried and dropped, and why'
  + '\n## Open work\n- each unfinished step, next one first, with its file or command'
  + '\n## Done\n- each open work item of the handoff this chat took over that it finished, word for word'
  + '\n## Results\n- each measured result, with the file or command output it lives in'
  + '\n## Environment\n- facts learned from tools: systems, servers, databases and schemas, paths, read-only or production limits, errors and their causes (name secrets, never write their values)'
  + '\n- commands and scripts the open work will run again, verbatim as they last worked, with their paths';
export const MESSAGES: Record<string, Record<string, Text>> = {
  tr: {
    // ADR-0471: `devir kapalı` / `devir açık`; shown to the user only (the prompt is refused before any model call).
    handoff_held: () => 'Bu sohbette otomatik devir kapatıldı. Bağlam dolunca platformun kendi sıkıştırması devreye girer. Yeniden açmak için "devir açık" yaz.',
    handoff_released: () => 'Bu sohbette otomatik devir yeniden açık.',
    // K-5: the handoff prompt came after an earlier message of the cleared chat brought the document; shown to the user only.
    handoff_taken: () => 'Devir belgesi bu sohbete önceki mesajla eklendi; sohbet onunla sürüyor.',
    // arg: JSON {name, context, prompt}; shown to the user only (no model call reads it).
    // opened/prefilled/requested: the successor was opened by the hook (ADR-0374); manual: the paste text.
    handed_off: arg => { const c = JSON.parse(arg); const k = Math.round(c.context / 1000) + 'k token';
      const commit = c.commit?.state === 'committed' ? ' Commit edilmemiş değişiklikler commit edildi (' + c.commit.head + ').'
        : c.commit?.state === 'failed' ? ' Commit başarısız (' + c.commit.error + '); bu yüzden sohbet arşivlenmedi.' : '';
      const resume = '\n\nYine de burada sürdürmek için mesajına "burada devam" yaz.';
      const paste = (lead: string) => '\n\n' + lead + ' şunu yapıştır:\n\n' + c.prompt + resume;
      if (c.opened === 'opened') return 'Bu sohbet devredildi (bağlam ' + k + '). Yeni sohbet açıldı ve devam ediyor: ' + c.name + '.' + commit + (c.archived ? ' Bu sohbet arşivlendi.' : '') + resume;
      // ADR-0429: the desktop mod clears this chat and goes on here with the handoff prompt.
      if (c.opened === 'requested') return 'Bu sohbet devredildi (bağlam ' + k + '). Sohbet temizlenip devir belgesiyle burada sürüyor: ' + c.name + '.' + commit + paste('Sürmezse yeni sohbete');
      if (c.opened === 'prefilled') return 'Bu sohbet devredildi (bağlam ' + k + '). Yeni sohbet devir metniyle açıldı: göndermek için Enter\'a bas.' + commit + paste('Açılmadıysa yeni sohbete');
      return 'Bu sohbet devredildi: bağlam ' + k + '; burada sürdürmek her çağrıda hepsini yeniden okutur.' + commit + ' Yeni sohbet aç (' + c.name + ') ve şunu yapıştır:\n\n' + c.prompt + resume
        + (c.fix ? '\n\nDevirde sohbetin kendiliğinden sürmesi için masaüstü devir eklentisini bir kez kur, sonra Claude uygulamasını yeniden başlat: ' + c.fix : ''); },
    topic_taken: arg => { const c = JSON.parse(arg); return 'Bu konu (' + shownKey(c.key) + ') başka bir sohbette açık: ' + named(c) + ', son etkinlik ' + ago(c, true)
      + '. Mesajın modele gönderilmedi. O sohbette sürdür; burada sürdürmek için mesajına "burada devam" yaz (konu bu sohbete geçer).'; },
    topic_similar: arg => { const c = JSON.parse(arg); return 'Benzer bir konu başka bir sohbette açık olabilir: ' + named(c) + ', son etkinlik ' + ago(c, true) + '. Aynı işse o sohbette sürdür.'; },
    // Claude Code's permission dialog shows it to the user (ADR-0349 rev. 1); the model does not read it.
    approval_ask: arg => 'Orkestra: ' + arg + ' işlemi proje profilinde onay istiyor.',
    topic_overlap: arg => { const c = JSON.parse(arg); return 'Aynı dosya başka bir sohbette de değişiyor: ' + c.path + ' — ' + named(c) + ', ' + ago(c, true) + '. Birleştirmede çakışmasın diye işi tek sohbette topla.'; },
  },
  en: {
    handoff_held: () => 'Automatic handoff is off in this chat. When the context fills, the platform compacts it. Type "handoff on" to turn it back on.',
    handoff_released: () => 'Automatic handoff is on again in this chat.',
    handoff_taken: () => 'The handoff document came with an earlier message of this chat; the chat goes on with it.',
    force_push: () => 'Force push blocked: it rewrites remote history; the user runs such a command personally if needed.',
    unsafe_delete: arg => 'Delete blocked: ' + arg + '. Name the target by its full literal path, or write `cd "${NAME:?}" && rm ...`, which stops when the variable is empty. A folder that holds the user\'s own data: the user deletes it personally.',
    analysis: () => 'Write lock: stage 1 (analysis); writes and commits come after plan approval ("approve", "onay", "yap", "devam").',
    diagnosis_rule: () => 'Root cause first: a fault was reported in this turn. Evidence means a reproduction, a measurement, a log record or an experiment that could refute the hypothesis. The answer gives the underlying root cause with that evidence, or else the open hypothesis and the data needed. Check the fix with a command; a bug fix comes with a test that fails on the old code and passes on the new one.',
    // ADR-0418: it goes in with the very prompt it anchors, so it names that prompt instead of quoting it.
    chat_scope: () => 'Chat scope: this message\'s request, fixed. Read the current state before any solution. Other topics: no work or proposals, one line offering a new chat. Ambiguous request: take the likeliest reading and name it.',
    compact_scope: arg => 'Chat scope (user\'s words): «' + arg + '». The summary above may list several requests; only this one is the chat\'s scope. Status answers and next steps cover only it; each other request gets one line offering a new chat for it, nothing more. The scope is fixed. Before any solution, read the current state (code, output, record).',
    // ADR-0583: without it the agent told of a better method and then carried that one out in the user's place.
    named_method: () => 'A method the user names is a proposal for their goal. When a clearly better one exists, say so before the work, in one or two sentences: the better method, why, its cost.'
      + ' Then carry out the method they named, not yours; only when that is hard to undo or gives a wrong result, stop and wait for their choice. No clear gain: say nothing. Never repeat an objection they answered.',
    // ADR-0567: "fewest words" alone left the depth to the model; naming what stays out is what shortens the answer.
    fewest_words: () => 'Write every text in the fewest words. Answer in one to three short sentences: the result, also what failed or is unchecked, and what the user must decide or do.'
      + ' Leave out how it works, evidence, exceptions and what you did. More only when this message asks for detail, a list or a document.',
    // arg: the output language (`language`, tr|en); appended to the working rules as their last item.
    reply_language: arg => '10. Reply in ' + (arg === 'en' ? 'English' : 'Turkish') + ' whatever the input language'
      + (arg === 'en' ? '' : '; technical terms stay in English as the industry writes them (tool, subagent, hook), never swapped for a Turkish word') + '; quote output and code verbatim.',
    // ADR-0501: arg is the index of the live ledger entries, one line each.
    project_memory: arg => 'Live decisions and preferences (Orkestra ledgers, the only memory; ids count per ledger; the file holds each entry\'s reason; check them against the current state; replace one with `orkestra decision add … --supersedes K-n`, never copy one elsewhere):\n' + arg,
    silent_error_rule: () => 'No silent errors: every catch writes the error to a durable record (log, event, state file); showing only a toast or swallowing the error is forbidden. Before an attempt that asks the user to act, dry-run the same call once yourself and read its result.',
    shell_code: arg => 'Shell-authored code: ' + arg + ' was written through the shell; shell layers can eat backslashes and escapes. Check it, and write source files with Write or Edit.',
    scope: arg => 'Scope: outside the write area (' + arg + '); the scope changes only by replan on the user\'s word.',
    approval: arg => 'External operation: ' + arg + ' needs user approval; retry after the user says "approve" in this turn.',
    denied: arg => 'External operation: ' + arg + ' is closed in the project profile.',
    // arg: JSON {branch?, patterns} (hooks.mts `pushRefusal`).
    push_delete_protected: arg => 'Push: deleting the protected branch "' + JSON.parse(arg).branch + '" is closed; the project setting github.protected_branches decides (default: default branch, main, master, dev).',
    push_protected: arg => { const c = JSON.parse(arg); return 'Push: "' + c.branch + '" is a protected branch (github.protected_branches; default: default branch, main, master, dev); unless the profile names it exactly, pushes to it are closed whatever the rule; changes go in by PR. Allowed branch patterns: ' + (c.patterns.join(', ') || '(none)') + '.'; },
    push_unlisted: arg => { const c = JSON.parse(arg); return 'Push: branch "' + c.branch + '" matches none of the allowed branch patterns. Allowed branch patterns: ' + (c.patterns.join(', ') || '(none)') + '.'; },
    push_unresolved: arg => { const c = JSON.parse(arg); return 'Push: the target branch cannot be told from the command; name it (git push origin <branch>). Allowed branch patterns: ' + (c.patterns.join(', ') || '(none)') + '.'; },
    settings: () => 'Settings: the settings command runs only on the user\'s explicit request in this turn.',
    config: () => 'Settings: configuration and task state files are not written directly; use the settings command when the user asks.',
    // ADR-0409: the desktop file pane opens only files inside the session's folders.
    viewable_copy: arg => 'The user\'s file pane cannot open Orkestra data files; when linking one for the user, link its read-only copy instead: ' + arg + '.',
    // arg: JSON from model-guard.mts `modelRefusal` (ADR-0403); `agent`: the call came from a subagent.
    model_denied: arg => { const c = JSON.parse(arg); return (c.agent ? 'Subagent model: ' : 'Model: ') + c.model + ' is not allowed in this project (allowed: '
      + c.allowed.join(', ') + '). Tools do not run; stop and ' + (c.agent ? 'report this to the main agent.' : 'tell the user to switch the model (/model).'); },
    effort_denied: arg => { const c = JSON.parse(arg); return 'Effort: ' + c.effort + ' is above this project\'s ceiling (' + c.ceiling + '). Tools do not run; stop and '
      + (c.agent ? 'report this to the main agent.' : 'tell the user to lower it (/effort ' + c.ceiling + ').'); },
    subagent_model_denied: arg => { const c = JSON.parse(arg); return 'Subagent model: ' + c.model + ' is not allowed in this project; omit `model` or use one of: ' + c.allowed.join(', ') + '.'; },
    // ADR-0470: arg is agent-inputs.mts `agentInputRefusal`.
    agent_inputs: arg => 'Work package gate: ' + arg,
    // ADR-0473: arg is the documents, each `path (N KB)` with the summary a subagent already wrote, if any.
    large_read: arg => 'Whole read of a large document stopped: ' + arg + '. A whole document stays in this chat\'s context until the handoff'
      + ' and the next chat reads it again. Get what you need without it: an Agent call (subagent_type Explore, in the foreground)'
      + ' whose prompt has the line `Document: <path>` and your question returns the relevant lines and a summary, which Orkestra keeps'
      + ' in the work state document; or Read with offset and limit; or Grep.',
    subagent_effort_denied: arg => { const c = JSON.parse(arg); return 'Subagent effort: ' + c.effort + ' is above this project\'s ceiling (' + c.ceiling + '); omit `effort` or use ' + c.ceiling + ' or lower.'; },
    // ADR-0465, ADR-0577: arg is why the command is long.
    background: arg => 'Orkestra moved this command to the background: ' + arg + '. Meanwhile do the steps that do not need its result. Do not poll, sleep on, read the output of, or re-run it: when nothing else is left, end your reply; the result arrives as a notification and you continue then. Commit, merge or push only after its result.',
    loop: arg => 'Loop guard: `' + arg + '` failed with the same exit code and nothing changed since; diagnose or change the code first.',
    paused: arg => 'Task paused (' + arg + '): stop and report to the user; the task continues only by resume after the user says "approve" or "devam" in this turn.',
    budget: arg => 'Loop budget: ' + arg + ' exceeded; stop and report what is done and what is left; a new user turn resets the counter.',
    lock: arg => 'Write lock: another session\'s turn is running in this working tree (' + arg + '). Do not wait and retry: move to your own worktree with EnterWorktree and continue there; if you cannot, tell the user.',
    lock_shared: arg => 'Write lock: another session\'s turn is running in this working tree (' + arg + '); the lock goes when that turn ends. Do not retry; tell the user.',
    tree_changed: arg => 'The working tree was changed by another session since your last turn: ' + arg + '. Read the change before writing (git status, git diff).',
    // ADR-0414: Stop continues a turn that left the user a sign-in or manual step without a capability search.
    // ADR-0524: arg is the server's name; the PreToolUse refusal of an MCP server outside the project's list.
    mcp_denied: arg => 'MCP server ' + arg + ' is not allowed in this project. Do not retry it or work around it. If the task needs it, tell the user to run `orkestra tools allow ' + arg + '` and continue in a new chat.',
    shown_steps: (steps: string) => `The user did not write this message; your last answer's user steps are still on screen (${steps}). Do not write them again; end with a user steps block only for a new step.`,
    // ADR-0482, ADR-0483: the Stop continue for an answer that asks leave; the model judges plan or work from the request.
    finding: arg => 'Out-of-scope work is not developed here; record it as a separate task:\n' + arg,
    ai_trace: arg => 'AI tool name in outward text or a branch name: "' + arg.slice(0, 160) + '". Name branches feature/<topic>; remove the attribution and run it again. If the project requires AI disclosure, disclose in its format without a tool name.',
    scope_change: () => 'Scope change: replan needs a verbatim quote of at least 3 words from the prompt of this turn (--quote "...").',
    credential: () => 'Credential values stay out of the conversation: use a credential by its connection name (Orkestra resolves it); `orkestra credential list --project ID` shows names; `orkestra credential run --project ID --connection NAME -- COMMAND [ARGS...]` runs a command with the connection keys in its environment, values masked in its output. Only the user reads or sets a value, in their own terminal.',
    gate_verdict: () => 'Gate verdict: a person judges whether a shadow record is a false reject; the agent does not run this command.',
    environments: arg => 'Environment contract (ADR-0396): a change is tried in "work", must be correct against "reference" (read-only) and lands in "deploy". Before database work, compare the two schemas: run the `env-check --sql` query read-only on work and reference, save each result as a JSON file, run `env-check TASK --work FILE --reference FILE`; on drift, write the code against the reference schema and report the drift to the user.\n' + arg,
    environments_missing: arg => 'No environment contract (' + arg + ', ADR-0396): before database or deploy work, ask the user which environment is for trying changes (work), which is the source of truth (reference) and which is the target (deploy); the user records it with settings-set ' + arg + '.environments.ROLE.FIELD VALUE.',
    // ADR-0474: arg names the switched-on external providers.
    delegate: arg => 'External subagents are on (' + arg + '; ADR-0474). For a self-contained piece of work (a code change, a review, a read across many files), run `orkestra delegate run --level simple|standard|moderate|complex|very-complex|critical --task "..." --check "TEST COMMAND"` as a background shell command instead of the Agent tool; the level picks the model. The task names the files and the goal. The run works in its own worktree; Orkestra runs the check, holds protected paths and secrets, and applies the patch: an `applied` result with a passing check needs no rereading. Open its `record` folder only for `review` findings, a failed check or a held patch (`orkestra delegate apply ID` takes one). A `fallback` result names the model and effort for the Agent tool: use them. `--continue` takes up the previous conversation for a follow-up on the same work (`--thread` with the `thread` of a result for an older one); `--read-only` for work that changes nothing.',
    // ADR-0476: once per Agent call while a provider is on; the same call again goes through.
    // ADR-0556: the prompt of the Haiku runner that an Agent call becomes; the task itself waits in `base`.md.
    delegate_runner: arg => { const c = JSON.parse(arg); return 'You only relay a run of an external agent: do not read the task file and do not do the task yourself.\n'
      + '1. Bash with run_in_background true: `orkestra delegate run --level ' + c.level + ' --task "$(cat \'' + c.base + '.md\')" > \'' + c.base + '.part\' 2>&1; mv \'' + c.base + '.part\' \'' + c.base + '.out\'`\n'
      + '2. Bash with timeout 600000: `for i in $(seq 1 55); do [ -f \'' + c.base + '.out\' ] && { cat \'' + c.base + '.out\'; exit 0; }; sleep 10; done; echo still running`; repeat it while it prints `still running`.\n'
      + '3. Reply with that output verbatim and nothing else. If its status is `fallback`, add one line: `Resend this Agent call with the line "Needs Claude: external providers could not run it" and the model of "agent" above.`'; },
    // ADR-0541: the user reviews out-of-scope work once the request is done, not as a card mid-task (15.12.2026).
    session_later: () => 'Do not propose a new chat now: record this work with `orkestra work add open "WHAT" --where FOLDER` and go on with the request. When the request is done, list every open item of `orkestra work show` in that final answer as one numbered list; the user picks, and their words start the chosen ones (`initiation: "user_asked"`).',
    context: arg => { const c = JSON.parse(arg); return 'Open task: ' + c.title + '\nWrite area: ' + (c.scope.join(', ') || 'unrestricted') + '\nCriteria: ' + c.criteria.join(' | ') + (c.brief ? '\nBrief: ' + c.brief : ''); },
    handed_off: arg => { const c = JSON.parse(arg); const k = Math.round(c.context / 1000) + 'k tokens';
      const commit = c.commit?.state === 'committed' ? ' Uncommitted changes were committed (' + c.commit.head + ').'
        : c.commit?.state === 'failed' ? ' Commit failed (' + c.commit.error + '); so this chat was not archived.' : '';
      const resume = '\n\nTo continue here anyway, include "continue here" in your message.';
      const paste = (lead: string) => '\n\n' + lead + ', paste into a new chat:\n\n' + c.prompt + resume;
      if (c.opened === 'opened') return 'This chat was handed off (context ' + k + '). A new chat was opened and continues: ' + c.name + '.' + commit + (c.archived ? ' This chat was archived.' : '') + resume;
      if (c.opened === 'requested') return 'This chat was handed off (context ' + k + '). It is cleared and goes on here with the handoff document: ' + c.name + '.' + commit + paste('If it does not go on');
      if (c.opened === 'prefilled') return 'This chat was handed off (context ' + k + '). A new chat opened with the handoff text: press Enter to send it.' + commit + paste('If it did not open');
      return 'This chat was handed off: context ' + k + '; continuing here re-reads all of it on every call.' + commit + ' Open a new chat (' + c.name + ') and paste:\n\n' + c.prompt + resume
        + (c.fix ? '\n\nFor handoffs to go on by themselves, install the desktop handoff plugin once, then restart the Claude app: ' + c.fix : ''); },
    // ADR-0417: a turn that crossed the handoff ceiling winds up; after the grace its tools stop.
    wrap_up: arg => { const c = JSON.parse(arg); return 'Context is ' + Math.round(c.context / 1000) + 'k tokens, past the handoff ceiling (' + Math.round(c.ceiling / 1000)
      + 'k); every further call re-reads all of it. Within ' + c.grace + ' tool calls reach a safe point and commit, then end the turn with what is done and what is left, followed by:\n' + STATE_BLOCK + '\nThe chat is handed off to a new one at turn end.'; },
    // ADR-0472: the successor's document when the prompt context would pass Claude Code's hook limit.
    handoff_document: arg => 'The previous chat was handed off. Its handoff document replaces it and is not in this context: read it whole, once, before anything else: ' + arg + '. Its user requests are verbatim and still apply; its First move says what to do first.',
    // ADR-0434: the handoff state the previous chat writes; the successor's document carries it.
    handoff_state: () => 'This chat is handed off to a new one now. Call no tools and do not go on with the work. Reply with only this block, in English, from the whole conversation:\n' + STATE_BLOCK,
    handoff_state_prompt: () => 'This chat is handed off to a new one now; the new chat answers the request above, do not answer it. Call no tools. Reply with only this block, in English, from the whole conversation:\n' + STATE_BLOCK,
    wrap_deny: arg => 'Context ceiling (' + arg + '): tools no longer run in this turn. End the turn now with what is done and what is left; the chat is handed off at turn end.',
    handed_off_tool: arg =>'This chat was handed off; tools do not run. Stop and remind the user of the new chat (' + arg + ').',
    topic_taken: arg => { const c = JSON.parse(arg); return 'This topic (' + shownKey(c.key) + ') is open in another chat: ' + named(c) + ', last active ' + ago(c, false)
      + '. Your message was not sent to the model. Continue there; to continue here, write "continue here" in your message (the topic moves to this chat).'; },
    // ADR-0484: arg is JSON {path, command}: the new file and the command that adds its record.
    knowledge_block: arg => { const c = JSON.parse(arg); return 'New file in an indexed folder without its knowledge record: ' + c.path + '. Add the record first, then write: ' + c.command; },
    knowledge_warn: arg => { const c = JSON.parse(arg); return 'New file in an indexed folder has no knowledge record: ' + c.path + '. Add it so later chats find it: ' + c.command; },
    topic_similar: arg => { const c = JSON.parse(arg); return 'A similar topic may be open in another chat: ' + named(c) + ', last active ' + ago(c, false) + '. If it is the same work, continue there.'; },
    topic_overlap: arg => { const c = JSON.parse(arg); return 'The same file is changing in another chat too: ' + c.path + ' — ' + named(c) + ', ' + ago(c, false) + '. Keep the work in one chat so the merge does not conflict.'; },
    approval_ask: arg => 'Orkestra: ' + arg + ' needs approval in the project profile.',
    // ADR-0528: the archive delivery of an earlier chat of this repository failed; the branch stayed as it was.
    delivery_failed: arg => 'Archive delivery failed, branch left as it was: ' + arg + '. Tell the user in one line; rebase it onto origin main and push only if they ask.',
    delivery_daily: arg => 'The daily delivery did not finish: ' + arg + '\nTell the user in one line; fix it here only if they ask. `orkestra deliver` sends the work again.',
    delivery_held: arg => 'The daily delivery holds work that goes public with the push: ' + arg + '\nAsk the user once whether it goes out; on yes run `orkestra deliver`.',
    delivery_unstable: arg => 'The daily delivery went out, but these checks passed only when run again: ' + arg + '\nAfter the user\'s request, fix the cause at its source (a test that trusts elapsed time, or a race in the product) and tell the user in one line.',
  },
};
// Prompt refusals and notices the user reads; the model never sees them (ADR-0367, ADR-0377).
export const USER_FACING = new Set(['handed_off', 'handoff_held', 'handoff_released', 'handoff_taken','topic_taken', 'topic_similar', 'topic_overlap', 'approval_ask']);
export function message(language: unknown, key: string, arg = '') {
  const user = typeof language === 'string' && Object.hasOwn(MESSAGES, language) ? language : 'tr';
  return MESSAGES[USER_FACING.has(key) ? user : 'en'][key](arg);
}
