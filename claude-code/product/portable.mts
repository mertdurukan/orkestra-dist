// Moving to another machine (ADR-0503): the sync repository (ADR-0397, the `config` folder) also carries the
// decision ledgers (`memory/`) and Claude Code's hand-written settings (`claude/`). `orkestra sync` mirrors the
// local files in, commits, takes the repository's (rebase; ledgers merge as a union), pushes and mirrors the
// result back. The file list of the last sync tells a local deletion from a file new in the repository.
// Every mirrored file is scanned for secrets first; one found stops the run before anything is committed.
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { connect, sync, syncStatus } from './config-sync.mts';
import { mapped } from './memory.mts';
import { commandFolder, ensureCommand } from './location.mts';
import { handoffDirectories } from './travel.mts';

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
// ADR-0505: handoffs (record and document) of the last HANDOFF_DAYS, under `handoffs/` as their path below `state`.
// keep: only added, never deleted or overwritten here (only the machine that wrote one changes it); a secret in
// one leaves that handoff out instead of stopping the sync.
export const HANDOFF_DAYS = 30;
type Group = {name: string; local: string; files: () => string[]; keep?: boolean};
function handoffFiles(root: string, now: number) {
  const state = join(root, 'state');
  return handoffDirectories(root).flatMap(directory => walk(state, relative(state, directory).replaceAll('\\', '/')))
    .filter(path => /\/[0-9a-f]{16}\.(?:md|json)$/.test(path) && now - statSync(join(state, path)).mtimeMs <= HANDOFF_DAYS * 86400_000);
}
function groups(root: string, claudeDir: string, now = Date.now()): Group[] {
  const memory = join(root, 'state', 'memory');
  return [
    {name: 'handoffs', local: join(root, 'state'), files: () => handoffFiles(root, now), keep: true},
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
  const found: string[] = [], skipped = new Set<string>();
  const all = groups(root, claudeDir, now).map(group => ({group, files: group.files()}));
  for (const {group, files} of all) for (const file of files) {
    const data = readFileSync(join(group.local, file));
    if (data.includes(0)) continue;
    data.toString('utf8').split('\n').forEach((line, index) => {
      if (!SECRETS.some(pattern => pattern.test(line))) return;
      if (group.keep) skipped.add(file.replace(/\.(?:md|json)$/, ''));
      else found.push(group.name + '/' + file + ':' + (index + 1));
    });
  }
  if (found.length) throw new Error('gizli bilgi bulundu, eşitlenmedi: ' + found.join(', '));
  for (const entry of all) if (entry.group.keep) entry.files = entry.files.filter(file => !skipped.has(file.replace(/\.(?:md|json)$/, '')));
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
  for (const {group, files} of all) {
    const present = new Set(files);
    for (const file of files) {
      const rel = group.name + '/' + file, target = join(repo, rel), data = readFileSync(join(group.local, file));
      if (existsSync(target) && !same(readFileSync(target), data) && first && !group.keep) {
        // First sync on this machine: the repository's ledger takes the local entries; other files: the repository wins, ours is kept aside.
        if (group.name === 'memory' && file.endsWith('.md')) put(target, merged(readFileSync(target, 'utf8'), data.toString('utf8')));
        else copyFileSync(join(group.local, file), (mkdirSync(join(root, 'sync-backup', stamp, rel, '..'), {recursive: true}), join(root, 'sync-backup', stamp, rel)));
      } else if (!existsSync(target) || !same(readFileSync(target), data)) put(target, data);
      exported.set(rel, data);
    }
    if (!group.keep) for (const file of walk(repo, group.name)) if (!present.has(file.slice(group.name.length + 1)) && last?.has(file)) rmSync(join(repo, file));
  }
  const attributes = join(repo, '.gitattributes');
  const text = existsSync(attributes) ? readFileSync(attributes, 'utf8') : '';
  if (!text.includes(ATTRIBUTES.trim())) writeFileSync(attributes, text + ATTRIBUTES);
  return {exported, skipped: [...skipped].sort()};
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
      if (mine && (group.keep || same(mine, data))) continue;
      if (mine && sent && !same(mine, sent)) {
        if (group.name === 'memory' && mine.subarray(0, sent.length).equals(sent)) put(local, Buffer.concat([data, mine.subarray(sent.length)]));
        continue;
      }
      put(local, data);
    }
    if (!group.keep) for (const file of group.files()) {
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
    const {exported, skipped} = mirrorOut(root, claudeDir, now);
    const result = sync(root, now);
    mirrorIn(root, claudeDir, exported);
    rmSync(error, {force: true});
    return {...result, files: exported.size, skipped};
  } catch (failure) {
    put(error, new Date(now).toISOString() + ' ' + (failure instanceof Error ? failure.message : String(failure)) + '\n');
    throw failure;
  } finally { rmSync(lock, {force: true}); }
}
// ADR-0504: the tools setup and doctor ask (gh); tests pass their own.
export type Run = (command: string, args: string[]) => {ok: boolean; out: string};
export const runTool: Run = (command, args) => {
  const result = spawnSync(command, args, {encoding: 'utf8', windowsHide: true, timeout: 60_000, env: {...process.env, GH_PROMPT_DISABLED: '1'}});
  return {ok: result.status === 0, out: (result.stdout ?? '').trim()};
};
export const REPOSITORY = 'orkestra-ayarlar';
// The sync repository of the GitHub sign-in: `<login>/orkestra-ayarlar`, made private when missing and `create`.
export function defaultRepository(run: Run = runTool, create = true) {
  const login = run('gh', ['api', 'user', '-q', '.login']);
  if (!login.ok || !login.out) throw new Error('GitHub girişi yok: gh auth login --web');
  const name = login.out + '/' + REPOSITORY;
  if (!run('gh', ['repo', 'view', name, '--json', 'name']).ok) {
    if (!create) return null;
    if (!run('gh', ['repo', 'create', name, '--private']).ok) throw new Error('depo açılamadı: gh repo create ' + name + ' --private');
  }
  return 'https://github.com/' + name + '.git';
}

