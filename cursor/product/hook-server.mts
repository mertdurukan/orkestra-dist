#!/usr/bin/env node
// Persistent local endpoint for Claude Code hooks (ADR-0353). One Node process per device keeps
// the code loaded and each project's SQLite store open, so a tool call costs one loopback request
// instead of a Node start-up. It listens on 127.0.0.1 only, refuses browser requests (Origin
// header) and anything that is not JSON. Decisions are the ones hooks.mts makes; an internal error
// before a tool runs is a deny, as in the command hook.
import {createServer, request, type IncomingMessage, type ServerResponse} from 'node:http';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {appendFileSync, closeSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {rootPath, type Store} from './state.mts';
import {openSuccessor} from './successor.mts';
import {isMain} from './fsutil.mts';
// hooks.mts is loaded only by serve(): the command hook imports this module (ensure) while its own
// top-level await is still running, so a static import back into hooks.mts would deadlock.
type Hooks = typeof import('./hooks.mts');

export const DEFAULT_PORT = 47821;
export const SERVICE = 'orkestra-hooks';
// Events served over HTTP. Claude Code runs SessionStart only as a command hook; its background
// command (`session-start`, ADR-0373) makes sure the server runs and forwards the event here.
export const HTTP_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'Stop', 'PreCompact', 'SessionEnd'];
// The session's CLAUDE_CODE_ENTRYPOINT; Claude Code fills it from the session's own environment.
export const ENTRY_HEADER = 'x-orkestra-entry';
const ENTRY_VALUE = /^[A-Za-z0-9_.-]{1,64}$/;
// No idle shutdown (ADR-0370 P5): a server that closed while a session sat idle would block that
// session's tools until something starts it again.
export const IDLE_MS: number | null = null;
// Supervisor (ADR-0375): `serve` keeps a worker process running and starts it again after a crash, so
// open sessions recover without a new session. A worker that lost the port to another instance exits
// with PORT_TAKEN, one that released the port to a newer build exits RELEASED; the supervisor stops on
// both. The worker ends when its supervisor's pipe closes.
export const PORT_TAKEN = 3;
export const RELEASED = 4;
export const RESPAWN = {firstMs: 500, maxMs: 30000, stableMs: 60000};
// Port release (ADR-0385, renamed ADR-0388): how long a new worker keeps trying for the port while the
// old server releases it, and how long the old server lets requests in flight finish.
export const PORT_RELEASE = {waitMs: 8000, retryMs: 50, drainMs: 3000};
// The service name before ADR-0382. Such a server is always an older build: it is replaced, never kept.
const LEGACY_SERVICES = ['agenchestra-hooks'];
const SUPERVISOR_ENV = 'ORKESTRA_HOOK_SUPERVISOR';
const LOG_MAX = 1 << 20;
const HERE = dirname(fileURLToPath(import.meta.url));
const MAX_BODY = 1 << 20;

// `version` changes whenever the shipped code changes; `built` (newest file time) orders two builds.
// Sessions of one device run different plugin copies at once (Claude Code keeps one cached copy per
// install), so "different" must not mean "replace": the newer build serves everyone (ADR-0385).
export type Identity = {version: string; built: number};
export function codeIdentity(dir = HERE): Identity {
  const hash = createHash('sha256');
  let built = 0;
  for (const name of readdirSync(dir).filter(name => name.endsWith('.mts') && !name.endsWith('.test.mts')).sort()) {
    const info = statSync(join(dir, name));
    hash.update(`${name}:${info.size}:${info.mtimeMs}\n`);
    built = Math.max(built, Math.floor(info.mtimeMs));
  }
  return {version: hash.digest('hex').slice(0, 16), built};
}
export const codeVersion = (dir = HERE) => codeIdentity(dir).version;

