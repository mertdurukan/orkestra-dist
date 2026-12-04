// External subagents (ADR-0474): the orchestrating chat hands a self-contained piece of work to the GPT
// (Codex CLI) or Gemini (Antigravity CLI) subscription while its quota lasts, and to a Claude subagent
// when none is left. The work's level picks the model on every side (TIERS, the user's table of
// 05.12.2026). A provider whose quota runs out pauses itself until its window resets; the user's own
// switch (`orkestra delegate on|off [gpt|gemini]`) is kept apart from that pause. Every attempt is
// written to `state/delegate/log.ndjson`.
import {spawn, spawnSync} from 'node:child_process';
import {closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync, appendFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {atomicWrite} from './lean.mts';
import {noteResults, workView} from './work-state.mts';

export const PROVIDERS = ['gpt', 'gemini'] as const;
export type Provider = typeof PROVIDERS[number];
export const LEVELS = ['simple', 'standard', 'moderate', 'complex', 'very-complex', 'critical'] as const;
export type Level = typeof LEVELS[number];
type Tier = {claude: {model: string; effort: string}; gpt: {model: string; effort: string}; gemini: {model: string}};
// Basit, standart, orta, karmaşık, çok karmaşık, kritik mimari ve denetim.
export const TIERS: Record<Level, Tier> = {
  simple: {claude: {model: 'haiku', effort: 'medium'}, gpt: {model: 'gpt-6.1-terra', effort: 'low'}, gemini: {model: 'gemini-4-hydrogen-low'}},
  standard: {claude: {model: 'sonnet', effort: 'medium'}, gpt: {model: 'gpt-6.1-terra', effort: 'medium'}, gemini: {model: 'gemini-4-hydrogen-medium'}},
  moderate: {claude: {model: 'sonnet', effort: 'high'}, gpt: {model: 'gpt-6.2-sol', effort: 'low'}, gemini: {model: 'gemini-4-neon-low'}},
  complex: {claude: {model: 'opus', effort: 'medium'}, gpt: {model: 'gpt-6.2-sol', effort: 'medium'}, gemini: {model: 'gemini-4-neon-medium'}},
  'very-complex': {claude: {model: 'opus', effort: 'high'}, gpt: {model: 'gpt-6.2-sol', effort: 'high'}, gemini: {model: 'gemini-4-neon-high'}},
  critical: {claude: {model: 'opus', effort: 'max'}, gpt: {model: 'gpt-6.2-astra', effort: 'xhigh'}, gemini: {model: 'gemini-4-neon-xhigh'}},
};
export const LABEL: Record<Provider, string> = {gpt: 'GPT', gemini: 'Gemini'};

export type Window = {used: number; resets: string | null};
export type Limits = {five_hour?: Window; weekly?: Window; at: string};
export type DelegateState = {
  on: Partial<Record<Provider, boolean>>;
  // Set by a quota refusal or a full window; cleared once `until` has passed.
  paused: Partial<Record<Provider, {until: string; reason: string}>>;
  limits: Partial<Record<Provider, Limits>>;
  // The last conversation per workspace, for `--continue`.
  threads: Record<string, Partial<Record<Provider, {id: string; at: string}>>>;
};

// A refusal for quota, in the CLI's error text (never in the agent's answer).
export const QUOTA = /usage limit|rate[ _-]?limit|quota|exhaust|too many requests|\b429\b|limit (?:reached|exceeded)|out of credits/i;
// A window this full counts as spent: the next call would be refused.
export const FULL = 98;
// Limits older than this are read again before a choice, and in the background by the prompt hook.
export const STALE_MS = 10 * 60_000;
// A paused provider whose reset time is unknown is tried again after this.
export const RETRY_MS = 60 * 60_000;
// `--continue` takes up a conversation at most this old; older ones start fresh.
export const THREAD_MS = 60 * 60_000;
export const ANSWER_CHARS = 6000, TIMEOUT_MS = 30 * 60_000;

export const stateFile = (root: string) => join(root, 'state', 'delegate.json');
export const logFile = (root: string) => join(root, 'state', 'delegate', 'log.ndjson');

export function readState(root: string): DelegateState {
  const file = stateFile(root);
  const raw = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  return {on: raw.on ?? {}, paused: raw.paused ?? {}, limits: raw.limits ?? {}, threads: raw.threads ?? {}};
}
// Read, change and write at once, so a background refresh never drops a switch set meanwhile.
export function changeState(root: string, change: (state: DelegateState) => void) {
  const state = readState(root);
  change(state);
  atomicWrite(stateFile(root), JSON.stringify(state, null, 2) + '\n');
  return state;
}
export function log(root: string, entry: object, now = Date.now()) {
  try {
    mkdirSync(dirname(logFile(root)), {recursive: true});
    appendFileSync(logFile(root), JSON.stringify({at: new Date(now).toISOString(), ...entry}) + '\n');
  } catch (error) { console.error('orkestra delegate log: ' + (error instanceof Error ? error.message : String(error))); }
}
export const enabled = (state: DelegateState) => PROVIDERS.filter(p => state.on[p]);

// ---- quota windows ----

// `agy usage`: tab-separated rows "Gemini Models<TAB>Five Hour Limit Remaining<TAB>69%<TAB>2026-12-04T22:16:06Z".
export function parseAgyUsage(text: string, now = Date.now()): Limits {
  const limits: Limits = {at: new Date(now).toISOString()};
  for (const line of text.split(/\r?\n/)) {
    const [group, name, percent, resets] = line.split('\t').map(part => part.trim());
    if (!/^gemini/i.test(group ?? '') || !percent) continue;
    const key = /five hour/i.test(name) ? 'five_hour' : /weekly/i.test(name) ? 'weekly' : null;
    const remaining = Number(percent.replace('%', ''));
    if (!key || !Number.isFinite(remaining)) continue;
    limits[key] = {used: 100 - remaining, resets: resets && Date.parse(resets) > 0 ? new Date(Date.parse(resets)).toISOString() : null};
  }
  return limits;
}

// Codex writes the account's windows into each session file (`rate_limits`: primary 300 minutes,
// secondary 10080 minutes). The newest file holds the latest figures, the desktop app's use included.
export function codexLimits(home = codexHome(), now = Date.now()): Limits | null {
  const sessions = join(home, 'sessions');
  if (!existsSync(sessions)) return null;
  const sorted = (dir: string) => readdirSync(dir).filter(name => /^\d+$/.test(name)).sort().reverse();
  const files: {path: string; mtime: number}[] = [];
  for (const year of sorted(sessions)) {
    for (const month of sorted(join(sessions, year))) {
      for (const day of sorted(join(sessions, year, month))) {
        const dir = join(sessions, year, month, day);
        for (const name of readdirSync(dir)) if (name.endsWith('.jsonl')) files.push({path: join(dir, name), mtime: statSync(join(dir, name)).mtimeMs});
        if (files.length >= 5) break;
      }
      if (files.length >= 5) break;
    }
    if (files.length >= 5) break;
  }
  for (const file of files.sort((a, b) => b.mtime - a.mtime).slice(0, 5)) {
    const found = lastRateLimits(tail(file.path, 512 * 1024));
    if (found) return windowsOf(found, now);
  }
  return null;
}
function tail(path: string, bytes: number) {
  const size = statSync(path).size, start = Math.max(0, size - bytes), buffer = Buffer.alloc(size - start);
  const fd = openSync(path, 'r');
  try { readSync(fd, buffer, 0, buffer.length, start); } finally { closeSync(fd); }
  return buffer.toString('utf8');
}
function lastRateLimits(text: string): any {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"rate_limits"')) continue;
    try { const found = find(JSON.parse(lines[i]), 'rate_limits'); if (found?.primary || found?.secondary) return found; } catch { /* a line cut by the tail */ }
  }
  return null;
}
function find(value: any, key: string): any {
  if (!value || typeof value !== 'object') return undefined;
  if (key in value) return value[key];
  for (const child of Object.values(value)) { const found = find(child, key); if (found !== undefined) return found; }
  return undefined;
}
function windowsOf(rate: any, now: number): Limits {
  const limits: Limits = {at: new Date(now).toISOString()};
  for (const window of [rate.primary, rate.secondary]) {
    if (!window || typeof window.used_percent !== 'number') continue;
    const key = window.window_minutes <= 300 ? 'five_hour' : 'weekly';
    const resets = typeof window.resets_at === 'number' ? window.resets_at * 1000 : null;
    // A window that reset since the file was written is empty now.
    limits[key] = {used: resets !== null && resets <= now ? 0 : window.used_percent, resets: resets ? new Date(resets).toISOString() : null};
  }
  return limits;
}

