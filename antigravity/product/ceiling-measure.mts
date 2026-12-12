// ADR-0513: every device measures the handoff ceiling on its own Claude Code transcripts once a day, inside the
// sync, and the result travels to the other devices through the sync repository
// (`config/measurements/handoff-ceiling/<device>.json`). The ceiling itself stays the decided 300k (ADR-0512, K-17);
// the measurement only shows whether that value still holds on each device.
import {createHash} from 'node:crypto';
import {existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {hostname} from 'node:os';
import {join} from 'node:path';

const KEY = /Devir anahtarı: ([0-9a-f]{16})/;
const WRITES = new Set(['Edit', 'Write', 'NotebookEdit', 'MultiEdit']);
// live_bench scratch chats (mkdtemp prefix `lb-` under the temp folder) are not work.
const BENCH = /-(?:T|Temp|tmp)-lb-/i;
// The shared system prefix a successor reads from the cache (handoff-base median, this Mac 13.12.2026).
const SHARED = 39908;
export const CEILINGS = Array.from({length: 15}, (_, i) => 140000 + i * 20000);
export const MEASURE_EVERY_MS = 24 * 3600_000;
const sha16 = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16);
const median = (values: number[]) => { const s = [...values].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : null; };
const quartile = (values: number[], q: number) => { const s = [...values].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : null; };

type Session = {calls: number[]; prev: string | null; write: number | null; turnEnd: number | null};
const writes = (content: unknown) => Array.isArray(content) && content.some((part: any) => part?.type === 'tool_use'
  && (WRITES.has(part.name) || (part.name === 'Bash' && JSON.stringify(part.input ?? '').includes('git commit'))));

export function readSession(path: string): Session {
  const seen = new Set<string>(), calls: number[] = [];
  let prev: string | null = null, write: number | null = null, turnEnd: number | null = null, turns = 0;
  readFileSync(path, 'utf8').split('\n').forEach((line, index) => {
    if (!line) return;
    let entry: any;
    try { entry = JSON.parse(line); } catch { return; }
    if (entry.isSidechain) return;
    if (entry.type === 'user' && !entry.isMeta) {
      if (prev === null && index < 40 && line.includes('Devir anahtarı: ')) prev = KEY.exec(line)?.[1] ?? null;
      const content = entry.message?.content;
      const text = typeof content === 'string' ? content : Array.isArray(content) ? content.filter((p: any) => p?.type === 'text').map((p: any) => p.text).join(' ') : '';
      if (text.trim() && ++turns === 2 && turnEnd === null) turnEnd = calls.length;
    }
    if (entry.type !== 'assistant') return;
    const message = entry.message ?? {}, usage = message.usage, id = message.id;
    if (usage && !seen.has(id)) {
      seen.add(id);
      calls.push((usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0));
    }
    if (write === null && calls.length && writes(message.content)) write = calls.length - 1;
  });
  return {calls, prev, write, turnEnd};
}

const rises = (calls: number[]) => calls.slice(1).map((c, i) => c - calls[i]).filter(d => d > 0);

export function measure(claudeDir: string) {
  const sessions = new Map<string, Session>();
  const projects = join(claudeDir, 'projects');
  for (const folder of existsSync(projects) ? readdirSync(projects) : []) {
    if (BENCH.test(folder)) continue;
    let names: string[] = [];
    try { names = readdirSync(join(projects, folder)).filter(name => name.endsWith('.jsonl')); } catch { continue; }
    for (const name of names) {
      const session = readSession(join(projects, folder, name));
      if (session.calls.length >= 2) sessions.set(name.slice(0, -6), session);
    }
  }
  const byKey = new Map([...sessions.keys()].map(id => [sha16(id), id]));
  const next = new Map<string, string>();
  const bases: number[] = [], rereads: number[] = [], ramps: number[] = [];
  for (const [id, s] of sessions) {
    if (!s.prev) continue;
    const from = byKey.get(s.prev);
    if (from) next.set(from, id);
    const at = Math.max(0, Math.min(s.write ?? (s.turnEnd ? s.turnEnd - 1 : s.calls.length - 1), s.calls.length - 1));
    bases.push(s.calls[0]); rereads.push(s.calls[at]); ramps.push(at + 1);
  }
  const chains: {start: number; rises: number[]}[] = [];
  for (const [id, s] of sessions) {
    if (s.prev && byKey.has(s.prev)) continue;
    const chain = {start: s.calls[0], rises: rises(s.calls)};
    for (let cur = next.get(id); cur; cur = next.get(cur)) {
      const t = sessions.get(cur)!;
      chain.rises.push(...rises(t.calls.slice(t.write ?? 0)));
    }
    chains.push(chain);
  }
  const base = median(bases) ?? 45000, reread = median(rereads) ?? base, ramp = median(ramps) ?? 1;
  // Each call reads the whole context; past T the chat pays a state-block call, the successor's ramp from base
  // to reread and the rewrite of reread past the shared prefix (Opus 5.5 1h cache: a write is W reads).
  const simulate = (T: number, W: number, R = reread, K = ramp) => {
    let cost = 0, handoffs = 0;
    for (const chain of chains) {
      let C = chain.start;
      for (const d of chain.rises) {
        C += d; cost += C;
        if (C >= T) { cost += C + K * (base + R) / 2 + Math.max(0, R - SHARED) * W; handoffs++; C = R; }
      }
    }
    return {cost, handoffs};
  };
  const never = simulate(Infinity, 40).cost || 1;
  const table = CEILINGS.map(T => { const r = simulate(T, 40); return {ceiling: T, cost: +(r.cost / never).toFixed(3), handoffs: r.handoffs}; });
  const scenarios = [['base', reread, ramp], ['reread p25', quartile(rereads, 0.25) ?? reread, ramp], ['reread p75', quartile(rereads, 0.75) ?? reread, ramp],
    ['ramp 10', reread, 10], ['ramp 30', reread, 30]] as const;
  const regret: Record<string, number> = {};
  for (const [, R, K] of scenarios) {
    const costs = CEILINGS.map(T => simulate(T, 40, R, K).cost), best = Math.min(...costs);
    CEILINGS.forEach((T, i) => { regret[T] = Math.max(regret[T] ?? 0, best ? costs[i] / best - 1 : 0); });
  }
  const minimax = CEILINGS.reduce((a, b) => regret[b] < regret[a] ? b : a);
  return {sessions: sessions.size, successors: rereads.length, linked: next.size, chains: chains.length,
    successor: {base, reread, reread_p25: quartile(rereads, 0.25), reread_p75: quartile(rereads, 0.75), ramp},
    table, regret: Object.fromEntries(CEILINGS.map(T => [T, +regret[T].toFixed(3)])), minimax};
}