// What a caller (code `self` for data root `root`) does about the server that answered `current`:
// `ours` same build and root; `keep` a newer build (it serves this session too); `replace` an older
// build, any build for another root, or the pre-ADR-0382 service; `foreign` another program.
// Two builds always order the same way, so two callers never take the port from each other in turn.
export type Verdict = 'down' | 'ours' | 'keep' | 'replace' | 'foreign';
export function judge(current: Health | null, self: Identity, root: string): Verdict {
  if (!current) return 'down';
  if (LEGACY_SERVICES.includes(current.service ?? '')) return 'replace';
  if (current.service !== SERVICE) return 'foreign';
  if (current.root !== root) return 'replace';   // it would answer from another data folder
  if (current.version === self.version) return 'ours';
  const built = Number(current.built) || 0;
  const newer = built !== self.built ? built > self.built : String(current.version) > self.version;
  return newer ? 'keep' : 'replace';
}

export function portFrom(env: NodeJS.ProcessEnv = process.env) {
  const port = Number(env.ORKESTRA_HOOK_PORT ?? DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('invalid hook port');
  return port;
}

// ADR-0577: Claude Code runs a call's hooks in parallel and the last one to finish decides `updatedInput`; RTK's
// rewrite (75 ms at most in 1,356 runs) replaced 85 of Orkestra's 500. A reply that rewrites the call waits for it.
// shortcut: a slower rewriting hook still wins, raise this when one appears.
const REWRITE_DELAY_MS = 250;

// ADR-0595: no kept-alive connection. While one session's call kept the loop busy, the idle limit of another's
// connection passed and Node reset it with a request already on it: the client blocked that tool call.
function reply(res: ServerResponse, status: number, body: string) {
  res.writeHead(status, {'content-type': 'application/json', 'cache-control': 'no-store', connection: 'close'});
  res.end(body);
}

// ADR-0603: the save at a session's end commits, pushes and rebases for up to minutes (a repository's own pre-push hook
// included). In this process every other session's tool call waited for it and was blocked at its 30 s limit
// (30.12.2026 14:17 UTC); the command hook does the same work in a process of its own, which outlives this server.
function endSession(root: string, input: Buffer) {
  return new Promise<void>(done => {
    const failed = (error: unknown) => { logLine(root, 'session end failed: ' + (error instanceof Error ? error.message : String(error))); done(); };
    let log: number | undefined;
    try {
      mkdirSync(join(root, 'state'), {recursive: true});
      log = openSync(join(root, 'state', 'hook-server.log'), 'a');
      const child = spawn(process.execPath, [join(HERE, 'hooks.mts'), 'claude-code', 'SessionEnd'],
        {detached: true, windowsHide: true, cwd: tmpdir(), stdio: ['pipe', 'ignore', log], env: {...process.env, ORKESTRA_HOME: root}});
      child.on('error', failed);
      child.on('exit', code => { if (code) logLine(root, `session end exit code=${code}`); done(); });
      child.stdin.on('error', failed);
      child.stdin.end(input);
    } catch (error) { failed(error); }
    finally { if (log !== undefined) closeSync(log); }
  });
}

export type Served = {port: number; version: string; close: () => Promise<void>};
// `replace` (the supervised worker): when the port is held by a server this build replaces, ask it
// to release the port and bind as soon as it lets go; the code is already loaded, so the gap is one retry.
// `onRelease` makes this server release its port to a newer build that asks for it, then calls back.
export async function serve(options: {root?: string; port?: number; idleMs?: number | null; dir?: string;
  replace?: boolean; onRelease?: () => void} = {}): Promise<Served> {
  const {handle, render}: Hooks = await import('./hooks.mts');
  const root = options.root ?? rootPath();
  const self = codeIdentity(options.dir);
  const {version} = self;
  const stores = new Map<string, Store>();
  const idleMs = options.idleMs ?? IDLE_MS;
  let timer: NodeJS.Timeout | undefined, leaving = false;
  const describe = (): Health => ({service: SERVICE, version, built: self.built, root, pid: process.pid, ...supervisor()});
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    touch();
    // Browsers always send Origin on cross-site POST; a hook client never does.
    if (req.headers.origin !== undefined) return reply(res, 403, '{"error":"origin not allowed"}');
    if (req.method === 'GET' && req.url === '/health') return reply(res, 200, JSON.stringify(describe()));
    if (req.method === 'POST' && req.url === '/release' && options.onRelease) return releaseRequest(req, res);
    const match = /^\/hook\/claude-code\/([A-Za-z]+)$/.exec(req.url ?? '');
    if (req.method !== 'POST' || !match || !HTTP_EVENTS.includes(match[1])) return reply(res, 404, '{"error":"not found"}');
    if (!String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json'))
      return reply(res, 415, '{"error":"json required"}');
    const event = match[1];
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) { reply(res, 413, '{"error":"body too large"}'); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (res.writableEnded) return;
      if (event === 'SessionEnd') return void endSession(root, Buffer.concat(chunks)).then(() => reply(res, 200, '{}'));
      let body: string;
      try {
        const raw = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('hook input must be an object');
        const header = req.headers[ENTRY_HEADER];
        const entry = typeof header === 'string' && ENTRY_VALUE.test(header) ? header : undefined;
        body = render('claude-code', event, handle('claude-code', event, raw, {root, stores, entry, open: openSuccessor}));
      } catch (error) {
        const message = error instanceof Error ? error.message : 'failed';
        console.error('orkestra hook server: ' + message);
        body = render('claude-code', event, {decision: 'deny',
          reason: 'Orkestra hook could not evaluate policy (' + message + '); fix the configuration and retry.'});
      }
      if (event === 'PreToolUse' && body.includes('"updatedInput"')) setTimeout(() => reply(res, 200, body), REWRITE_DELAY_MS);
      else reply(res, 200, body || '{}');
    });
  });
  const closeStores = () => {
    for (const store of stores.values()) { try { store.close(); } catch { /* already closed */ } }
    stores.clear();
  };
  const close = () => new Promise<void>(done => {
    clearTimeout(timer);
    server.close(() => done());
    server.closeAllConnections();
    closeStores();
  });
  // A newer build asks for the port: stop listening at once (it binds on its next retry), let the
  // requests in flight finish, then leave. An equal or older caller is refused, so a stale session
  // cannot take the port back.
  function releaseRequest(req: IncomingMessage, res: ServerResponse) {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => { if (chunks.length < 16) chunks.push(chunk); });
    req.on('end', () => {
      let asker: Partial<Health> = {};
      try { asker = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* refused below */ }
      const valid = typeof asker.version === 'string' && typeof asker.built === 'number' && typeof asker.root === 'string';
      if (leaving || !valid || judge(describe(), {version: asker.version!, built: asker.built!}, asker.root!) !== 'replace')
        return reply(res, 409, '{"error":"not handing over"}');
      leaving = true;
      reply(res, 202, '{"released":true}');
      clearTimeout(timer);
      const force = setTimeout(() => server.closeAllConnections(), PORT_RELEASE.drainMs);
      server.close(() => { clearTimeout(force); closeStores(); options.onRelease!(); });
      server.closeIdleConnections();
    });
  }
  function touch() {
    clearTimeout(timer);
    if (idleMs === null) return;
    timer = setTimeout(() => { void close(); }, idleMs);
    timer.unref();
  }
  const port = options.port ?? DEFAULT_PORT;
  const listen = () => new Promise<void>((done, fail) => {
    server.once('error', fail);
    server.listen(port, '127.0.0.1', () => { server.off('error', fail); done(); });
  });
  const end = Date.now() + PORT_RELEASE.waitMs;
  let asked = false;
  for (;;) {
    try { await listen(); break; } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE' || !options.replace || Date.now() > end) throw error;
      const current = await health(port, 1000);
      // A server answering that this build does not replace (the same build won a concurrent start, or
      // a newer one runs) keeps the port; no answer while the port is held is an old server leaving.
      if (current && judge(current, self, root) !== 'replace') throw error;
      if (current && !asked) {
        asked = true;
        logLine(root, `port release from pid=${current.pid} version=${current.version} by version=${version}`);
        await handOver(port, current, {...self, root});
      }
      await new Promise(r => setTimeout(r, PORT_RELEASE.retryMs));
    }
  }
  touch();
  const address = server.address();
  return {port: typeof address === 'object' && address ? address.port : 0, version, close};
}

