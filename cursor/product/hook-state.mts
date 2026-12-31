// The state a chat keeps between hook calls, and the options an entry point passes to `handle`.
import {join} from 'node:path';
import {approvalWord, digest, readText, type Store} from './state.mts';
import {type Decision, type Launch, sessionKey} from './handoff.mts';
import {type Open} from './successor.mts';
import {type LiveInput} from './live.mts';
import {type Bag, type HookEvent, transcriptTitle} from './hook-event.mts';
import {automated, diagnosisTurn, isQuestion, settingsRequest} from './prompt-words.mts';

// The successor's name base (ADR-0426): Claude Code sends `session_title` with UserPromptSubmit and
// SessionStart, never with Stop, where the ceiling handoff runs (ADR-0417); live 30.11.2026 three such
// successors were named `devir_01`. The transcript's last title before the one kept from earlier events:
// live 01.12.2026 a forked side session's first prompt carried its parent's title, the app renamed it
// in the transcript, and its handoff took the parent's name.
export const chatTitle = (event: HookEvent, state: HookState) => event.title || transcriptTitle(event.transcript) || state.title;
type Failure = {command: string; exit: number};
// A command whose exit code the platform had not written yet (Antigravity writes the transcript step
// a few milliseconds after PostToolUse); the next hook event of the session resolves it.
type Pending = {command: string; step: number; transcript: string};
// Loop budget counters (ADR-0358): calls and start of the user turn, calls since the last progress,
// working-tree states seen in this session and the gates already recorded in this turn.
export type HookState = {question: boolean; approved: boolean; settings: boolean; prompt: string | null; promptText: string | null;
  offset: number; seen: string[]; failures: Record<string, Failure>; pending: Pending[];
  calls: number; idle: number; turnStart: number; trees: string[]; reported: string[]; model?: string;
  // Handoff (ADR-0367): platform entry point, last measured context, its window, time and cache
  // lifetime; the record key when this chat was handed off; the record this chat succeeded.
  entry?: string; context?: number; window?: number; lastAt?: number; ttl?: number; handoff?: string;
  successorOf?: string; chain?: string; successorDocument?: string; baseRecorded?: boolean; answering?: string;
  // ADR-0471: a successor's context when its first turn ended.
  settled?: number;
  // ADR-0478: how much reading the work back in took: the context before the successor's first write, its
  // first turn's end when that turn wrote nothing; 0 when it cannot be told (no exemption).
  reread?: number;
  // Claude Code: the open task went into this session's context with its first prompt (SessionStart is async).
  opened?: boolean;
  // ADR-0396: the project's environment contract (or its absence) went into this session's context.
  environed?: boolean;
  // ADR-0474: the external subagent note went into this session's context.
  delegated?: boolean;
  // ADR-0476: digests of Agent prompts already sent back once for the delegate command.
  // ADR-0484: new files of indexed folders written without a record, warned after the write.
  unindexed?: string[];
  // Write lock (ADR-0378): this session holds a lock (its events renew it); trees it held when its
  // turns ended, checked at the next prompt for another session's writes.
  locked?: boolean; watched?: string[];
  // ADR-0377: the first meaningful prompt was recorded, last liveness write, files and chats already
  // checked or reported, the chat title as label, the predecessor's topics taken over.
  topicFirst?: boolean; topicAt?: number; topicFiles?: string[]; topicWarned?: string[]; topicLabel?: string; topicInherited?: boolean;
  // ADR-0381: this turn's prompt reports a fault.
  diagnose?: boolean;
  // The working rules (ADR-0383) are in this session's context.
  ruled?: boolean;
  // ADR-0395: the chat scope anchor, the first meaningful prompt clipped.
  anchor?: string;
  // ADR-0417: transcript offset of the mid-turn context reads; tool calls since the wind-up note (set
  // while the turn is past the ceiling); the user kept this chat after a handoff ("continue here").
  live?: number; wrap?: number; stay?: boolean;
  // ADR-0426: the chat title from the last event that carried one (Stop carries none).
  title?: string;
  // ADR-0434: this chat was asked for its handoff state; the next Stop hands off with the block it wrote.
  summary?: {reason: Decision['reason']; prompt?: string; task: string | null};
  // ADR-0447: the choice question the last answer ended with, recorded with the next prompt; the
  // project memory went into this session's context (or was looked up and matched nothing).
  asked?: string; recalled?: boolean; shownDecisions?: string[];
  // ADR-0537: the `Senden:` steps of the last answer that had them, until the user's next own prompt.
  steps?: string;
  // ADR-0463: Cursor's prompt hook cannot add context, so the notes wait for the turn's first postToolUse.
  // The session's notes (rules, task, scope, environments, memory, handoff) wait until delivered; the
  // turn's notes (tree change, diagnosis, question) last one turn.
  carry?: string; carryTurn?: string;
  // ADR-0465: start of each running shell call.
  shellAt?: Record<string, number>;
  // ADR-0473: the work folders whose work state document this chat updated (newest last).
  works?: string[]};
