// Merged session branches leave the branch list at turn end (ADR-0427, ADR-0459). Turn-end commit and
// merge (ADR-0380, ADR-0410, ADR-0411) were removed in ADR-0485: the agent commits, merges and pushes
// by the project's own rules; Orkestra only clears the session branches whose work already landed.
import {spawnSync} from 'node:child_process';

const run = (cwd: string, args: string[]) => {
  const result = spawnSync('git', args, {cwd, encoding: 'utf8', windowsHide: true, timeout: 30000});
  return {ok: result.status === 0, status: result.status, out: (result.stdout ?? '').trim(),
    err: ((result.stderr ?? '') + (result.stdout ?? '')).trim().slice(0, 300)};
};
const ancestorIn = (tree: string) => (older: string, newer: string) => run(tree, ['merge-base', '--is-ancestor', older, newer]).ok;

// Session branches (`claude/…`) whose tip the target already contains and that no work tree has
// checked out move to refs/arsiv/birlesti/<branch> (ADR-0427): the commit stays reachable, the branch
// list shows only open work. A session's branch stays while its work tree lives; it goes at a later
// turn end, once the app has archived the session and removed the tree. Unmerged branches are kept.
// Contained means the tip is in the target, or its changes reached the target under other commit ids
// (ADR-0459): every commit has an equal patch there (rebase, cherry-pick; later edits on the target do
// not matter), or merging the branch into the target changes no file (squash).
export function archiveMerged(tree: string, target: string): {archived: string[]; failed: string[]} {
  const heads = run(tree, ['for-each-ref', '--format=%(objectname) %(refname)', 'refs/heads/claude/']);
  const list = run(tree, ['worktree', 'list', '--porcelain']);
  const targetTree = run(tree, ['rev-parse', 'refs/heads/' + target + '^{tree}']);
  const archived: string[] = [], failed: string[] = [];
  if (!heads.ok || !list.ok || !targetTree.ok)
    return {archived, failed: [!heads.ok ? 'git for-each-ref' : !list.ok ? 'git worktree list' : target + ' dalı yok']};
  const held = new Set(list.out.split('\n').filter(line => line.startsWith('branch ')).map(line => line.slice(7).trim()));
  const ancestor = ancestorIn(tree), targetRef = 'refs/heads/' + target;
  const picked = (tip: string) => { const cherry = run(tree, ['cherry', targetRef, tip]);
    return cherry.ok && !cherry.out.split('\n').some(line => line.startsWith('+')); };
  const contained = (tip: string) => ancestor(tip, targetRef) || picked(tip)
    || run(tree, ['merge-tree', '--write-tree', '--no-messages', targetRef, tip]).out.split('\n')[0] === targetTree.out;
  for (const line of heads.out.split('\n').filter(Boolean)) {
    const [tip, ref] = line.split(' ');
    if (held.has(ref) || !contained(tip)) continue;
    const name = ref.slice('refs/heads/'.length);
    const moved = run(tree, ['update-ref', '-m', 'orkestra: merged into ' + target, 'refs/arsiv/birlesti/' + name, tip, ''])
      .ok && run(tree, ['update-ref', '-d', ref, tip]).ok;
    (moved ? archived : failed).push(name);
  }
  return {archived, failed};
}
