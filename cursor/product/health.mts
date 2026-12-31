// `doctor --all`: one passed/failed list for the whole product — the doctor checks, every test suite
// a push needs (CLAUDE.md) and database reachability. A person reads it; a cheap model may run it.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { doctor } from './doctor.mts';
import { loadProfile, parse, resolveCredential } from './policy.mts';

type Item = {group: string; check: string; status: 'ok'|'warn'|'fail'; detail: string};
type Suite = {check: string; command: string; args: string[]};
const HERE = dirname(fileURLToPath(import.meta.url));
// macOS and most Linux ship only python3; Windows' installer names it python.
const python = process.platform === 'win32' ? 'python' : 'python3';

export const SUITES: Suite[] = [
  {check: 'birim testleri (npm test)', command: 'npm', args: ['test']},
  {check: 'hook sunucusu, kanıt, kimlik testleri', command: 'node',
    args: ['--test', 'hook-server.test.mts', 'no-proof.test.mts', 'credentials.test.mts']},
  {check: 'platform paketleri (Claude, Cursor, Antigravity)', command: python,
    args: ['-B', '-m', 'unittest', 'platforms.test_node_packages', 'platforms.test_platforms']},
  {check: 'kabul ve maliyet kapısı testleri', command: python,
    args: ['-B', '-m', 'unittest', 'discover', '-s', 'acceptance', '-p', 'test_*.py']},
];

