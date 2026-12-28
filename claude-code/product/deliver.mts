// The delivery queue (ADR-0592): chats put finished work on the local `archive.branch` and push nothing. `orkestra
// deliver` alone sends it: one rebase onto origin, one push (the repository's own pre-push hook runs its tests), one
// wait for GitHub's checks. It works in a tree of its own; no chat's tree and no checkout is touched.
import {closeSync, existsSync, openSync, readFileSync, rmSync, writeSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {dirname, join, resolve} from 'node:path';
import {findProject, loadProfile} from './policy.mts';
import {pushAllowedFor} from './hook-handoff.mts';

type Result = {ok: boolean; out: string; all: string};
type Gh = (args: string[], cwd: string) => Result;
const HOUR = 3600000;
const tail = (text: string) => text.trimEnd().split('\n').slice(-60).join('\n');

function run(command: string, args: string[], cwd: string, shell = false): Result {
  const done = spawnSync(command, args, {cwd, shell, encoding: 'utf8', windowsHide: true, timeout: HOUR, maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe']});
  const all = (done.stdout ?? '') + (done.stderr ?? '') + (done.error ? '\n' + done.error.message : '');
  return {ok: done.status === 0, out: (done.stdout ?? '').trim(), all};
}

// One delivery at a time per repository; the lock of a dead process is taken over.
function lock(file: string): boolean {
  for (let attempt = 0; attempt < 2; attempt++) {
    try { const fd = openSync(file, 'wx'); writeSync(fd, String(process.pid)); closeSync(fd); return true; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const pid = Number(readFileSync(file, 'utf8'));
      try { if (pid) { process.kill(pid, 0); return false; } } catch (gone) { if ((gone as NodeJS.ErrnoException).code === 'EPERM') return false; }
      rmSync(file, {force: true});
    }
  }
  return false;
}

// Waits until every GitHub run of the commit is over; null: all passed, or GitHub started none.
async function checks(gh: Gh, cwd: string, sha: string, pause: number): Promise<string | null> {
  const start = Date.now();
  for (;;) {
    const listed = gh(['run', 'list', '--commit', sha, '--json', 'databaseId,name,status,conclusion,url'], cwd);
    if (!listed.ok) return 'GitHub checks could not be read:\n' + tail(listed.all);
    const runs = JSON.parse(listed.out || '[]') as {databaseId: number; name: string; status: string; conclusion: string; url: string}[];
    if (runs.length && runs.every(item => item.status === 'completed')) {
      const bad = runs.filter(item => !['success', 'skipped', 'neutral'].includes(item.conclusion));
      return bad.length ? bad.map(item => `${item.name}: ${item.conclusion} ${item.url}\n` + tail(gh(['run', 'view', String(item.databaseId), '--log-failed'], cwd).all)).join('\n') : null;
    }
    // GitHub lists a run some seconds after the push; a push no workflow listens to never gets one.
    if (!runs.length && Date.now() - start >= pause * 6) return null;
    if (Date.now() - start > HOUR) return 'GitHub checks still running after an hour';
    await new Promise(done => setTimeout(done, pause));
  }
}

export async function deliver(root: string, cwd: string, options: {gh?: Gh; pause?: number} = {}): Promise<{ok: boolean; report: string}> {
  const project = findProject(root, cwd)?.project;
  const archive = project ? loadProfile(root, project).policy?.archive : undefined;
  const branch = archive?.branch as string | undefined;
  if (!branch) throw new Error('no delivery branch: orkestra settings-set PROJECT.archive.branch BRANCH');
  const fail = (step: string, detail: string) => ({ok: false, report: `Not delivered: ${step}\n${tail(detail)}`});
  if (!pushAllowedFor(root, cwd)(branch)) return fail('push policy', `${branch} is not open for push`);
  const common = run('git', ['rev-parse', '--git-common-dir'], cwd);
  if (!common.ok) return fail('git', common.all);
  const store = resolve(cwd, common.out), home = dirname(store), file = join(store, 'orkestra-deliver.lock');
  if (!lock(file)) return {ok: true, report: 'Another delivery of this repository is running; it takes the work already on ' + branch + '.'};
  const git = (args: string[], at = home) => run('git', args, at);
  const tree = join(home, '.claude', 'worktrees', 'orkestra-deliver'), remote = `refs/remotes/origin/${branch}`, local = `refs/heads/${branch}`;
  const clear = () => { if (existsSync(tree)) git(['worktree', 'remove', '--force', tree]); };
  try {
    const fetched = git(['fetch', '-q', 'origin', `+${local}:${remote}`]);
    if (!fetched.ok) return fail('git fetch', fetched.all);
    const start = git(['rev-parse', '--verify', '-q', local]).out;
    if (!start || git(['rev-list', '--count', `${remote}..${start}`]).out === '0') return {ok: true, report: `Nothing to deliver on ${branch}.`};
    clear();
    const added = git(['worktree', 'add', '-q', '--force', '--detach', tree, start]);
    if (!added.ok) return fail('git worktree add', added.all);
    const rebased = git(['rebase', '-q', remote], tree);
    if (!rebased.ok) return fail(`conflict with origin/${branch}`, git(['diff', '--name-only', '--diff-filter=U'], tree).out + '\n' + rebased.all);
    const sha = git(['rev-parse', 'HEAD'], tree).out, work = git(['log', '--format=%h %s', `${remote}..${sha}`], tree).out;
    if (!work) return {ok: true, report: `Nothing to deliver on ${branch}.`};
    if (archive.prepare) {
      const prepared = run(archive.prepare, [], tree, true);
      if (!prepared.ok) return fail(archive.prepare, prepared.all);
    }
    const pushed = git(['push', 'origin', `${sha}:${local}`], tree);
    if (!pushed.ok) return fail('git push (its pre-push tests included)', pushed.all);
    // The queue follows the rebased commits unless a chat added work meanwhile; the next delivery's rebase drops the doubles.
    if (sha !== start && git(['rev-parse', local]).out === start) git(['branch', '-f', branch, sha]);
    const red = await checks(options.gh ?? ((args, at) => run('gh', args, at)), home, sha, options.pause ?? 10000);
    return red ? {ok: false, report: `Pushed to ${branch}, but GitHub is not green.\n${red}`} : {ok: true, report: `Delivered to ${branch}:\n${work}`};
  } finally { clear(); rmSync(file, {force: true}); }
}