// Asks the server on the port to release it; a server from ADR-0385 to ADR-0387 answers on /handoff
// (renamed, ADR-0388), one from before ADR-0385 on neither, so it is stopped: its supervisor first,
// or that would start the old worker again.
async function handOver(port: number, current: Health, asker: Identity & {root: string}) {
  const ask = (path: string) => new Promise<number>(done => {
    const req = request({host: '127.0.0.1', port, path, method: 'POST', timeout: 2000,
      headers: {'content-type': 'application/json'}}, res => { res.resume(); done(res.statusCode ?? 0); });
    req.on('timeout', () => { req.destroy(); done(0); });
    req.on('error', () => done(0));
    req.end(JSON.stringify(asker));
  });
  let status = await ask('/release');
  if (status === 404) status = await ask('/handoff');
  // 202 hands over, 409 is already leaving or is not older after all: neither is stopped.
  if (status === 202 || status === 409) return;
  for (const pid of [current.supervisor, current.pid]) if (pid && pid !== process.pid) try { process.kill(pid); } catch { /* already gone */ }
}

function supervisor() {
  const pid = Number(process.env[SUPERVISOR_ENV]);
  return Number.isInteger(pid) && pid > 0 ? {supervisor: pid} : {};
}

export type Health = {service?: string; version?: string; built?: number; root?: string; pid?: number; supervisor?: number};
export function health(port: number, timeoutMs = 500): Promise<Health | null> {
  return new Promise(done => {
    const req = request({host: '127.0.0.1', port, path: '/health', method: 'GET', timeout: timeoutMs}, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => { try { done(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { done(null); } });
    });
    req.on('timeout', () => { req.destroy(); done(null); });
    req.on('error', () => done(null));
    req.end();
  });
}

