// External subagents (ADR-0474): the orchestrating chat hands a self-contained piece of work to the GPT
// (Codex CLI), Gemini (Antigravity CLI), Cursor (Cursor Agent CLI, ADR-0496) or Claude Code (`claude -p`, ADR-0532) subscription
// while its quota lasts, and to a Claude subagent when none is left. The order and each level's model are the user's
// (`delegate order`, `delegate model`, ADR-0532). The work's level picks the model on every side (TIERS, the user's table of
// 05.12.2026). A provider whose quota runs out pauses itself until its window resets; the user's own
// switch (`orkestra delegate on|off [gpt|gemini|cursor|claude]`) is kept apart from that pause. Every attempt is
// written to `state/delegate/log.ndjson`.
import {spawn, spawnSync} from 'node:child_process';
import {closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, appendFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {atomicWrite} from './lean.mts';
import {noteResults, workView} from './work-state.mts';
import {chatChain} from './hook-state.mts';
import {findProject, loadProfile} from './policy.mts';
import {cursorInstall} from './cursor-bin.mts';
export {cursorInstall};
import {subagentAllowed} from './model-guard.mts';
import {apply, childEnv, cleanup, collect, gate, isolate, keep, reset, runCheck, stopTree, type Check, type Isolation} from './delegate-isolate.mts';

export const PROVIDERS = ['gpt', 'gemini', 'cursor', 'claude'] as const;
export type Provider = typeof PROVIDERS[number];
export const LEVELS = ['simple', 'standard', 'moderate', 'complex', 'very-complex', 'critical'] as const;
export type Level = typeof LEVELS[number];
type Tier = {claude: {model: string; effort: string}; gpt: {model: string; effort: string}; gemini: {model: string}; cursor: {model: string}};
// Basit, standart, orta, karmaşık, çok karmaşık, kritik mimari ve denetim. Cursor (11.12.2026, kullanıcının
// seçimi): Gemini tarafının modelleri; Cursor'da bunlar planın kotasından değil, API fiyatından düşer.
export const TIERS: Record<Level, Tier> = {
  simple: {claude: {model: 'haiku', effort: 'medium'}, gpt: {model: 'gpt-6.1-terra', effort: 'low'}, gemini: {model: 'gemini-4-hydrogen-low'}, cursor: {model: 'gemini-4-hydrogen-low'}},
  standard: {claude: {model: 'sonnet', effort: 'medium'}, gpt: {model: 'gpt-6.1-terra', effort: 'medium'}, gemini: {model: 'gemini-4-hydrogen-medium'}, cursor: {model: 'gemini-4-hydrogen-medium'}},
  moderate: {claude: {model: 'sonnet', effort: 'high'}, gpt: {model: 'gpt-6.2-sol', effort: 'low'}, gemini: {model: 'gemini-4-neon-low'}, cursor: {model: 'gemini-4-neon-low'}},
  complex: {claude: {model: 'opus', effort: 'medium'}, gpt: {model: 'gpt-6.2-sol', effort: 'medium'}, gemini: {model: 'gemini-4-neon-medium'}, cursor: {model: 'gemini-4-neon-medium'}},
  'very-complex': {claude: {model: 'opus', effort: 'high'}, gpt: {model: 'gpt-6.2-sol', effort: 'high'}, gemini: {model: 'gemini-4-neon-high'}, cursor: {model: 'gemini-4-neon-high'}},
  critical: {claude: {model: 'opus', effort: 'max'}, gpt: {model: 'gpt-6.2-astra', effort: 'xhigh'}, gemini: {model: 'gemini-4-neon-xhigh'}, cursor: {model: 'gemini-4-neon-xhigh'}},
};
export const LABEL: Record<Provider, string> = {gpt: 'GPT', gemini: 'Gemini', cursor: 'Cursor', claude: 'Claude Code'};
export const CLI_NAME: Record<Provider, string> = {gpt: 'codex', gemini: 'agy', cursor: 'cursor-agent', claude: 'claude'};

export type Window = {used: number; resets: string | null};
export type Limits = {five_hour?: Window; weekly?: Window; at: string};
export type DelegateState = {
  on: Partial<Record<Provider, boolean>>;
  // Set by a quota refusal or a full window; cleared once `until` has passed.
  paused: Partial<Record<Provider, {until: string; reason: string}>>;
  limits: Partial<Record<Provider, Limits>>;
  // The last conversation per workspace, for `--continue`.
  threads: Record<string, Partial<Record<Provider, {id: string; at: string}>>>;
  // Runs in flight: their cost is held from the window until they end (ADR-0486).
  // pid and workdir (ADR-0522): `delegate status` tells a live run from a dead one by them.
  running: Record<string, {provider: Provider; level: Level; at: string; pid?: number; workdir?: string}>;
  // The user's own choices (ADR-0532): the providers' order and a level's model on a provider, over the defaults.
  order?: Provider[];
  models?: Partial<Record<Level, Partial<Record<Provider, {model: string; effort?: string}>>>>;
};

// What one run of a level takes from a window, in percent (ADR-0486): the largest single GPT run per level
// in the Codex session files of 05–08.12.2026 (window before and after the run; parallel runs count in, so
// it errs high). Gemini has no per-run figure; it takes the same table.
export const COST: Record<Level, {five_hour: number; weekly: number}> = {
  simple: {five_hour: 1, weekly: 1}, standard: {five_hour: 2, weekly: 1}, moderate: {five_hour: 8, weekly: 1},
  complex: {five_hour: 13, weekly: 2}, 'very-complex': {five_hour: 14, weekly: 2}, critical: {five_hour: 20, weekly: 3},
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
// One attempt's limit per level (ADR-0522): about twice the longest successful run of the level in
// log.ndjson to 14.12.2026 (simple 45 s, standard 225 s, moderate 579 s, complex 1172 s); TIMEOUT_MS is the largest.
export const LEVEL_TIMEOUT_MS: Record<Level, number> = {simple: 10 * 60_000, standard: 10 * 60_000, moderate: 20 * 60_000,
  complex: TIMEOUT_MS, 'very-complex': TIMEOUT_MS, critical: TIMEOUT_MS};
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; } };

export const stateFile = (root: string) => join(root, 'state', 'delegate.json');
export const logFile = (root: string) => join(root, 'state', 'delegate', 'log.ndjson');