// The last count line of node --test ("# pass 12", "# fail 1") or unittest ("Ran 40 tests", "FAILED (failures=2)").
export function suiteSummary(output: string) {
  const pick = (re: RegExp) => [...output.matchAll(re)].at(-1)?.[1];
  const pass = pick(/^[#ℹ] pass (\d+)/gm), fail = pick(/^[#ℹ] fail (\d+)/gm);   // TAP or spec reporter
  if (pass !== undefined) return `${pass} geçti, ${fail ?? 0} kaldı`;
  const ran = pick(/^Ran (\d+) tests?/gm), failed = output.match(/^FAILED \((.*)\)/m)?.[1];
  if (ran !== undefined) return failed ? `${ran} test, kalan: ${failed}` : `${ran} test geçti`;
  return 'sonuç satırı bulunamadı';
}

// What the runner prints about the failed tests (node's spec reporter or unittest), so a run whose output
// is gone afterwards (GitHub Actions) still names a flaky test and its error.
export function failedTests(output: string) {
  const at = output.search(/^(✖ failing tests:|={70})$/m);
  return at < 0 ? '' : '\n' + output.slice(at, at + 8000).trimEnd();
}

function runSuite(suite: Suite, cwd: string): Promise<Item> {
  return new Promise(done => {
    let output = '';
    const item = (status: Item['status'], detail: string): Item => ({group: 'testler', check: suite.check, status, detail});
    const command = suite.command === 'node' ? process.execPath : suite.command;
    // npm is a .cmd on Windows and needs a shell; the shell gets one command line (args are fixed above).
    const env = {...process.env, NO_COLOR: '1'};
    const child = suite.command === 'npm' ? spawn([command, ...suite.args].join(' '), {cwd, shell: true, env})
      : spawn(command, suite.args, {cwd, env});
    child.stdout.on('data', d => output += d);
    child.stderr.on('data', d => output += d);
    child.on('error', error => done(item('fail', `çalıştırılamadı: ${error.message}`)));
    child.on('close', code => done(code === 0 ? item('ok', suiteSummary(output))
      : item('fail', `${suiteSummary(output)}; ayrıntı için: ${[suite.command, ...suite.args].join(' ')}${failedTests(output)}`)));
  });
}

// The installed platform package carries the product without its tests: there the list says where they run.
export async function tests(suites: Suite[], code: string): Promise<Item[]> {
  if (!existsSync(join(code, 'package.json')) || !existsSync(join(code, 'platforms'))) return [{group: 'testler', check: 'test grupları',
    status: 'warn', detail: 'kurulu pakette test dosyası yok; orkestra kaynak klasöründe çalıştır: node cli.mts doctor --all'}];
  return Promise.all(suites.map(s => runSuite(s, code)));
}

export function reachable(host: string, port: number, timeout = 5000): Promise<string | null> {
  return new Promise(done => {
    const socket = connect({host, port});
    // The resolved address goes into the error: a router answering unknown names (192.168.x) shows there.
    let address = '';
    socket.once('lookup', (_error, resolved) => address = resolved ?? '');
    const end = (error: string | null) => { socket.destroy(); done(error && address ? `${error} (adres ${address})` : error); };
    socket.setTimeout(timeout, () => end(`${timeout / 1000} sn içinde yanıt yok`));
    socket.once('connect', () => end(null));
    socket.once('error', error => end((error as NodeJS.ErrnoException).code ?? error.message));
  });
}

// Host and port of a PostgreSQL connection URI; the error never carries the URI.
export function connectionAddress(uri: string) {
  const url = URL.canParse(uri) ? new URL(uri) : null;
  if (!url || !['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname) throw new Error('invalid PostgreSQL connection credential');
  return {host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port) || 5432};
}

// Every database a profile names: a `postgresql.connection` is resolved (the secret is never shown) and
// its host probed; an environment server is probed on the PostgreSQL port.
async function databases(root: string, probe: typeof reachable): Promise<Item[]> {
  const file = join(root, 'config', 'orchestrator.yaml');
  if (!existsSync(file)) return [];
  let names: string[] = [];
  try { names = Object.keys((parse(file) as any)?.projects ?? {}); } catch { return []; }   // doctor reports the file
  const items: Item[] = [];
  for (const name of names.sort()) {
    let profile: any;
    try { profile = loadProfile(root, name); } catch { continue; }   // doctor reports the profile
    const pg = profile.policy?.postgresql, targets: {label: string; host?: string; port?: number; error?: string}[] = [];
    if (typeof pg?.connection === 'string' && pg.connection) {
      try {
        targets.push({label: `postgresql (${pg.connection})`, ...connectionAddress((await resolveCredential(profile, pg.connection)).reveal())});
      } catch (error) { targets.push({label: `postgresql (${pg.connection})`, error: `kimlik çözülemedi: ${(error as Error).message}`}); }
    }
    for (const [role, env] of Object.entries<any>(profile.policy?.environments ?? {}))
      if (typeof env?.server === 'string' && env.server) targets.push({label: `${role} ortamı`, host: env.server, port: 5432});
    for (const t of targets) {
      const error = t.error ?? await probe(t.host!, t.port!);
      const where = t.host ? `${t.host}:${t.port}` : '';
      items.push({group: 'veritabanı', check: `${name}: ${t.label}`, status: error ? 'fail' : 'ok',
        detail: error ? [where, error].filter(Boolean).join(' — ') : `${where} erişilebilir`});
    }
  }
  return items;
}

export async function health(root: string, options: {cwd?: string; home?: string; suites?: Suite[]; probe?: typeof reachable; code?: string} = {}) {
  const items: Item[] = doctor(root, {cwd: options.cwd, home: options.home, repair: 'auto'}).checks.map(c => ({group: 'kurulum', ...c}));
  const [suites, dbs] = await Promise.all([
    tests(options.suites ?? SUITES, options.code ?? HERE),
    databases(root, options.probe ?? reachable),
  ]);
  items.push(...dbs, ...suites);
  return {ok: !items.some(i => i.status === 'fail'), items};
}

// Words, not symbols (ADR-0405); padded so the names line up. Failures lead each group: they are what to act on.
const LABEL = {fail: 'geçmedi', warn: 'uyarı  ', ok: 'geçti  '};
const ORDER = {fail: 0, warn: 1, ok: 2};
export function report(items: Item[]) {
  const lines: string[] = [];
  for (const group of [...new Set(items.map(i => i.group))]) {
    lines.push('', group.toLocaleUpperCase('tr'));
    const rows = items.filter(x => x.group === group).sort((a, b) => ORDER[a.status] - ORDER[b.status]);
    for (const i of rows) lines.push(`  ${LABEL[i.status]}  ${i.check} — ${i.detail}`);
  }
  const count = (s: Item['status']) => items.filter(i => i.status === s).length;
  lines.push('', `Geçen ${count('ok')}, uyarı ${count('warn')}, geçmeyen ${count('fail')}`);
  return lines.join('\n').trimStart();
}