async function until(check: () => Promise<boolean>, ms: number) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await check()) return true; await new Promise(r => setTimeout(r, 100)); }
  return check();
}

// Makes sure a server this session can use runs: it is up already when it is this build for this
// root, or a newer build (ADR-0385). Otherwise one caller per port starts a supervised server, which
// takes the port over from the old one itself (no gap of a stopped server and a starting one), while
// concurrent callers wait for it. Never touches a foreign service on the port.
// ORKESTRA_HOOK_SERVER=off disables it (tests, CI).
export async function ensure(port = portFrom(), root = rootPath(), dir = HERE) {
  if (process.env.ORKESTRA_HOOK_SERVER === 'off') return {running: false, started: false, reason: 'disabled'};
  const self = codeIdentity(dir);
  // A busy server can be slow to answer; a missed answer only costs a start that loses the port.
  const first = judge(await health(port, 1500), self, root);
  if (first === 'ours' || first === 'keep') return {running: true, started: false};
  if (first === 'foreign') return {running: false, started: false, reason: 'port used by another service'};
  const usable = async () => { const now = judge(await health(port, 300), self, root); return now === 'ours' || now === 'keep'; };
  const lock = startLock(port);
  if (!lock) return {running: await until(usable, PORT_RELEASE.waitMs + 4000), started: false};
  try {
    await launch(join(dir, 'hook-server.mts'), {...process.env, ORKESTRA_HOOK_PORT: String(port)}, root);
    return {running: await until(usable, PORT_RELEASE.waitMs + 4000), started: true};
  } finally { lock(); }
}