export function readState(root: string): DelegateState {
  const file = stateFile(root);
  const raw = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  return {on: raw.on ?? {}, paused: raw.paused ?? {}, limits: raw.limits ?? {}, threads: raw.threads ?? {}, running: raw.running ?? {},
    ...(raw.order ? {order: raw.order} : {}), ...(raw.models ? {models: raw.models} : {})};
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

// Cursor's own `/usage` reads its dashboard service (ADR-0497). The billing period is monthly; it stands in
// the `weekly` slot, the long window. Used is the "Included" share the CLI shows, else spend over limit.
export function parseCursorUsage(text: string, now = Date.now()): Limits {
  const limits: Limits = {at: new Date(now).toISOString()};
  const usage = JSON.parse(text), plan = usage?.planUsage ?? {};
  const used = typeof plan.totalPercentUsed === 'number' ? plan.totalPercentUsed
    : plan.limit > 0 ? 100 * (plan.includedSpend ?? 0) / plan.limit : null;
  const end = Number(usage?.billingCycleEnd);
  if (used !== null) limits.weekly = {used: Math.round(used * 10) / 10, resets: end > 0 ? new Date(end).toISOString() : null};
  return limits;
}
// The Cursor CLI keeps its session in %APPDATA%\Cursor\auth.dpapi (DPAPI, current user) on Windows and in the
// login keychain (`cursor-access-token`) on macOS. The token is read and sent within the child shell, so it
// never reaches this process; on macOS it goes to curl by stdin, out of the process list.
const CURSOR_USAGE_URL = 'https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage';
const CURSOR_USAGE = [
  "$ErrorActionPreference='Stop'", "$ProgressPreference='SilentlyContinue'", 'Add-Type -AssemblyName System.Security',
  "$f=Join-Path $env:APPDATA 'Cursor\\auth.dpapi'", "if(-not(Test-Path $f)){exit 3}",
  '$b=[Convert]::FromBase64String((Get-Content $f -Raw|ConvertFrom-Json).dpapi)',
  "$t=([Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect($b,$null,'CurrentUser'))|ConvertFrom-Json).accessToken",
  "$r=Invoke-WebRequest -UseBasicParsing -Method Post -Uri '" + CURSOR_USAGE_URL + "' -ContentType 'application/json' -Body '{}' -Headers @{Authorization=('Bearer '+$t);'connect-protocol-version'='1'}",
  '[Console]::Out.Write($r.Content)',
].join(';');
const CURSOR_USAGE_MAC = 't=$(security find-generic-password -s cursor-access-token -w 2>/dev/null) || exit 3; '
  + "printf 'Authorization: Bearer %s\\n' \"$t\" | curl -fsS --max-time 25 -X POST -H @- -H 'content-type: application/json' "
  + "-H 'connect-protocol-version: 1' -d '{}' '" + CURSOR_USAGE_URL + "'";
// The command that prints Cursor's usage on this platform; null where the CLI's session is not known.
export function cursorUsageCommand(platform: NodeJS.Platform = process.platform): [string, string[]] | null {
  if (platform === 'win32') return ['powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', CURSOR_USAGE]];
  if (platform === 'darwin') return ['/bin/sh', ['-c', CURSOR_USAGE_MAC]];
  return null;
}
export function cursorLimits(now = Date.now()): Limits | null {
  const command = cursorUsageCommand();
  if (!command) return null;
  const result = spawnSync(command[0], command[1], {encoding: 'utf8', timeout: 30_000, windowsHide: true});
  if (result.status === 3) return null;
  if (result.status !== 0) throw new Error('cursor usage: ' + (result.stderr || result.error?.message || 'exit ' + result.status).trim().slice(0, 300));
  return parseCursorUsage(result.stdout, now);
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
// Cursor: ORKESTRA_CURSOR, else its installer's PowerShell launcher on Windows (a .cmd cannot be spawned
// without a shell), else the installer's newest version, else `cursor-agent` on PATH.
export function cursorBinary(): string | null {
  if (process.env.ORKESTRA_CURSOR) return process.env.ORKESTRA_CURSOR;
  const ps1 = process.platform === 'win32' && process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'cursor-agent', 'cursor-agent.ps1') : null;
  if (ps1 && existsSync(ps1)) return ps1;
  return (process.platform === 'win32' ? null : cursorInstall()) ?? (onPath('cursor-agent') ? 'cursor-agent' : null);
}
export function claudeBinary(): string | null {
  if (process.env.ORKESTRA_CLAUDE) return process.env.ORKESTRA_CLAUDE;
  return onPath('claude') ? 'claude' : null;
}
export const binary = (provider: Provider) => provider === 'gpt' ? codexBinary() : provider === 'gemini' ? agyBinary() : provider === 'cursor' ? cursorBinary() : claudeBinary();

export function readLimits(provider: Provider, now = Date.now()): Limits | null {
  if (provider === 'gpt') return codexLimits(codexHome(), now);
  if (provider === 'cursor') return cursorLimits(now);
  // Claude Code prints no quota figures: its runs are held back only by a quota refusal (QUOTA).
  if (provider === 'claude') return null;
  const agy = agyBinary();
  if (!agy) return null;
  const result = spawnSync(agy, ['usage'], {encoding: 'utf8', timeout: 30_000, windowsHide: true, env: childEnv('gemini')});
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
  // A run that never said it ended (its process died) holds nothing past the run timeout.
  // A run whose process is gone (stopped by hand, ADR-0522) holds nothing from then on.
  for (const [id, run] of Object.entries(state.running ?? {}))
    if (now - Date.parse(run.at) >= TIMEOUT_MS || (run.pid && !alive(run.pid))) delete state.running[id];
}
// The reset time of a window at FULL, or null.
export function spent(limits: Limits | undefined, now = Date.now()): string | null {
  const windows = [limits?.five_hour, limits?.weekly].filter((w): w is Window => !!w && w.used >= FULL);
  if (!windows.length) return null;
  const resets = windows.map(w => w.resets ? Date.parse(w.resets) : now + RETRY_MS).filter(time => time > now);
  return new Date(resets.length ? Math.max(...resets) : now + RETRY_MS).toISOString();
}
// The default order (ADR-0499, ADR-0584): the next one takes the work only when the one before is out of quota or fails.
// `delegate order` sets the user's own (ADR-0532); providers it leaves out follow in this order.
export const PRIORITY: readonly Provider[] = ['gemini', 'gpt', 'cursor', 'claude'];
export const orderOf = (state: DelegateState): Provider[] => [...new Set([...(state.order ?? []), ...PRIORITY])];
export function choose(state: DelegateState, prefer?: Provider): Provider[] {
  const ready = enabled(state).filter(p => !state.paused[p]), order = orderOf(state);
  return ready.sort((a, b) => (b === prefer ? 1 : 0) - (a === prefer ? 1 : 0) || order.indexOf(a) - order.indexOf(b));
}
// A level's model on a provider: the user's choice (`delegate model`), else TIERS.
export function tierFor(state: DelegateState, level: Level, provider: Provider): {model: string; effort?: string} {
  return state.models?.[level]?.[provider] ?? TIERS[level][provider];
}
// ADR-0585: with the project's `allowed_models`, a model the list leaves out is never picked: the nearest level
// above with a listed model, else the nearest below; null when the provider has none. ADR-0587: Codex runs no
// Orkestra hook, so the list holds GPT only once it names a GPT model; until then GPT keeps its tier.
const GPT_MODEL = /^gpt-/i;
export function pickTier(state: DelegateState, level: Level, provider: Provider, allowed?: unknown): {model: string; effort?: string} | null {
  if (!Array.isArray(allowed) || !allowed.length) return tierFor(state, level, provider);
  if (provider === 'gpt' && !allowed.some(item => typeof item === 'string' && GPT_MODEL.test(item))) return tierFor(state, level, provider);
  const at = LEVELS.indexOf(level);
  for (const l of [...LEVELS.slice(at), ...LEVELS.slice(0, at).reverse()])
    if (subagentAllowed(allowed, tierFor(state, l, provider).model)) return tierFor(state, l, provider);
  return null;
}
// The project's model list, as the hooks read it (ADR-0403); none outside a known project.
export function allowedModels(root: string, cwd: string): unknown {
  try {
    const project = findProject(root, cwd)?.project;
    return project ? loadProfile(root, project).policy?.allowed_models : undefined;
  } catch { return undefined; }
}
const modelName = (tier: {model: string; effort?: string}) => tier.model + (tier.effort ? ' ' + tier.effort : '');

