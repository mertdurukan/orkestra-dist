// Turn-end local integration (ADR-0380). The project profile decides what happens to a session's work
// when its turn ends: `integration.commit: turn` commits the work tree on its current branch;
// `integration.merge: default_branch` then merges that branch into the default branch locally
// (fast-forward when it can, otherwise a merge commit built without touching any work tree). Nothing
// is pushed. No model call is involved: every step is a git process run by the hook, and the result
// reaches the user as one line (Claude Code `systemMessage`), never the model's context.
import {existsSync} from 'node:fs';
import {resolve} from 'node:path';
import {spawnSync} from 'node:child_process';

export type Integration = {commit?: string; merge?: string};
export type CommitState = 'off' | 'clean' | 'committed' | 'skipped' | 'failed';
export type MergeState = 'off' | 'none' | 'contained' | 'fast_forward' | 'merged' | 'conflict' | 'busy' | 'failed';
export type TurnResult = {commit: CommitState; merge: MergeState; branch?: string; target?: string; head?: string; reason?: string};

const run = (cwd: string, args: string[]) => {
  const result = spawnSync('git', args, {cwd, encoding: 'utf8', windowsHide: true, timeout: 30000});
  return {ok: result.status === 0, status: result.status, out: (result.stdout ?? '').trim(),
    err: ((result.stderr ?? '') + (result.stdout ?? '')).trim().slice(0, 300)};
};
// Files that look like secrets are never staged by the hook; the user commits them on purpose or not at all.
const SECRET_PATHSPECS = ['**/.env', '**/.env.*', '**/*.pem', '**/*.key', '**/*.p12', '**/*.pfx', '**/id_rsa*',
  '**/credentials*.json', '**/settings.local.json'].map(glob => ':(exclude,glob)' + glob);
// A merge, rebase, cherry-pick, revert or bisect in progress belongs to whoever started it.
function inProgress(tree: string) {
  return ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG', 'rebase-merge', 'rebase-apply'].some(name => {
    const path = run(tree, ['rev-parse', '--git-path', name]);
    return path.ok && existsSync(resolve(tree, path.out));
  });
}
const branchOf = (tree: string) => run(tree, ['branch', '--show-current']).out || undefined;
const headOf = (tree: string) => run(tree, ['rev-parse', '--short', 'HEAD']).out || undefined;

export function commitTurn(tree: string, message: string): {state: CommitState; head?: string; reason?: string} {
  if (inProgress(tree)) return {state: 'skipped', reason: 'git işlemi sürüyor'};
  const status = run(tree, ['status', '--porcelain']);
  if (!status.ok) return {state: 'failed', reason: status.err || 'git status'};
  if (!status.out) return {state: 'clean'};
  const add = run(tree, ['add', '-A', '--', '.', ...SECRET_PATHSPECS]);
  if (!add.ok) return {state: 'failed', reason: add.err || 'git add'};
  // Only secret-looking files changed: nothing is staged, nothing to commit, nothing to say every turn.
  if (run(tree, ['diff', '--cached', '--quiet']).ok) return {state: 'clean'};
  const commit = run(tree, ['commit', '-m', message, '-m', 'Tur sonunda orkestra tarafından yazıldı (ADR-0380).']);
  if (!commit.ok) return {state: 'failed', reason: commit.err || 'git commit'};
  return {state: 'committed', head: headOf(tree)};
}

// The work tree that has `branch` checked out, if any (`git worktree list --porcelain`).
function checkedOut(tree: string, branch: string): string | null {
  const list = run(tree, ['worktree', 'list', '--porcelain']);
  if (!list.ok) return null;
  let path: string | null = null;
  for (const line of list.out.split('\n')) {
    if (line.startsWith('worktree ')) path = line.slice(9).trim();
    else if (line.trim() === 'branch refs/heads/' + branch) return path;
  }
  return null;
}