// Starts `serve` with the caller's environment, outside the caller's lifetime (ADR-0425). On Windows a
// child stays in its parent's job object, and Claude Code ends the session's job when the session
// closes: the supervisor and its worker died with it. Node cannot ask for CREATE_BREAKAWAY_FROM_JOB,
// so WMI (Win32_Process.Create) starts it: the WMI service is the parent, in no job of the session.
// WMI does not pass the environment, so it goes in a file `serve --env` reads and deletes. If WMI
// fails, the plain detached start still serves until the session closes; the failure is logged.
export async function launch(server: string, env: NodeJS.ProcessEnv, root = rootPath(env)) {
  const plain = () => spawn(process.execPath, [server, 'serve'], {detached: true, stdio: 'ignore', windowsHide: true, env}).unref();
  if (process.platform !== 'win32') return plain();
  const file = join(tmpdir(), `orkestra-hooks-${process.pid}-${Date.now()}.env.json`);
  writeFileSync(file, JSON.stringify(env), {mode: 0o600});
  const line = [process.execPath, server, 'serve', '--env', file].map(part => `"${part}"`).join(' ');
  const script = '$s = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ShowWindow = [uint16]0}; ' +
    '$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine = $env:ORKESTRA_LAUNCH; ' +
    'CurrentDirectory = $env:ORKESTRA_LAUNCH_DIR; ProcessStartupInformation = $s}; exit [int]$r.ReturnValue';
  const failure = await new Promise<string>(done => {
    const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true, env: {...process.env, ORKESTRA_LAUNCH: line, ORKESTRA_LAUNCH_DIR: dirname(server)}});
    let err = '';
    ps.stderr.on('data', chunk => { err += chunk; });
    ps.on('error', error => done(error.message));
    ps.on('exit', code => done(code === 0 ? '' : `code=${code} ${err.trim()}`));
  });
  if (!failure) return;
  logLine(root, `wmi start failed, starting inside the caller's job: ${failure}`);
  try { unlinkSync(file); } catch { /* serve may have read it */ }
  plain();
}

// `serve --env <file>`: takes the starter's environment over and deletes the file.
function adoptEnv(args: string[]) {
  const at = args.indexOf('--env');
  if (at < 0) return;
  const file = args[at + 1];
  const env = JSON.parse(readFileSync(file, 'utf8')) as NodeJS.ProcessEnv;
  unlinkSync(file);
  for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
  Object.assign(process.env, env);
}

// One start per port at a time: a file created exclusively; one left by a caller that died is taken
// over after START_LOCK_MS. Returns the release, or null when another caller is starting.
export const START_LOCK_MS = 20000;
export function startLock(port: number, dir = tmpdir()): (() => void) | null {
  const path = join(dir, `orkestra-hooks-${port}.start.lock`);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      closeSync(openSync(path, 'wx'));
      return () => { try { unlinkSync(path); } catch { /* already gone */ } };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return null;
      try { if (Date.now() - statSync(path).mtimeMs < START_LOCK_MS) return null; unlinkSync(path); } catch { /* raced */ }
    }
  }
  return null;
}

// Appends one line to `<root>/state/hook-server.log` (kept under 1 MiB, one older file); the log is
// the only trace of a crash, since the server has no console.
export function logLine(root: string, line: string) {
  try {
    const path = join(root, 'state', 'hook-server.log');
    mkdirSync(dirname(path), {recursive: true});
    try { if (statSync(path).size > LOG_MAX) renameSync(path, path + '.1'); } catch { /* new log */ }
    appendFileSync(path, new Date().toISOString() + ' ' + line + '\n');
  } catch { /* logging never stops the server */ }
}

export type Supervised = {stop: () => void; done: Promise<void>};
// Runs `hook-server.mts worker` and starts it again when it exits, waiting longer after each quick
// failure (a broken install must not spin); a worker that ran `stableMs` resets the wait.
export function supervise(options: {port: number; root?: string; respawn?: typeof RESPAWN; env?: NodeJS.ProcessEnv}): Supervised {
  const root = options.root ?? rootPath();
  const respawn = options.respawn ?? RESPAWN;
  const log = join(root, 'state', 'hook-server.log');
  let stopped = false, delay = respawn.firstMs, timer: NodeJS.Timeout | undefined;
  let child: ReturnType<typeof spawn> | undefined, finish!: () => void;
  const done = new Promise<void>(resolve => { finish = resolve; });
  const start = () => {
    if (stopped) return finish();
    logLine(root, 'worker start');
    const fd = openSync(log, 'a');
    const began = Date.now();
    child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'worker'], {stdio: ['pipe', fd, fd], windowsHide: true,
      env: {...(options.env ?? process.env), ORKESTRA_HOOK_PORT: String(options.port), [SUPERVISOR_ENV]: String(process.pid)}});
    closeSync(fd);
    child.on('exit', (code, signal) => {
      child = undefined;
      logLine(root, `worker exit code=${code} signal=${signal}`);
      if (stopped || code === PORT_TAKEN || code === RELEASED) { stopped = true; return finish(); }
      delay = Date.now() - began >= respawn.stableMs ? respawn.firstMs : delay;
      timer = setTimeout(start, delay);
      delay = Math.min(delay * 2, respawn.maxMs);
    });
  };
  mkdirSync(join(root, 'state'), {recursive: true});
  start();
  return {done, stop() {
    stopped = true;
    clearTimeout(timer);
    if (child) child.kill(); else finish();
  }};
}