// Why a run of this level does not fit the provider's quota left, after the runs in flight; null when it fits.
// An unknown window does not hold a run back.
const WINDOW = {five_hour: '5-hour', weekly: 'weekly'} as const;
// Cursor's long window is its monthly billing period (cursorLimits).
const windowName = (provider: Provider, key: keyof typeof WINDOW) => provider === 'cursor' && key === 'weekly' ? 'monthly' : WINDOW[key];
export function shortfall(state: DelegateState, provider: Provider, level: Level, now = Date.now()): string | null {
  const held = Object.values(state.running).filter(r => r.provider === provider && now - Date.parse(r.at) < TIMEOUT_MS);
  for (const key of ['five_hour', 'weekly'] as const) {
    const window = state.limits[provider]?.[key];
    if (!window) continue;
    const left = 100 - window.used - held.reduce((sum, r) => sum + COST[r.level][key], 0);
    if (left < COST[level][key]) return windowName(provider, key) + ' window ' + Math.max(0, left) + '% left'
      + (held.length ? ' after ' + held.length + ' run(s) in flight' : '') + ', a ' + level + ' run takes ~' + COST[level][key] + '%';
  }
  return null;
}

// The providers a Claude subagent should give way to, and a line on each provider's quota (ADR-0486).
export function quotaView(root: string, now = Date.now()) {
  let state: DelegateState;
  try { state = readState(root); } catch { return {ready: [] as Provider[], status: ''}; }
  settle(state, now);
  const ready = choose(state).filter(p => !shortfall(state, p, 'simple', now));
  const time = (at: string) => new Date(at).toISOString().slice(11, 16) + ' UTC';
  const status = enabled(state).map(p => {
    const paused = state.paused[p], limits = state.limits[p];
    if (paused) return LABEL[p] + ' out of quota until ' + time(paused.until);
    const windows = (['five_hour', 'weekly'] as const).filter(key => limits?.[key]).map(key => windowName(p, key) + ' ' + limits![key]!.used + '% used');
    return LABEL[p] + ' ' + (windows.length ? windows.join(', ') : 'quota unknown');
  }).join('; ');
  return {ready, status};
}

// What the external agent is told: the task, the limits of its role and the work's state. Its final message
// stays short: Orkestra reads the diff and runs the done check itself (ADR-0477).
export function brief(root: string, cwd: string, task: string, level: Level, readOnly: boolean, check?: string) {
  let state: string | null = null;
  try { state = workView(root, cwd, chatChain(root, process.env.CLAUDE_CODE_SESSION_ID)); } catch { state = null; }
  return [
    'You are a subagent of an orchestrating agent. Workspace: ' + cwd + '. Level: ' + level + '.',
    '## Task', task,
    '## Rules',
    readOnly ? '- Do not change any file; read and report.' : '- Change files only inside the workspace. Keep changes to what the task needs, in the code\'s existing style.',
    '- Do not commit, push, switch branches or touch git history.',
    '- Do not ask questions: if something blocks you, stop and say what.',
    ...(readOnly ? ['- Your answer is the result: complete, but no longer than it needs.']
      : [check ? '- After you, the orchestrator runs `' + check + '` in this workspace: make it pass.' : '- When you change code, run the tests that cover it.',
        '- End with at most 5 short lines: what you did and what is left or uncertain. No code and no file contents: the orchestrator reads the diff itself.']),
    ...(state ? ['## Work state (orkestra)', state] : []),
  ].join('\n');
}

type Attempt = {ok: boolean; answer: string; error: string; thread: string | null; usage: unknown; seconds: number};

// Claude Code reports the dollar amount alongside usage, not inside it.
function usageOf(result: any) {
  const cost = result.total_cost_usd ?? result.cost_usd;
  return Number.isFinite(cost) ? {...result.usage, cost_usd: cost} : result.usage ?? null;
}