// ---- the CLIs ----

export const codexHome = () => process.env.CODEX_HOME || join(homedir(), '.codex');
// Codex: ORKESTRA_CODEX, `codex` on PATH, else the desktop app's own CLI (newest).
export function codexBinary(): string | null {
  if (process.env.ORKESTRA_CODEX) return process.env.ORKESTRA_CODEX;
  if (onPath('codex')) return 'codex';
  const base = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin') : null;
  if (!base || !existsSync(base)) return null;
  const found = readdirSync(base).map(dir => join(base, dir, 'codex.exe')).filter(existsSync).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  return found[0] ?? null;
}
export function agyBinary(): string | null {
  if (process.env.ORKESTRA_AGY) return process.env.ORKESTRA_AGY;
  return onPath('agy') ? 'agy' : null;
}
function onPath(name: string) {
  const result = spawnSync(process.platform === 'win32' ? 'where' : 'which', [name], {encoding: 'utf8', windowsHide: true});
  return result.status === 0;
}
export const binary = (provider: Provider) => provider === 'gpt' ? codexBinary() : agyBinary();

export function readLimits(provider: Provider, now = Date.now()): Limits | null {
  if (provider === 'gpt') return codexLimits(codexHome(), now);
  const agy = agyBinary();
  if (!agy) return null;
  const result = spawnSync(agy, ['usage'], {encoding: 'utf8', timeout: 30_000, windowsHide: true});
  if (result.status !== 0) throw new Error('agy usage: ' + (result.stderr || result.error?.message || 'exit ' + result.status).trim().slice(0, 300));
  return parseAgyUsage(result.stdout, now);
}