const EMPTY: HookState = {question:false, approved:false, settings:false, prompt:null, promptText:null, offset:0, seen:[], failures:{}, pending:[],
  calls:0, idle:0, turnStart:0, trees:[], reported:[]};
const fresh = (): HookState => ({...EMPTY, seen:[], failures:{}, pending:[], trees:[], reported:[]});
export const MAX_FAILURES = 50, MAX_TREES = 100;
export function stateFile(root: string, event: HookEvent) {
  return join(root, 'state', 'hooks', digest([event.platform, event.session]).slice(0, 24) + '.json');
}
export function readState(file: string): HookState {
  try { return {...fresh(), ...JSON.parse(readText(file))}; }
  catch { return fresh(); }
}
// ADR-0599: the chain of the Claude Code chat a shell command runs in (`CLAUDE_CODE_SESSION_ID`); none outside a chat.
export const chatChain = (root: string, session: string | undefined) => session
  ? readState(join(root, 'state', 'hooks', digest(['claude-code', session]).slice(0, 24) + '.json')).chain ?? sessionKey(session) : undefined;
// A new user turn: recompute what the user's words allow in this turn. An automated message keeps the
// last user prompt (the turn-end commit message, the scope quote: ADR-0466).
export function turn(state: HookState, prompt: string, now: number) {
  if (!automated(prompt)) state.promptText = prompt.slice(0, 20000);
  state.prompt = digest(prompt); state.question = isQuestion(prompt); state.approved = approvalWord(prompt);
  state.settings = settingsRequest(prompt);
  state.calls = 0; state.idle = 0; state.turnStart = now; state.reported = [];
  // The loop gate holds within a turn only (ADR-0358 revision 1): a user who changed something outside
  // the tree (a stored credential) and asks for a retry gets it. An automated message keeps them.
  // A fault report brings the root-cause note (ADR-0381, no lock: ADR-0422); an automated message keeps the turn's state.
  if (!automated(prompt)) {
    state.failures = {};
    state.pending = [];   // each one reads the whole transcript at every event until its exit code shows
    state.diagnose = diagnosisTurn(prompt) || undefined;
  }
}

// stores: a long-lived caller (hook-server.mts) keeps each project's store open across events.
// entry: the session's CLAUDE_CODE_ENTRYPOINT as the session itself sent it (hook-server.mts reads it
// from a request header Claude Code fills from the session's environment).
export type Options = {root?: string; env?: Bag; launch?: Launch; window?: number; now?: number; stores?: Map<string, Store>; entry?: string;
  // ADR-0374: opens the successor of an interactive chat; the entry points pass the real one, tests a stub.
  open?: Open;
  // ADR-0488: starts the turn-end branch sweep; by default a detached process, so the hook never waits on git.
  sweep?: (root: string, tree: string, target: string) => void;
  // ADR-0535: writes and sends the live record at a turn end; by default a detached process.
  live?: (root: string, input: LiveInput, env: Bag) => void;
  // ADR-0600: starts the day's delivery at a turn end; by default a detached process.
  daily?: (root: string, cwd: string, env: Bag) => void};