function runProcess(command: string, args: string[], input: string, cwd: string, timeout: number, env?: NodeJS.ProcessEnv): Promise<{code: number | null; stdout: string; stderr: string; error?: string}> {
  return new Promise(done => {
    let stdout = '', stderr = '';
    const child = spawn(command, args, {cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], ...(env ? {env} : {})});
    const timer = setTimeout(() => { stopTree(child); stderr += '\ntimed out after ' + Math.round(timeout / 1000) + ' s'; }, timeout);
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
    else if (event.type === 'turn.completed') usage = usageOf(event) ?? usage;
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
  return {thread: result.conversation_id ?? null, answer: String(result.response ?? ''), usage: usageOf(result),
    error: ok ? '' : String(result.error ?? result.message ?? result.status ?? 'failed')};
}

// Cursor Agent: print mode, JSON out, prompt by stdin; `--resume ID` for `--continue`. A writing run may run
// commands (`--force`); a read-only one starts in ask mode, which edits nothing.
export function cursorArgs(model: string, readOnly: boolean, thread: string | null, cwd: string) {
  return ['-p', '--output-format', 'json', '--trust', '--model', model, '--workspace', cwd, ...(readOnly ? ['--mode', 'ask'] : ['--force']), ...(thread ? ['--resume', thread] : [])];
}
export function parseCursor(stdout: string) {
  const line = stdout.split('\n').map(l => l.trim()).filter(l => l.startsWith('{')).pop();
  let result: any = null;
  try { result = line ? JSON.parse(line) : null; } catch { result = null; }
  if (!result) return {thread: null, answer: '', usage: null, error: 'no JSON result'};
  const ok = result.subtype === 'success' && !result.is_error;
  return {thread: result.session_id ?? null, answer: ok ? String(result.result ?? '') : '', usage: usageOf(result),
    error: ok ? '' : String(result.result ?? result.error ?? result.subtype ?? 'failed')};
}
// Claude Code: print mode, JSON out (the same result line as Cursor's), prompt by stdin; `--resume ID` for `--continue`.
// Only project and local settings: the user's plugins, Orkestra's hooks included, stay out of the subagent.
// The CLI resolves `opus` and `sonnet` by its own version (2.1.206: Opus 4.8, Sonnet 5), so the run names the model (ADR-0569, ADR-0571).
const CLAUDE_IDS: Record<string, string> = {opus: 'claude-opus-5-6', sonnet: 'claude-sonnet-5-6'};
export function claudeArgs(model: string, effort: string | undefined, readOnly: boolean, thread: string | null, settings: string | null = null) {
  return ['-p', '--output-format', 'json', '--model', CLAUDE_IDS[model] ?? model, ...(effort ? ['--effort', effort] : []), '--setting-sources', 'project,local',
    ...(settings ? ['--settings', settings] : []),
    ...(readOnly ? ['--permission-mode', 'plan'] : ['--dangerously-skip-permissions']), ...(thread ? ['--resume', thread] : [])];
}
// ADR-0615: leaving the user settings out also left out their token rules (30.12.2026: DesignSync in two subagent
// chats); the deny list, skill overrides and the skill description cut come back as flag settings, which
// `--setting-sources` does not filter (measured 31.12.2026: DesignSync and Workflow left the tool list).
export function tokenSettings(claudeDir: string, root?: string) {
  const file = join(claudeDir, 'settings.json');
  if (!existsSync(file)) return null;
  let user: any;
  try { user = JSON.parse(readFileSync(file, 'utf8')); } catch (error) {
    if (root) log(root, {event: 'token_settings_failed', file, error: error instanceof Error ? error.message : String(error)});
    return null;
  }
  const out: Record<string, unknown> = {};
  if (Array.isArray(user?.permissions?.deny) && user.permissions.deny.length) out.permissions = {deny: user.permissions.deny};
  if (user?.skillOverrides && typeof user.skillOverrides === 'object' && !Array.isArray(user.skillOverrides)) out.skillOverrides = user.skillOverrides;
  if (typeof user?.skillListingMaxDescChars === 'number') out.skillListingMaxDescChars = user.skillListingMaxDescChars;
  return Object.keys(out).length ? JSON.stringify(out) : null;
}
// The launcher is a PowerShell script on Windows.
const cursorCommand = (command: string, args: string[]): [string, string[]] => /\.ps1$/i.test(command)
  ? ['powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', command, ...args]] : [command, args];

// Cursor runs started together all rename ~/.cursor/cli-config.json at once and Windows refuses the loser
// with EPERM before any work (8 of 8 such failures, 15-19.12.2026, came from parallel starts). The loser
// starts again after a random wait, at most twice.
export const CURSOR_RACE = /EPERM[^\n]*cli-config\.json/;
async function runCursor(command: string, args: string[], prompt: string, cwd: string, timeout: number) {
  for (let left = 2; ; left--) {
    const ran = await runProcess(...cursorCommand(command, args), prompt, cwd, timeout, childEnv('cursor'));
    if (!left || !CURSOR_RACE.test(ran.stderr + ran.stdout)) return ran;
    await new Promise(wake => setTimeout(wake, 1000 + Math.random() * 4000));
  }
}

async function attempt(provider: Provider, level: Level, prompt: string, cwd: string, readOnly: boolean, thread: string | null, timeout: number, root?: string, allowed?: unknown): Promise<Attempt> {
  const command = binary(provider);
  const t0 = Date.now();
  if (!command) return {ok: false, answer: '', error: CLI_NAME[provider] + ' CLI not found', thread: null, usage: null, seconds: 0};
  const state = root ? readState(root) : {on: {}, paused: {}, limits: {}, threads: {}, running: {}};
  const tier = pickTier(state, level, provider, allowed) ?? tierFor(state, level, provider);
  const ran = provider === 'gpt'
    ? await runProcess(command, codexArgs(tier.model, tier.effort ?? 'medium', readOnly, thread), prompt, cwd, timeout, childEnv('gpt'))
    : provider === 'gemini' ? await runProcess(command, agyArgs(tier.model, readOnly, thread, prompt, timeout), '', cwd, timeout + 10_000, childEnv('gemini'))
    : provider === 'claude' ? await runProcess(command, claudeArgs(tier.model, tier.effort, readOnly, thread, tokenSettings(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), root)), prompt, cwd, timeout, childEnv('claude'))
    : await runCursor(command, cursorArgs(tier.model, readOnly, thread, cwd), prompt, cwd, timeout);
  const parsed = provider === 'gpt' ? parseCodex(ran.stdout) : provider === 'gemini' ? parseAgy(ran.stdout) : parseCursor(ran.stdout);
  const failed = ran.error || ran.code !== 0 || parsed.error || !parsed.answer;
  const error = failed ? [ran.error, parsed.error, ran.code !== 0 ? 'exit ' + ran.code : '', ran.stderr.trim().slice(-1500)].filter(Boolean).join('\n') || 'no answer' : '';
  return {ok: !failed, answer: parsed.answer, error, thread: parsed.thread, usage: parsed.usage, seconds: Math.round((Date.now() - t0) / 100) / 10};
}

export type RunOptions = {level: string; task: string; provider?: string; continue?: boolean; thread?: string; readOnly?: boolean; timeout?: number; now?: () => number;
  // ADR-0477: the done check Orkestra runs on the result, the paths the run may change, protected paths it
  // may change, and the second provider's review (default: from level complex up).
  check?: string; paths?: string[]; allow?: string[]; review?: boolean;
  // Tests replace the CLI call.
  attempt?: typeof attempt;
  allowed?: unknown};

