// Context handoff (ADR-0367). The handoff point is a cost comparison in absolute tokens, not a share
// of the window: every model call re-reads the whole context, so what a call costs depends on the
// tokens in it, whatever the window size. The handoff document is built from the task store, the
// transcript and git, so writing it opens no model call.
import {existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {spawn, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {hostname} from 'node:os';
import {documentHere, findRecord, liveDirectories} from './travel.mts';
import {atomicWrite} from './lean.mts';
import {limitMode, redact, type Store} from './state.mts';
import {commitWorkspace, type CommitResult, type Open, type OpenState} from './successor.mts';
import {pushCommittedTree, saveTrees} from './session-save.mts';
import {STATE_HEADING} from './messages.mts';
import {cursorInstall} from './cursor-bin.mts';
import {noteOpenWork, noteResults, workFile, workFolder, workView} from './work-state.mts';

// Prices come from the model profile table (`models.mts`, `models.json`), in cache-read tokens.
// Calibrated by the live C10 dose-response (ADR-0367 revision 8, Sonnet 5.5, 12 bases of 50k-400k,
// handoff-dose-claude.json): base: median context of a successor call (33.9k); shared: the system
// prefix a new session reads from the cache instead of writing it (first call 33.4k, written 16.2k);
// calls_per_criterion and min_calls: the work took 3-6 calls (median 4) for four criteria, the
// earlier one-criterion C10 task 5, so the open work is max(min_calls, open criteria); ceiling: one handoff
// point for the main chat on every device (ADR-0511), 400k the least cost and regret over 304 handoffs of
// 27-31.12.2026 with the successors' measured reread (ADR-0609); floor: below it a handoff never pays for the lost
// conversation; margin: handoff must win by 5% (revision 1).
export const DEFAULTS = {base: 34000, shared: 17000, calls_per_criterion: 1, min_calls: 4, ceiling: 400000, floor: 100000, margin: 1.05};
// Share of the window where the platform's own compaction is near; the ceiling never passes it.
export const WINDOW_SHARE = 0.85;
// The continued chat kept 12/12 acceptance up to 400k (C10 r8): the limit of a successor's exemption (ADR-0511).
export const QUALITY_CAP = 400000;
// The platform compacts on its own window, not the model's: Claude Code Desktop compacted 1M-window
// Opus/Sonnet chats at ~245k (561 auto compactions, 14 days to 27.11.2026, p10 233k, p50 245.7k), so the
// ceiling taken from 1M (400k) never came before it, and Fable (cost crossover 389k with the 1h cache)
// always compacted. The context before each auto compaction is kept per platform under root state; the
// median of the last 21 is the window the decision uses (`decisionWindow`).
const COMPACTIONS = (root: string) => join(root, 'state', 'compactions-v1.json');
export function noteCompactions(root: string, platform: string, contexts: number[]) {
  const values = contexts.filter(n => Number.isSafeInteger(n) && n > 0);
  if (!values.length) return;
  let rows: Record<string, number[]> = {};
  try { rows = JSON.parse(readFileSync(COMPACTIONS(root), 'utf8')); } catch { rows = {}; }
  rows[platform] = [...(Array.isArray(rows[platform]) ? rows[platform] : []), ...values].slice(-21);
  try { mkdirSync(join(root, 'state'), {recursive: true}); writeFileSync(COMPACTIONS(root), JSON.stringify(rows)); } catch { /* not measured */ }
}
// ADR-0609: Orkestra's handoff replaces Claude Code's own compaction, so it is off in the user settings; a value
// the user set stays. While it is off the points measured before no longer hold and would cap the ceiling.
export function disableAutoCompact(claudeDir: string, root: string) {
  const file = join(claudeDir, 'settings.json');
  const settings = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('invalid Claude settings: ' + file);
  const write = settings.autoCompactEnabled === undefined;
  if (write) atomicWrite(file, JSON.stringify({...settings, autoCompactEnabled: false}, null, 2) + '\n');
  if (settings.autoCompactEnabled !== true && existsSync(COMPACTIONS(root))) {
    let rows: Record<string, number[]> = {};
    try { rows = JSON.parse(readFileSync(COMPACTIONS(root), 'utf8')); } catch { /* unreadable: nothing measured */ }
    if (rows['claude-code']) { delete rows['claude-code']; atomicWrite(COMPACTIONS(root), JSON.stringify(rows)); }
  }
  return write;
}
export function compactionPoint(root: string, platform: string): number | null {
  let values: number[] = [];
  try { values = JSON.parse(readFileSync(COMPACTIONS(root), 'utf8'))[platform] ?? []; } catch { return null; }
  values = values.filter(n => Number.isFinite(n) && n > 0).sort((a, b) => a - b);
  // One compaction is enough (ADR-0420): handoffs before it keep compactions rare (2 in three days to
  // 30.11.2026), and a lower point only hands off earlier, the safe side.
  return values.length ? values[Math.floor(values.length / 2)] : null;
}
export const decisionWindow = (root: string, platform: string, window: number) =>
  Math.min(window, compactionPoint(root, platform) ?? Infinity);
// The quality ceiling: the handoff point whatever the cost, never past the platform's compaction.
export const ceilingFor = (window: number, ceiling: number = DEFAULTS.ceiling) => Math.min(ceiling, Math.floor(window * WINDOW_SHARE));
// ADR-0440: room for the unseen last answer and the earlier chats' requests (was 24000).
export const DOCUMENT_CHARS = 32000, WORK_CHARS = 10000;

// `turns` > 0: the platform's own turn cap for the headless successor (ADR-0358); only Claude Code has one here.
export const LAUNCH: Record<string, (name: string, prompt: string, turns?: number) => string[]> = {
  'claude-code': (name, prompt, turns = 0) => ['claude', '-n', name, ...(turns > 0 ? ['--max-turns', String(turns)] : []), '-p', prompt],
  // ADR-0587: the installer's own Cursor CLI, not a `cursor-agent` link another CLI took (ADR-0586).
  cursor: (_name, prompt) => [(process.platform === 'win32' ? null : cursorInstall()) ?? 'cursor-agent', '-p', prompt],
  antigravity: (_name, prompt) => ['agy', '-p', prompt],
};

// Successor chat name: `Plan` → `Plan_01`, `Plan_01` → `Plan_02` (ADR-0346 sequence).
export function nextName(name: string) {
  const base = name.trim() || 'devir';
  const match = /^(.*)_(\d{2,})$/.exec(base);
  if (!match) return base + '_01';
  return match[1] + '_' + String(Number(match[2]) + 1).padStart(match[2].length, '0');
}

// Windows: spawn without a shell finds only `.exe`/`.com` on PATH, and npm installs the CLIs as
// `.cmd` shims (live smoke 2026-11-26: `claude` → ENOENT, the successor never started). An npm shim
// names its executable as `%dp0%\…\x.exe`; a `.cmd` without one cannot take a multi-line prompt.
export function resolveCommand(name: string, env: NodeJS.ProcessEnv = process.env, platform = process.platform): string | null {
  if (platform !== 'win32' || /[\\/]/.test(name)) return name;
  const dirs = String(env.PATH ?? env.Path ?? '').split(';').filter(Boolean);
  for (const dir of dirs) for (const ext of ['.exe', '.com']) if (existsSync(join(dir, name + ext))) return join(dir, name + ext);
  for (const dir of dirs) {
    const shim = join(dir, name + '.cmd');
    if (!existsSync(shim)) continue;
    const match = /%~?dp0%?\\([^"\r\n]+?\.exe)"/i.exec(readFileSync(shim, 'utf8'));
    const target = match && join(dir, ...match[1].split('\\'));   // the shim's path is Windows-separated
    if (target && existsSync(target)) return target;
  }
  return null;
}
// Returns false when the command cannot be started, so the record says `manual` instead of `started`.
export type Launch = (argv: string[]) => boolean | void;
export function detachedLaunch(argv: string[]) {
  const command = resolveCommand(argv[0]);
  if (!command) return false;
  const child = spawn(command, argv.slice(1), {detached: true, stdio: 'ignore', windowsHide: true});
  child.on('error', () => {});
  child.unref();
  return child.pid !== undefined;   // no pid: the program is missing or cannot be run
}

// The successor's first call, measured on every successor, with or without a task (ADR-0420): its context
// is the base B, its cache read the shared prefix S. The task event alone never filled: 63 live handoffs
// to 30.11.2026 had no task, B stayed 34k while 55 successors measured 74.9k (S 46.4k, Opus 5.5).
const BASES = (root: string) => join(root, 'state', 'handoff-base-v1.json');
export type BaseSample = {context: number; read: number};
export function noteBase(root: string, platform: string, sample: BaseSample) {
  if (!(Number.isSafeInteger(sample.context) && sample.context > 0)) return;
  let rows: Record<string, BaseSample[]> = {};
  try { rows = JSON.parse(readFileSync(BASES(root), 'utf8')); } catch { rows = {}; }
  rows[platform] = [...(Array.isArray(rows[platform]) ? rows[platform] : []), {context: sample.context, read: Math.max(0, sample.read || 0)}].slice(-21);
  try { mkdirSync(join(root, 'state'), {recursive: true}); writeFileSync(BASES(root), JSON.stringify(rows)); } catch { /* not measured */ }
}
const median = (values: number[]) => values.length >= 3 ? [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] : null;
export function measuredBase(root: string, platform: string): {base: number | null; shared: number | null} {
  let rows: BaseSample[] = [];
  try { rows = JSON.parse(readFileSync(BASES(root), 'utf8'))[platform] ?? []; } catch { rows = []; }
  rows = rows.filter(row => Number.isFinite(row?.context) && row.context > 0);
  return {base: median(rows.map(row => row.context)), shared: median(rows.map(row => Number(row.read) || 0))};
}
// Calibration: `handoff.json` in the store directory overrides the defaults; otherwise the successor base
// and shared prefix are the medians of the platform's measured successors once three exist (ADR-0420),
// else of the store's `handoff_base` events.
export function calibration(store: Store | null, root?: string, platform?: string) {
  let file: Record<string, number> = {};
  try {
    const path = store ? join(store.directory, 'handoff.json') : '';
    if (path && existsSync(path)) file = JSON.parse(readFileSync(path, 'utf8'));
  } catch { file = {}; }
  const values = {...DEFAULTS};
  for (const key of Object.keys(DEFAULTS) as (keyof typeof DEFAULTS)[])
    if (Number.isFinite(file[key]) && file[key] > 0) values[key] = file[key];
  const measured = root && platform ? measuredBase(root, platform) : {base: null, shared: null};
  const events = store ? median(store.recent('handoff_base', 21).map(row => Number(row.context)).filter(n => n > 0)) : null;
  if (!Number.isFinite(file.base)) values.base = measured.base ?? events ?? values.base;
  if (!Number.isFinite(file.shared) && measured.shared !== null) values.shared = measured.shared;
  return values;
}

// Model calls the open work still needs: at least `minimum`, one per criterion beyond that (C10 r8:
// the work took about four calls whatever the criteria count). There is no per-criterion proof any
// more (ADR-0369), so every criterion of an open task counts.
export function remainingCalls(task: {criteria: string[]; status?: string}, perCriterion: number,
  minimum: number = DEFAULTS.min_calls) {
  if (task.status && task.status !== 'open') return 0;
  return task.criteria.length > 0 ? Math.max(minimum, task.criteria.length * perCriterion) : 0;
}

// user: the user asked for the handoff (`handoff`, ADR-0387); the cost rule did not decide.
// ADR-0471: a successor whose first turn ended at or above this share of the ceiling rebuilt the work by
// reading it again, and its own successor would do the same: the chain handed off every 5-25 minutes at
// 211k-240k (04.12.2026: 12 handoffs in two hours, successors back at ~180k of a 209k ceiling).
// ADR-0478: the share is taken of `reread`, the context before the successor's first write (its first turn's
// end when that turn wrote nothing), not of the first turn's end: a successor that took up the open work in
// its first turn ended it at 164k of a 210k ceiling after reading only to 99k (a0b361c7, 05.12.2026).
export const REHYDRATE_SHARE = 0.75;
export const rehydrated = (reread: number | undefined, ceiling: number) =>
  reread !== undefined && Number.isFinite(reread) && reread >= ceiling * REHYDRATE_SHARE;
// ADR-0478: the exemption ends where the wind-up still fits before the platform's own compaction: past the
// ceiling the turn gets GRACE more calls and then the state block call, and nine calls added at most 30.2k in
// 95% of 40,413 runs (150k-260k, 14 days of Claude Code transcripts to 05.12.2026; median 13.5k, p99 43.5k).
// The 1M compaction window the exemption once relied on did not hold: the desktop app compacted at 272,670.
// Only without a measured compaction point does the 400k quality cap stay the limit.
export const WIND_UP = 30000;
export const rehydrateLimit = (ceiling: number, compaction: number | null | undefined, cap: number = QUALITY_CAP) =>
  compaction && Number.isFinite(compaction) ? Math.max(ceiling, Math.min(cap, compaction - WIND_UP)) : cap;
// The context the chat hands off at: the ceiling, or the exemption's limit for a successor that read the work back.
export function handoffPoint(root: string, platform: string, window: number, reread: number | undefined, cap: number = DEFAULTS.ceiling) {
  const compaction = compactionPoint(root, platform);
  const ceiling = ceilingFor(Math.min(window, compaction ?? Infinity), cap);
  const exempt = rehydrated(reread, ceiling);
  return {ceiling, compaction, exempt, point: exempt ? rehydrateLimit(ceiling, compaction) : ceiling};
}
export type Decision = {choice: 'continue' | 'handoff'; reason: 'done' | 'floor' | 'ceiling' | 'cost' | 'cheaper' | 'unpriced' | 'user' | 'warm' | 'rehydrate';
  context: number; ceiling: number; remaining: number; continue_units: number; handoff_units: number; cold: boolean};
// Continue: N calls over context C (the first one writes C to the cache again when it went cold).
// Handoff: the successor writes its base B once and reads it on the other calls.
// write: cache-write price in cache-read tokens (`writeUnits`); null or missing: the model is unpriced and
// only the quality ceiling decides (no cost is guessed).
// remaining null: the work left is unknown (no task, or a finished task and a new request); it counts
// as the measured minimum work, `min_calls` (revision 9: with the ceiling alone a chat went on to 400k,
// where continuing cost 10x the handoff at 192k already, P3-KANIT p11).
// summary (ADR-0434): the old chat writes the handoff state first, one more call that reads C from the cache.
export function decideHandoff(input: {context: number; window: number; remaining: number | null; cold?: boolean;
  base?: number; shared?: number; ceiling?: number; floor?: number; margin?: number; min_calls?: number; write?: number | null;
  summary?: boolean; interactive?: boolean; reread?: number; compaction?: number | null}): Decision {
  const C = input.context, N = input.remaining ?? (input.min_calls ?? DEFAULTS.min_calls);
  const cold = !!input.cold, B = input.base ?? DEFAULTS.base, W = input.write ?? null;
  // The system prefix stays cached across sessions of one setup: a first call writes only the rest.
  const S = Math.max(0, Math.min(input.shared ?? DEFAULTS.shared, B, C));
  const ceiling = ceilingFor(input.window, input.ceiling);
  const continueUnits = N <= 0 || W === null ? 0 : (cold ? (C - S) * W + S + (N - 1) * C : N * C);
  const handoffUnits = N <= 0 || W === null ? 0 : (B - S) * W + S + (N - 1) * B + (input.summary ? C : 0);
  const result = (choice: Decision['choice'], reason: Decision['reason']): Decision =>
    ({choice, reason, context: C, ceiling, remaining: N, continue_units: continueUnits, handoff_units: handoffUnits, cold});
  if (!(N > 0) || !Number.isFinite(C)) return result('continue', 'done');
  // reread: this chat is a successor and reading the work back in took it to that context (ADR-0471,
  // ADR-0478). A handoff would leave the next chat no room after it reads the work again, so it goes on, but
  // only while the wind-up still fits before the measured compaction (`rehydrateLimit`); then it hands off
  // warm with its state block, which a compaction would lose.
  if (rehydrated(input.reread, ceiling) && C < rehydrateLimit(ceiling, input.compaction)) return result('continue', 'rehydrate');
  if (C >= ceiling) return result('handoff', 'ceiling');
  // ADR-0445: an interactive chat whose cache is warm hands off only at the ceiling. Every handoff loses what
  // the document does not carry (replay of 13 real handoffs: 23-24 losses whichever document), and the
  // ceiling one is the one that gets the chat's own state block.
  if (input.interactive && !cold) return result('continue', 'warm');
  // A cold cache makes the next call rewrite all of C, so the floor halves there.
  const floor = (input.floor ?? DEFAULTS.floor) / (cold ? 2 : 1);
  if (C < Math.min(floor, ceiling)) return result('continue', 'floor');
  if (W === null) return result('continue', 'unpriced');
  return handoffUnits * (input.margin ?? DEFAULTS.margin) < continueUnits ? result('handoff', 'cost') : result('continue', 'cheaper');
}

// ---- document --------------------------------------------------------------------------------
type Bag = Record<string, any>;
const clip = (text: string, max: number) => text.length > max ? text.slice(0, max) + ' […]' : text;
const textOf = (content: unknown): string => typeof content === 'string' ? content
  : Array.isArray(content) ? content.filter((part: Bag) => part?.type === 'text' && typeof part.text === 'string').map((part: Bag) => part.text).join('\n') : '';
const clean = (text: string) => text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
// A message the platform sends without the user: a background task's notification, a subagent's message, another
// session's message (`Another Claude session sent a message:` then the tag; K-5: 24 since 01.12.2026, one handed
// off as the "pending user request"), the side sessions' and CI monitor's events.
export const AUTOMATED = /^(?:<(?:task-notification|agent-message|side-sessions-event|ci-monitor-event)\b|[^\n<]{0,80}\bsent a message:\s*<cross-session-message\b)/;
// User requests verbatim (the goal, constraints and decisions live there) and the last answers.
// An answer is the last text of a turn (ADR-0440): a mid-turn line ("Now I write the README") took one of
// the two answer slots in the live chain while the answer the user was owed was cut.
// ADR-0446: asked[i] is the `Senden:` / `Your part:` block the answer before users[i] ended with, the
// question that request answers ("Önerinle devam et." alone names no option); null when it had none.
export function conversation(transcript: string | undefined) {
  const users: string[] = [], answers: string[] = [], asked: (string | null)[] = [];
  if (!transcript || !existsSync(transcript)) return {users, answers, asked};
  let turn: string | null = null, last: string | null = null;
  const close = () => { if (turn) answers.push(turn); last = turn; turn = null; };
  for (const line of readFileSync(transcript, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let entry: Bag;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry?.isMeta || entry?.isSidechain) continue;
    // Antigravity steps: USER_INPUT wraps the request in <USER_REQUEST> (metadata follows it), PLANNER_RESPONSE
    // holds the model's text (live 05.12.2026: 4 of 4 Antigravity handoff documents had no request, no answer).
    const step = entry?.type === 'USER_INPUT' ? 'user' : entry?.type === 'PLANNER_RESPONSE' ? 'assistant' : null;
    const role = step ?? entry?.type ?? entry?.role;
    const raw = textOf(entry?.message?.content ?? entry?.content);
    const text = clean(step === 'user' ? /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(raw)?.[1] ?? raw : raw);
    if (!text || text.startsWith('<command-') || text.startsWith('<local-command')) continue;
    // A background task's notification opens a turn but is no request (K-27: 11 of 32 KB of a live document).
    if (role === 'user') { close(); if (AUTOMATED.test(text)) continue; users.push(text); asked.push(askedBlock(last)); last = null; }
    else if (role === 'assistant') {
      // The handoff state block goes in its own section (ADR-0434), not again among the answers.
      const answer = text.split(STATE_HEADING)[0].trim();
      if (answer.length > 40) turn = answer;
    }
  }
  close();
  return {users, answers, asked};
}
export const ASKED_CHARS = 1500, ASKED_BUDGET = 6000;
function askedBlock(answer: string | null) {
  const at = answer ? answer.search(/^.*\*\*(?:Senden|Your part):\*\*/m) : -1;
  return at < 0 ? null : clip(answer!.slice(at).trim(), ASKED_CHARS);
}
// ADR-0434: the handoff state block of a text, from its heading on; null when it has none.
// ADR-0608: at 8000 the cut took the end of the block, its environment and commands (34 of 424 blocks).
export const STATE_CHARS = 14000;
export function stateBlock(text: string | undefined | null) {
  const at = text ? text.lastIndexOf(STATE_HEADING) : -1;
  return at < 0 ? null : clip(text!.slice(at + STATE_HEADING.length).trim(), STATE_CHARS) || null;
}
// MCP servers the chat called (`mcp__<server>__<tool>`): the systems the work touched.
export function servers(transcript: string | undefined) {
  const found = new Set<string>();
  if (!transcript || !existsSync(transcript)) return [];
  for (const match of readFileSync(transcript, 'utf8').matchAll(/"type":"tool_use","id":"[^"]*","name":"mcp__([^"]+?)__/g))
    if (!match[1].startsWith('ccd_')) found.add(match[1]);
  return [...found].slice(0, 20);
}
// ADR-0452: background agents the chat started whose task-notification has not come; they go on after an
// in-place handoff and report to the successor, which must not start them again.
// ADR-0462: a launch is known by its tool result ("Async agent launched"), not by `run_in_background`: 95 of
// 409 background launches (27.11-03.12) came without the flag. `carried` are the agents the previous handoff
// listed; they stay listed until this chat gets their notification or their transcript is idle for CARRY_MS.
// Each line names the agent's transcript (`<project>/*/subagents/agent-<id>.jsonl`: after the clear it goes on
// under the new session's folder), so the successor reads the result there when the notification reaches
// another chat (the fallback session).
export const AGENTS_HEADING = '## Background agents still running';
const BACKGROUND = /Async agent launched|working in the background/;
const AGENT_LINE = /^- (.*) \(agentId ([\w-]+)\)/;
// A carried agent stays while its transcript changed within CARRY_MS; one killed with its chat drops out.
export const CARRY_MS = 6 * 3600 * 1000;
function lastWrite(folder: string, id: string) {
  let newest = 0;
  try {
    for (const session of readdirSync(folder)) {
      try { newest = Math.max(newest, statSync(join(folder, session, 'subagents', `agent-${id}.jsonl`)).mtimeMs); } catch { /* not this session */ }
    }
  } catch { /* no folder */ }
  return newest;
}
export function runningAgents(transcript: string | undefined, carried: string[] = [], now = Date.now()) {
  if (!transcript || !existsSync(transcript)) return [];
  const folder = dirname(transcript);
  const launched = new Map<string, string>(), running = new Map<string, string>();
  for (const line of carried) {
    const match = AGENT_LINE.exec(line);
    if (match && now - lastWrite(folder, match[2]) < CARRY_MS) running.set(match[2], match[1]);
  }
  for (const line of readFileSync(transcript, 'utf8').split('\n')) {
    if (!line.includes('"Agent"') && !line.includes('agentId') && !line.includes('task-notification')) continue;
    let entry: Bag;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry.isSidechain) continue;
    const content = entry.message?.content;
    const parts: Bag[] = Array.isArray(content) ? content : [{type: 'text', text: String(content ?? '')}];
    for (const part of parts) {
      if (part?.type === 'tool_use' && part.name === 'Agent') launched.set(part.id, clip(String(part.input?.description ?? 'agent'), 120));
      if (part?.type === 'tool_result' && launched.has(part.tool_use_id)) {
        const text = Array.isArray(part.content) ? part.content.map((item: Bag) => item?.text ?? '').join('\n') : String(part.content ?? '');
        const id = /agentId: ([\w-]+)/.exec(text)?.[1];
        if (id && BACKGROUND.test(text)) running.set(id, launched.get(part.tool_use_id)!);
      }
      const text = part?.type === 'text' ? String(part.text ?? '') : '';
      for (const match of text.matchAll(/<task-id>([\w-]+)<\/task-id>[\s\S]*?<status>(\w+)<\/status>/g))
        if (match[2] !== 'running') running.delete(match[1]);
    }
  }
  return [...running].slice(-20).map(([id, description]) => `- ${description} (agentId ${id}): ${join(folder, '*', 'subagents', `agent-${id}.jsonl`)}`);
}
// ADR-0515: the open steps of the chat's own task list (TodoWrite, the desktop app's update_plan), replayed to its
// last state. A handoff without a state block still names its open work: 141 of 143 cost handoffs (cold cache, no
// block asked) carried none of their own (382 documents to 13.12.2026).
export const PLAN_HEADING = '## Open steps of the chat\'s task list';
export function planOpen(transcript: string | undefined) {
  if (!transcript || !existsSync(transcript)) return [];
  let steps: {content: string; status: string}[] = [];
  const list = (rows: unknown) => (Array.isArray(rows) ? rows : []).map((row: Bag) => ({content: String(row?.content ?? '').trim(), status: String(row?.status ?? 'pending')}));
  for (const line of readFileSync(transcript, 'utf8').split('\n')) {
    if (!/TodoWrite|update_plan|wrap_up/.test(line)) continue;
    let entry: Bag;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry?.isSidechain || entry?.type !== 'assistant' || !Array.isArray(entry.message?.content)) continue;
    for (const part of entry.message.content) {
      if (part?.type !== 'tool_use') continue;
      const input: Bag = part.input ?? {};
      if (part.name === 'TodoWrite') steps = list(input.todos);
      else if (/update_plan$/.test(part.name)) {
        if (Array.isArray(input.items)) steps = list(input.items);
        const at = (n: unknown) => Number.isInteger(n) ? steps[(n as number) - 1] : undefined;
        if (input.advance) {
          const now = steps.find(step => step.status === 'in_progress');
          if (now) now.status = 'completed';
          const next = steps.find(step => step.status === 'pending');
          if (next) next.status = 'in_progress';
        }
        for (const n of Array.isArray(input.done) ? input.done : []) { const step = at(n); if (step) step.status = 'completed'; }
        const started = at(input.start);
        if (started) started.status = 'in_progress';
      } else if (/wrap_up$/.test(part.name)) steps.forEach(step => { step.status = 'completed'; });
    }
  }
  return steps.filter(step => step.content && step.status !== 'completed').slice(0, 20)
    .map(step => '- ' + clip(step.content, 200) + (step.status === 'in_progress' ? ' (in progress)' : ''));
}
// Where the work stands in git, read without a model (ADR-0434).
function where(workspace: string) {
  const run = (args: string[]) => spawnSync('git', args, {cwd: workspace, encoding: 'utf8', windowsHide: true, timeout: 10000});
  const branch = run(['rev-parse', '--abbrev-ref', 'HEAD']);
  const log = run(['log', '-5', '--format=%h %s']);
  return {branch: branch.status === 0 ? branch.stdout.trim() : null,
    commits: log.status === 0 ? log.stdout.split('\n').filter(Boolean).map(line => clip(line, 160)) : []};
}
function changed(workspace: string, base: string | null | undefined) {
  const run = (args: string[]) => spawnSync('git', args, {cwd: workspace, encoding: 'utf8', windowsHide: true, timeout: 10000});
  const status = run(['status', '--porcelain']);
  const lines = status.status === 0 ? status.stdout.split('\n').filter(Boolean) : [];
  const committed = base ? run(['diff', '--name-only', base, 'HEAD']) : null;
  return {status: lines.slice(0, 60), committed: committed?.status === 0 ? committed.stdout.split('\n').filter(Boolean).slice(0, 60) : []};
}
// ADR-0515: the files the handoff commit took. The commit runs before the document, so `git status` was clean and the
// successor never saw which files were mid-work (28 of 32 documents with a handoff commit, 13.12.2026).
function commitFiles(workspace: string) {
  const run = spawnSync('git', ['show', '--name-status', '--format=', 'HEAD'], {cwd: workspace, encoding: 'utf8', windowsHide: true, timeout: 10000});
  return run.status === 0 ? run.stdout.split('\n').filter(Boolean).slice(0, 60).map(line => '- ' + line.replace(/\t/g, ' ')) : [];
}
// User requests share REQUEST_CHARS. Every request is kept while each gets at least REQUEST_MIN; a
// request over its share keeps its head and its tail, where pasted material ends in a note. The
// first version kept the first two and the last eight, each cut at 1500 characters: the live C10
// dose-response lost a decision from turn 3 and one after 1500 characters on every dose (ADR-0367 r8).
export const REQUEST_CHARS = 14000, REQUEST_MIN = 400;
const headTail = (text: string, max: number) => text.length <= max ? text
  : text.slice(0, Math.ceil(max * 2 / 3)) + ' […] ' + text.slice(text.length - Math.floor(max / 3));
// ADR-0440: the requests of the chats before this one (from the previous handoff document) keep their own
// budget, so a standing request ("never forget …") outlives one handoff; the handoff marker is no request.
const ANSWERS_HEADING = '## Last answers';
export const EARLIER_CHARS = 6000, UNSEEN_CHARS = 12000, CARRY_CHARS = 4000;
export const isMarker = (text: string) => MARKER.test(text) && text.length < 400;
export function keepRequests(users: string[], budget = REQUEST_CHARS): [number, string][] {
  let numbered = users.map((text, index) => [index + 1, text] as [number, string]);
  const fit = Math.max(3, Math.floor(budget / REQUEST_MIN));
  if (numbered.length > fit) numbered = [...numbered.slice(0, 2), ...numbered.slice(-(fit - 2))];
  // Short requests keep their full text; the rest of the budget is split among the long ones.
  let left = budget, open = numbered.length;
  const shares = new Map<number, number>();
  for (const [number, text] of [...numbered].sort((a, b) => a[1].length - b[1].length)) {
    const share = Math.floor(left / open);
    const take = Math.min(text.length, share);
    shares.set(number, take); left -= take; open -= 1;
  }
  return numbered.map(([number, text]) => [number, headTail(text, Math.max(REQUEST_MIN, shares.get(number)!))]);
}
// ADR-0440: what the successor does first in a chat without a task. A turn-end answer the clear removed
// reaches the user through the successor's first reply (the desktop folds a hook's systemMessage shut,
// live 01.12.2026); when it asks them something the successor waits, it does not start over.
const ASKS = /\*\*(?:Senden|Your part):\*\*/;
function firstMove(prompt: string | undefined, unseen: string | null, state: string | null | undefined, plan: string[] = []) {
  if (prompt) return AUTOMATED.test(clean(prompt)) ? 'Take in the pending message and go on with the open work; earlier requests are context.'
    : 'Answer the pending request; earlier requests are context.';
  if (unseen) return 'The last answer of the previous chat (below) was cleared from the screen right after it was written; the user has not read it.'
    + ' Begin your reply with that answer verbatim, whole and unchanged, under one line saying it is the previous chat\'s last answer. Then: '
    + (ASKS.test(unseen) ? 'it asks the user (its **Senden:** / **Your part:** block): wait for those answers, and do nothing else.'
      : 'Go on with the open work in the handoff state, first item first.');
  if (state && items(state, /^Open work/).some(item => !/^- none\s*$/i.test(item))) return 'Go on with the open work in the handoff state, first item first; the user requests below are context.';
  if (plan.length) return 'Check the open steps of the chat\'s task list against the work, then go on with the first one still open; the user requests below are context.';
  return 'Check whether the last user request was fulfilled.';
}
// ADR-0440: the decisions and open work of the handoff before that the new block does not repeat word for
// word go on under their own heading (the live chain lost "next ring: …" when the last chat wrote a block).
// An item is a top-level bullet or numbered line (ADR-0608) with its indented lines; the list stops at CARRY_CHARS, newest first, so a
// chain does not grow.
function items(block: string, heading: RegExp) {
  const found: string[] = [];
  for (const section of block.split(/^## /m)) {
    if (!heading.test(section.split('\n')[0])) continue;
    for (const line of section.split('\n').slice(1)) {
      if (/^(?:- |\d+[.)] )/.test(line)) found.push(line.replace(/^\d+[.)] /, '- '));
      else if (/^\s+\S/.test(line) && found.length) found[found.length - 1] += '\n' + line;
    }
  }
  return found;
}
const itemKey = (text: string) => text.replace(/^- (?:open|decision): /, '- ').replace(/\s+/g, ' ').trim().toLowerCase();
// ADR-0515: an item the new block lists under `Done` is finished, not forgotten: `known` takes every heading, so it
// is not carried again (an item left out went on as "- open:" from document to document until CARRY_CHARS pushed it out; 174 of 382 documents
// carried items, 13.12.2026).
function carry(previous: string, state: string) {
  const known = new Set(items(state, /./).map(itemKey));
  const tagged = [...items(previous, /^Open work/).map(item => item.replace(/^- /, '- open: ')),
    ...items(previous, /^Decisions/).map(item => item.replace(/^- /, '- decision: ')), ...items(previous, /^Carried from/)];
  const kept: string[] = [];
  let size = 0;
  for (const item of tagged) {
    const at = itemKey(item);
    if (known.has(at) || kept.some(other => itemKey(other) === at) || /^- (?:open|decision): none\s*$/i.test(item)) continue;
    if (size + item.length > CARRY_CHARS) break;
    kept.push(item); size += item.length + 1;
  }
  return kept.length ? ['### Carried from the handoff before (check against the work; drop what is done)', ...kept] : [];
}
// task null: a chat without an open task (revision 3); the document carries the requests verbatim,
// the last answers and git only. finished: the task this chat completed, named for reference.
// ADR-0473: the work state documents a handoff shows. The block's open work is the chat's newest list.
export const WORK_HEADING = '## Work state (kept in a file while the work ran; it replaces re-reading what it lists)';
function workViews(root: string, folders: string[], block: string | null | undefined, chain?: string) {
  const open = block ? items(block, /^Open work/).map(line => line.replace(/^- /, '')) : [];
  const files = new Map<string, string>();
  for (const folder of folders) {
    try {
      const target = workFolder(root, folder), file = workFile(root, target, chain);
      if (!files.has(file)) files.set(file, target.folder);
    } catch (error) { console.error('orkestra work state: ' + (error instanceof Error ? error.message : String(error))); }
  }
  const results = block ? items(block, /^Results/).map(line => line.replace(/^- /, '')) : [];
  const first = [...files.values()][0];
  try {
    if (first && open.length) noteOpenWork(root, first, open, undefined, chain);
    if (first && results.length) noteResults(root, first, results, undefined, chain);
  } catch (error) { console.error('orkestra work state: ' + (error instanceof Error ? error.message : String(error))); }
  return [...files.values()].map(folder => workView(root, folder, chain)).filter((view): view is string => !!view);
}
// `tree`: the chat's own folder (a worktree of the project, or the project itself); git is read there.
export function handoffDocument(input: {task: Bag | null; archive: string; transcript?: string; workspace: string; tree?: string;
  prompt?: string; finished?: Bag | null; commit?: CommitResult;
  // ADR-0434: the block the old chat wrote; previous: the block of the handoff this chat came from.
  state?: string | null; previous?: string | null;
  // ADR-0440: unseen: the turn-end answer the desktop clear removed before the user read it; earlier: the
  // requests of the chats before this one.
  unseen?: string | null; earlier?: string[];
  // ADR-0462: the agent lines of the previous handoff document.
  agents?: string[];
  // ADR-0591: what the chat's live record kept of a transcript deleted under it.
  lost?: Lost | null;
  // ADR-0473: the work state documents of the chat's work folders, as they stand.
  work?: string[]}) {
  const {task} = input;
  const {users, answers, asked} = conversation(input.transcript);
  // ADR-0446: a request that answers a `Senden:` block carries that block, quoted above its own words; the
  // quotes share ASKED_BUDGET, newest first, outside the requests' own budget.
  const own = users.map((text, index) => ({text, asked: asked[index]})).filter(item => !isMarker(item.text));
  let room = ASKED_BUDGET;
  const kept = keepRequests(own.map(item => item.text)).reverse().map(([number, text]): [number, string] => {
    const block = own[number - 1].asked;
    if (!block || block.length > room) return [number, text];
    room -= block.length;
    return [number, block.split('\n').map(line => '> ' + line).join('\n') + '\n\n' + text];
  }).reverse();
  const before = keepRequests(input.lost?.requests ?? input.earlier ?? [], EARLIER_CHARS);
  const unseen = input.unseen?.trim() || null;
  const folder = input.tree || input.workspace;
  const files = changed(folder, task?.base_commit);
  // K-5: a message the user did not write may hand off too; it is named as such, not as the user's request.
  const pending = input.prompt ? ['', AUTOMATED.test(clean(input.prompt)) ? '## Pending message (not from the user; the user may be away)' : '## Pending user request',
    clip(input.prompt, 4000)] : [];
  const commit = input.commit?.state === 'committed' ? [`- handoff commit: ${input.commit.head} (${input.commit.branch ?? 'no branch'}); the files it took, mid-work at the handoff:`, ...commitFiles(folder)]
    : input.commit?.state === 'failed' ? ['- handoff commit failed: ' + input.commit.error] : [];
  // ADR-0515: secret-looking new files the commit left out stay in the folder only.
  const skipped = input.commit?.skipped?.length ? ['- not committed (secret-looking new files; they stay only in this folder): ' + input.commit.skipped.join(', ')] : [];
  const git = where(folder);
  const used = servers(input.transcript);
  const agents = runningAgents(input.transcript, input.agents);
  const carried = input.state && input.previous ? carry(input.previous, input.state) : [];
  // workViews wrote the block's open work and results into the first view's file: a shown view keeps the
  // results (the file holds more), the block keeps the open work (the next handoff carries it from there).
  const block = (text: string) => {
    const level = text.replace(/^## /gm, '### ');
    return input.work?.length ? level.replace(/^### Results\b.*\n?(?:(?!### ).*(?:\n|$))*/gm, '').trim() : level;
  };
  const open = input.state ? items(input.state, /^Open work/).length : 0;
  const views = (input.work ?? []).map((view, index) => index || !open ? view : view.split('\n\n').map(part => part.startsWith('### Open work\n')
    ? `### Open work\nThe handoff state's open work, numbered 1–${open} in its order (\`orkestra work done N\`).` : part).join('\n\n'));
  const plan = input.state ? [] : planOpen(input.transcript);
  const state = [...(input.state ? ['', STATE_HEADING + ' (written by the previous chat)', block(input.state), ...carried]
    : input.previous ? ['', STATE_HEADING + ' (from the handoff before; the previous chat wrote none)', block(input.previous)] : []),
    ...(plan.length ? ['', PLAN_HEADING + ' (read from its last plan; check each against the work)', ...plan] : [])];
  // The views share WORK_CHARS, the chat's own folder first; past it a view is cut, the next ones dropped.
  let workRoom = WORK_CHARS;
  const work = views.flatMap(view => {
    if (workRoom <= 0) return [];
    const shown = clip(view, workRoom);
    workRoom -= shown.length;
    return ['', WORK_HEADING, shown];
  });
  // ADR-0515: a document past DOCUMENT_CHARS was cut at its end, where the work state and the last answers stand (110
  // of 382 documents; 31 lost the work state whole, 13.12.2026). It gives up first what a file keeps: the work state
  // becomes its file's path, then the last answers go (the transcript keeps them); only then is the rest cut.
  const pointers = views.flatMap(view => ['', WORK_HEADING, view.split('\n').slice(0, 2).join('\n') + '\n(the view did not fit in this document: read that file)']);
  const shown = unseen ? ['', '## Last answer of the previous chat (the user has not read it; repeat it verbatim first)', clip(unseen, UNSEEN_CHARS)] : [];
  const environment = ['', '## Where the work is', '- folder: ' + folder,
    ...(resolve(folder).toLowerCase() !== resolve(input.workspace).toLowerCase() ? ['- project folder: ' + input.workspace] : []), ...(git.branch ? ['- branch: ' + git.branch] : []),
    ...(git.commits.length ? ['- last commits: ' + git.commits.join(' | ')] : []), ...(used.length ? ['- MCP servers used: ' + used.join(', ')] : []),
    ...(agents.length ? ['', AGENTS_HEADING + ' (do not start them again; each reports here as a task-notification, or, when none comes, its result is the last answer in the newest file matching its path)', ...agents] : [])];
  const tree = ['', '## Files', ...commit, ...skipped, ...(files.status.length ? files.status.map(line => '- ' + line) : ['- working tree clean'])];
  const requests = [...(before.length ? ['', '## Requests from earlier chats (verbatim; still apply)', ...before.map(([number, text]) => `### ${number}\n${text}`)] : []),
    '', '## User requests (verbatim)',
    ...(kept.length ? kept.map(([number, text]) => `### ${number}\n${text}`) : ['- no transcript'])];
  const seen = answers.filter(text => !unseen || text.trim() !== unseen);
  const last = [...(input.lost?.answers && seen.length < 2 ? [input.lost.answers] : []), ...seen.slice(-2).map(text => clip(text, 2500))];
  const lastAll = last.length ? ['', ANSWERS_HEADING, ...last] : [];
  // Tool outputs live only in the transcript: a decision read from a file deleted later was lost on
  // every handoff of the live run (ADR-0367 r11). The path costs a line; the successor searches it on need.
  const earlier = input.lost ? ['', '## Earlier chat', 'The transcript of this chat was deleted while it ran; the requests and answers from before that come from its live record, tool outputs are gone.'
    + (users.length ? ` What followed is in ${input.transcript}.` : '')] : input.transcript && existsSync(input.transcript) ? ['', '## Earlier chat',
    `Tool outputs and older answers are not in this document; the full previous chat is ${input.transcript}. `
    + 'When a request refers to material missing here (a file read, a command or query result, an agreed proposal), search that file for it.'] : [];
  const fit = (build: (last: string[], work: string[]) => string[]) => {
    for (const [last, shown] of [[lastAll, work], [lastAll, pointers], [[], pointers]]) {
      const text = redact(build(last, shown).join('\n'));
      if (text.length <= DOCUMENT_CHARS) return text;
    }
    // The cut takes the body before the work state's path, which stays whole at the end.
    const tail = redact(pointers.join('\n'));
    return clip(redact(build([], []).join('\n')), DOCUMENT_CHARS - tail.length - ' […]'.length) + tail;
  };
  if (!task) {
    const done = input.finished;
    return fit((last, work) => [
      '# Handoff: previous chat', '',
      // ADR-0440: only the task store is empty; the open work is in the handoff state.
      'No task in the task store' + (done ? `; finished task: ${done.short || done.id} — ${done.title}` : '') + '.',
      'This document replaces the previous chat; the user requests below are verbatim and still apply.', '',
      '## First move', firstMove(input.prompt, unseen, input.state ?? input.previous, plan),
      ...pending, ...shown, ...state, ...environment, ...earlier, ...tree, ...requests, ...last, ...work,
    ]);
  }
  const criteria = (task.criteria as string[]).map((criterion, index) => (index + 1) + '. ' + criterion);
  const summary = Object.entries(task.summary ?? {}).filter(([, value]) => String(value ?? '').trim())
    .map(([key, value]) => '- ' + key + ': ' + clip(String(value), 600));
  return fit((last, work) => [
    `# Handoff: ${task.short ?? task.id} — ${task.title}`, '',
    `Task: ${task.id} · status ${task.status}/${task.phase} · archive: ${input.archive}`,
    'This document replaces the previous chat; the user requests below are verbatim and still apply.', '',
    '## First move', task.status === 'open' ? 'Complete the criteria in order: ' + (task.criteria as string[]).join(' | ') : 'Task closed; answer the pending request.',
    ...pending, ...shown, ...state, ...environment, ...earlier,
    '', '## Criteria', ...criteria,
    ...(summary.length ? ['', '## Summary', ...summary] : []),
    ...(task.checkpoint ? ['', '## Checkpoint', String(task.checkpoint)] : []),
    ...tree,
    ...(files.committed.length ? ['- committed since task start: ' +files.committed.join(', ')] : []),
    ...requests, ...last, ...work,
  ]);
}

// ADR-0535: the live record's document, rewritten at every turn end without a model call: the handoff document
// with the state block of the handoff this chat took (this chat writes none) and the work state as it stands.
export function liveDocument(input: {root: string; platform: string; session: string; transcript: string; workspace: string; tree: string; from?: string}) {
  const previous = previousHandoff(input.root, [handoffDirectory(input.root, input.platform, null)], input.transcript, input.from);
  return handoffDocument({task: null, archive: '-', transcript: input.transcript, workspace: input.workspace, tree: input.tree,
    previous: previous.state, earlier: previous.requests, agents: previous.agents, lost: lostPart(input.root, input.session, input.transcript),
    work: workViews(input.root, [input.tree], null, handoffChain(input.root, input.platform, input.session, input.from))});
}

// ADR-0591: a transcript deleted under a running chat starts again in the middle: its first message names a parent
// the file does not hold (27.12.2026: 5 of 78 transcripts, all from the deletion that day). The chat's live record
// still has the requests and the last answers; those also in the transcript are left out.
type Lost = {requests: string[]; answers: string};
function lostPart(root: string, session: string, transcript: string | undefined): Lost | null {
  if (!transcript) return null;
  if (existsSync(transcript)) {
    const first = readFileSync(transcript, 'utf8').split('\n').find(line => line.includes('"parentUuid"'));
    try { if (!first || !JSON.parse(first).parentUuid) return null; } catch { return null; }
  }
  const path = liveDirectories(root).map(directory => join(directory, sessionKey(session) + '.md')).find(file => existsSync(file));
  if (!path) return null;
  const text = readFileSync(path, 'utf8'), {users, answers} = conversation(transcript);
  // A request may stand under the quoted block it answers and may be cut in its middle: its start identifies it.
  const start = (request: string) => redact(request).replace(/^(?:>.*\n)+\n/, '').slice(0, 150);
  const kept = new Set(users.map(start));
  const at = text.indexOf('\n' + ANSWERS_HEADING + '\n'), body = at < 0 ? '' : text.slice(at + ANSWERS_HEADING.length + 2);
  const end = body.indexOf('\n' + WORK_HEADING);
  return {requests: documentRequests(text).filter(request => !kept.has(start(request))),
    answers: answers.reduce((rest, answer) => rest.replace(redact(clip(answer, 2500)), () => ''), end < 0 ? body : body.slice(0, end)).trim()};
}

// ---- records ---------------------------------------------------------------------------------
export const sessionKey = (session: string) => createHash('sha256').update(session).digest('hex').slice(0, 16);
export type HandoffRecord = {task: string; from_session: string; name: string; archive: string; document: string;
  prompt: string; old_session: 'archived' | 'resumed'; launch: 'started' | 'manual'; reason: string; context: number;
  at: string; successor?: string;
  // ADR-0374: the commit before the handoff, how the successor was opened, whether this chat was archived.
  commit?: CommitResult; opened?: OpenState; archived?: boolean; open_error?: string; open_fix?: string;
  // ADR-0440: the turn-end answer the user had not seen; the successor's first prompt shows it.
  unseen?: string;
  // ADR-0505: the machine that wrote it; only that one rewrites it (the record travels through the sync repository).
  device?: string;
  // ADR-0515: prompts the handed-off chat refused before the successor started; its first prompt hook adds them.
  late?: string[];
  // ADR-0599: the first chat of this chain of handoffs (its session key); its work state file is named by it.
  chain?: string};
// Records live in the project store (`state/<platform>/<project>/handoffs`); a chat outside every
// device.yaml project has no store, so its records go to `state/handoffs/<platform>` (revision 3).
// A record is looked up in both; `directory` is where it was found.
export type FoundRecord = HandoffRecord & {directory: string};
export const handoffDirectory = (root: string, platform: string, store: Store | null) =>
  store ? join(store.directory, 'handoffs') : join(root, 'state', 'handoffs', platform);
export function readRecord(directories: string[], key: string): FoundRecord | null {
  if (!/^[0-9a-f]{16}$/.test(key)) return null;
  for (const directory of directories) {
    const path = join(directory, key + '.json');
    try { if (existsSync(path)) return {...JSON.parse(readFileSync(path, 'utf8')), directory}; } catch { /* next directory */ }
  }
  return null;
}
// ADR-0599: the chain a chat's work state belongs to. Only Claude Code gives its shell the session id, so only there can
// `orkestra work` reach the chain's file; the other platforms keep the shared one.
export function handoffChain(root: string, platform: string, session: string, from?: string, directories: string[] = [handoffDirectory(root, platform, null)]) {
  if (platform !== 'claude-code') return undefined;
  return from ? (readRecord(directories, from) ?? findRecord(root, from, directories))?.chain ?? from : sessionKey(session);
}
export function writeRecord(record: FoundRecord, key: string) {
  const {directory, ...rest} = record;
  writeFileSync(join(directory, key + '.json'), JSON.stringify(rest, null, 2));
}
// The handoff this chat started from (its first request carries the key): its state block, so a chain of
// handoffs keeps the decisions (ADR-0434), and its requests, earlier ones first (ADR-0440).
// ADR-0505: `from`, the key the chat took (also by "devam et", or from another machine).
function previousHandoff(root: string, directories: string[], transcript: string | undefined, taken?: string): {state: string | null; requests: string[]; agents: string[]} {
  const key = taken ?? successorKey(conversation(transcript).users[0]);
  const record = key ? findRecord(root, key, directories) : null;
  let text: string;
  try { text = record ? documentHere(root, record)?.text ?? '' : ''; } catch { return {state: null, requests: [], agents: []}; }
  const lines = text.split('\n');
  // In a document the block's parts are `###`; the next `##` section ends it.
  const start = lines.findIndex(line => line.startsWith(STATE_HEADING + ' ('));
  const end = start < 0 ? -1 : lines.findIndex((line, index) => index > start && /^#{1,2} /.test(line));
  const state = start < 0 ? null : lines.slice(start + 1, end < 0 ? undefined : end).join('\n').replace(/^### /gm, '## ').trim() || null;
  // ADR-0462: the agents the previous document listed as running.
  const from = lines.findIndex(line => line.startsWith(AGENTS_HEADING));
  const agents: string[] = [];
  for (let index = from + 1; from >= 0 && index < lines.length && lines[index].startsWith('- '); index++) agents.push(lines[index]);
  return {state, requests: documentRequests(text), agents};
}
// The requests a handoff document carries. Requests hold pasted markdown (`## …` lines), so a section ends
// only at the document's own next heading, and a request at a `### <number>` line.
const SECTIONS = ['\n## Requests from earlier chats', '\n## User requests (verbatim)', '\n' + ANSWERS_HEADING, '\n' + WORK_HEADING];
export function documentRequests(text: string) {
  const found: string[] = [];
  for (const heading of SECTIONS.slice(0, 2)) {
    const at = text.indexOf(heading);
    if (at < 0) continue;
    const body = text.slice(text.indexOf('\n', at + 1) + 1);
    const ends = SECTIONS.map(next => body.indexOf(next)).filter(index => index >= 0);
    const section = ends.length ? body.slice(0, Math.min(...ends)) : body;
    for (const part of section.split(/^### \d+\n/m).slice(1)) if (part.trim() && !isMarker(part.trim()) && !AUTOMATED.test(part.trim())) found.push(part.trim());
  }
  return found;
}
// The line the successor starts with; the prompt hook finds the record by its key and puts the
// document into the successor's context, so the successor reads no file for it.
export const MARKER = /Devir anahtarı: ([0-9a-f]{16})/;
// The key a successor's prompt opens with (K-27): the marker line first, after the desktop plugin's one-line
// preface at most. A prompt that only quotes a marker (a ledger line, a brief) takes over no handoff:
// a session briefed with a quoted K-1 answer got the 32 KB document of another repository's chain (03.12.2026).
const SUCCESSOR = /^(?:[^\n]*\bsent a message:[ \t]*\r?\n)?Devir anahtarı: ([0-9a-f]{16})/;
export const successorKey = (prompt: string | undefined) => prompt ? SUCCESSOR.exec(clean(prompt))?.[1] : undefined;
export function successorPrompt(record: Pick<HandoffRecord, 'task' | 'document'>, key: string, pending?: string) {
  return `Devir anahtarı: ${key}\n` + (record.task ? `Görev ${record.task} önceki sohbetten devralındı` : 'Önceki sohbet devralındı')
    + `; belge: ${record.document}`
    + (pending ? '\n\n' + clip(pending, 4000) : '');
}

// Archive the task, write the document and the record once per session; a headless session starts
// its successor itself, an interactive one is moved by the user (the old chat is locked).
// taskId null: a chat without an open task (revision 3): no archive and no task event, the record
// carries the decision; without a store the record goes under root `state/handoffs/<platform>`.
export function performHandoff(input: {store: Store | null; taskId: string | null; session: string; decision: Decision;
  workspace: string; transcript?: string; name?: string; headless: boolean; launch?: Launch; pending?: string;
  root: string; platform: string; finished?: Bag | null;
  // ADR-0374: commit the tree first (off only in tests that need an untouched tree); open: the successor
  // opener for an interactive chat (absent: the paste text only); entry: Claude Code's entry point.
  commit?: boolean; open?: Open; entry?: string; model?: string; env?: Bag;
  // cwd: the session's own folder (a worktree of the project, live 27.11.2026); the commit and the
  // successor go there, the project workspace only names the project.
  cwd?: string;
  // ADR-0434: the handoff state block the old chat wrote (null: it wrote none).
  state?: string | null;
  // ADR-0440: the turn-end answer the user had not seen (a Stop handoff without a pending request).
  unseen?: string | null;
  // ADR-0473: the work folders whose work state document the chat updated; the session folder is always one.
  works?: string[];
  // ADR-0487: other work trees this session wrote to, and the per-tree GitHub push policy check.
  watched?: string[]; push?: (tree: string, branch: string) => boolean;
  // ADR-0603: the pushes run in a process of their own.
  later?: boolean;
  // ADR-0505: the handoff this chat took over.
  from?: string}) {
  const {store, taskId, session, decision} = input;
  const key = sessionKey(session);
  const directory = handoffDirectory(input.root, input.platform, store);
  const existing = readRecord([directory], key);
  if (existing) return {key, record: existing, created: false};
  mkdirSync(directory, {recursive: true});
  const task = taskId && store ? store.task(taskId) : null;
  const archive = task && store ? store.archive(task.id, 'devir') : {path: '-'};
  const documentPath = join(directory, key + '.md');
  const name = nextName(input.name ?? task?.title ?? '');
  const tree = input.cwd || input.workspace;
  const commit = input.commit === false ? undefined : commitWorkspace(tree, name);
  if (!input.headless && input.commit !== false) {
    if (commit && (commit.state === 'committed' || commit.state === 'clean') && commit.branch && input.push) {
      pushCommittedTree(input.root, tree, commit.branch, commit.state,
        {label: name, session, later: input.later, push: branch => input.push!(tree, branch)});
    }
    const norm = (path: string) => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
    let ownTree = norm(tree);
    for (let dir = resolve(tree); ; dir = dirname(dir)) {
      if (existsSync(join(dir, '.git'))) { ownTree = norm(dir); break; }
      if (dirname(dir) === dir) break;
    }
    const others = (input.watched ?? []).filter(other => norm(other) !== ownTree && norm(other) !== norm(tree));
    if (others.length) saveTrees(input.root, others, {label: name, session, later: input.later, push: input.push});
  }
  const previous = previousHandoff(input.root, [directory, handoffDirectory(input.root, input.platform, null)], input.transcript, input.from);
  const unseen = input.unseen?.trim() ? redact(clip(input.unseen.trim(), UNSEEN_CHARS)) : undefined;
  // ADR-0473: the open work of the block the chat wrote goes into the work state document first; the
  // document then shows that file as it stands, never a version rewritten from the chat.
  const chain = handoffChain(input.root, input.platform, session, input.from, [directory, handoffDirectory(input.root, input.platform, null)]);
  const work = workViews(input.root, [tree, ...(input.works ?? [])], input.state, chain);
  writeFileSync(documentPath, handoffDocument({task, archive: archive.path, transcript: input.transcript,
    workspace: input.workspace, tree, prompt: input.pending, finished: input.finished, commit, state: input.state,
    previous: previous.state, earlier: previous.requests, agents: previous.agents, lost: lostPart(input.root, session, input.transcript), unseen, work}));
  const record: HandoffRecord = {task: task?.id ?? '', from_session: key, name, archive: archive.path,
    document: documentPath, prompt: '', old_session: 'archived', launch: input.headless ? 'started' : 'manual',
    reason: decision.reason, context: decision.context, at: new Date().toISOString(), device: hostname(), ...(chain ? {chain} : {}), ...(commit ? {commit} : {}), ...(unseen ? {unseen} : {})};
  // ADR-0515: the record travels through the sync repository (ADR-0505), so its prompt is masked like the document;
  // only the process started here gets the prompt as written.
  const launchText = successorPrompt(record, key, input.pending);
  record.prompt = redact(launchText);
  writeFileSync(join(directory, key + '.json'), JSON.stringify(record, null, 2), {flag: 'wx'});
  const turns = task && limitMode(task, 'turn_calls') === 'enforce' ? Number(task.limits?.turn_calls ?? 0) : 0;
  if (input.headless && (input.launch ?? detachedLaunch)(LAUNCH[input.platform](record.name, launchText, turns)) === false) {
    record.launch = 'manual';
    writeRecord({...record, directory}, key);
  }
  // An interactive chat: the hook opens the successor itself (ADR-0374). The marker line alone carries
  // the work (the prompt hook injects the document); the old chat is archived only after a good commit.
  if (!input.headless && input.open) {
    let opened;
    try {
      opened = input.open({platform: input.platform, entry: input.entry, session, key, name, prompt: successorPrompt(record, key),
        workspace: tree, root: input.root, archive: commit?.state !== 'failed', branch: commit?.branch, model: input.model, env: input.env,
        record: join(directory, key + '.json')});
    } catch (error) { opened = {state: 'manual' as const, archived: false, error: error instanceof Error ? error.message : 'open failed'}; }
    record.opened = opened.state;
    record.archived = opened.archived;
    if (opened.error) record.open_error = opened.error.slice(0, 300);
    if (opened.fix) record.open_fix = opened.fix;
    writeRecord({...record, directory}, key);
  }
  if (task && store) store.event(task.id, 'handoff', {reason: decision.reason, context: decision.context, remaining: decision.remaining,
    cold: decision.cold, continue_units: decision.continue_units, handoff_units: decision.handoff_units, launch: record.launch,
    commit: commit?.state ?? 'off', opened: record.opened ?? 'off', archived: !!record.archived});
  return {key, record: {...record, directory} as FoundRecord, created: true};
}
