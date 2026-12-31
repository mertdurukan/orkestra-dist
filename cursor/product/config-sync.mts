// Project rules and the sync repository (ADR-0397).
// Project rules: `config/rules/<owner>/<repo>.md` in the data root, matched by the session folder's
// `origin` remote, so the project repository itself carries nothing and a clone on another machine
// finds the same file. Sync: the `config` folder is a git repository of the user's own (a private
// GitHub repository); `device.yaml` stays out (paths and credential references of this machine).
// The user's own git / gh sign-in is used; no token is stored.
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { treeOf } from './topics.mts';

export const RULES_CHARS = 4000;
// ADR-0503: backups too (`device.yaml.bak` holds this machine's paths).
const IGNORE = 'device.yaml*\n*.bak*\n*.local.*\n*.tmp\n';
const SEGMENT = /^[a-z0-9][a-z0-9._-]{0,99}$/;
const BRANCH = 'main';

// ---- project rules ------------------------------------------------------------------------------
// The `.git/config` of the repository holding `cwd`, through a worktree's gitdir and its commondir.
function gitConfigOf(cwd: string): string | null {
  const tree = treeOf(cwd);
  if (!tree) return null;
  let dir = join(tree, '.git');
  try {
    if (statSync(dir).isFile()) {
      const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(dir, 'utf8'));
      if (!match) return null;
      dir = resolve(tree, match[1].trim());
      const common = join(dir, 'commondir');
      if (existsSync(common)) dir = resolve(dir, readFileSync(common, 'utf8').trim());
    }
  } catch { return null; }
  return join(dir, 'config');
}
export function originUrl(cwd: string): string | null {
  const file = gitConfigOf(cwd);
  if (!file) return null;
  let text: string;
  try { text = readFileSync(file, 'utf8'); } catch { return null; }
  let inOrigin = false;
  for (const line of text.split(/\r?\n/)) {
    const section = /^\s*\[(.+)\]\s*$/.exec(line);
    if (section) { inOrigin = /^remote\s+"origin"$/.test(section[1].trim()); continue; }
    const url = inOrigin && /^\s*url\s*=\s*(.+?)\s*$/.exec(line);
    if (url) return url[1];
  }
  return null;
}
// `https://github.com/Owner/Repo.git`, `git@github.com:Owner/Repo.git`, `ssh://git@host/owner/repo` → `owner/repo`.
export function slugOf(url: string): string | null {
  const parts = url.trim().replace(/\/+$/, '').replace(/\.git$/i, '').split(/[/:]/).filter(Boolean);
  if (parts.length < 2) return null;
  const [owner, repo] = parts.slice(-2).map(part => part.toLowerCase());
  return SEGMENT.test(owner) && SEGMENT.test(repo) ? `${owner}/${repo}` : null;
}
export function rulesFile(root: string, slug: string) {
  const [owner, repo] = slug.split('/');
  if (!SEGMENT.test(owner ?? '') || !SEGMENT.test(repo ?? '') || slug.split('/').length !== 2) throw new Error('proje adı owner/repo biçiminde olmalı');
  return join(root, 'config', 'rules', owner, repo + '.md');
}
// The model-facing block (English, ADR-0386), or null without a remote or a file.
export function projectRules(root: string, cwd: string, env: Record<string, string | undefined> = process.env): string | null {
  if (env.ORKESTRA_RULES === '0' || !cwd) return null;
  const url = originUrl(cwd), slug = url ? slugOf(url) : null;
  if (!slug) return null;
  let text: string;
  try { text = readFileSync(rulesFile(root, slug), 'utf8').trim(); } catch { return null; }
  if (!text) return null;
  const clipped = text.length > RULES_CHARS ? text.slice(0, RULES_CHARS) + '\n[clipped: the rest is over the limit]' : text;
  return `# Project rules (${slug})\nThese add to the working rules; where they conflict, these win.\n\n${clipped}`;
}
export function listRules(root: string) {
  const base = join(root, 'config', 'rules'), found: {slug: string; path: string; text: string; size: number}[] = [];
  const names = (dir: string) => { try { return readdirSync(dir, {withFileTypes: true}); } catch { return []; } };
  for (const owner of names(base)) {
    if (!owner.isDirectory() || !SEGMENT.test(owner.name)) continue;
    for (const file of names(join(base, owner.name))) {
      const repo = file.name.replace(/\.md$/, '');
      if (!file.isFile() || !file.name.endsWith('.md') || !SEGMENT.test(repo)) continue;
      const path = join(base, owner.name, file.name), text = readFileSync(path, 'utf8');
      found.push({slug: `${owner.name}/${repo}`, path, text, size: text.trim().length});
    }
  }
  return found.sort((a, b) => a.slug.localeCompare(b.slug));
}
export function saveRules(root: string, slug: string, text: string) {
  if (typeof text !== 'string') throw new Error('metin gerekli');
  if (text.trim().length > RULES_CHARS) throw new Error(`proje kuralları en çok ${RULES_CHARS} karakter olabilir (şu an ${text.trim().length})`);
  const path = rulesFile(root, slug.trim().toLowerCase());
  mkdirSync(dirname(path), {recursive: true});
  writeFileSync(path, text.endsWith('\n') ? text : text + '\n');
  return {path};
}