export const runsDir = (root: string) => join(root, 'state', 'delegate', 'runs');
const worksDir = (root: string) => join(root, 'state', 'delegate', 'work');
// A run's record is kept this long for `delegate apply` and for reading its full answer.
export const KEEP_MS = 7 * 86400_000;
// What the orchestrating chat gets of a writing run's own words; a read-only run's answer is its result.
export const SUMMARY_CHARS = 1200;
const REVIEW_DIFF_CHARS = 80_000;
const clip = (text: string, size: number) => text.length > size ? '…(clipped)\n' + text.slice(-size) : text;

function prune(root: string, now: number) {
  for (const dir of [runsDir(root), worksDir(root)]) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      try { if (now - statSync(join(dir, name)).mtimeMs > KEEP_MS) rmSync(join(dir, name), {recursive: true, force: true}); } catch { /* in use */ }
    }
  }
}

export async function runDelegate(root: string, cwd: string, options: RunOptions) {
  const level = options.level as Level;
  if (!LEVELS.includes(level)) throw new Error('--level ' + LEVELS.join('|'));
  if (!options.task?.trim()) throw new Error('--task TEXT required');
  if (options.provider && !PROVIDERS.includes(options.provider as Provider)) throw new Error('--provider ' + PROVIDERS.join('|'));
  // `--thread PROVIDER:ID` from an earlier result continues that conversation, on its own provider.
  const named = options.thread ? /^(gpt|gemini|cursor|claude):(.+)$/.exec(options.thread) : null;
  if (options.thread && !named) throw new Error('--thread gpt:ID|gemini:ID|cursor:ID|claude:ID');
  const now = options.now ?? Date.now, started = now(), workspace = resolve(cwd), readOnly = !!options.readOnly;
  // The wall clock includes checks and isolation. A fixed clock still has the sequential CLI durations.
  let attemptSeconds = 0;
  const call: typeof attempt = async (...args) => {
    const result = await (options.attempt ?? attempt)(...args);
    attemptSeconds += result.seconds;
    return result;
  };
  const elapsed = () => Math.round(Math.max((now() - started) / 1000, attemptSeconds) * 10) / 10;
  let state = readState(root);
  // Figures older than STALE_MS are read again before the choice.
  const stale = enabled(state).filter(p => !state.limits[p] || now() - Date.parse(state.limits[p]!.at) > STALE_MS);
  state = stale.length && !options.attempt ? refresh(root, now(), stale) : changeState(root, s => settle(s, now()));
  const order = choose(state, (named?.[1] ?? options.provider) as Provider | undefined);
  const allowed = options.allowed ?? allowedModels(root, workspace);
  const tried: {provider: Provider; reason: string}[] = [];
  const id = new Date(now()).toISOString().replace(/\D/g, '').slice(0, 14) + '-' + process.pid.toString(36) + Math.random().toString(36).slice(2, 6);
  try { prune(root, now()); } catch { /* housekeeping */ }
  // A writing run works in its own worktree (ADR-0477); outside git it works in place, unchecked at the border.
  const iso = order.length && !readOnly ? isolate(workspace, join(worksDir(root), id)) : null;
  const workdir = iso?.workdir ?? workspace;
  const prompt = brief(root, workdir, options.task, level, readOnly, options.check);
  let ran = false;
  try {
    for (const provider of order) {
      // The quota left after the runs in flight must hold this level (ADR-0486); else the next provider, then Claude.
      const short = shortfall(readState(root), provider, level, now());
      if (short) { tried.push({provider, reason: short}); continue; }
      const tier = pickTier(state, level, provider, allowed);
      if (!tier) { tried.push({provider, reason: 'no model of this provider in allowed_models'}); continue; }
      changeState(root, s => { s.running[id] = {provider, level, at: new Date(now()).toISOString(), pid: process.pid, workdir}; });
      // A run stopped by hand leaves this `start` without its `run` (ADR-0522).
      log(root, {event: 'start', id, provider, level, pid: process.pid, workdir}, now());
      ran = true;
      const known = options.continue ? state.threads[workspace]?.[provider] : undefined;
      const thread = named ? (named[1] === provider ? named[2] : null) : known && now() - Date.parse(known.at) < THREAD_MS ? known.id : null;
      const result = await call(provider, level, prompt, workdir, readOnly, thread, options.timeout ?? LEVEL_TIMEOUT_MS[level], root, allowed);
      const model = modelName(tier);
      // `session`: the Claude Code chat that ran it, whose status band sums the run's tokens.
      log(root, {event: 'run', id, provider, model, level, ok: result.ok, seconds: result.seconds, usage: result.usage, thread: result.thread, continued: !!thread,
        session: process.env.CLAUDE_CODE_SESSION_ID ?? null,
        ...(result.ok ? {} : {error: result.error.slice(0, 1500)})}, now());
      if (!result.ok) {
        if (QUOTA.test(result.error)) {
          // Out of quota: paused until its window resets, and the next provider takes the work.
          let limits: Limits | null = null;
          try { limits = options.attempt ? null : readLimits(provider, now()); } catch { limits = null; }
          const until = spent(limits ?? undefined, now()) ?? nextReset(limits, now()) ?? new Date(now() + RETRY_MS).toISOString();
          changeState(root, s => { if (limits) s.limits[provider] = limits; s.paused[provider] = {until, reason: 'quota: ' + result.error.split('\n')[0].slice(0, 160)}; });
          log(root, {event: 'paused', provider, until}, now());
          tried.push({provider, reason: 'quota, paused until ' + until});
        } else tried.push({provider, reason: result.error.split('\n').find(Boolean)?.slice(0, 300) ?? 'failed'});
        if (iso) reset(iso);
        continue;
      }
      changeState(root, s => { (s.threads[workspace] ??= {})[provider] = {id: result.thread ?? '', at: new Date(now()).toISOString()}; });
      if (!options.attempt) refreshInBackground(root, [provider]);
      return await finish(root, workspace, workdir, iso, id, provider, model, level, result, call, {...options, allowed}, tried, now, elapsed);
    }
  } finally {
    if (iso) cleanup(iso);
    if (ran) changeState(root, s => { delete s.running[id]; });
  }
  const claude = (pickTier({...state, models: undefined}, level, 'claude', allowed) ?? TIERS[level].claude) as {model: string; effort: string};
  const seconds = ran ? elapsed() : undefined;
  log(root, {event: 'fallback', id, level, tried, seconds}, now());
  return {status: 'fallback', provider: 'claude', fallback: true, level, agent: claude, tried, seconds,
    note: (ran ? 'No external provider finished the task. ' : 'No external provider is on or has quota left for this level. ')
      + 'Run it with the Agent tool: model "' + claude.model + '", effort "' + claude.effort + '".'};
}

