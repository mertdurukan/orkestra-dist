// Moving to another machine (ADR-0503): the sync repository (ADR-0397, the `config` folder) also carries the
// decision ledgers (`memory/`) and Claude Code's hand-written settings (`claude/`). `orkestra sync` mirrors the
// local files in, commits, takes the repository's (rebase; ledgers merge as a union), pushes and mirrors the
// result back. The file list of the last sync tells a local deletion from a file new in the repository.
// Every mirrored file is scanned for secrets first; one found stops the run before anything is committed.
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { connect, sync, syncStatus } from './config-sync.mts';

export const SYNC_EVERY_MS = 2 * 60_000;
const LOCK_STALE_MS = 10 * 60_000;
const CLI = join(dirname(fileURLToPath(import.meta.url)), 'cli.mts');
const ATTRIBUTES = 'memory/**/*.md merge=union\n';
// Claude Code's hand-written settings; never its sign-in, history, sessions or caches.
const CLAUDE_FILES = ['settings.json', 'CLAUDE.md', 'keybindings.json'];
const CLAUDE_DIRS = ['agents', 'rules', 'skills', 'scheduled-tasks'];
const CLAUDE_SKIP = new Set(['skills/synced', 'skills/.trash']);
// Secrets that stop a sync: only shapes a real secret has. The masking patterns (`redact`) also catch prose
// such as "Basic credentials" or "secret: true" (a skill's reference, 12.12.2026), which must still travel.
const SECRETS = [
  /-----BEGIN [^-\r\n]*PRIVATE KEY-----/,
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|AKIA[A-Z0-9]{16}|xox[abpr]-[A-Za-z0-9-]{10,}|AIza[A-Za-z0-9_-]{30,})/,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:[^\s/@]+@/i,
  /\bbearer\s+[A-Za-z0-9._~+/=-]{20,}/i,
  /\b(?:password|passwd|token|secret|api[_ -]?key)\s*[:=]\s*["']?(?=[\w+/=-]*\d)(?=[\w+/=-]*[A-Za-z])[\w+/=-]{16,}/i,
];