// ---- sync repository ----------------------------------------------------------------------------
type Run = {ok: boolean; out: string; err: string};
function git(dir: string, args: string[], timeout = 120_000, env: Record<string, string> = {}): Run {
  // Paths as they are: git quotes a name outside ASCII, and the quoted one matches no file.
  const result = spawnSync('git', ['-c', 'core.quotepath=off', ...args], {cwd: dir, encoding: 'utf8', windowsHide: true, timeout,
    env: {...process.env, GIT_TERMINAL_PROMPT: '0', ...env}});
  return {ok: result.status === 0, out: (result.stdout ?? '').trim(), err: (result.stderr ?? result.error?.message ?? '').trim()};
}
function must(dir: string, args: string[], what: string, env: Record<string, string> = {}) {
  const run = git(dir, args, 120_000, env);
  if (!run.ok) throw new Error(`${what}: ${run.err.split('\n').filter(Boolean).at(-1) ?? 'git hatası'}`);
  return run.out;
}
// ADR-0527: git fetches and pushes a github.com repository with its owner's gh token, whichever gh account is
// active (a work account may be). Passed in the environment, never in arguments or .git/config. No token: git's own sign-in.
const ghToken = (owner: string) => {
  const result = spawnSync('gh', ['auth', 'token', '--hostname', 'github.com', '--user', owner], {encoding: 'utf8', windowsHide: true, timeout: 30_000});
  return result.status === 0 ? (result.stdout ?? '').trim() || undefined : undefined;
};
export function ownerAuth(url: string, token: (owner: string) => string | undefined = ghToken): Record<string, string> {
  const owner = /^https:\/\/github\.com\//i.test(url.trim()) ? slugOf(url)?.split('/')[0] : undefined;
  const value = owner ? token(owner) : undefined;
  if (!value) return {};
  return {GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
    GIT_CONFIG_VALUE_0: 'AUTHORIZATION: basic ' + Buffer.from('x-access-token:' + value).toString('base64')};
}
const configDir = (root: string) => join(root, 'config');
const connected = (root: string) => existsSync(join(configDir(root), '.git'));
// An https address with a user or token in it would put a secret into .git/config.
export function checkUrl(url: string) {
  const value = url.trim();
  if (/\s/.test(value) || value.startsWith('-')) throw new Error('depo adresi geçersiz');
  if (/^https?:\/\/[^/]*@/i.test(value)) throw new Error('adreste kullanıcı adı ya da token olmamalı; git oturumu kullanılır');
  if (!/^(?:https:\/\/|ssh:\/\/|file:\/\/|[\w.-]+@[\w.-]+:)/i.test(value) || !slugOf(value)) throw new Error('depo adresi https://, ssh:// ya da git@host:owner/repo biçiminde olmalı');
  return value;
}
// Commits need an identity: the user's own, else a neutral one for this folder only.
function identity(dir: string): string[] {
  return git(dir, ['config', 'user.email']).out ? [] : ['-c', 'user.name=Orkestra', '-c', 'user.email=orkestra@localhost'];
}
function commitAll(dir: string, message: string) {
  must(dir, ['add', '-A'], 'git add');
  if (git(dir, ['diff', '--cached', '--quiet']).ok) return false;
  must(dir, [...identity(dir), 'commit', '-q', '-m', message], 'commit');
  return true;
}
const remoteHas = (dir: string) => git(dir, ['rev-parse', '--verify', '-q', `refs/remotes/origin/${BRANCH}`]).ok;