// K3: a ledger's folder written on another kind of system (a drive path on macOS/Linux, a POSIX one on Windows).
const DRIVE = /^[A-Za-z]:[\\/]/;
const foreign = (path: string, platform: string) => platform === 'win32' ? path.startsWith('/') : DRIVE.test(path);
const FOLDERS = /^(?:Klasör|Depo klasörü): (.+)$/gm;
function ledgerFolders(root: string) {
  const dir = join(root, 'state', 'memory'), found = new Set<string>();
  let names: string[] = [];
  try { names = readdirSync(dir).filter(name => name.endsWith('.md')); } catch { return []; }
  for (const name of names) for (const match of readFileSync(join(dir, name), 'utf8').slice(0, 1000).matchAll(FOLDERS)) found.add(match[1].trim());
  return [...found].sort();
}
// Ledger folders from another system with no folder here after the path map.
export function unmappedFolders(root: string, platform: string = process.platform) {
  return ledgerFolders(root).filter(path => foreign(path, platform) && !existsSync(mapped(root, path)));
}
// The same relative path under the home folder (`C:\Mert\x` →`~/Mert/x`) maps its top folder (`C:/Mert` → `~/Mert`).
export function findPathMap(root: string, home: string = homedir(), platform: string = process.platform) {
  const file = join(root, 'config', 'paths.local.json'), added: Record<string, string> = {};
  for (const path of unmappedFolders(root, platform)) {
    if (existsSync(mapped(root, path))) continue;
    const drive = DRIVE.test(path) ? path.slice(0, 2) : '', parts = path.slice(drive.length).split(/[\\/]+/).filter(Boolean);
    const at = parts.findIndex((_, index) => existsSync(join(home, ...parts.slice(index))));
    if (at < 0) continue;
    const map = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
    const from = drive + '/' + parts.slice(0, at + 1).join('/');
    map[from] = added[from] = join(home, parts[at]);
    put(file, JSON.stringify(map, null, 2) + '\n');
  }
  return added;
}
// Local ledgers and Claude settings whose repository copy differs or is missing.
export function unsynced(root: string, claudeDir: string) {
  if (!syncStatus(root).connected) return 0;
  let count = 0;
  for (const group of groups(root, claudeDir)) if (!group.keep) for (const file of group.files()) {
    const target = join(root, 'config', group.name, file);
    if (!existsSync(target) || !same(readFileSync(target), readFileSync(join(group.local, file)))) count++;
  }
  return count;
}

// A new machine: the path map (`FROM=TO`, this machine only), the connection, the first sync. Without a URL the
// repository of the GitHub sign-in (ADR-0504); then the path map it can find, the `orkestra` command and what is left.
export type SetupOptions = {run?: Run; home?: string; platform?: string; packageRoot?: string};
export function setup(root: string, claudeDir: string, url?: string, maps: string[] = [], now = Date.now(), options: SetupOptions = {}) {
  const file = join(root, 'config', 'paths.local.json'), home = options.home ?? homedir(), platform = options.platform ?? process.platform;
  if (maps.length) {
    const map = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
    for (const pair of maps) {
      const at = pair.lastIndexOf('=');
      if (at < 1 || at === pair.length - 1) throw new Error('--map FROM=TO bekleniyor: ' + pair);
      map[pair.slice(0, at).trim()] = pair.slice(at + 1).trim();
    }
    put(file, JSON.stringify(map, null, 2) + '\n');
  }
  const address = url ?? (syncStatus(root).connected ? null : defaultRepository(options.run ?? runTool));
  const connected = address ? connect(root, address, now) : {connected: 'kept' as const, backup: [] as string[]};
  const result = syncAll(root, claudeDir, now);
  const paths = findPathMap(root, home, platform);
  const packageRoot = options.packageRoot ?? process.env.ORKESTRA_PACKAGE_ROOT;
  const command = packageRoot && existsSync(join(packageRoot, 'entry.mjs')) ? ensureCommand(packageRoot, {folder: commandFolder(home)}) : [];
  const left = [...unmappedFolders(root, platform).map(path => `klasörü bulunamadı: ${path}; orkestra setup --map "${path}=YOL"`),
    ...command.filter(entry => !entry.written && entry.reason !== 'güncel').map(entry => `orkestra komutu yazılmadı (${entry.reason}): ${entry.path}`)];
  return {connected: connected.connected, backup: connected.backup, ...result, paths, command: command.map(entry => entry.path), left};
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
