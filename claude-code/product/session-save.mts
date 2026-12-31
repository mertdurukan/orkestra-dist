// Session-end save and unsaved work listing (ADR-0487, K-3/K-4).
// At session end (or interactive handoff), Orkestra commits uncommitted work on feature branches and
// pushes when the project's GitHub push policy allows the branch; on the default branch or detached
// HEAD it writes a snapshot ref without touching the working tree or checked-out branch. `orkestra
// unsaved` lists every work tree known to the write-locks DB (and its repository's git worktrees)
// that still has uncommitted files or commits not on any remote.
import {appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {spawn, spawnSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {isMain} from './fsutil.mts';
import {unmerged, unstageSecrets} from './successor.mts';
import {sessionBranch} from './branch-archive.mts';
import {neutral} from './ai-izi.mts';

export type SaveState = 'clean' | 'committed' | 'snapshot' | 'merged' | 'failed';
export type PushState = true | false | 'closed';
export type SaveRecord = {
  at: string;
  session: string;
  label: string;
  tree: string;
  branch: string;
  state: SaveState;
  head: string;
  pushed: PushState;
  error?: string;
};
export type SaveOptions = {
  label: string;
  session: string;
  push?: (branch: string) => boolean;
  root?: string;
  later?: boolean;
};
export type UnsavedTree = {
  tree: string;
  branch: string;
  uncommitted: number;
  unpushed: number;
  label: string;
};

// One key per tree: a symlinked spelling (macOS /var is /private/var, which git prints) is the same tree.
const real = (path: string) => { try { return realpathSync(path); } catch { return resolve(path); } };
const foldKey = (path: string) => process.platform === 'win32' ? real(path).toLowerCase() : real(path);
const lockPath = (root: string) => join(root, 'state', 'write-locks-v1.sqlite3');
const logPath = (root: string) => join(root, 'state', 'session-save.jsonl');

// A push waits for the repository's own pre-push hook, which may run its tests.
const PUSH_MS = 10 * 60_000;
function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv) {
  const result = spawnSync('git', args, {cwd, encoding: 'utf8', windowsHide: true, timeout: args[0] === 'push' ? PUSH_MS : 30000, ...(env ? {env} : {})});
  return {
    ok: result.status === 0,
    out: (result.stdout ?? '').trim(),
    raw: result.stdout ?? '',
    err: ((result.stderr ?? '') + (result.stdout ?? '')).trim().slice(0, 300),
  };
}

const TURKISH: Record<string, string> = {ç: 'c', ğ: 'g', ı: 'i', İ: 'i', ö: 'o', ş: 's', ü: 'u', Ç: 'c', Ğ: 'g', Ö: 'o', Ş: 's', Ü: 'u'};
function slug(label: string): string {
  const folded = label.replace(/[çğıİöşüÇĞÖŞÜ]/g, ch => TURKISH[ch] ?? ch).toLowerCase();
  return folded.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'oturum';
}
function shortSession(session: string): string {
  return session.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 8) || '00000000';
}