export function syncStatus(root: string) {
  const dir = configDir(root);
  if (!connected(root)) return {connected: false as const};
  // The address as written, before any `url.*.insteadOf` rewrite.
  const url = git(dir, ['config', '--get', 'remote.origin.url']).out || null;
  let last: number | null = null;
  try { last = statSync(join(dir, '.git', 'FETCH_HEAD')).mtimeMs; } catch { /* never fetched */ }
  const pending = git(dir, ['status', '--porcelain']).out.split('\n').filter(Boolean).length;
  const ahead = remoteHas(dir) ? Number(git(dir, ['rev-list', '--count', `origin/${BRANCH}..HEAD`]).out || 0) : null;
  return {connected: true as const, url, last, pending, ahead};
}

// Connect `config` to the user's repository. A repository that already holds settings wins; local files
// it would overwrite are copied to `sync-backup/<time>/` first. A failure leaves no half connection.
export function connect(root: string, url: string, now = Date.now()) {
  const address = checkUrl(url), dir = configDir(root);
  mkdirSync(dir, {recursive: true});
  if (connected(root)) {
    must(dir, ['remote', 'set-url', 'origin', address], 'remote');
    return {...sync(root, now), connected: 'updated' as const, backup: [] as string[]};
  }
  const created = !existsSync(join(dir, '.git'));
  try {
    must(dir, ['init', '-q', '-b', BRANCH], 'git init');
    // Files stay byte for byte the same on every machine (a global autocrlf would rewrite them).
    must(dir, ['config', 'core.autocrlf', 'false'], 'git config');
    if (!existsSync(join(dir, '.gitignore'))) writeFileSync(join(dir, '.gitignore'), IGNORE);
    must(dir, ['remote', 'add', 'origin', address], 'remote');
    must(dir, ['fetch', '-q', 'origin'], 'depoya ulaşılamadı', ownerAuth(address));
    const backup: string[] = [];
    if (remoteHas(dir)) {
      const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
      for (const path of must(dir, ['ls-tree', '-r', '--name-only', `origin/${BRANCH}`], 'ls-tree').split('\n').filter(Boolean)) {
        const local = join(dir, path);
        if (!existsSync(local)) continue;
        const theirs = git(dir, ['show', `origin/${BRANCH}:${path}`]);
        if (theirs.ok && theirs.out === readFileSync(local, 'utf8').trim()) continue;
        const target = join(root, 'sync-backup', stamp, path);
        mkdirSync(dirname(target), {recursive: true});
        copyFileSync(local, target);
        backup.push(relative(root, target).replace(/\\/g, '/'));
      }
      must(dir, ['checkout', '-q', '-f', '-B', BRANCH, `origin/${BRANCH}`], 'checkout');
      must(dir, ['branch', '-q', `--set-upstream-to=origin/${BRANCH}`], 'upstream');
    }
    return {...sync(root, now), connected: 'new' as const, backup};
  } catch (error) {
    if (created) rmSync(join(dir, '.git'), {recursive: true, force: true});
    throw error;
  }
}