// Fresh figures for every switched-on provider; a failed read is logged and the old figures kept.
export function refresh(root: string, now = Date.now(), only?: Provider[]) {
  const state = readState(root);
  const fresh: Partial<Record<Provider, Limits>> = {};
  for (const provider of only ?? enabled(state)) {
    try { const limits = readLimits(provider, now); if (limits) fresh[provider] = limits; }
    catch (error) { log(root, {event: 'limits_failed', provider, error: error instanceof Error ? error.message : String(error)}, now); }
  }
  return changeState(root, s => { Object.assign(s.limits, fresh); settle(s, now); });
}

// Expired pauses go; a window at FULL pauses its provider until it resets.
export function settle(state: DelegateState, now = Date.now()) {
  for (const provider of PROVIDERS) {
    const paused = state.paused[provider];
    if (paused && Date.parse(paused.until) <= now) delete state.paused[provider];
    const full = spent(state.limits[provider], now);
    if (full && !state.paused[provider]) state.paused[provider] = {until: full, reason: 'quota window full'};
  }
}
// The reset time of a window at FULL, or null.
export function spent(limits: Limits | undefined, now = Date.now()): string | null {
  const windows = [limits?.five_hour, limits?.weekly].filter((w): w is Window => !!w && w.used >= FULL);
  if (!windows.length) return null;
  const resets = windows.map(w => w.resets ? Date.parse(w.resets) : now + RETRY_MS).filter(time => time > now);
  return new Date(resets.length ? Math.max(...resets) : now + RETRY_MS).toISOString();
}
// Room left: the tighter of the two windows; unknown counts as half.
export const headroom = (limits: Limits | undefined) =>
  Math.min(...[limits?.five_hour, limits?.weekly].map(w => w ? 100 - w.used : 50));

export function choose(state: DelegateState, prefer?: Provider): Provider[] {
  const ready = enabled(state).filter(p => !state.paused[p]);
  return ready.sort((a, b) => (b === prefer ? 1 : 0) - (a === prefer ? 1 : 0) || headroom(state.limits[b]) - headroom(state.limits[a]));
}

