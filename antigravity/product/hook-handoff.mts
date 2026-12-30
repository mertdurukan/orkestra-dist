// Handoff in the hooks: when a chat is handed off at turn end or prompt, and how the next one takes over.
// The decision and the document themselves are in handoff.mts.
import {existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {Store, UNKNOWN_MODEL, approvalWord, digest, redact, rootPath, writeText} from './state.mts';
import {findProject, loadProfile} from './policy.mts';
import {type Decision, type FoundRecord, type HandoffRecord, MARKER, calibration, compactionPoint, conversation,
  decideHandoff, decisionWindow, handoffDirectory, handoffDocument, handoffPoint, performHandoff, readRecord,
  remainingCalls, sessionKey, stateBlock, successorKey, successorPrompt, writeRecord} from './handoff.mts';
import {desktopRequests, launchPrompt, requestFile} from './successor.mts';
import {STATE_HEADING, message} from './messages.mts';
import {CONTINUE, documentHere, findRecord, isLocal, markTaken, takenKey, waitingHandoffs} from './travel.mts';
import {activeNote, fetchLive, snapshotNote} from './live.mts';
import {cacheLifetime, noteUnpriced, profileFor, windowFor, writeUnits} from './models.mts';
import {type Outcome, PHASES} from './hook-platform.mts';
import {type Bag, type HookEvent, appended, clip, normalize} from './hook-event.mts';
import {automated, settingsRequest} from './prompt-words.mts';
import {type HookState, type Options, chatTitle, readState, stateFile} from './hook-state.mts';
import {shellTargets} from './shell-lines.mts';
import {pushRefusal, realPlace} from './git-rules.mts';
import {releaseLock} from './write-locks.mts';
import {scratch, toolTargets} from './write-scope.mts';

// ---- handoff (ADR-0367) -----------------------------------------------------------------------
// Headless sessions start their own successor; an interactive chat is moved by the user.
export const headless = (platform: string, entry: string | undefined) => platform === 'claude-code' && !!entry && /^sdk/.test(entry);
export const RESUME = /\b(?:burada devam|continue here)\b/i;
// The user's own handoff command (ADR-0387): `handoff` (one name, ADR-0561), slash optional, as the whole
// prompt, so a sentence that mentions it does not hand off. Picked from the slash menu it arrives as
// `/orkestra:handoff` (revision 2).
export const MANUAL = /^\s*(?:\/(?:orkestra:)?)?handoff\s*$/i;
// ADR-0471: the user turns automatic handoff off or on for this chat, as the whole prompt like MANUAL.
const HOLD = /^\s*(?:\/(?:orkestra:)?)?(?:devir kapal[ıi]|handoff off)\s*$/i;
const RELEASE = /^\s*(?:\/(?:orkestra:)?)?(?:devir a[çc][ıi]k|handoff on)\s*$/i;
function handedOff(language: unknown, record: Pick<HandoffRecord, 'name' | 'context' | 'opened' | 'archived' | 'commit' | 'open_fix'>, prompt: string) {
  return message(language, 'handed_off', JSON.stringify({name: record.name, context: record.context, prompt,
    opened: record.opened, archived: record.archived, commit: record.commit, fix: record.open_fix}));
}
// ADR-0421: the prompt refused in a handed-off desktop chat goes to the successor the mod opens right after.
// ADR-0515: every refused prompt goes, not only the last (each one overwrote the one before), and each is kept on the
// record too: the mod reads the request once, so a prompt refused after that reached the successor only through
// the paste text. The successor's first prompt hook adds the ones its own prompt does not carry.
function carryPrompt(root: string, session: string, record: FoundRecord, key: string, prompt: string) {
  if (!prompt.trim()) return;
  try {
    const late = [...(record.late ?? []), redact(clip(prompt.trim(), 4000))];
    writeRecord({...record, late: [...new Set(late)].slice(-10)}, key);
  } catch (error) { console.error('orkestra handoff late prompt: ' + (error instanceof Error ? error.message : String(error))); }
  if (record.opened !== 'requested') return;
  try {
    const file = requestFile(root, session);
    if (!existsSync(file)) return;
    const request = JSON.parse(readFileSync(file, 'utf8'));
    const carried = [...(Array.isArray(request.carried) ? request.carried : []), prompt.trim()];
    writeFileSync(file, JSON.stringify({...request, carried, prompt: launchPrompt(successorPrompt(record, key, carried.join('\n\n')))}, null, 2));
  } catch (error) { console.error('orkestra handoff request: ' + (error instanceof Error ? error.message : String(error))); }
}
// The refused prompts the successor's own prompt does not already carry (it comes as one line, ' · ' joined).
const bare = (text: string) => text.replace(/[\s·]+/g, '');
export function lateMessages(record: Pick<HandoffRecord, 'late'>, prompt: string) {
  const own = bare(prompt);
  const left = (record.late ?? []).filter(text => !own.includes(bare(text)));
  return left.length ? '## Messages the user sent while the chat was handed off (after the document was written; answer them in order)\n'
    + left.map((text, index) => `### ${index + 1}\n${text}`).join('\n') : '';
}
// K-5: the desktop mod clears a handed-off chat and submits the handoff prompt (ADR-0429), but a message queued
// before it (another session's, a notification) runs first: live 09.12.2026 a cleared chat worked 11.7 minutes
// without the document, to 210k, and handed off again at once when the prompt came (11 of 237 handoffs since
// 02.12.2026). The mod writes the cleared chat's new session id to the request's `.taken.json`; the first prompt
// of that session takes the document, whatever sent it. Only requests written in the last day are read.
const CLEARED_AGE = 86400000;
function clearedHandoff(root: string, session: string, now: number): {key: string; directory: string} | null {
  const folder = desktopRequests(root);
  if (!existsSync(folder)) return null;
  for (const name of readdirSync(folder)) {
    if (!name.endsWith('.taken.json')) continue;
    const file = join(folder, name);
    try {
      if (now - statSync(file).mtimeMs > CLEARED_AGE) continue;
      const taken = JSON.parse(readFileSync(file, 'utf8'));
      if (taken?.cleared_session === session && typeof taken.key === 'string')
        return {key: taken.key, directory: typeof taken.record === 'string' ? dirname(taken.record) : ''};
    } catch (error) { console.error('orkestra handoff request ' + file + ': ' + (error instanceof Error ? error.message : String(error))); }
  }
  return null;
}
// Push policy check for a tree and branch (ADR-0487): allowed only when the tree's project profile
// sets github.actions.push='allow' and pushRefusal does not refuse the branch.
export function pushAllowedFor(root: string, tree: string, env: Bag = process.env): (branch: string) => boolean {
  const project = findProject(root, realPlace(tree), env)?.project ?? 'default';
  let github: Bag;
  try { github = loadProfile(root, project).policy?.github ?? {}; } catch { return () => false; }
  if (github?.actions?.push !== 'allow') return () => false;
  return (branch: string) => !pushRefusal(
    {platform: 'claude-code', event: 'PreToolUse', phase: 'pre', tool: 'mcp', name: 'push', args: {branch}, cwd: tree, session: ''},
    github,
  );
}
// What an automatic save (session end, handoff; ADR-0487) may push. In a project with a delivery branch `orkestra
// deliver` alone sends that branch and the default one (ADR-0598); an unreadable profile already refused above.
export const savePushFor = (root: string, env: Bag = process.env) => (tree: string, branch: string) => {
  if (!pushAllowedFor(root, tree, env)(branch)) return false;
  const {archive, github} = loadProfile(root, findProject(root, realPlace(tree), env)?.project ?? 'default').policy;
  return !archive?.branch || ![archive.branch, github?.default_branch ?? 'main'].includes(branch);
};
// The successor opener (ADR-0374) with what the platform tells about the surface.
const opener = (root: string, options: Options, state: HookState, env: Bag, cwd?: string) =>
  ({open: options.open, entry: state.entry, model: state.answering ?? state.model, env, cwd, works: state.works,
    watched: state.watched, push: savePushFor(root, env), later: true});
// Turn end (and compaction): decide with the measured context.
// Cache write price of the answering model in cache-read tokens; an unpriced model is noted for doctor.
function priced(root: string, platform: string, state: HookState) {
  const model = state.answering ?? state.model;
  const profile = profileFor(model);
  const units = writeUnits(profile, cacheLifetime(profile, state.ttl));
  if (units === null && model && model !== UNKNOWN_MODEL) noteUnpriced(root, platform, model);
  return units;
}
// task null: a chat without a task whose turn was wound up at the ceiling (ADR-0417); its work is
// unfinished, so it hands off at this turn end instead of at the next request (revision 3).
export function stopHandoff(root: string, store: Store | null, task: Bag | null, event: HookEvent, state: HookState, workspace: string, options: Options): Outcome | null {
  const asked = event.phase === 'stop' ? state.summary : undefined;
  if (event.phase === 'stop') state.summary = undefined;
  if (state.handoff || (state.stay && !asked)) return null;
  if (!asked && (state.context === undefined || (task && task.status !== 'open'))) return null;
  const values = calibration(store, root, event.platform);
  // ADR-0434: Claude Code's Stop can send the turn back to the model, which still has the cache warm
  // (a headless process too, within its own turn): the old chat writes its handoff state first.
  const summary = (event.platform === 'claude-code' || event.platform === 'antigravity') && event.phase === 'stop';
  // A headless turn ends its process: the next `-p --resume` process wrote the whole conversation to
  // the cache again on every turn (C10 r8, handoff-dose-claude-resume.json), so its next call is cold.
  const decided = decideHandoff({context: state.context ?? 0, window: decisionWindow(root, event.platform, state.window ?? windowFor(null)),
    cold: headless(event.platform, state.entry), write: priced(root, event.platform, state), summary: summary && !asked && !stateBlock(event.message),
    interactive: summary && !headless(event.platform, state.entry), reread: rereadOf(state, event.transcript), compaction: compactionPoint(root, event.platform),
    remaining: task ? remainingCalls(task as any, values.calls_per_criterion, values.min_calls) : null, ...values});
  const decision: Decision = asked ? {...decided, choice: 'handoff', reason: asked.reason} : decided;
  if (!asked && decision.choice === 'handoff' && summary && !stateBlock(event.message)) {
    state.summary = {reason: decision.reason, task: task?.id ?? null};
    state.wrap = GRACE + 1;
    return {block: true, reason: message('en', 'handoff_state')};
  }
  if (decision.choice !== 'handoff') {
    // Compaction keeps the chat: a backup document goes back in after it (SessionStart `compact`).
    if (event.phase === 'compact' && store) {
      const directory = join(store.directory, 'handoffs');
      mkdirSync(directory, {recursive: true});
      writeFileSync(join(directory, sessionKey(event.session) + '.compact.md'),
        handoffDocument({task, archive: '-', transcript: event.transcript, workspace}));
    }
    return null;
  }
  // ADR-0440: a turn-end handoff without the user's prompt or command leaves an answer the desktop clear
  // removes seconds later (live 01.12.2026: written 10:12:28, cleared 10:12:36.8). It is this turn's text
  // before the block, or the turn before when this turn only wrote the block (ADR-0434 K1).
  const own = String(event.message ?? '').split(STATE_HEADING)[0].trim();
  const unseen = asked?.prompt || asked?.reason === 'user' ? null
    : own.length > 40 ? own : conversation(event.transcript).answers.at(-1) ?? null;
  const done = performHandoff({from: state.successorOf, store, taskId: asked ? asked.task : task?.id ?? null, session: event.session, decision, workspace, transcript: event.transcript,
    name: chatTitle(event, state), headless: headless(event.platform, state.entry), launch: options.launch, root, platform: event.platform,
    pending: asked?.prompt, state: stateBlock(event.message), unseen, ...opener(root, options, state, options.env ?? process.env, event.cwd)});
  // The user chose "burada devam" on this record: no new notice, no lock.
  if (!done.created && done.record.old_session === 'resumed') return null;
  state.handoff = done.key;
  releaseLock(root, digest([event.platform, event.session]));
  if (done.record.launch === 'started') return {};
  // Cursor and Antigravity show no Stop message to the user: the paste text comes with the refusal of
  // the next prompt (Antigravity PreInvocation, revision 7), before any model call.
  return {notice: handedOff(task?.language, done.record, done.record.prompt)};
}
// ADR-0417: the handoff point is checked after every tool call, not only at turn end. Live 29.11.2026
// one turn ran 261 calls from 72k to 537k (45.5M tokens read past the 400k ceiling) before its first Stop.
// Past the ceiling the model gets one note to wind up; after GRACE more calls its tools stop, and Stop hands off.
export const GRACE = 8;
// The context of the last model call in the lines appended since `offset`.
export function lastContext(path: string, offset: number) {
  const read = appended(path, offset);
  let context: number | null = null, model: string | null = null;
  for (const line of read.lines) {
    if (!line.includes('"usage"')) continue;
    let entry: Bag;
    try { entry = JSON.parse(line); } catch { continue; }
    const usage = entry?.message?.usage;
    if (entry?.type !== 'assistant' || !usage || typeof usage !== 'object') continue;
    const count = (key: string) => Number.isSafeInteger(usage[key]) && usage[key] > 0 ? usage[key] : 0;
    context = count('input_tokens') + count('cache_creation_input_tokens') + count('cache_read_input_tokens');
    if (typeof entry.message.model === 'string' && entry.message.model !== '<synthetic>') model = entry.message.model;
  }
  return {context, model, offset: read.offset};
}
// ADR-0478: work, as opposed to reading: a commit or a write outside the temporary and scratch folders.
export const worked = (event: HookEvent) => (event.tool === 'shell' && /\bgit\s+commit\b/i.test(event.command ?? ''))
  || (toolTargets(event)?.targets ?? []).some(target => !scratch(target));
const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
// A successor state from before ADR-0478 has only `settled`, its first turn's end: it counts as reading only when
// that turn wrote nothing, else the context of the call that made the first write does. The Claude Code
// transcript tells; one that cannot (none, another format) gives 0, no exemption.
export function rereadOf(state: HookState, transcript: string | undefined): number | undefined {
  if (state.reread !== undefined || state.settled === undefined) return state.reread;
  let reread = 0;
  if (transcript && existsSync(transcript)) {
    for (const line of readFileSync(transcript, 'utf8').split('\n')) {
      if (!line.includes('"usage"')) continue;
      let entry: Bag;
      try { entry = JSON.parse(line); } catch { continue; }
      const usage = entry?.message?.usage;
      if (entry?.type !== 'assistant' || entry.isSidechain || !usage || typeof usage !== 'object') continue;
      const count = (key: string) => Number.isSafeInteger(usage[key]) && usage[key] > 0 ? usage[key] : 0;
      const context = count('input_tokens') + count('cache_creation_input_tokens') + count('cache_read_input_tokens');
      const cwd = typeof entry.cwd === 'string' ? entry.cwd : process.cwd();
      const wrote = (Array.isArray(entry.message.content) ? entry.message.content : []).some((part: Bag) => part?.type === 'tool_use' && (
        WRITE_TOOLS.has(part.name) && typeof part.input?.file_path === 'string' && !scratch(resolve(cwd, part.input.file_path))
        || typeof part.input?.command === 'string' && /^(?:Bash|PowerShell)$/.test(part.name) && (/\bgit\s+commit\b/i.test(part.input.command)
          || (shellTargets(part.input.command, cwd)?.targets ?? []).some(target => !scratch(target)))));
      if (wrote) { reread = context; break; }
      if (context >= state.settled) { reread = state.settled; break; }
    }
  }
  return state.reread = reread;
}
// The handoff point for the desktop band (ADR-0478): `state/point/<platform>/<session>.json`, the context now,
// where this chat hands off and whether that is the successor exemption's limit; and the project's delivery branch
// (`archive.branch`, ADR-0597). Without a measurement (session start) the last one stays.
export function notePoint(root: string, event: HookEvent, env: Bag, measured?: {context: number | null; point: number; exempt: boolean}) {
  const folder = join(root, 'state', 'point', event.platform);
  const file = join(folder, event.session.replace(/[^\w.-]/g, '_') + '.json');
  try {
    const project = findProject(root, event.cwd, env)?.project;
    const branch = project ? loadProfile(root, project).policy?.archive?.branch : undefined;
    mkdirSync(folder, {recursive: true});
    writeText(file, JSON.stringify({...(measured ?? (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {})), branch}));
  } catch { /* the band keeps its own share */ }
}
// Runs after the tool call's own handling (its state is saved): reads only the new transcript lines.
export function windUp(platform: string, eventName: string, raw: Bag, options: Options): string | null {
  if (platform !== 'claude-code' || (PHASES[eventName] !== 'post' && PHASES[eventName] !== 'failed')) return null;
  const root = options.root ?? rootPath(), env = options.env ?? process.env, event = normalize(platform, eventName, raw);
  // ADR-0451: a subagent's call is not the chat's turn; the wind-up note would reach the subagent.
  if (event.agent || !event.transcript || !existsSync(event.transcript)) return null;
  const file = stateFile(root, event), state = readState(file);
  if (state.handoff || state.stay) return null;
  const read = lastContext(event.transcript, Math.max(state.live ?? 0, state.offset));
  state.live = read.offset;
  if (read.context !== null) state.context = read.context;
  if (read.model) {
    state.answering = read.model;
    state.window = windowFor(read.model, options.window ?? Number(env.ORKESTRA_CONTEXT_WINDOW));
  }
  const {point, exempt} = handoffPoint(root, platform, state.window ?? windowFor(null), rereadOf(state, event.transcript));
  notePoint(root, event, env, {context: state.context ?? null, point, exempt});
  let note: string | null = null;
  if ((state.context ?? 0) < point) state.wrap = undefined;
  else if (state.wrap === undefined) {
    state.wrap = 0;
    note = message('en', 'wrap_up', JSON.stringify({context: state.context, ceiling: point, grace: GRACE}));
  }
  try { writeText(file, JSON.stringify(state)); } catch { mkdirSync(join(root, 'state', 'hooks'), {recursive: true}); writeText(file, JSON.stringify(state)); }
  return note;
}
// The two calls a handed-off desktop chat still makes (ADR-0374): the successor's start, carrying
// this handoff's key in its prompt, and the archive of the chat itself.
const MOD_READS = new Set(['mcp__ccd_window__get_window_layout', 'mcp__ccd_session_mgmt__get_session', 'mcp__ccd_session_mgmt__list_sessions']);
export function successorCall(event: Pick<HookEvent, 'name' | 'args'>, key: string) {
  if (event.name === 'mcp__ccd_session__start_session') return MARKER.exec(String(event.args?.prompt ?? ''))?.[1] === key;
  if (event.name === 'mcp__ccd_session_mgmt__archive_session') return event.args?.session_id === 'self';
  // The archive's lifecycle (ADR-0419): detach the successor (never this chat), read the layout, this
  // chat's state and its family. Refused, the successor stayed a side session and the archive did not hold.
  if (event.name === 'mcp__ccd_session_mgmt__detach_session') return !!event.args?.session_id && event.args.session_id !== 'self';
  return MOD_READS.has(event.name);
}
// Where this chat's handoff records may be: the project store, then root `state/handoffs/<platform>`.
export const recordDirectories = (root: string, platform: string, store: Store | null) =>
  [...(store ? [handoffDirectory(root, platform, store)] : []), handoffDirectory(root, platform, null)];
// Prompt: a handed-off chat refuses the prompt before any model call and hands over the paste text;
// a successor gets the document into its context; a return after the cache expired re-decides with
// the cache write the next call would pay. Work of unknown size (no store, no open task, or a task
// whose criteria are all proven) counts as `min_calls` (revision 9) and hands off only here: a new
// request is new work, a finished chat nobody returns to costs nothing (revision 3).
export function promptHandoff(platform: string, root: string, env: Bag, event: HookEvent, state: HookState, now: number, options: Options): Outcome | null {
  const found = findProject(root, event.cwd, env);
  const stored = !!found && existsSync(join(root, 'state', platform, found.project, 'task-v1.sqlite3'));
  const cleared = platform === 'claude-code' && !state.context && !state.successorOf ? clearedHandoff(root, event.session, now) : null;
  if (!stored && !state.handoff && !state.context && !cleared && !successorKey(event.prompt) && !MANUAL.test(event.prompt ?? '') && !CONTINUE.test(event.prompt ?? '')) return null;
  const prompt = event.prompt ?? '';
  const store = stored ? new Store(root, platform, found!.project) : null;
  const directories = recordDirectories(root, platform, store);
  const language = (taskId: string) => {
    if (taskId && store) return store.task(taskId).language;
    try { return found ? loadProfile(root, found.project).policy?.language : undefined; } catch { return undefined; }
  };
  // ADR-0434: an interactive Claude Code chat whose cache is still warm writes its handoff state in this
  // turn instead of answering; its Stop hands off with the block. A cold cache hands off now, without one.
  const lifetime = cacheLifetime(profileFor(state.answering ?? state.model), state.ttl);
  const cold = headless(platform, state.entry) || (!!state.lastAt && lifetime !== null && now - state.lastAt > lifetime * 1000);
  const summary = platform === 'claude-code' && !cold;
  const ask = (reason: Decision['reason'], task: string | null, pending?: string): Outcome => {
    state.summary = {reason, task, ...(pending ? {prompt: pending} : {})};
    state.wrap = GRACE + 1;
    return {context: message('en', 'handoff_state_prompt')};
  };
  try {
    if (state.handoff) {
      const record = readRecord(directories, state.handoff);
      if (record?.old_session === 'archived') {
        if (!RESUME.test(prompt)) {
          carryPrompt(root, event.session, record, state.handoff, prompt);
          return {block: true, reason: handedOff(language(record.task), record, successorPrompt(record, state.handoff, prompt))};
        }
        record.old_session = 'resumed';
        // ADR-0515: the refused prompts belong to this chat again; a later successor does not get them.
        delete record.late;
        state.stay = true;
        writeRecord(record, state.handoff);
        if (record.task && store) store.event(record.task, 'handoff_resumed', {});
      }
      state.handoff = undefined;
      return null;
    }
    if (HOLD.test(prompt) || RELEASE.test(prompt)) {
      state.stay = HOLD.test(prompt);
      return {block: true, reason: message(language(store?.active(event.session)?.id ?? ''), state.stay ? 'handoff_held' : 'handoff_released')};
    }
    const marker = successorKey(prompt);
    // K-5: the handoff prompt after an earlier prompt of this chat brought the document: nothing more to read.
    if (marker && marker === state.successorOf) return {block: true, reason: message(language(''), 'handoff_taken')};
    // ADR-0505: a first message `/devam` takes the newest handoff of this folder waiting here,
    // also one written on another machine and brought by the sync; the others waiting are named.
    const continuing = !marker && !cleared && !state.context && !state.live && !state.successorOf && CONTINUE.test(prompt);
    // ADR-0535: `/devam` reads the other machines' newest live records first (one fetch); offline, what is here.
    if (continuing && env.ORKESTRA_LIVE !== 'off') try { fetchLive(root); } catch { /* offline: the records already here */ }
    const waiting = continuing ? waitingHandoffs(root, {platform, cwd: event.cwd, now}) : [];
    const key = marker && marker !== sessionKey(event.session) ? marker : cleared?.key ?? waiting[0]?.key;
    if (key) {
      const record = readRecord(cleared?.key === key && cleared.directory ? [...directories, cleared.directory] : directories, key)
        ?? findRecord(root, key, directories);
      const document = record ? documentHere(root, {...record, key}) : null;
      if (record && document) {
        // ADR-0572: the desktop's marker line comes without the pending request; the user's words in it still allow what
        // they allowed in the old chat, for the first chat that takes the record on this machine.
        const pending = marker === key && !record.successor && isLocal(record) ? record.prompt.split('\n\n').slice(1).join('\n\n') : '';
        if (pending && !automated(pending)) {
          state.promptText = pending; state.approved = approvalWord(pending); state.settings = settingsRequest(pending);
        }
        // A record from another machine is only written there; this machine notes the key it took.
        if (!record.successor && isLocal(record) && !(record as {live?: boolean}).live) { record.successor = sessionKey(event.session); writeRecord(record, key); }
        markTaken(root, takenKey({...record, key}));
        // ADR-0552: the successor takes the task over; the gates of the handed-off chat no longer meet it elsewhere.
        if (record.task && store) try {
          const owned = store.task(record.task);
          if (!['closed','cancelled'].includes(owned.status)) { owned.session = event.session; store.save(owned); }
        } catch { /* a record from another machine: its task is not in this store */ }
        state.successorOf = key;
        state.chain = record.chain ?? key;
        state.successorDocument = document.path;
        const others = waiting.slice(1).map(other => `- Devir anahtarı: ${other.key} · ${other.name} · ${other.at.slice(0, 16).replace('T', ' ')}`);
        // ADR-0440: the answer the clear removed reaches the user through the successor's first reply;
        // a systemMessage notice is folded shut on the desktop (live 01.12.2026).
        const late = lateMessages(record, prompt);
        // ADR-0535: a live record's chat may still run; its uncommitted work is a ref of the origin.
        const notes = [activeNote(record as any, now), isLocal(record) ? '' : snapshotNote(record as any)].filter(Boolean);
        return {context: document.text + (notes.length ? '\n\n## Live chat\n' + notes.join('\n') : '') + (others.length ? '\n\n## Other handoffs waiting in this folder (tell the user; a new chat takes one by its key line)\n' + others.join('\n') : '')
          + (late ? '\n\n' + late : ''), document: document.path, ...(late ? {late} : {})};
      }
    }
    // `handoff`: hand off now whatever the cost rule says (ADR-0387). Open work goes with its task, as
    // above; the command itself is not a pending request. A chat resumed after an earlier handoff
    // locks again and points at the successor it already has (one record per session).
    if (MANUAL.test(prompt)) {
      const active = store?.active(event.session) ?? null;
      const values = calibration(store, root, platform);
      const open = active?.status === 'open' ? active : null;
      const remaining = open ? remainingCalls(open, values.calls_per_criterion, values.min_calls) : null;
      const decision = {...decideHandoff({context: state.context ?? 0, window: decisionWindow(root, platform, state.window ?? windowFor(null)), remaining, ...values}),
        choice: 'handoff' as const, reason: 'user' as const};
      const working = !!open && !!remaining;
      // A chat resumed after a handoff relocks on the record it has: no new document, no state block.
      if (summary && !state.stay) return ask('user', working ? open!.id : null);
      const done = performHandoff({from: state.successorOf, store, taskId: working ? open!.id : null, session: event.session, decision,
        workspace: found?.workspace ?? event.cwd, transcript: event.transcript, name: chatTitle(event, state), headless: headless(platform, state.entry),
        launch: options.launch, root, platform, finished: working ? null : open, ...opener(root, options, state, env, event.cwd)});
      if (!done.created && done.record.old_session === 'resumed') {
        done.record.old_session = 'archived';
        writeRecord(done.record, done.key);
      }
      state.handoff = done.key;
      releaseLock(root, digest([platform, event.session]));
      return {block: true, reason: handedOff(language(working ? open!.id : ''), done.record, done.record.prompt)};
    }
    // K-5: a prompt the user did not write (a background task's notification, another session's message) hands
    // off by the same rule: an agentic run goes on without the user. Skipping it let 68 such turns since
    // 01.12.2026 run at 200k+ (375 calls, 80.4M tokens read; ~15M from a 40k successor) and a chat idle for 2h
    // compact at 201k. The start the desktop app refused in such a turn (27.11.2026) is gone: the handoff clears
    // the chat in place (ADR-0429), and the pending message goes to the successor named as not the user's.
    if (!state.context || state.stay) return null;
    const active = store?.active(event.session) ?? null;
    const values = calibration(store, root, platform);
    if (!active || remainingCalls(active, values.calls_per_criterion) === 0) {
      const decision = decideHandoff({context: state.context, window: decisionWindow(root, platform, state.window ?? windowFor(null)), remaining: null,
        cold, write: priced(root, platform, state), summary, interactive: summary, reread: rereadOf(state, event.transcript), compaction: compactionPoint(root, platform), ...values});
      if (decision.choice !== 'handoff') return null;
      if (summary) return ask(decision.reason, null, prompt);
      const finished = active?.status === 'open' ? active : null;
      const done = performHandoff({from: state.successorOf, store, taskId: null, session: event.session, decision, workspace: found?.workspace ?? event.cwd,
        transcript: event.transcript, name: chatTitle(event, state), headless: headless(platform, state.entry), launch: options.launch,
        pending: prompt, root, platform, finished, ...opener(root, options, state, env, event.cwd)});
      if (!done.created && done.record.old_session === 'resumed') return null;
      state.handoff = done.key;
      releaseLock(root, digest([platform, event.session]));
      return {block: true, reason: handedOff(language(''), done.record, done.record.prompt)};
    }
    if (!store) return null;
    // A cache whose lifetime is not published (Gemini implicit caching) is never assumed cold.
    if (headless(platform, state.entry) || !state.context || !state.lastAt || lifetime === null || now - state.lastAt <= lifetime * 1000) return null;
    const task = active;
    if (!task || task.status !== 'open') return null;
    const decision = decideHandoff({context: state.context, window: decisionWindow(root, platform, state.window ?? windowFor(null)), cold: true, write: priced(root, platform, state),
      remaining: remainingCalls(task, values.calls_per_criterion, values.min_calls), reread: rereadOf(state, event.transcript), compaction: compactionPoint(root, platform), ...values});
    if (decision.choice !== 'handoff') return null;
    const done = performHandoff({from: state.successorOf, store, taskId: task.id, session: event.session, decision, workspace: found!.workspace,
      transcript: event.transcript, name: chatTitle(event, state), headless: false, pending: prompt, root, platform, ...opener(root, options, state, env, event.cwd)});
    if (!done.created && done.record.old_session === 'resumed') return null;
    state.handoff = done.key;
    releaseLock(root, digest([platform, event.session]));
    return {block: true, reason: handedOff(task.language, done.record, done.record.prompt)};
  } finally { store?.close(); }
}