const names = (dir: string, args: string[]) => git(dir, args).out.split('\n').filter(Boolean);
// The unsent commits become one, so a conflict is decided once; the local files the repository may win over are kept aside.
function squash(root: string, dir: string, now: number, conflicts: 'local' | 'repository') {
  const base = must(dir, ['merge-base', 'HEAD', `origin/${BRANCH}`], 'merge-base');
  if (conflicts === 'repository') {
    const theirs = new Set(names(dir, ['diff', '--name-only', base, `origin/${BRANCH}`]));
    for (const path of names(dir, ['diff', '--name-only', base, 'HEAD'])) {
      if (!theirs.has(path) || !existsSync(join(dir, path))) continue;
      const target = join(root, 'sync-backup', new Date(now).toISOString().replace(/[:.]/g, '-'), path);
      mkdirSync(dirname(target), {recursive: true});
      copyFileSync(join(dir, path), target);
    }
  }
  if (Number(must(dir, ['rev-list', '--count', `${base}..HEAD`], 'rev-list')) < 2) return;
  const message = must(dir, ['log', '-1', '--format=%s'], 'log');
  must(dir, ['reset', '-q', '--soft', base], 'reset');
  commitAll(dir, message);
}
// What `-X` leaves open: a file one side deleted. It is taken whole from the chosen side.
function decide(dir: string, files: string[], side: string) {
  for (const file of files) git(dir, git(dir, ['cat-file', '-e', `${side}:${file}`]).ok ? ['checkout', side, '--', file] : ['rm', '-q', '-f', '--', file]);
  return files.length > 0 && git(dir, ['-c', 'core.editor=true', ...identity(dir), 'rebase', '--continue']).ok;
}

// Commit local changes, take the repository's (rebase), push. A conflict aborts the rebase: the local
// change stays in its commit and the reason is returned as an error. The user's answer (ADR-0604) decides the
// conflicting lines: `local` or `repository`, whose local files are first copied to `sync-backup/<time>/`.
export function sync(root: string, now = Date.now(), conflicts?: 'local' | 'repository') {
  const dir = configDir(root);
  if (!connected(root)) throw new Error('eşitleme deposu bağlı değil');
  const committed = commitAll(dir, `Orkestra ayarları ${new Date(now).toISOString().slice(0, 16).replace('T', ' ')}`);
  const auth = ownerAuth(git(dir, ['remote', 'get-url', 'origin']).out);
  must(dir, ['fetch', '-q', 'origin'], 'depoya ulaşılamadı', auth);
  let pulled = 0;
  if (remoteHas(dir)) {
    pulled = Number(git(dir, ['rev-list', '--count', `HEAD..origin/${BRANCH}`]).out || 0);
    if (pulled && conflicts) squash(root, dir, now, conflicts);
    // In a rebase `ours` is the repository and `theirs` the local commit.
    const side = conflicts ? ['-X', conflicts === 'local' ? 'theirs' : 'ours'] : [];
    if (pulled && !git(dir, [...identity(dir), 'rebase', '-q', ...side, `origin/${BRANCH}`]).ok) {
      const files = names(dir, ['diff', '--name-only', '--diff-filter=U']);
      if (!conflicts || !decide(dir, files, conflicts === 'local' ? 'REBASE_HEAD' : 'HEAD')) {
        git(dir, ['rebase', '--abort']);
        throw new Error(`çakışma (${files.join(', ') || 'bilinmeyen dosya'}): yerel değişiklik commit'te duruyor. Bu cihazdakini tutmak için: orkestra sync --conflicts local; depodakini almak için: orkestra sync --conflicts repository`);
      }
    }
  }
  const ahead = remoteHas(dir) ? Number(git(dir, ['rev-list', '--count', `origin/${BRANCH}..HEAD`]).out || 0)
    : Number(git(dir, ['rev-list', '--count', 'HEAD']).out || 0);
  if (ahead) must(dir, ['push', '-q', '-u', 'origin', `HEAD:${BRANCH}`], 'push', auth);
  return {committed, pulled, pushed: ahead};
}