export function claudeDirOf(env: Record<string, string | undefined> = process.env) {
  const home = env.USERPROFILE || env.HOME;
  return env.CLAUDE_CONFIG_DIR || (home ? join(home, '.claude') : '');
}
// Files under `base/rel`, as `rel/...` paths with forward slashes.
function walk(base: string, rel: string, skip: Set<string> = new Set()): string[] {
  let entries;
  try { entries = readdirSync(join(base, rel), {withFileTypes: true}); } catch { return []; }
  return entries.flatMap(entry => {
    const path = rel ? rel + '/' + entry.name : entry.name;
    if (skip.has(path)) return [];
    return entry.isDirectory() ? walk(base, path, skip) : entry.isFile() ? [path] : [];
  });
}
type Group = {name: string; local: string; files: () => string[]};
function groups(root: string, claudeDir: string): Group[] {
  const memory = join(root, 'state', 'memory');
  return [
    {name: 'memory', local: memory, files: () => [...walk(memory, '').filter(path => !path.includes('/') && path.endsWith('.md')), ...walk(memory, 'claude-hafiza')]},
    ...(claudeDir ? [{name: 'claude', local: claudeDir, files: () => [...CLAUDE_FILES.filter(file => existsSync(join(claudeDir, file))),
      ...CLAUDE_DIRS.flatMap(dir => walk(claudeDir, dir, CLAUDE_SKIP))]}] : []),
  ];
}
const manifestFile = (root: string) => join(root, 'state', 'sync-manifest.json');
function manifest(root: string): Set<string> | null {
  try { return new Set(JSON.parse(readFileSync(manifestFile(root), 'utf8')).files); } catch { return null; }
}
const same = (a: Buffer, b: Buffer) => a.length === b.length && a.equals(b);
function put(path: string, data: Buffer | string) { mkdirSync(dirname(path), {recursive: true}); writeFileSync(path, data); }
// A ledger present on both sides at the first sync: the repository's, plus the local entries it lacks.
function merged(theirs: string, ours: string) {
  const parts = (text: string) => text.split(/\n(?=## K-\d+ · |K-\d+ · )/);
  const known = new Set(parts(theirs).map(part => part.trim()));
  const extra = parts(ours).slice(1).filter(part => !known.has(part.trim()));
  return extra.length ? theirs.replace(/\n*$/, '\n') + extra.map(part => '\n' + part.trim() + '\n').join('') : theirs;
}

// Local → mirror. Returns what was mirrored, so a file changed during the sync is not overwritten on the way back.
function mirrorOut(root: string, claudeDir: string, now: number) {
  const repo = join(root, 'config'), last = manifest(root), first = last === null, exported = new Map<string, Buffer>();
  const found: string[] = [];
  const all = groups(root, claudeDir).map(group => ({group, files: group.files()}));
  for (const {group, files} of all) for (const file of files) {
    const data = readFileSync(join(group.local, file));
    if (data.includes(0)) continue;
    data.toString('utf8').split('\n').forEach((line, index) => { if (SECRETS.some(pattern => pattern.test(line))) found.push(group.name + '/' + file + ':' + (index + 1)); });
  }
  if (found.length) throw new Error('gizli bilgi bulundu, eşitlenmedi: ' + found.join(', '));
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
  for (const {group, files} of all) {
    const present = new Set(files);
    for (const file of files) {
      const rel = group.name + '/' + file, target = join(repo, rel), data = readFileSync(join(group.local, file));
      if (existsSync(target) && !same(readFileSync(target), data) && first) {
        // First sync on this machine: the repository's ledger takes the local entries; other files: the repository wins, ours is kept aside.
        if (group.name === 'memory' && file.endsWith('.md')) put(target, merged(readFileSync(target, 'utf8'), data.toString('utf8')));
        else copyFileSync(join(group.local, file), (mkdirSync(join(root, 'sync-backup', stamp, rel, '..'), {recursive: true}), join(root, 'sync-backup', stamp, rel)));
      } else if (!existsSync(target) || !same(readFileSync(target), data)) put(target, data);
      exported.set(rel, data);
    }
    for (const file of walk(repo, group.name)) if (!present.has(file.slice(group.name.length + 1)) && last?.has(file)) rmSync(join(repo, file));
  }
  const attributes = join(repo, '.gitattributes');
  const text = existsSync(attributes) ? readFileSync(attributes, 'utf8') : '';
  if (!text.includes(ATTRIBUTES.trim())) writeFileSync(attributes, text + ATTRIBUTES);
  return exported;
}
// Mirror → local: the merged result. A ledger that grew during the sync keeps its new tail.
function mirrorIn(root: string, claudeDir: string, exported: Map<string, Buffer>) {
  const repo = join(root, 'config'), last = manifest(root) ?? new Set<string>(), files: string[] = [];
  for (const group of groups(root, claudeDir)) {
    const inRepo = new Set(walk(repo, group.name));
    for (const rel of inRepo) {
      files.push(rel);
      const local = join(group.local, rel.slice(group.name.length + 1)), data = readFileSync(join(repo, rel));
      const mine = existsSync(local) ? readFileSync(local) : null, sent = exported.get(rel);
      if (mine && same(mine, data)) continue;
      if (mine && sent && !same(mine, sent)) {
        if (group.name === 'memory' && mine.subarray(0, sent.length).equals(sent)) put(local, Buffer.concat([data, mine.subarray(sent.length)]));
        continue;
      }
      put(local, data);
    }
    for (const file of group.files()) {
      const rel = group.name + '/' + file;
      if (!inRepo.has(rel) && (last.has(rel) || exported.has(rel))) rmSync(join(group.local, file));
    }
  }
  put(manifestFile(root), JSON.stringify({files: files.sort()}, null, 1) + '\n');
}

// One sync: one at a time (a lock in the repository's .git), its error kept for doctor.
export function syncAll(root: string, claudeDir: string, now = Date.now()) {
  if (!syncStatus(root).connected) throw new Error('eşitleme deposu bağlı değil: orkestra setup --from URL');
  const lock = join(root, 'config', '.git', 'orkestra-sync.lock'), error = join(root, 'state', 'sync-error.txt');
  try { if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) unlinkSync(lock); } catch { /* no lock */ }
  closeSync(openSync(lock, 'wx'));
  try {
    const exported = mirrorOut(root, claudeDir, now);
    const result = sync(root, now);
    mirrorIn(root, claudeDir, exported);
    rmSync(error, {force: true});
    return {...result, files: exported.size};
  } catch (failure) {
    put(error, new Date(now).toISOString() + ' ' + (failure instanceof Error ? failure.message : String(failure)) + '\n');
    throw failure;
  } finally { rmSync(lock, {force: true}); }
}
// A new machine: the path map (`FROM=TO`, this machine only), the connection, the first sync.
export function setup(root: string, claudeDir: string, url: string, maps: string[] = [], now = Date.now()) {
  const file = join(root, 'config', 'paths.local.json');
  if (maps.length) {
    const map = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
    for (const pair of maps) {
      const at = pair.lastIndexOf('=');
      if (at < 1 || at === pair.length - 1) throw new Error('--map FROM=TO bekleniyor: ' + pair);
      map[pair.slice(0, at).trim()] = pair.slice(at + 1).trim();
    }
    put(file, JSON.stringify(map, null, 2) + '\n');
  }
  const connected = connect(root, url, now);
  return {connected: connected.connected, backup: connected.backup, ...syncAll(root, claudeDir, now)};
}
// Session start and a new decision: a sync in the background, at most every SYNC_EVERY_MS; never waits.
export function syncInBackground(root: string, now = Date.now(), env: Record<string, string | undefined> = process.env) {
  if (env.ORKESTRA_SYNC === 'off' || !existsSync(join(root, 'config', '.git'))) return false;
  const stamp = join(root, 'state', 'sync-last');
  try { if (now - statSync(stamp).mtimeMs < SYNC_EVERY_MS) return false; } catch { /* never synced */ }
  try {
    put(stamp, '');
    utimesSync(stamp, now / 1000, now / 1000);
    const child = spawn(process.execPath, [CLI, 'sync'], {detached: true, stdio: 'ignore', windowsHide: true, env: {...process.env, ...env, GIT_TERMINAL_PROMPT: '0'}});
    child.on('error', () => {});
    child.unref();
    return true;
  } catch { return false; }
}