// SessionStart as a background command hook (ADR-0373): the session's first answer no longer waits
// for a Node start. It (re)starts the server when needed and forwards the event with the session's
// entry point, so the server records model and entry; the output is not used (the first prompt
// carries the open task into the context).
export async function sessionStart(input: string, port = portFrom(), env: NodeJS.ProcessEnv = process.env) {
  const ensured = await ensure(port);
  if (!ensured.running) return {...ensured, forwarded: false};
  const entry = env.CLAUDE_CODE_ENTRYPOINT;
  const forwarded = await new Promise<boolean>(done => {
    const req = request({host: '127.0.0.1', port, path: '/hook/claude-code/SessionStart', method: 'POST', timeout: 10000,
      headers: {'content-type': 'application/json', ...(entry && ENTRY_VALUE.test(entry) ? {[ENTRY_HEADER]: entry} : {})}}, res => {
      res.resume();
      res.on('end', () => done(res.statusCode === 200));
    });
    req.on('timeout', () => { req.destroy(); done(false); });
    req.on('error', () => done(false));
    req.end(input || '{}');
  });
  return {...ensured, forwarded};
}

if (isMain(import.meta.url)) {
  const [command] = process.argv.slice(2);
  if (command === 'serve') {
    adoptEnv(process.argv.slice(3));
    // The supervisor logs its own start and end (ADR-0425): a start line with no end line means it was
    // terminated from outside (TerminateProcess, a closed job), which no handler can record.
    const root = rootPath();
    logLine(root, `supervisor start pid=${process.pid}`);
    const supervised = supervise({port: portFrom()});
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] as const) process.on(signal, () => {
      logLine(root, `supervisor signal ${signal}`);
      supervised.stop();
    });
    process.on('exit', code => logLine(root, `supervisor exit code=${code}`));
  } else if (command === 'worker') {
    // The supervisor's pipe closes when it ends (also when it is killed): the worker follows it.
    if (process.env[SUPERVISOR_ENV]) { for (const end of ['end', 'close']) process.stdin.on(end, () => process.exit(0)); process.stdin.resume(); }
    // Takes the port over from an older server; releases it to a newer one and ends (RELEASED).
    serve({port: portFrom(), replace: true, onRelease: () => process.exit(RELEASED)}).catch(error => {
      // Another instance won the port: nothing to do, and the supervisor stops too.
      if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') process.exit(PORT_TAKEN);
      console.error(error); process.exit(1);
    });
  } else if (command === 'ensure') {
    console.log(JSON.stringify(await ensure()));
  } else if (command === 'revive') {
    // Background command hook on prompt and turn end (ADR-0375): an open session brings a server that
    // went down back up; it prints nothing (async hook output is not used).
    try {
      const result = await ensure();
      if (!result.running) console.error('orkestra hook server: ' + (result.reason ?? 'not running'));
    } catch (error) { console.error('orkestra hook server: ' + (error instanceof Error ? error.message : 'start failed')); }
  } else if (command === 'session-start') {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    try {
      const result = await sessionStart(Buffer.concat(chunks).toString('utf8'));
      if (!result.running) console.error('orkestra hook server: ' + (result.reason ?? 'not running'));
    } catch (error) { console.error('orkestra hook server: ' + (error instanceof Error ? error.message : 'start failed')); }
    // ADR-0506: the session's setup on this machine (the `orkestra` command, model defaults, ...) on every start.
    let cwd: string | undefined;
    try { cwd = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}').cwd; } catch {}
    try { await (await import('./hooks.mts')).sessionSetup(cwd); }
    catch (error) { console.error('orkestra session setup: ' + (error instanceof Error ? error.message : 'failed')); }
  } else {
    console.error('usage: hook-server.mts serve|worker|ensure|revive|session-start');
    process.exitCode = 2;
  }
}