// After the agent's answer: the done check (with one repair turn in the same conversation), the border gates,
// the second provider's review, then the patch goes into the workspace. The chat gets a short record; the
// full answer, patch, check output and review stay in the run's folder.
async function finish(root: string, workspace: string, workdir: string, iso: Isolation | null, id: string, provider: Provider, model: string, level: Level,
  first: Attempt, call: typeof attempt, options: RunOptions, tried: {provider: Provider; reason: string}[], now: () => number, elapsed: () => number) {
  const readOnly = !!options.readOnly, record = join(runsDir(root), id);
  let result = first, check: Check | null = null, repaired = false;
  if (options.check?.trim() && !readOnly) {
    check = await runCheck(options.check, workdir);
    if (!check.ok && result.thread) {
      const again = await call(provider, level, 'The orchestrator ran `' + options.check + '` and it failed:\n' + check.tail
        + '\nFix the cause in the workspace, then end with at most 5 short lines as before.', workdir, false, result.thread, options.timeout ?? LEVEL_TIMEOUT_MS[level], root, options.allowed);
      log(root, {event: 'repair', id, provider, ok: again.ok, seconds: again.seconds, usage: again.usage}, now());
      if (again.ok) { result = {...again, thread: again.thread ?? result.thread}; repaired = true; check = await runCheck(options.check, workdir); }
    }
  }
  const diff = iso ? collect(iso) : {patch: '', files: []};
  const violations = iso ? gate(diff.patch, diff.files, {paths: options.paths, allow: options.allow}) : [];
  // Only critical patches require a clean review when one was requested.
  let review: {by: string; findings: string[]} | {skipped: string} | null = null;
  const wantReview = options.review ?? LEVELS.indexOf(level) >= LEVELS.indexOf('complex');
  if (wantReview && diff.patch && !violations.length && (!check || check.ok)) {
    const state = readState(root);
    const other = choose(state).find(p => p !== provider && pickTier(state, level, p, options.allowed));
    if (!other) review = {skipped: 'no second provider'};
    else {
      const ask = 'Review this change, made for the task below. Reply `OK` if you find no defect; else list at most 5 defects, one line each: `file:line: problem`. No praise, no style remarks.\n## Task\n'
        + options.task + '\n## Diff\n' + clip(diff.patch, REVIEW_DIFF_CHARS);
      const read = await call(other, level, ask, workdir, true, null, options.timeout ?? LEVEL_TIMEOUT_MS[level], root, options.allowed);
      log(root, {event: 'review', id, provider: other, ok: read.ok, seconds: read.seconds, usage: read.usage}, now());
      const findings = read.answer.split('\n').map(line => line.trim()).filter(line => line && !/^`?OK`?\.?$/i.test(line)).slice(0, 5).map(line => line.slice(0, 240));
      review = read.ok && read.answer.trim() ? {by: LABEL[other], findings} : {skipped: LABEL[other] + ' failed'};
      keep(record, {'review.md': read.answer});
    }
  }
  if (level === 'critical' && diff.patch.trim()) {
    if (!check) violations.push('critical change requires --check');
    if (review && 'skipped' in review) violations.push('critical review unavailable: ' + review.skipped);
    else if (review?.findings.length) violations.push('critical review has findings');
  }
  let status: string, applyError = '';
  if (readOnly) status = 'answered';
  else if (!iso) status = 'changed_in_place';
  else if (violations.length) status = 'held';
  else if (check && !check.ok) status = 'check_failed';
  else if (!diff.patch.trim()) status = 'no_change';
  else { const applied = apply(iso.repo, diff.patch); status = applied.ok ? 'applied' : 'conflict'; applyError = applied.error; }
  const verified = status === 'applied' && check?.ok === true && (!wantReview || (review !== null && 'findings' in review && !review.findings.length));
  const seconds = elapsed();
  keep(record, {'answer.md': result.answer, 'patch.diff': diff.patch, 'check.txt': check ? check.command + '\nexit ' + check.exit + '\n' + check.tail : '',
    'run.json': JSON.stringify({id, workspace, repo: iso?.repo ?? null, provider, model, level, status, verified, violations, task: options.task}, null, 2)});
  const files = diff.files.map(f => f.path + (f.added === null ? ' (binary)' : ' +' + f.added + ' -' + f.removed));
  // The work state keeps a line of what the run did, so a handoff carries it.
  try {
    noteResults(root, workspace, ['delegate ' + LABEL[provider] + ' (' + model + ', ' + seconds + ' s, ' + status + '): ' + options.task.split('\n')[0].slice(0, 120)
      + (files.length ? '; ' + diff.files.slice(0, 5).map(f => f.path).join(', ') + (files.length > 5 ? ' +' + (files.length - 5) : '') : '')], now(), chatChain(root, process.env.CLAUDE_CODE_SESSION_ID));
  } catch { /* the work state is a convenience; the result still goes back */ }
  const out = {
    status, verified, provider, model, level, seconds, ...(result.thread ? {thread: provider + ':' + result.thread} : {}),
    ...(readOnly ? {answer: clip(result.answer, ANSWER_CHARS)} : {summary: clip(result.answer.trim(), SUMMARY_CHARS)}),
    ...(files.length ? {files: files.slice(0, 20).concat(files.length > 20 ? ['+' + (files.length - 20) + ' more'] : [])} : {}),
    ...(check ? {check: {command: check.command, ok: check.ok, ...(repaired ? {repaired: true} : {}), ...(check.ok ? {} : {tail: check.tail.slice(-800)})}} : {}),
    ...(violations.length ? {violations} : {}), ...(review ? {review} : {}), ...(applyError ? {error: applyError} : {}),
    ...(tried.length ? {tried} : {}),
    ...(status === 'held' || status === 'check_failed' || status === 'conflict' ? {apply: 'orkestra delegate apply ' + id} : {}),
    record,
    ...(status === 'applied' && !check ? {note: 'No --check was given: nothing verified this change.'} : {}),
    ...(status === 'changed_in_place' ? {note: 'Not a git workspace: the run changed files in place, unchecked at the border.'} : {}),
  };
  log(root, {event: 'result', id, provider, status, verified, seconds, files: diff.files.length, check: check?.ok ?? null, repaired, findings: review && 'findings' in review ? review.findings.length : null,
    violations: violations.length, return_chars: JSON.stringify(out).length}, now());
  return out;
}