// What the external agent is told: the task, the limits of its role and the work's state.
export function brief(root: string, cwd: string, task: string, level: Level, readOnly: boolean) {
  let state: string | null = null;
  try { state = workView(root, cwd); } catch { state = null; }
  return [
    'You are a subagent of an orchestrating agent. Workspace: ' + cwd + '. Level: ' + level + '.',
    '## Task', task,
    '## Rules',
    readOnly ? '- Do not change any file; read and report.' : '- Change files only inside the workspace. Keep changes to what the task needs, in the code\'s existing style.',
    '- Do not commit, push, switch branches or touch git history.',
    '- Do not ask questions: if something blocks you, stop and say what.',
    '- When you change code, run the tests that cover it.',
    '- End with: a short summary, the files you changed, the commands you ran with their results.',
    ...(state ? ['## Work state (orkestra)', state] : []),
  ].join('\n');
}

type Attempt = {ok: boolean; answer: string; error: string; thread: string | null; usage: unknown; seconds: number};

function runProcess(command: string, args: string[], input: string, cwd: string, timeout: number): Promise<{code: number | null; stdout: string; stderr: string; error?: string}> {
  return new Promise(done => {
    let stdout = '', stderr = '';
    const child = spawn(command, args, {cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']});
    const timer = setTimeout(() => { child.kill(); stderr += '\ntimed out after ' + Math.round(timeout / 1000) + ' s'; }, timeout);
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', error => { clearTimeout(timer); done({code: null, stdout, stderr, error: error.message}); });
    child.on('close', code => { clearTimeout(timer); done({code, stdout, stderr}); });
    child.stdin.end(input);
  });
}

// Codex: `exec --json` without the user's config (its plugins and MCP servers cost ~4 s a call, 05.12.2026);
// `exec resume ID` for `--continue`. The prompt goes by stdin.
export function codexArgs(model: string, effort: string, readOnly: boolean, thread: string | null) {
  const common = ['--json', '--skip-git-repo-check', '--ignore-user-config', '-m', model, '-c', `model_reasoning_effort="${effort}"`,
    '-c', `sandbox_mode="${readOnly ? 'read-only' : 'workspace-write'}"`, ...(process.platform === 'win32' ? ['-c', 'windows.sandbox="elevated"'] : [])];
  return thread ? ['exec', 'resume', thread, ...common, '-'] : ['exec', ...common, '-'];
}
export function parseCodex(stdout: string) {
  let thread: string | null = null, answer = '', usage: unknown = null;
  const errors: string[] = [];
  for (const line of stdout.split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    let event: any;
    try { event = JSON.parse(line); } catch { continue; }
    if (event.type === 'thread.started') thread = event.thread_id ?? thread;
    else if (event.type === 'item.completed' && event.item?.type === 'agent_message') answer = event.item.text ?? answer;
    else if (event.type === 'turn.completed') usage = event.usage ?? usage;
    else if (event.type === 'turn.failed') errors.push(event.error?.message ?? JSON.stringify(event.error ?? event));
    else if (event.type === 'error') errors.push(event.message ?? JSON.stringify(event));
  }
  return {thread, answer, usage, error: errors.join('\n')};
}
// Antigravity: print mode, JSON out; `--conversation ID` for `--continue`.
export function agyArgs(model: string, readOnly: boolean, thread: string | null, prompt: string, timeout = TIMEOUT_MS) {
  // Headless print mode cannot ask for a permission and refuses every shell command (05.12.2026); its own
  // sandbox restricts the terminal instead, as Codex's workspace-write sandbox does.
  return ['-p', prompt, '--model', model, '--output-format', 'json', ...(readOnly ? ['--mode', 'plan'] : []), '--sandbox', '--dangerously-skip-permissions', '--disable-slash-commands',
    // agy ends its own turn at the limit and still prints its JSON result; the kill in runProcess is the backstop.
    '--print-timeout', Math.max(1, Math.round(timeout / 1000)) + 's', ...(thread ? ['--conversation', thread] : [])];
}
export function parseAgy(stdout: string) {
  const start = stdout.indexOf('{');
  let result: any = null;
  try { result = start >= 0 ? JSON.parse(stdout.slice(start, stdout.lastIndexOf('}') + 1)) : null; } catch { result = null; }
  if (!result) return {thread: null, answer: '', usage: null, error: 'no JSON result'};
  const ok = result.status === 'SUCCESS';
  return {thread: result.conversation_id ?? null, answer: String(result.response ?? ''), usage: result.usage ?? null,
    error: ok ? '' : String(result.error ?? result.message ?? result.status ?? 'failed')};
}

async function attempt(provider: Provider, level: Level, prompt: string, cwd: string, readOnly: boolean, thread: string | null, timeout: number): Promise<Attempt> {
  const command = binary(provider);
  const t0 = Date.now();
  if (!command) return {ok: false, answer: '', error: (provider === 'gpt' ? 'codex' : 'agy') + ' CLI not found', thread: null, usage: null, seconds: 0};
  const tier = TIERS[level];
  const ran = provider === 'gpt'
    ? await runProcess(command, codexArgs(tier.gpt.model, tier.gpt.effort, readOnly, thread), prompt, cwd, timeout)
    : await runProcess(command, agyArgs(tier.gemini.model, readOnly, thread, prompt, timeout), '', cwd, timeout + 10_000);
  const parsed = provider === 'gpt' ? parseCodex(ran.stdout) : parseAgy(ran.stdout);
  const failed = ran.error || ran.code !== 0 || parsed.error || !parsed.answer;
  const error = failed ? [ran.error, parsed.error, ran.code !== 0 ? 'exit ' + ran.code : '', ran.stderr.trim().slice(-1500)].filter(Boolean).join('\n') || 'no answer' : '';
  return {ok: !failed, answer: parsed.answer, error, thread: parsed.thread, usage: parsed.usage, seconds: Math.round((Date.now() - t0) / 100) / 10};
}

// What git shows as changed, each path with its modification time: a file the user had already changed
// counts only when the run touched it again.
export function snapshot(cwd: string) {
  const status = spawnSync('git', ['status', '--porcelain', '-z', '--untracked-files=all'], {cwd, encoding: 'utf8', windowsHide: true});
  if (status.status !== 0) return null;
  const files = new Map<string, number>(), parts = status.stdout.split('\0');
  for (let index = 0; index < parts.length; index++) {
    const entry = parts[index];
    if (entry.length < 4) continue;
    // A rename's original path follows it as its own entry.
    if (/^[RC]/.test(entry)) index++;
    const path = entry.slice(3);
    let time = -1;
    try { time = statSync(join(cwd, path)).mtimeMs; } catch { time = -1; }
    files.set(path, time);
  }
  return files;
}
export function changedFiles(before: Map<string, number> | null, after: Map<string, number> | null) {
  if (!after) return [];
  const paths = new Set([...after.keys(), ...(before?.keys() ?? [])]);
  return [...paths].filter(path => before?.get(path) !== after.get(path)).sort().slice(0, 50);
}

export type RunOptions = {level: string; task: string; provider?: string; continue?: boolean; thread?: string; readOnly?: boolean; timeout?: number; now?: () => number;
  // Tests replace the CLI call.
  attempt?: typeof attempt};

export async function runDelegate(root: string, cwd: string, options: RunOptions) {
  const level = options.level as Level;
  if (!LEVELS.includes(level)) throw new Error('--level ' + LEVELS.join('|'));
  if (!options.task?.trim()) throw new Error('--task TEXT required');
  if (options.provider && !PROVIDERS.includes(options.provider as Provider)) throw new Error('--provider gpt|gemini');
  // `--thread PROVIDER:ID` from an earlier result continues that conversation, on its own provider.
  const named = options.thread ? /^(gpt|gemini):(.+)$/.exec(options.thread) : null;
  if (options.thread && !named) throw new Error('--thread gpt:ID|gemini:ID');
  const now = options.now ?? Date.now, call = options.attempt ?? attempt, workspace = resolve(cwd);
  let state = readState(root);
  // Figures older than STALE_MS are read again before the choice.
  const stale = enabled(state).filter(p => !state.limits[p] || now() - Date.parse(state.limits[p]!.at) > STALE_MS);
  state = stale.length && !options.attempt ? refresh(root, now(), stale) : changeState(root, s => settle(s, now()));
  const order = choose(state, (named?.[1] ?? options.provider) as Provider | undefined);
  const prompt = brief(root, workspace, options.task, level, !!options.readOnly);
  const tried: {provider: Provider; reason: string}[] = [];
  const before = options.readOnly ? null : snapshot(workspace);
  for (const provider of order) {
    const known = options.continue ? state.threads[workspace]?.[provider] : undefined;
    const thread = named ? (named[1] === provider ? named[2] : null) : known && now() - Date.parse(known.at) < THREAD_MS ? known.id : null;
    const result = await call(provider, level, prompt, workspace, !!options.readOnly, thread, options.timeout ?? TIMEOUT_MS);
    const model = provider === 'gpt' ? TIERS[level].gpt.model + ' ' + TIERS[level].gpt.effort : TIERS[level].gemini.model;
    log(root, {event: 'run', provider, model, level, ok: result.ok, seconds: result.seconds, usage: result.usage, thread: result.thread, continued: !!thread,
      ...(result.ok ? {} : {error: result.error.slice(0, 1500)})}, now());
    if (result.ok) {
      changeState(root, s => { (s.threads[workspace] ??= {})[provider] = {id: result.thread ?? '', at: new Date(now()).toISOString()}; });
      // The run used quota: its figures are read again in the background.
      if (!options.attempt) refreshInBackground(root, [provider]);
      const changed = options.readOnly ? [] : changedFiles(before, snapshot(workspace));
      // The work state keeps a line of what the run did, so a handoff carries it.
      try {
        noteResults(root, workspace, ['delegate ' + LABEL[provider] + ' (' + model + ', ' + result.seconds + ' s): ' + options.task.split('\n')[0].slice(0, 120)
          + (changed.length ? '; changed ' + changed.slice(0, 5).join(', ') + (changed.length > 5 ? ' +' + (changed.length - 5) : '') : '; no file changed')], now());
      } catch { /* the work state is a convenience; the answer still goes back */ }
      return {provider, model, level, ok: true, seconds: result.seconds, usage: result.usage, continued: !!thread,
        ...(result.thread ? {thread: provider + ':' + result.thread} : {}),
        // The summary, files and commands come last in the answer (brief): a long one keeps its tail.
        answer: result.answer.length > ANSWER_CHARS ? '…(clipped)\n' + result.answer.slice(-ANSWER_CHARS) : result.answer,
        changed, ...(tried.length ? {tried} : {}),
        note: 'Check the changed files and run the tests yourself before you build on this result.'};
    }
    if (QUOTA.test(result.error)) {
      // Out of quota: paused until its window resets, and the next provider takes the work.
      let limits: Limits | null = null;
      try { limits = options.attempt ? null : readLimits(provider, now()); } catch { limits = null; }
      const until = spent(limits ?? undefined, now()) ?? nextReset(limits, now()) ?? new Date(now() + RETRY_MS).toISOString();
      changeState(root, s => { if (limits) s.limits[provider] = limits; s.paused[provider] = {until, reason: 'quota: ' + result.error.split('\n')[0].slice(0, 160)}; });
      log(root, {event: 'paused', provider, until}, now());
      tried.push({provider, reason: 'quota, paused until ' + until});
    } else tried.push({provider, reason: result.error.split('\n').find(Boolean)?.slice(0, 300) ?? 'failed'});
  }
  const claude = TIERS[level].claude;
  log(root, {event: 'fallback', level, tried}, now());
  return {provider: 'claude', fallback: true, level, agent: claude, tried,
    note: (order.length ? 'No external provider finished the task. ' : 'No external provider is on or has quota left. ')
      + 'Run it with the Agent tool: model "' + claude.model + '", effort "' + claude.effort + '".'};
}
function nextReset(limits: Limits | null, now: number) {
  const times = [limits?.five_hour?.resets, limits?.weekly?.resets].filter((t): t is string => !!t).map(Date.parse).filter(t => t > now);
  return times.length ? new Date(Math.min(...times)).toISOString() : null;
}

const CLI = join(dirname(fileURLToPath(import.meta.url)), 'cli.mts');
// `delegate status --refresh` in a detached process: a quota read (agy usage ~3 s) never holds a hook or a run.
export function refreshInBackground(root: string, only?: Provider[]) {
  try {
    const child = spawn(process.execPath, [CLI, 'delegate', 'status', '--refresh', ...(only?.length === 1 ? [only[0]] : [])], {
      detached: true, stdio: 'ignore', windowsHide: true, env: {...process.env, ORKESTRA_HOME: root}});
    child.on('error', error => log(root, {event: 'refresh_failed', error: error.message}));
    child.unref();
    return true;
  } catch (error) { log(root, {event: 'refresh_failed', error: error instanceof Error ? error.message : String(error)}); return false; }
}
// The prompt hook's look: switched-on providers whose figures are stale are read again in the background.
export function refreshIfStale(root: string, now = Date.now()) {
  let state: DelegateState;
  try { state = readState(root); } catch { return false; }
  const stale = enabled(state).filter(p => !state.limits[p] || now - Date.parse(state.limits[p]!.at) > STALE_MS);
  return stale.length ? refreshInBackground(root) : false;
}

// What the model is told once per session while a provider is on (ADR-0474).
export function delegateNote(root: string) {
  let state: DelegateState;
  try { state = readState(root); } catch { return null; }
  const on = enabled(state);
  return on.length ? on.map(p => LABEL[p]).join(', ') : null;
}

function view(state: DelegateState, now: number) {
  return PROVIDERS.map(provider => ({
    provider, on: !!state.on[provider], installed: !!binary(provider),
    ...(state.paused[provider] ? {paused: state.paused[provider]} : {}),
    ...(state.limits[provider] ? {limits: state.limits[provider]} : {}),
    active: !!state.on[provider] && !state.paused[provider],
  })).map(row => ({...row, ...(row.limits ? {age_minutes: Math.round((now - Date.parse(row.limits.at)) / 60000)} : {})}));
}

// `orkestra delegate status [--refresh] | on|off [gpt|gemini] | run --level L --task TEXT [--provider P] [--continue | --thread P:ID] [--read-only]`.
export async function delegateCommand(root: string, cwd: string, action: string | undefined, target: string | undefined, options: Omit<RunOptions, 'level' | 'task'> & {level?: string; task?: string; refresh?: boolean}) {
  const now = Date.now();
  if (action === 'run') {
    if (target) throw new Error('excess arguments');
    return runDelegate(root, cwd, {...options, level: options.level ?? '', task: options.task ?? ''});
  }
  if (action === 'status') {
    if (target && !PROVIDERS.includes(target as Provider)) throw new Error('delegate status [gpt|gemini] [--refresh]');
    const state = options.refresh ? refresh(root, now, target ? [target as Provider] : undefined) : changeState(root, s => settle(s, now));
    return {providers: view(state, now), fallback: 'claude', log: logFile(root)};
  }
  if (action === 'on' || action === 'off') {
    if (target && !PROVIDERS.includes(target as Provider)) throw new Error('delegate on|off [gpt|gemini]');
    const chosen = target ? [target as Provider] : [...PROVIDERS];
    const missing = action === 'on' ? chosen.filter(p => !binary(p)) : [];
    if (missing.length && target) throw new Error((missing[0] === 'gpt' ? 'codex' : 'agy') + ' CLI not found; install it first');
    const switched = action === 'on' ? chosen.filter(p => !missing.includes(p)) : chosen;
    changeState(root, s => { for (const p of switched) { s.on[p] = action === 'on'; if (action === 'on') delete s.paused[p]; } settle(s, now); });
    log(root, {event: action, providers: switched}, now);
    if (action === 'on') refreshInBackground(root);
    return {action, providers: switched, ...(missing.length ? {not_installed: missing} : {}),
      note: action === 'on' ? 'Counts from the next chat; a provider that runs out of quota pauses itself until its window resets.' : 'External subagents off for these providers; work goes to Claude subagents.'};
  }
  throw new Error('delegate status [--refresh] | delegate on|off [gpt|gemini] | delegate run --level LEVEL --task TEXT [--provider gpt|gemini] [--continue | --thread gpt:ID|gemini:ID] [--read-only]');
}