// Host name plus the Claude folder: two devices with one host name (or two homes on one) never share a file,
// so the sync's rebase never meets a conflict here.
// The computer's name as its owner set it: macOS keeps it apart from the network host name, which DHCP can turn into
// an IP address (this Mac: 192.168.1.10, ComputerName "WiseMan MacBook Pro"); Windows and Linux give it as hostname.
export function computerName(platform: string = process.platform, run = (command: string, args: string[]) =>
  spawnSync(command, args, {encoding: 'utf8', timeout: 5000, windowsHide: true})) {
  if (platform === 'darwin') for (const key of ['ComputerName', 'LocalHostName']) {
    const result = run('scutil', ['--get', key]);
    if (result.status === 0 && result.stdout?.trim()) return result.stdout.trim();
  }
  return hostname();
}
export const deviceSlug = (name: string) => name.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+|-+$/g, '') || 'device';
const device = (claudeDir: string) => deviceSlug(computerName())
  + '-' + sha16(claudeDir).slice(0, 6);
export const measurementFile = (root: string, claudeDir: string) => join(root, 'config', 'measurements', 'handoff-ceiling', device(claudeDir) + '.json');

// This device's file under an earlier name (the first release named it after hostname(), an IP address on this
// Mac): same Claude folder suffix and written by this host. It takes the current name on the next sync, measured or not.
export function renameEarlier(root: string, claudeDir: string, name = computerName()) {
  const file = measurementFile(root, claudeDir), folder = join(file, '..'), suffix = '-' + sha16(claudeDir).slice(0, 6) + '.json';
  if (!existsSync(folder)) return [];
  const moved: string[] = [];
  for (const entry of readdirSync(folder)) {
    const path = join(folder, entry);
    if (path === file || !entry.endsWith(suffix)) continue;
    let data: any;
    try { data = JSON.parse(readFileSync(path, 'utf8')); } catch { continue; }
    if (data?.device !== hostname()) continue;
    if (!existsSync(file)) writeFileSync(file, JSON.stringify({...data, device: name}, null, 1) + '\n');
    rmSync(path);
    moved.push(entry);
  }
  return moved;
}

// Inside the sync, before its commit: at most once a day per device; a failure is written to state, never thrown,
// so the sync itself goes on.
export function noteCeilingMeasurement(root: string, claudeDir: string, now = Date.now()) {
  const stamp = join(root, 'state', 'ceiling-measure-last'), error = join(root, 'state', 'ceiling-measure-error.txt');
  const fail = (failure: unknown) => { writeFileSync(error, new Date(now).toISOString() + ' ' + (failure instanceof Error ? failure.stack ?? failure.message : String(failure)) + '\n'); return null; };
  try { mkdirSync(join(root, 'state'), {recursive: true}); renameEarlier(root, claudeDir); } catch (failure) { return fail(failure); }
  try { if (now - statSync(stamp).mtimeMs < MEASURE_EVERY_MS) return null; } catch { /* never measured */ }
  try {
    mkdirSync(join(root, 'state'), {recursive: true});
    writeFileSync(stamp, ''); utimesSync(stamp, now / 1000, now / 1000);
    const result = {device: computerName(), at: new Date(now).toISOString(), ...measure(claudeDir)};
    const file = measurementFile(root, claudeDir);
    mkdirSync(join(file, '..'), {recursive: true});
    writeFileSync(file + '.tmp', JSON.stringify(result, null, 1) + '\n');
    renameSync(file + '.tmp', file);
    try { writeFileSync(error, ''); } catch { /* nothing to clear */ }
    return result;
  } catch (failure) {
    return fail(failure);
  }
}