// `delegate apply ID`: a held, failed or conflicting run's patch, applied by the user's choice.
export function applyRun(root: string, id: string) {
  if (!/^[\w-]+$/.test(id)) throw new Error('delegate apply RUN_ID');
  const record = join(runsDir(root), id);
  if (!existsSync(join(record, 'run.json'))) throw new Error('no run ' + id + ' (records are kept ' + KEEP_MS / 86400_000 + ' days)');
  const run = JSON.parse(readFileSync(join(record, 'run.json'), 'utf8'));
  if (!run.repo) throw new Error('run ' + id + ' changed its workspace in place; nothing to apply');
  const patch = existsSync(join(record, 'patch.diff')) ? readFileSync(join(record, 'patch.diff'), 'utf8') : '';
  const applied = apply(run.repo, patch);
  log(root, {event: 'apply', id, ok: applied.ok});
  return {id, applied: applied.ok, ...(applied.ok ? {} : {error: applied.error})};
}

// `delegate report [--days N]`: what the runs did, for the keep-or-remove rule (docs/token-deneyleri.md).
export function report(root: string, days = 7, now = Date.now()) {
  const since = now - days * 86400_000;
  const entries = existsSync(logFile(root)) ? readFileSync(logFile(root), 'utf8').split('\n').filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return null; } })
    .filter(e => e && Date.parse(e.at) >= since) : [];
  const count = (pick: (e: any) => boolean) => entries.filter(pick).length;
  const results = entries.filter(e => e.event === 'result');
  const applied = results.filter(r => r.status === 'applied');
  const attempts = entries.filter(e => ['run', 'repair', 'review'].includes(e.event));
  // Older logs only have attempt durations. Prefer one wall time per job when recorded.
  const durations = new Map<string, number>();
  for (const e of attempts) {
    if (!Number.isFinite(e.seconds) || (!e.id && e.event !== 'run')) continue;
    durations.set(e.id ?? e, (durations.get(e.id) ?? 0) + e.seconds);
  }
  for (const e of entries)
    if ((e.event === 'result' || e.event === 'fallback') && e.id && Number.isFinite(e.seconds)) durations.set(e.id, e.seconds);
  // A subtotal is not a price estimate. Keep the missing count even when some calls reported zero.
  const subtotal = (pick: (e: any) => number | undefined) => {
    const known = attempts.map(pick).filter((n): n is number => Number.isFinite(n) && n! >= 0);
    return {known_sum: known.length ? known.reduce((sum, n) => sum + n, 0) : null, unknown_attempts: attempts.length - known.length};
  };
  const median = (xs: number[]) => xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] : null;
  const statuses: Record<string, number> = {};
  for (const r of results) statuses[r.status] = (statuses[r.status] ?? 0) + 1;
  return {days, runs: Object.fromEntries(PROVIDERS.map(p => [p, {ok: count(e => e.event === 'run' && e.provider === p && e.ok), failed: count(e => e.event === 'run' && e.provider === p && !e.ok)}])),
    fallbacks: count(e => e.event === 'fallback'), routed: count(e => e.event === 'routed'), claude_exemptions: count(e => e.event === 'claude_exemption'), statuses,
    applied: new Set([...applied, ...entries.filter(e => e.event === 'apply' && e.ok)].map(e => e.id ?? e)).size,
    verified: applied.filter(r => r.verified ?? (r.check === true && !r.findings)).length,
    check: {given: results.filter(r => r.check !== null && r.check !== undefined).length, passed: results.filter(r => r.check === true).length, repaired: results.filter(r => r.repaired).length},
    reviews: {done: results.filter(r => r.findings !== null && r.findings !== undefined).length, with_findings: results.filter(r => r.findings > 0).length},
    median_seconds: median([...durations.values()]),
    usage: {attempts: attempts.length,
      input_tokens: subtotal(e => e.usage?.input_tokens ?? e.usage?.inputTokens ?? e.usage?.input),
      output_tokens: subtotal(e => e.usage?.output_tokens ?? e.usage?.outputTokens ?? e.usage?.output),
      total_tokens: subtotal(e => e.usage?.total_tokens ?? e.usage?.totalTokens),
      cost_usd: subtotal(e => e.usage?.cost_usd ?? e.usage?.total_cost_usd ?? e.cost_usd ?? e.total_cost_usd)},
    median_return_chars: median(results.map(r => r.return_chars).filter(Number.isFinite)),
    // Subagent calls the hook gave to the router, per day: a drop to zero shows up here (ADR-0556).
    routed_by_day: entries.filter(e => e.event === 'routed').reduce((days: Record<string, number>, e) => { days[e.at.slice(0, 10)] = (days[e.at.slice(0, 10)] ?? 0) + 1; return days; }, {}),
    pairs: scorecard(entries)};
}

// The weekly scorecard per level and provider (ADR-0560): how often the work passed at the first try, the
// failures that were not the model's, time and tokens. A pair with enough runs that does badly gets a
// suggestion; the change stays the user's (K-23).
export const CARD_MIN_RUNS = 20, CARD_MIN_FIRST_PASS = 0.7;
const NOT_MODEL = new RegExp(QUOTA.source + '|' + CURSOR_RACE.source + '|CLI not found', 'i');
const tokens = (u: any) => u ? (u.input_tokens ?? u.inputTokens ?? 0) + (u.output_tokens ?? u.outputTokens ?? 0) : null;
export function scorecard(entries: any[]) {
  const median = (xs: number[]) => xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] : null;
  const resultOf = new Map(entries.filter(e => e.event === 'result').map(e => [e.id, e]));
  const pairs = new Map<string, any[]>();
  for (const e of entries) if (e.event === 'run' && e.level) pairs.set(e.level + '/' + e.provider, [...(pairs.get(e.level + '/' + e.provider) ?? []), e]);
  return [...pairs].sort(([a], [b]) => a.localeCompare(b)).map(([pair, runs]) => {
    const [level, provider] = pair.split('/') as [Level, Provider];
    const done = runs.map(r => resultOf.get(r.id)).filter(r => r && r.provider === provider);
    const firstPass = done.filter(r => ['applied', 'answered', 'no_change'].includes(r.status) && !r.repaired).length;
    const notModel = runs.filter(r => !r.ok && NOT_MODEL.test(r.error ?? '')).length;
    const counted = runs.length - notModel, rate = counted ? Math.round(firstPass / counted * 100) / 100 : null;
    const stronger = LEVELS[LEVELS.indexOf(level) + 1];
    return {level, provider, runs: runs.length, not_model_failures: notModel, first_pass: rate,
      median_seconds: median(runs.filter(r => r.ok).map(r => r.seconds)), median_tokens: median(runs.map(r => tokens(r.usage)).filter((t): t is number => t !== null)),
      ...(counted >= CARD_MIN_RUNS && rate !== null && rate < CARD_MIN_FIRST_PASS ? {suggest: stronger
        ? 'orkestra delegate model --level ' + level + ' --provider ' + provider + ' --model ' + TIERS[stronger][provider].model
          + ('effort' in TIERS[stronger][provider] ? ' --effort ' + (TIERS[stronger][provider] as {effort: string}).effort : '')
        : 'no stronger level: read the failed runs'} : {})};
  });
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
// Runs in flight with their age and, for a writing run in its own worktree, minutes since its last file
// change (ADR-0522); an empty answer alone does not tell a working run from a stuck one.
export function runningView(root: string, state: DelegateState, now: number) {
  const minutes = (ms: number) => Math.round((now - ms) / 6000) / 10;
  return Object.entries(state.running).map(([id, run]) => {
    let lastWrite: number | null = null;
    if (run.workdir && resolve(run.workdir).startsWith(resolve(worksDir(root)))) {
      const changed = spawnSync('git', ['-C', run.workdir, 'ls-files', '-m', '-o', '--exclude-standard', '-z'], {encoding: 'utf8', windowsHide: true, timeout: 10_000});
      for (const file of (changed.stdout ?? '').split('\0').filter(Boolean))
        try { lastWrite = Math.max(lastWrite ?? 0, statSync(join(run.workdir, file)).mtimeMs); } catch { /* removed meanwhile */ }
    }
    return {id, provider: run.provider, level: run.level, minutes: minutes(Date.parse(run.at)), pid: run.pid ?? null,
      last_write_minutes: lastWrite === null ? null : minutes(lastWrite)};
  });
}

