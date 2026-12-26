// Merged session branches leave the branch list at turn end (ADR-0427, ADR-0459). Turn-end commit and
// merge (ADR-0380, ADR-0410, ADR-0411) were removed in ADR-0485: the agent commits, merges and pushes
// by the project's own rules; Orkestra only clears the session branches whose work already landed.
// ADR-0488: the sweep runs in its own detached process, one at a time per repository, and remembers
// the branches it found open: inside the hook server it held the event loop for 37 s per turn end in a
// repository with 67 open session branches.
import {spawn, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {appendFileSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync} from 'node:fs';
import {constants, setPriority, tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {isMain} from './fsutil.mts';

// git runs on the repository's common directory from a neutral folder (ADR-0488): a sweep that outlives the
// turn never holds a session's work tree, which Claude Desktop removes when it archives the session.
const run = (repo: string, args: string[]) => {
  const result = spawnSync('git', ['--git-dir=' + repo, ...args], {cwd: tmpdir(), encoding: 'utf8', windowsHide: true, timeout: 30000});
  return {ok: result.status === 0, status: result.status, out: (result.stdout ?? '').trim(),
    err: ((result.stderr ?? '') + (result.stdout ?? '')).trim().slice(0, 300)};
};

// The common git directory of a work tree, read from the files: `.git` is the directory, or a file naming
// a linked tree's directory, whose `commondir` names the shared one. Null outside a repository.
export function gitDir(tree: string): string | null {
  const dot = join(tree, '.git');
  try {
    if (statSync(dot).isDirectory()) return resolve(dot);
    const linked = resolve(tree, /^gitdir:\s*(.+)$/m.exec(readFileSync(dot, 'utf8'))?.[1]?.trim() ?? '');
    try { return resolve(linked, readFileSync(join(linked, 'commondir'), 'utf8').trim()); } catch { return linked; }
  } catch { return null; }
}

// Branches found open, by ref: `<branch tip> <target tip>`. Both unchanged means the verdict stands.
export type Open = Record<string, string>;

// A Claude desktop session branch: `claude/…`, or under the account's own prefix (ADR-0544: `feature/…` once the
// prefix is not `claude`), `<prefix>/<words>-<6 hex>`.
export const sessionBranch = (name: string) => name.startsWith('claude/') || /^[A-Za-z0-9][\w.-]*\/[a-z0-9-]+-[0-9a-f]{6}$/.test(name);
// Session branches (`claude/…`) whose tip the target already contains and that no work tree has
// checked out move to refs/arsiv/birlesti/<branch> (ADR-0427): the commit stays reachable, the branch
// list shows only open work. A session's branch stays while its work tree lives; it goes at a later
// turn end, once the app has archived the session and removed the tree. Unmerged branches are kept.
// Contained means the tip is in the target, or its changes reached the target under other commit ids
// (ADR-0459): every commit has an equal patch there (rebase, cherry-pick; later edits on the target do
// not matter), or merging the branch into the target changes no file (squash).
// `known` (ADR-0488): a branch found open at the same branch and target tips is not checked again.
export function archiveMerged(tree: string, target: string, known: Open = {}):
  {archived: string[]; failed: string[]; open: Open; checked: number} {
  const targetRef = 'refs/heads/' + target;
  const repo = gitDir(tree);
  if (!repo) return {archived: [], failed: ['git deposu yok'], open: {}, checked: 0};
  const heads = run(repo, ['for-each-ref', '--format=%(objectname) %(refname)', 'refs/heads/']);
  const list = run(repo, ['worktree', 'list', '--porcelain']);
  const targetTip = run(repo, ['rev-parse', targetRef + '^{commit}']);
  const targetTree = run(repo, ['rev-parse', targetRef + '^{tree}']);
  const archived: string[] = [], failed: string[] = [], open: Open = {};
  let checked = 0;
  if (!heads.ok || !list.ok || !targetTip.ok || !targetTree.ok)
    return {archived, failed: [!heads.ok ? 'git for-each-ref' : !list.ok ? 'git worktree list' : target + ' dalı yok'], open, checked};
  const held = new Set(list.out.split('\n').filter(line => line.startsWith('branch ')).map(line => line.slice(7).trim()));
  // One call answers the ancestor test for every branch.
  const merged = run(repo, ['for-each-ref', '--merged=' + targetRef, '--format=%(refname)', 'refs/heads/']);
  const ancestors = new Set(merged.ok ? merged.out.split('\n').filter(Boolean) : []);
  const picked = (tip: string) => { const cherry = run(repo, ['cherry', targetRef, tip]);
    return cherry.ok && !cherry.out.split('\n').some(line => line.startsWith('+')); };
  const contained = (ref: string, tip: string) => ancestors.has(ref) || picked(tip)
    || run(repo, ['merge-tree', '--write-tree', '--no-messages', targetRef, tip]).out.split('\n')[0] === targetTree.out;
  for (const line of heads.out.split('\n').filter(Boolean)) {
    const [tip, ref] = line.split(' ');
    if (held.has(ref) || !sessionBranch(ref.slice('refs/heads/'.length))) continue;
    const verdict = tip + ' ' + targetTip.out;
    if (known[ref] === verdict) { open[ref] = verdict; continue; }
    checked++;
    if (!contained(ref, tip)) { open[ref] = verdict; continue; }
    const name = ref.slice('refs/heads/'.length);
    // A session that reused an archived branch's name gets its own archive ref (ADR-0488): the old one
    // stays, and the branch no longer fails here at every turn end.
    const free = (archive: string) => !run(repo, ['rev-parse', '--verify', '-q', archive]).ok;
    const plain = 'refs/arsiv/birlesti/' + name, archive = free(plain) ? plain : plain + '-' + tip.slice(0, 12);
    const moved = run(repo, ['update-ref', '-m', 'orkestra: merged into ' + target, archive, tip, ''])
      .ok && run(repo, ['update-ref', '-d', ref, tip]).ok;
    (moved ? archived : failed).push(name);
  }
  return {archived, failed, open, checked};
}

// ---- one sweep per repository, outside the caller (ADR-0488) ---------------------------------------
export const SWEEP_STALE_MS = 10 * 60_000;
const LOG_MAX = 1 << 20;
const sweepFiles = (root: string, tree: string) => {
  const key = createHash('sha256').update((gitDir(tree) ?? resolve(tree)).toLowerCase()).digest('hex').slice(0, 16);
  const base = join(root, 'state', 'branch-archive', key);
  return {lock: base + '.lock', again: base + '.again', known: base + '.json'};
};
export function sweepLog(root: string, line: string) {
  try {
    const path = join(root, 'state', 'branch-archive.log');
    mkdirSync(dirname(path), {recursive: true});
    try { if (statSync(path).size > LOG_MAX) renameSync(path, path + '.1'); } catch { /* new log */ }
    appendFileSync(path, new Date().toISOString() + ' ' + line + '\n');
  } catch { /* the log is the last resort */ }
}
const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
};
// The lock names its sweep's pid. A sweep that died (a closed job ends detached children on Windows)
// leaves its lock: the next one takes it over at once, or after SWEEP_STALE_MS when the pid is unreadable.
function takeLock(path: string): boolean {
  mkdirSync(dirname(path), {recursive: true});
  const create = () => { try { writeFileSync(path, String(process.pid), {flag: 'wx'}); return true; } catch { return false; } };
  if (create()) return true;
  try {
    const pid = Number(readFileSync(path, 'utf8'));
    const dead = Number.isInteger(pid) && pid > 0 ? !alive(pid) : Date.now() - statSync(path).mtimeMs >= SWEEP_STALE_MS;
    if (!dead && Date.now() - statSync(path).mtimeMs < SWEEP_STALE_MS) return false;
    unlinkSync(path);
  } catch { return false; }
  return create();
}

// Sweeps the repository once; a turn end that arrives while a sweep runs leaves a mark, and the running
// sweep goes once more, so a branch merged meanwhile does not wait for another turn end.
export function sweep(root: string, tree: string, target: string) {
  const files = sweepFiles(root, tree);
  if (!takeLock(files.lock)) { try { writeFileSync(files.again, ''); } catch (error) { sweepLog(root, `again mark: ${error}`); } return null; }
  try {
    let result: ReturnType<typeof archiveMerged>;
    for (let pass = 0; ; pass++) {
      try { unlinkSync(files.again); } catch { /* no mark */ }
      let known: Open = {};
      try { known = JSON.parse(readFileSync(files.known, 'utf8')); } catch { /* first sweep */ }
      result = archiveMerged(tree, target, known);
      writeFileSync(files.known, JSON.stringify(result.open));
      if (result.failed.length) sweepLog(root, `${tree}: ${result.failed.join(', ')}`);
      let again = false;
      try { statSync(files.again); again = true; } catch { /* none */ }
      if (!again || pass >= 1) return result;
    }
  } finally { try { unlinkSync(files.lock); } catch { /* gone */ } }
}

// Starts the sweep in a detached process and returns at once; its errors go to branch-archive.log. The
// process holds no file open and works from a neutral folder, so it never keeps a tree from being removed.
// ORKESTRA_BRANCH_SWEEP=off disables it (tests, CI), as ORKESTRA_HOOK_SERVER=off does the server.
export function sweepInBackground(root: string, tree: string, target: string, env: NodeJS.ProcessEnv = process.env) {
  if (env.ORKESTRA_BRANCH_SWEEP === 'off') return false;
  try {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'sweep', root, tree, target],
      {cwd: tmpdir(), detached: true, stdio: 'ignore', windowsHide: true, env});
    child.on('error', error => sweepLog(root, `start failed: ${error.message}`));
    child.unref();
    return true;
  } catch (error) { sweepLog(root, `start failed: ${error instanceof Error ? error.message : error}`); return false; }
}

if (isMain(import.meta.url) && process.argv[2] === 'sweep') {
  const [root, tree, target] = process.argv.slice(3);
  // Housekeeping yields to the user's work; its git children inherit the class on Windows.
  try { setPriority(constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* not allowed: normal priority */ }
  try { sweep(root, tree, target); } catch (error) { sweepLog(root, `${tree}: ${error instanceof Error ? error.stack : error}`); process.exitCode = 1; }
}
