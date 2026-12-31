// Moving to another machine (ADR-0503): the sync repository (ADR-0397, the `config` folder) also carries the
// decision ledgers (`memory/`) and Claude Code's hand-written settings (`claude/`). `orkestra sync` mirrors the
// local files in, commits, takes the repository's (rebase; ledgers merge as a union), pushes and mirrors the
// result back. The file list of the last sync tells a local deletion from a file new in the repository.
// Every mirrored file is scanned for secrets first; one found stops the run before anything is committed.
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { connect, originUrl, slugOf, sync, syncStatus } from './config-sync.mts';
import yaml from './vendor/yaml/dist/index.js';
import { ledgerLock, mapped } from './memory.mts';
import { atomic } from './policy.mts';
import { commandFolder, ensureCommand } from './location.mts';
import { handoffDirectories } from './travel.mts';
import { fetchLive } from './live.mts';
import { noteCeilingMeasurement } from './ceiling-measure.mts';
import { ensureHookTools } from './hook-tools.mts';
import { aiGuard } from './ai-izi.mts';

export const SYNC_EVERY_MS = 2 * 60_000;
const LOCK_STALE_MS = 10 * 60_000;
const CLI = join(dirname(fileURLToPath(import.meta.url)), 'cli.mts');
const ATTRIBUTES = 'memory/**/*.md merge=union\n';
// Claude Code's hand-written settings; never its sign-in, history, sessions or caches.
// .ponytail-band: Ponytail's band visibility ('off' hides it); the user's choice travels to every device.
const CLAUDE_FILES = ['settings.json', 'CLAUDE.md', 'keybindings.json', '.ponytail-band'];
const CLAUDE_DIRS = ['agents', 'rules', 'skills', 'scheduled-tasks'];
const CLAUDE_SKIP = new Set(['skills/synced', 'skills/.trash']);
// Secrets that stop a sync: only shapes a real secret has. The masking patterns (`redact`) also catch prose
// such as "Basic credentials" or "secret: true" (a skill's reference, 12.12.2026), which must still travel.
export const SECRETS = [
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
// Files under `base/rel`, as `rel/...` paths with forward slashes. Only a missing folder is empty: one that cannot be
// read stops the sync, or its files would count as deleted (ADR-0596).
function walk(base: string, rel: string, skip: Set<string> = new Set()): string[] {
  let entries;
  try { entries = readdirSync(join(base, rel), {withFileTypes: true}); } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return [];
    throw error;
  }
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

// ADR-0596: a lost folder is no deletion. A group whose folder is gone, or that lost at least half of the files of the
// last sync (MASS_DELETION or more), stops the run before anything is written.
const MASS_DELETION = 5;
function refuseMassDeletion(last: Set<string>, all: {group: Group; files: string[]}[]) {
  for (const {group, files} of all) {
    if (group.keep) continue;
    const present = new Set(files.map(file => group.name + '/' + file)), known = [...last].filter(rel => rel.startsWith(group.name + '/'));
    const gone = known.filter(rel => !present.has(rel)).length;
    if (gone && (!existsSync(group.local) || gone >= MASS_DELETION && gone * 2 >= known.length))
      throw new Error(`${group.local}: son eşitlemedeki ${known.length} dosyanın ${gone} tanesi yok, eşitlenmedi. Geri getirmek için: orkestra sync --deletions restore; bilerek sildiysen: orkestra sync --deletions send`);
  }
}

// Local → mirror. Returns what was mirrored, so a file changed during the sync is not overwritten on the way back.
function mirrorOut(root: string, claudeDir: string, now: number, sendDeletions: boolean) {
  const repo = join(root, 'config'), last = manifest(root), first = last === null, exported = new Map<string, Buffer>();
  const found: string[] = [], skipped = new Set<string>();
  const all = groups(root, claudeDir, now).map(group => ({group, files: group.files()}));
  if (last && !sendDeletions) refuseMassDeletion(last, all);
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
// Mirror → local: the merged result. A ledger that grew during the sync keeps its new tail; a file deleted on another
// machine is kept in `sync-backup/` (ADR-0596).
function mirrorIn(root: string, claudeDir: string, exported: Map<string, Buffer>, now: number) {
  const repo = join(root, 'config'), last = manifest(root) ?? new Set<string>(), files: string[] = [];
  const backup = join(root, 'sync-backup', new Date(now).toISOString().replace(/[:.]/g, '-'));
  for (const group of groups(root, claudeDir)) {
    const inRepo = new Set(walk(repo, group.name));
    for (const rel of inRepo) {
      files.push(rel);
      const local = join(group.local, rel.slice(group.name.length + 1)), data = readFileSync(join(repo, rel));
      const take = () => {
        const mine = existsSync(local) ? readFileSync(local) : null, sent = exported.get(rel);
        if (mine && (group.keep || same(mine, data))) return;
        if (mine && sent && !same(mine, sent)) {
          if (group.name === 'memory' && mine.subarray(0, sent.length).equals(sent)) put(local, Buffer.concat([data, mine.subarray(sent.length)]));
          // Changed here during the sync: the local file stays and the next sync sends it; another machine's version is kept aside (ADR-0604).
          else if (!same(data, sent)) put(join(backup, rel), data);
          return;
        }
        put(local, data);
      };
      if (group.name === 'memory') ledgerLock(root, take); else take();
    }
    if (!group.keep) for (const file of group.files()) {
      const rel = group.name + '/' + file;
      if (inRepo.has(rel) || !(last.has(rel) || exported.has(rel))) continue;
      put(join(backup, rel), readFileSync(join(group.local, file)));
      rmSync(join(group.local, file));
    }
  }
  put(manifestFile(root), JSON.stringify({files: files.sort()}, null, 1) + '\n');
}

// One sync: one at a time (a lock in the repository's .git), its error kept for doctor. `deletions` answers a refused
// mass deletion: `send` passes it on, `restore` syncs as a new machine does, so the repository's files come back.
export function syncAll(root: string, claudeDir: string, now = Date.now(), deletions?: 'send' | 'restore', conflicts?: 'local' | 'repository') {
  if (!syncStatus(root).connected) throw new Error('eşitleme deposu bağlı değil: orkestra setup --from URL');
  const lock = join(root, 'config', '.git', 'orkestra-sync.lock'), error = join(root, 'state', 'sync-error.txt');
  try { if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) unlinkSync(lock); } catch { /* no lock */ }
  closeSync(openSync(lock, 'wx'));
  try {
    // ADR-0513: this device's handoff-ceiling measurement rides along, once a day.
    noteCeilingMeasurement(root, claudeDir, now);
    if (deletions === 'restore') rmSync(manifestFile(root), {force: true});
    const {exported, skipped} = mirrorOut(root, claudeDir, now, deletions === 'send');
    const result = sync(root, now, conflicts);
    mirrorIn(root, claudeDir, exported, now);
    // ADR-0535: the other machines' live records; their own ref, never a failed sync.
    let live: string[] = [];
    try { live = fetchLive(root); } catch (failure) { put(join(root, 'state', 'live', 'error.txt'), new Date(now).toISOString() + ' ' + (failure instanceof Error ? failure.message : String(failure)) + '\n'); }
    rmSync(error, {force: true});
    return {...result, live, files: exported.size, skipped, hookTools: hookTools(root, claudeDir), workspaces: workspaces(root, claudeDir)};
  } catch (failure) {
    put(error, new Date(now).toISOString() + ' ' + (failure instanceof Error ? failure.message : String(failure)) + '\n');
    // ADR-0525: hook programs do not depend on the repository; an unreachable one must not leave them missing or old.
    hookTools(root, claudeDir);
    throw failure;
  } finally { rmSync(lock, {force: true}); }
}
// ADR-0531: a profile's folder found among the folders opened here is written to device.yaml at every sync
// (session start included), so opening a project's clone once maps it; its own record, never a failed sync.
function workspaces(root: string, claudeDir: string) {
  try { return findWorkspaces(root, claudeDir, true).added; }
  catch (failure) {
    put(join(root, 'state', 'workspaces-error.txt'), new Date().toISOString() + ' ' + (failure instanceof Error ? failure.message : String(failure)) + '\n');
    return {};
  }
}
// ADR-0517: the programs the synced hooks call, installed where missing; its own record, never a failed sync.
function hookTools(root: string, claudeDir: string) {
  if (process.env.ORKESTRA_HOOK_TOOLS === 'off' || !claudeDir) return [];
  try { return ensureHookTools(root, claudeDir, {run: runInstall, install: true}); }
  catch (failure) {
    put(join(root, 'state', 'hook-tools.json'), JSON.stringify({at: new Date().toISOString(), error: failure instanceof Error ? failure.message : String(failure), tools: []}, null, 1) + '\n');
    return [];
  }
}
// ADR-0504: the tools setup and doctor ask (gh); tests pass their own. `env` adds variables (another account's GH_TOKEN).
export type Run = (command: string, args: string[], env?: Record<string, string>) => {ok: boolean; out: string};
export const runTool: Run = (command, args, env = {}) => {
  const result = spawnSync(command, args, {encoding: 'utf8', windowsHide: true, timeout: 60_000, env: {...process.env, GH_PROMPT_DISABLED: '1', ...env}});
  return {ok: result.status === 0, out: (result.stdout ?? '').trim()};
};
// A package install (brew, winget) takes minutes; its error output is kept for the record.
export const runInstall: Run = (command, args, env = {}) => {
  const result = spawnSync(command, args, {encoding: 'utf8', windowsHide: true, timeout: 15 * 60_000, env: {...process.env, HOMEBREW_NO_AUTO_UPDATE: '1', ...env}});
  return {ok: result.status === 0, out: ((result.stdout ?? '') + (result.stderr ?? '') + (result.error ? ' ' + result.error.message : '')).trim()};
};
export const REPOSITORY = 'orkestra-ayarlar';
// ADR-0506 K1: every github.com sign-in of gh, the active one first; an older gh without `--json`: the active one only.
export function githubAccounts(run: Run = runTool) {
  const status = run('gh', ['auth', 'status', '--json', 'hosts']);
  try {
    const list = (JSON.parse(status.out).hosts?.['github.com'] ?? []) as {login: string; active?: boolean; state?: string}[];
    const logins = list.filter(entry => entry.login && entry.state !== 'error').sort((x, y) => Number(!!y.active) - Number(!!x.active));
    if (logins.length) return {active: logins.find(entry => entry.active)?.login ?? null, logins: logins.map(entry => entry.login)};
  } catch { /* older gh: below */ }
  const login = run('gh', ['api', 'user', '-q', '.login']);
  return login.ok && login.out ? {active: login.out, logins: [login.out]} : {active: null, logins: [] as string[]};
}
// The signed-in accounts holding `<login>/orkestra-ayarlar`, each asked with its own token.
export function accountRepositories(run: Run, accounts = githubAccounts(run)) {
  return accounts.logins.filter(login => {
    const env: Record<string, string> = {};
    if (login !== accounts.active) {
      const token = run('gh', ['auth', 'token', '--hostname', 'github.com', '--user', login]);
      if (!token.ok || !token.out) return false;
      env.GH_TOKEN = token.out;
    }
    return run('gh', ['repo', 'view', login + '/' + REPOSITORY, '--json', 'name'], env).ok;
  });
}
// The sync repository of the GitHub sign-in: `<login>/orkestra-ayarlar`. ADR-0506 K1: never one of an account other
// than the active one (git pushes with it), never a new one while several accounts are signed in.
export function defaultRepository(run: Run = runTool, create = true) {
  const accounts = githubAccounts(run);
  if (!accounts.active) throw new Error('GitHub girişi yok: gh auth login --web');
  const found = accountRepositories(run, accounts), address = (login: string) => 'https://github.com/' + login + '/' + REPOSITORY + '.git';
  if (found.length > 1) throw new Error(`birden çok eşitleme deposu var (${found.map(login => login + '/' + REPOSITORY).join(', ')}); doğrusunu seç: orkestra setup --from ${address(accounts.active)}`);
  if (found.length === 1) {
    if (found[0] !== accounts.active) throw new Error(`eşitleme deposu ${found[0]}/${REPOSITORY} ama gh'de etkin hesap ${accounts.active}: gh auth switch -u ${found[0]}, sonra yeniden çalıştır`);
    return address(found[0]);
  }
  if (!create) return null;
  if (accounts.logins.length > 1) throw new Error(`birden çok GitHub hesabı girişli (${accounts.logins.join(', ')}) ve hiçbirinde ${REPOSITORY} yok; depo açmadım. Doğru hesaba geç (gh auth switch -u HESAP) ya da adresi ver: orkestra setup --from URL`);
  const name = accounts.active + '/' + REPOSITORY;
  if (!run('gh', ['repo', 'create', name, '--private']).ok) throw new Error('depo açılamadı: gh repo create ' + name + ' --private');
  return address(accounts.active);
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
// ADR-0506 K3: maps whose folder is not on this machine; `remove` drops them.
export function brokenMaps(root: string, remove = false) {
  const file = join(root, 'config', 'paths.local.json');
  let map: Record<string, string> = {};
  try { map = JSON.parse(readFileSync(file, 'utf8')); } catch { return []; }
  const broken = Object.keys(map).filter(from => typeof map[from] !== 'string' || !existsSync(map[from]));
  const lines = broken.map(from => `${from} → ${map[from]}`);
  if (remove && broken.length) { for (const from of broken) delete map[from]; put(file, JSON.stringify(map, null, 2) + '\n'); }
  return lines;
}
// ADR-0506 K6: a profile with a GitHub repository gets its folder on this machine in device.yaml (which never
// travels): the one clone of that repository among the folders Claude Code has opened here. Several clones: named, not chosen.
export function findWorkspaces(root: string, claudeDir: string, write = false) {
  const read = (path: string) => { try { return yaml.parse(readFileSync(path, 'utf8')) ?? {}; } catch { return {}; } };
  const deviceFile = join(root, 'config', 'device.yaml'), device = read(deviceFile);
  const wanted = Object.entries((read(join(root, 'config', 'orchestrator.yaml')).projects ?? {}) as Record<string, any>)
    .filter(([name, profile]) => typeof profile?.github?.repository === 'string' && typeof device.projects?.[name]?.workspace !== 'string');
  const missing = wanted.map(([name]) => name).sort(), added: Record<string, string> = {}, ambiguous: Record<string, string[]> = {};
  if (!wanted.length) return {missing, added, ambiguous};
  let folders: string[] = [];
  for (const file of [join(claudeDir, '.claude.json'), join(dirname(claudeDir), '.claude.json')]) {
    try { folders = Object.keys(JSON.parse(readFileSync(file, 'utf8')).projects ?? {}); break; } catch { /* next */ }
  }
  const clones = new Map<string, string[]>();
  for (const folder of new Set(folders)) {
    // Not a worktree, and apart from the data root (policy refuses a workspace holding it or held by it).
    const apart = (a: string, b: string) => relative(a, b).startsWith('..') || isAbsolute(relative(a, b));
    if (/[\\/]\.claude[\\/]worktrees[\\/]/.test(folder) || !existsSync(join(folder, '.git')) || !apart(folder, root) || !apart(root, folder)) continue;
    const slug = slugOf(originUrl(folder) ?? '');
    if (slug) clones.set(slug, [...(clones.get(slug) ?? []), folder]);
  }
  for (const [name, profile] of wanted) {
    const found = clones.get(String(profile.github.repository).toLowerCase()) ?? [];
    if (found.length === 1) added[name] = found[0];
    else if (found.length > 1) ambiguous[name] = found.sort();
  }
  if (write) for (const [name, folder] of Object.entries(added)) setWorkspace(root, name, folder);
  return {missing: missing.filter(name => !(write && added[name])), added, ambiguous};
}
// One project's workspace in device.yaml; its other entries and comments stay.
function setWorkspace(root: string, name: string, folder: string) {
  const deviceFile = join(root, 'config', 'device.yaml');
  const document = existsSync(deviceFile) ? yaml.parseDocument(readFileSync(deviceFile, 'utf8')) : new yaml.Document({schema_version: 1, projects: {}});
  if (!yaml.isMap(document.get('projects'))) document.set('projects', document.createNode({}));
  document.setIn(['projects', name, 'workspace'], resolve(folder));
  mkdirSync(dirname(deviceFile), {recursive: true});
  atomic(deviceFile, document.toString());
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

// ADR-0506 K2: connected to another repository (`owner/repo` differs): the clone, its mirrors and the last file list go
// to `sync-backup/<time>/`, so the connection is made as on a new machine (no rebase onto an unrelated history).
function leaveOtherRepository(root: string, address: string, now: number) {
  const status = syncStatus(root);
  if (!status.connected || !status.url || slugOf(status.url) === slugOf(address)) return [];
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-'), backup = join(root, 'sync-backup', stamp + '-' + (slugOf(status.url) ?? 'repo').replace('/', '-'));
  const moved: [string, string][] = [];
  for (const [from, to] of [...['.git', 'handoffs', 'memory', 'claude'].map(name => [join(root, 'config', name), join(backup, 'config', name)]),
    [manifestFile(root), join(backup, 'sync-manifest.json')]]) {
    if (!existsSync(from)) continue;
    mkdirSync(dirname(to), {recursive: true});
    renameSync(from, to);
    moved.push([from, to]);
  }
  return moved;
}
// A new machine: the path map (`FROM=TO`, this machine only), the connection, the first sync. Without a URL the
// repository of the GitHub sign-in (ADR-0504); then the path map it can find, the `orkestra` command and what is left.
export type SetupOptions = {run?: Run; home?: string; platform?: string; packageRoot?: string; workspaces?: string[]};
export function setup(root: string, claudeDir: string, url?: string, maps: string[] = [], now = Date.now(), options: SetupOptions = {}) {
  const file = join(root, 'config', 'paths.local.json'), home = options.home ?? homedir(), platform = options.platform ?? process.platform;
  if (maps.length) {
    // ADR-0506 K3: every pair checked before anything is written; `FROM=` removes a map.
    const map = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
    for (const pair of maps) {
      const at = pair.lastIndexOf('=');
      if (at < 1) throw new Error('--map FROM=TO bekleniyor (silmek için FROM=): ' + pair);
      const from = pair.slice(0, at).trim(), to = pair.slice(at + 1).trim();
      if (!to) { delete map[from]; continue; }
      if (!existsSync(to)) throw new Error(`--map hedefi bu cihazda yok: ${to}; klasörün bu cihazdaki gerçek yolunu ver`);
      map[from] = to;
    }
    put(file, JSON.stringify(map, null, 2) + '\n');
  }
  for (const pair of options.workspaces ?? []) {
    // ADR-0506 K6: `PROJECT=FOLDER` names this machine's folder of a profile (device.yaml); checked before it is written.
    const at = pair.indexOf('='), name = pair.slice(0, at).trim(), folder = pair.slice(at + 1).trim();
    if (at < 1 || !folder) throw new Error('--workspace PROJE=KLASOR bekleniyor: ' + pair);
    if (!existsSync(folder)) throw new Error(`--workspace klasörü bu cihazda yok: ${folder}`);
    setWorkspace(root, name, folder);
  }
  const address = url ?? (syncStatus(root).connected ? null : defaultRepository(options.run ?? runTool));
  const moved = address ? leaveOtherRepository(root, address, now) : [];
  let connected: {connected: 'new' | 'updated' | 'kept'; backup: string[]};
  try { connected = address ? connect(root, address, now) : {connected: 'kept', backup: []}; }
  catch (error) { for (const [from, to] of moved.reverse()) renameSync(to, from); throw error; }
  connected.backup = [...moved.map(([, to]) => relative(root, to).replace(/\\/g, '/')), ...connected.backup];
  const result = syncAll(root, claudeDir, now);
  const paths = findPathMap(root, home, platform);
  const packageRoot = options.packageRoot ?? process.env.ORKESTRA_PACKAGE_ROOT;
  const command = packageRoot && existsSync(join(packageRoot, 'entry.mjs')) ? ensureCommand(packageRoot, {folder: commandFolder(home)}) : [];
  const workspaces = findWorkspaces(root, claudeDir, true);
  // ADR-0544: the git hook against AI names and the attribution switches; only for this home's own Claude folder
  // (a run with another one, as in tests, leaves the user's files alone); a test passing `home` keeps git's config there.
  const own = resolve(claudeDir) === resolve(process.env.CLAUDE_CONFIG_DIR || join(home, '.claude'));
  const guard = own ? aiGuard({home, claudeDir, packageRoot, apply: true,
    env: options.home !== undefined ? {...process.env, GIT_CONFIG_GLOBAL: join(home, '.gitconfig')} : undefined}) : {problems: []};
  const left = [...guard.problems,...unmappedFolders(root, platform).map(path => `klasörü bulunamadı: ${path}; orkestra setup --map "${path}=BU_CIHAZDAKI_KLASOR"`),
    ...workspaces.missing.map(name => `${name} projesinin bu cihazdaki klasörü bilinmiyor${workspaces.ambiguous[name] ? ' (birden çok klon: ' + workspaces.ambiguous[name].join(', ') + ')' : ''}; orkestra setup --workspace "${name}=KLASOR"`),
    ...command.filter(entry => !entry.written && entry.reason !== 'güncel').map(entry => `orkestra komutu yazılmadı (${entry.reason}): ${entry.path}`),
    ...result.hookTools.filter(entry => entry.state === 'failed' || entry.state === 'unknown').map(entry => `hook programı kurulamadı: ${entry.program} (${entry.error})${entry.command ? '; kur: ' + entry.command : ''}`)];
  return {connected: connected.connected, backup: connected.backup, ...result, paths, workspaces: workspaces.added, command: command.map(entry => entry.path), left};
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