function defaultBranches(tree: string): Set<string> {
  const ref = git(tree, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
  if (ref.ok && ref.out) {
    const name = ref.out.replace(/^origin\//, '');
    if (name) return new Set([name]);
  }
  return new Set(['main', 'master']);
}

// A repository without an origin has nothing to push to: its commits are not "unpushed" work.
const hasOrigin = (tree: string) => git(tree, ['remote', 'get-url', 'origin']).ok;

function hasUnpushed(tree: string, branch: string): boolean {
  if (!hasOrigin(tree)) return false;
  const upstream = git(tree, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  if (upstream.ok && upstream.out) {
    const count = git(tree, ['rev-list', '--count', `${upstream.out}..HEAD`]);
    return count.ok && Number(count.out) > 0;
  }
  const remoteRef = `refs/remotes/origin/${branch}`;
  if (git(tree, ['rev-parse', '--verify', '--quiet', remoteRef]).ok) {
    const count = git(tree, ['rev-list', '--count', `${remoteRef}..HEAD`]);
    return count.ok && Number(count.out) > 0;
  }
  const count = git(tree, ['rev-list', '--count', 'HEAD', '--not', '--remotes']);
  return count.ok && Number(count.out) > 0;
}

function appendRecord(root: string | undefined, record: SaveRecord): SaveRecord {
  if (!root) return record;
  try {
    mkdirSync(join(root, 'state'), {recursive: true});
    appendFileSync(logPath(root), JSON.stringify(record) + '\n', 'utf8');
  } catch { /* never throw from session-save logging */ }
  return record;
}

// Pushes and writes the record. `later` (ADR-0603): in a process of its own, which writes the record when the push ends;
// a hook that answers a session, above all the server all sessions share, never waits for the network.
function pushRecord(root: string | undefined, record: SaveRecord, args: string[], later?: boolean): SaveRecord {
  if (later && root) {
    const failed = (error: unknown) => { appendRecord(root, {...record, error: 'push not started: ' + (error instanceof Error ? error.message : String(error))}); };
    try {
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'push', root, JSON.stringify(record), ...args],
        {cwd: tmpdir(), detached: true, stdio: 'ignore', windowsHide: true});
      child.on('error', failed);
      child.unref();
    } catch (error) { failed(error); }
    return record;
  }
  const sent = git(record.tree, args);
  return appendRecord(root, {...record, pushed: sent.ok, ...(sent.ok ? {} : {error: sent.err || 'git push'})});
}

export function saveTree(tree: string, options: SaveOptions): SaveRecord | null {
  if (!tree || !existsSync(tree)) return null;
  const inside = git(tree, ['rev-parse', '--is-inside-work-tree']);
  if (!inside.ok || inside.out !== 'true') return null;

  const at = new Date().toISOString();
  const {label, session, root} = options;
  const headOf = () => git(tree, ['rev-parse', '--short', 'HEAD']).out;
  const branch = git(tree, ['branch', '--show-current']).out;
  type Extras = {branch?: string; head?: string; error?: string};
  const entry = (state: SaveState, pushed: PushState, extras: Extras = {}): SaveRecord => ({
    at, session, label, tree,
    branch: extras.branch ?? (branch || 'HEAD'),
    state,
    head: extras.head ?? headOf(),
    pushed,
    ...(extras.error ? {error: extras.error} : {}),
  });
  const finish = (state: SaveState, pushed: PushState, extras: Extras = {}) => appendRecord(root, entry(state, pushed, extras));

  const status = git(tree, ['status', '--porcelain']);
  if (!status.ok) return finish('failed', false, {error: status.err || 'git status'});
  const dirty = status.out.length > 0;
  // A tree with an open merge conflict gets the snapshot too: a commit would close the conflict (ADR-0603).
  const isDefault = !branch || defaultBranches(tree).has(branch) || unmerged(tree);

  if (!isDefault) {
    let state: SaveState = 'clean';
    if (dirty) {
      const add = git(tree, ['add', '-A']);
      if (!add.ok) return finish('failed', false, {error: add.err || 'git add'});
      try { unstageSecrets(tree); } catch (error) { return finish('failed', false, {error: (error as Error).message}); }
      if (!git(tree, ['diff', '--cached', '--quiet']).ok) {
        const commit = git(tree, ['commit', '-m', `Oturum sonu otomatik commit (${neutral(label)})`]);
        if (!commit.ok) return finish('failed', false, {error: commit.err || 'git commit'});
        state = 'committed';
      }
    }
    if (!hasUnpushed(tree, branch)) return finish(state, false);
    if (!options.push?.(branch)) return finish(state, 'closed');
    return pushRecord(root, entry(state, false), ['push', '-u', 'origin', branch], options.later);
  }

  // Default branch or detached HEAD: snapshot via a temporary index without touching HEAD or working tree.
  if (!dirty) return finish('clean', false);
  const created = snapshotCommit(tree, `Oturum sonu otomatik commit (${neutral(label)})`);
  if ('error' in created) return finish('failed', false, {error: created.error});
  const snapBranch = `orkestra/oturum/${slug(neutral(label))}-${shortSession(session)}`;
  const updated = git(tree, ['update-ref', `refs/heads/${snapBranch}`, created.sha]);
  if (!updated.ok) return finish('failed', false, {error: updated.err || 'git update-ref'});
  const head = created.sha.slice(0, 7);
  if (!hasOrigin(tree)) return finish('snapshot', false, {branch: snapBranch, head});
  if (!options.push?.(snapBranch)) return finish('snapshot', 'closed', {branch: snapBranch, head});
  return pushRecord(root, entry('snapshot', false, {branch: snapBranch, head}), ['push', 'origin', `refs/heads/${snapBranch}:refs/heads/${snapBranch}`], options.later);
}

// A commit of the working tree as it stands (untracked files included, secret-looking new files left out) on
// top of HEAD, made through a temporary index: HEAD, the index and the working tree stay untouched.
export function snapshotCommit(tree: string, message: string): {sha: string} | {error: string} {
  const idx = git(tree, ['rev-parse', '--git-path', 'index']);
  if (!idx.ok || !idx.out) return {error: idx.err || 'git rev-parse --git-path index'};
  const indexPath = resolve(tree, idx.out);
  const tmpIndex = join(tmpdir(), 'orkestra-session-index-' + randomBytes(6).toString('hex'));
  try {
    if (existsSync(indexPath)) copyFileSync(indexPath, tmpIndex);
    // A machine with no git identity (a fresh CI runner) would fail commit-tree and lose the snapshot.
    const named = ['user.name', 'user.email'].every(key => git(tree, ['config', key]).ok);
    const who = named ? {} : {GIT_AUTHOR_NAME: 'orkestra', GIT_AUTHOR_EMAIL: 'orkestra@localhost', GIT_COMMITTER_NAME: 'orkestra', GIT_COMMITTER_EMAIL: 'orkestra@localhost'};
    const env = {...who, ...process.env, GIT_INDEX_FILE: tmpIndex};
    const add = git(tree, ['add', '-A'], env);
    if (!add.ok) return {error: add.err || 'git add'};
    unstageSecrets(tree, env);
    const wrote = git(tree, ['write-tree'], env);
    if (!wrote.ok || !wrote.out) return {error: wrote.err || 'git write-tree'};
    const parent = git(tree, ['rev-parse', '--verify', 'HEAD']);
    const created = git(tree, ['commit-tree', wrote.out, ...(parent.ok && parent.out ? ['-p', parent.out] : []), '-m', message], env);
    return created.ok && created.out ? {sha: created.out} : {error: created.err || 'git commit-tree'};
  } catch (error) {
    return {error: error instanceof Error ? error.message : String(error)};
  } finally {
    rmSync(tmpIndex, {force: true});
  }
}

export function saveTrees(
  root: string,
  trees: string[],
  options: {label: string; session: string; push?: (tree: string, branch: string) => boolean; later?: boolean},
): SaveRecord[] {
  const unique = new Map<string, string>();
  for (const tree of trees) {
    if (!tree) continue;
    const key = foldKey(tree);
    if (!unique.has(key)) unique.set(key, tree);
  }
  const results: SaveRecord[] = [];
  for (const tree of unique.values()) {
    const rec = saveTree(tree, {
      label: options.label,
      session: options.session,
      root,
      later: options.later,
      push: options.push ? (branch: string) => options.push!(tree, branch) : undefined,
    });
    if (rec) results.push(rec);
  }
  return results;
}

// Handoff workspace push (ADR-0487): the workspace keeps its ADR-0374 commitWorkspace commit; push it if allowed.
export function pushCommittedTree(
  root: string,
  tree: string,
  branch: string,
  state: 'clean' | 'committed',
  options: {label: string; session: string; push?: (branch: string) => boolean; later?: boolean},
): SaveRecord | null {
  if (!tree || !branch || !existsSync(tree)) return null;
  if (!hasUnpushed(tree, branch)) return null;
  const at = new Date().toISOString();
  const head = git(tree, ['rev-parse', '--short', 'HEAD']).out;
  if (!options.push?.(branch)) {
    return appendRecord(root, {at, session: options.session, label: options.label, tree, branch, state, head, pushed: 'closed'});
  }
  return pushRecord(root, {at, session: options.session, label: options.label, tree, branch, state, head, pushed: false}, ['push', '-u', 'origin', branch], options.later);
}

// Archive delivery (ADR-0528): a Claude Desktop session branch (claude/…, ADR-0544: or `<prefix>/<name>-<6 hex>`) is rebased onto origin's default
// branch and pushed there. The user's checkout and local default branch are not touched. Runs after
// saveTree, only when the push policy opens the default branch. A conflict or a failed push puts the
// branch back where it was; the failure waits in delivery-failed.jsonl for the repository's next SessionStart.
const failedPath = (root: string) => join(root, 'state', 'delivery-failed.jsonl');
const repoOf = (tree: string) => { const dir = git(tree, ['rev-parse', '--git-common-dir']); return dir.ok && dir.out ? foldKey(resolve(tree, dir.out)) : ''; };
export function deliverToMain(tree: string, options: {label: string; session: string; root?: string; queue?: string; push?: (branch: string) => boolean}): SaveRecord | null {
  const branch = git(tree, ['branch', '--show-current']).out;
  if (!sessionBranch(branch) || !hasOrigin(tree)) return null;
  const main = options.queue ?? [...defaultBranches(tree)][0];
  if (!options.queue && !options.push?.(main)) return null;
  const at = new Date().toISOString(), start = git(tree, ['rev-parse', 'HEAD']).out;
  const record = (state: SaveState, pushed: PushState, error?: string) => {
    if (error && options.root) try {
      mkdirSync(join(options.root, 'state'), {recursive: true});
      appendFileSync(failedPath(options.root), JSON.stringify({at, repo: repoOf(tree), tree, branch, label: options.label, error}) + '\n', 'utf8');
    } catch (failure) { console.error('orkestra delivery: ' + (failure instanceof Error ? failure.message : String(failure))); }
    return appendRecord(options.root, {at, session: options.session, label: options.label, tree, branch: main, state,
      head: git(tree, ['rev-parse', '--short', 'HEAD']).out, pushed, ...(error ? {error} : {})});
  };
  if (git(tree, ['status', '--porcelain']).out) return record('failed', false, 'uncommitted files left in the session tree');
  const fetched = git(tree, ['fetch', '-q', 'origin', main]);
  if (!fetched.ok) return record('failed', false, fetched.err || 'git fetch');
  // ADR-0592: with a delivery branch the work joins the local queue, unpushed; `orkestra deliver` sends it.
  const waiting = `refs/heads/${main}`;
  const remote = options.queue && git(tree, ['rev-parse', '--verify', '-q', waiting]).ok ? waiting : `refs/remotes/origin/${main}`;
  if (git(tree, ['rev-list', '--count', `${remote}..HEAD`]).out === '0') return null;
  const rebased = git(tree, ['rebase', '-q', remote]);
  if (!rebased.ok) { git(tree, ['rebase', '--abort']); return record('failed', false, rebased.err || 'git rebase'); }
  const pushed = git(tree, options.queue ? ['fetch', '-q', '.', `HEAD:${waiting}`] : ['push', 'origin', `HEAD:${waiting}`]);
  if (pushed.ok) return record('merged', !options.queue);
  git(tree, ['reset', '-q', '--hard', start]);
  return record('failed', false, pushed.err || 'git push');
}
// ADR-0600: a daily delivery that failed or waits for the user, read like a failed archive delivery.
export function noteDelivery(root: string, cwd: string, kind: 'daily' | 'held' | 'unstable', error: string) {
  mkdirSync(join(root, 'state'), {recursive: true});
  appendFileSync(failedPath(root), JSON.stringify({at: new Date().toISOString(), repo: repoOf(cwd), kind, error: error.slice(-1500)}) + '\n', 'utf8');
}
// The failures of the repository the session starts in, once: they leave the file when read.
export function takeDeliveryFailures(root: string, cwd: string): {branch: string; label: string; error: string; kind?: 'daily' | 'held' | 'unstable'}[] {
  const file = failedPath(root);
  if (!cwd || !existsSync(file)) return [];
  const repo = repoOf(cwd);
  if (!repo) return [];
  const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const mine = lines.filter(line => { try { return JSON.parse(line).repo === repo; } catch { return false; } });
  if (!mine.length) return [];
  writeFileSync(file, lines.filter(line => !mine.includes(line)).map(line => line + '\n').join(''), 'utf8');
  return mine.map(line => JSON.parse(line));
}

// ---- unsaved work listing (`orkestra unsaved`) -------------------------------------------------
export function unsavedTrees(root: string): UnsavedTree[] {
  const file = lockPath(root);
  if (!existsSync(file)) return [];
  const writers = new Map<string, {path: string; label: string}>();
  const db = new DatabaseSync(file, {open: true});
  try {
    const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='locks'").get();
    if (!table) return [];
    for (const row of db.prepare('SELECT tree, label FROM locks').all() as any[]) {
      const candidate = String(row.tree ?? '');
      if (!candidate || !existsSync(candidate) || !existsSync(join(candidate, '.git'))) continue;
      writers.set(foldKey(candidate), {path: candidate, label: String(row.label ?? 'unknown')});
    }
  } finally {
    db.close();
  }
  if (!writers.size) return [];

  // Expand each known work tree with `git worktree list` of its repository.
  const candidates = new Map<string, string>();
  for (const [key, entry] of writers) {
    if (!candidates.has(key)) candidates.set(key, entry.path);
    const listed = git(entry.path, ['worktree', 'list', '--porcelain']);
    if (!listed.ok) continue;
    for (const line of listed.raw.split(/\r?\n/)) {
      if (!line.startsWith('worktree ')) continue;
      const wt = resolve(line.slice('worktree '.length).trim());
      if (!existsSync(wt) || !existsSync(join(wt, '.git'))) continue;
      // Prefer git's canonical casing for display.
      candidates.set(foldKey(wt), wt);
    }
  }

  const items: UnsavedTree[] = [];
  for (const [key, tree] of candidates) {
    const status = git(tree, ['status', '--porcelain']);
    if (!status.ok) continue;
    const uncommitted = status.raw.split(/\r?\n/).filter(line => line.length > 0).length;
    const hasHead = git(tree, ['rev-parse', '--verify', '--quiet', 'HEAD']).ok;
    let unpushed = 0;
    if (hasHead && hasOrigin(tree)) {
      const count = git(tree, ['rev-list', '--count', 'HEAD', '--not', '--remotes']);
      if (count.ok) unpushed = Number(count.out) || 0;
    }
    if (uncommitted === 0 && unpushed === 0) continue;
    const branch = git(tree, ['branch', '--show-current']).out || 'HEAD';
    const label = writers.get(key)?.label ?? 'unknown';
    items.push({tree, branch, uncommitted, unpushed, label});
  }
  return items.sort((a, b) => a.tree.localeCompare(b.tree));
}

export function formatUnsaved(items: UnsavedTree[]): string {
  if (!items.length) return 'No unsaved work.';
  return items
    .map(i => `${i.tree} · ${i.branch} · ${i.uncommitted} files uncommitted · ${i.unpushed} commits not pushed · last writer: ${i.label}`)
    .join('\n');
}

export function unsavedCommand(root: string, options: {json?: boolean} = {}) {
  const items = unsavedTrees(root);
  if (options.json) return {items};
  return {ok: true, report: formatUnsaved(items), items};
}

if (isMain(import.meta.url) && process.argv[2] === 'push') {
  const [root, record, ...args] = process.argv.slice(3);
  pushRecord(root, JSON.parse(record), args);
}