// lockedBy: the live write lock of another session on a work tree (ADR-0378), or null.
export function mergeBranch(tree: string, target: string, lockedBy: (tree: string) => string | null): {state: MergeState; reason?: string} {
  const branch = branchOf(tree);
  if (!branch || branch === target) return {state: 'none'};
  if (inProgress(tree)) return {state: 'busy', reason: 'git işlemi sürüyor'};
  const base = run(tree, ['rev-parse', '--verify', '--quiet', 'refs/heads/' + target + '^{commit}']);
  if (!base.ok) return {state: 'failed', reason: target + ' dalı yok'};
  const tip = run(tree, ['rev-parse', '--verify', 'HEAD^{commit}']);
  if (!tip.ok) return {state: 'failed', reason: 'HEAD çözülemedi'};
  const ancestor = (older: string, newer: string) => run(tree, ['merge-base', '--is-ancestor', older, newer]).ok;
  if (ancestor(tip.out, base.out)) return {state: 'contained'};
  let next = tip.out, state: MergeState = 'fast_forward';
  if (!ancestor(base.out, tip.out)) {
    const merged = run(tree, ['merge-tree', '--write-tree', '--no-messages', base.out, tip.out]);
    if (merged.status === 1) return {state: 'conflict', reason: branch + ' ile ' + target + ' çakışıyor'};
    if (!merged.ok) return {state: 'failed', reason: merged.err || 'git merge-tree'};
    const commit = run(tree, ['commit-tree', merged.out.split('\n')[0], '-p', base.out, '-p', tip.out,
      '-m', `Merge branch '${branch}' into ${target}`, '-m', 'Tur sonunda orkestra tarafından birleştirildi (ADR-0380).']);
    if (!commit.ok) return {state: 'failed', reason: commit.err || 'git commit-tree'};
    next = commit.out; state = 'merged';
  }
  // The default branch checked out elsewhere moves with its work tree (fast-forward only), and only
  // when that tree is clean and no other session is writing there; otherwise the ref moves alone,
  // compare-and-swap against the base it was merged onto.
  const holder = checkedOut(tree, target);
  if (holder) {
    const writer = lockedBy(holder);
    if (writer) return {state: 'busy', reason: holder + ' içinde başka oturum yazıyor (' + writer + ')'};
    if (inProgress(holder)) return {state: 'busy', reason: holder + ' içinde git işlemi sürüyor'};
    const status = run(holder, ['status', '--porcelain', '--untracked-files=no']);
    if (!status.ok || status.out) return {state: 'busy', reason: holder + ' içinde commit edilmemiş değişiklik var'};
    const forward = run(holder, ['merge', '--ff-only', '--quiet', next]);
    if (!forward.ok) return {state: 'failed', reason: forward.err || 'git merge --ff-only'};
    return {state};
  }
  const moved = run(tree, ['update-ref', '-m', 'orkestra: ' + branch + ' -> ' + target, 'refs/heads/' + target, next, base.out]);
  return moved.ok ? {state} : {state: 'failed', reason: moved.err || 'git update-ref'};
}

export function endTurn(tree: string, settings: Integration, target: string, message: string,
  lockedBy: (tree: string) => string | null): TurnResult {
  const result: TurnResult = {commit: 'off', merge: 'off', branch: branchOf(tree), target};
  if (settings.commit === 'turn') {
    const committed = commitTurn(tree, message);
    result.commit = committed.state; result.head = committed.head; result.reason = committed.reason;
    if (committed.state === 'failed') return result;
  }
  if (settings.merge === 'default_branch') {
    // Work left uncommitted stays on the branch; only committed work is merged.
    const merged = mergeBranch(tree, target, lockedBy);
    result.merge = merged.state; result.reason = merged.reason ?? result.reason;
  }
  return result;
}

// The line for the user, or null when nothing worth telling happened.
export function turnLine(result: TurnResult): string | null {
  const parts: string[] = [];
  if (result.commit === 'committed') parts.push(`commit ${result.head} (${result.branch ?? 'dal yok'})`);
  else if (result.commit === 'failed' || result.commit === 'skipped') parts.push('commit yapılmadı: ' + result.reason);
  const merge: Partial<Record<MergeState, string>> = {fast_forward: `${result.target} ileri sarıldı`,
    merged: `${result.target} ile birleştirildi`, conflict: `${result.target} dalına alınmadı, çakışma: ${result.reason}`,
    busy: `${result.target} dalına alınmadı: ${result.reason}`, failed: `${result.target} dalına alınamadı: ${result.reason}`};
  if (merge[result.merge]) parts.push(merge[result.merge]!);
  return parts.length ? 'Orkestra tur sonu: ' + parts.join('; ') + '.' : null;
}