export const USAGE = 'delegate status [--refresh] | delegate on|off [gpt|gemini|cursor|claude] | delegate order PROVIDER,PROVIDER,...|default | delegate model --level LEVEL --provider PROVIDER --model MODEL|default [--effort EFFORT] | delegate run --level LEVEL --task TEXT [--check COMMAND] [--paths A,B] [--allow PATH] [--review | --no-review] [--provider gpt|gemini|cursor|claude] [--continue | --thread gpt:ID|gemini:ID|cursor:ID|claude:ID] [--read-only] | delegate apply RUN_ID | delegate report [--days N]';
export async function delegateCommand(root: string, cwd: string, action: string | undefined, target: string | undefined, options: Omit<RunOptions, 'level' | 'task'> & {level?: string; task?: string; refresh?: boolean; days?: number; model?: string; effort?: string}) {
  const now = Date.now();
  if (action === 'order') {
    // ADR-0532: the user's order; `default` goes back to PRIORITY.
    const list = target === 'default' ? [] : (target ?? '').split(',').map(p => p.trim()).filter(Boolean);
    if (target !== 'default' && (!list.length || list.some(p => !PROVIDERS.includes(p as Provider)) || new Set(list).size !== list.length))
      throw new Error('delegate order ' + PROVIDERS.join(',') + ' (any order, each once) | default');
    const state = changeState(root, s => { if (list.length) s.order = list as Provider[]; else delete s.order; });
    log(root, {event: 'order', order: orderOf(state)}, now);
    return {order: orderOf(state)};
  }
  if (action === 'model') {
    // ADR-0532: a level's model on a provider; `--model default` goes back to TIERS.
    const level = options.level as Level, provider = options.provider as Provider;
    if (target || !LEVELS.includes(level) || !PROVIDERS.includes(provider) || !options.model?.trim())
      throw new Error('delegate model --level ' + LEVELS.join('|') + ' --provider ' + PROVIDERS.join('|') + ' --model MODEL|default [--effort EFFORT]');
    const state = changeState(root, s => {
      const levels = s.models ??= {};
      if (options.model === 'default') { delete levels[level]?.[provider]; if (levels[level] && !Object.keys(levels[level]!).length) delete levels[level]; }
      else (levels[level] ??= {})[provider] = {model: options.model!.trim(), ...(options.effort ? {effort: options.effort} : {})};
      if (!Object.keys(levels).length) delete s.models;
    });
    log(root, {event: 'model', level, provider, model: options.model, effort: options.effort ?? null}, now);
    return {level, provider, ...tierFor(state, level, provider)};
  }
  if (action === 'run') {
    if (target) throw new Error('excess arguments');
    return runDelegate(root, cwd, {...options, level: options.level ?? '', task: options.task ?? ''});
  }
  if (action === 'apply') return applyRun(root, target ?? '');
  if (action === 'report') {
    if (target) throw new Error('excess arguments');
    return report(root, options.days ?? 7, now);
  }
  if (action === 'status') {
    if (target && !PROVIDERS.includes(target as Provider)) throw new Error('delegate status [' + PROVIDERS.join('|') + '] [--refresh]');
    const state = options.refresh ? refresh(root, now, target ? [target as Provider] : undefined) : changeState(root, s => settle(s, now));
    const allowed = allowedModels(root, cwd);
    return {providers: view(state, now), order: orderOf(state), models: Object.fromEntries(LEVELS.map(level => [level, Object.fromEntries(PROVIDERS.map(p => { const tier = pickTier(state, level, p, allowed); return [p, tier ? modelName(tier) : 'none in allowed_models']; }))])),
      running: runningView(root, state, now), fallback: 'claude', log: logFile(root)};
  }
  if (action === 'on' || action === 'off') {
    if (target && !PROVIDERS.includes(target as Provider)) throw new Error('delegate on|off [' + PROVIDERS.join('|') + ']');
    // ADR-0532: a bare `on` keeps Claude Code off: in a Claude Code chat it is the fallback already; it is turned on by name.
    const chosen = target ? [target as Provider] : action === 'on' ? PROVIDERS.filter(p => p !== 'claude') : [...PROVIDERS];
    const missing = action === 'on' ? chosen.filter(p => !binary(p)) : [];
    if (missing.length && target) throw new Error(CLI_NAME[missing[0]] + ' CLI not found; install it first');
    const switched = action === 'on' ? chosen.filter(p => !missing.includes(p)) : chosen;
    changeState(root, s => { for (const p of switched) { s.on[p] = action === 'on'; if (action === 'on') delete s.paused[p]; } settle(s, now); });
    log(root, {event: action, providers: switched}, now);
    if (action === 'on') refreshInBackground(root);
    return {action, providers: switched, ...(missing.length ? {not_installed: missing} : {}),
      note: action === 'on' ? 'Counts from the next chat; a provider that runs out of quota pauses itself until its window resets.' : 'External subagents off for these providers; work goes to Claude subagents.'};
  }
  throw new Error(USAGE);
}
