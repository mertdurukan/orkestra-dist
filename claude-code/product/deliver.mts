// The delivery queue (ADR-0592): chats put finished work on the local `archive.branch` and push nothing. `orkestra
// deliver` alone sends it: one rebase onto origin, one push (the repository's own pre-push hook runs its tests), one
// wait for GitHub's checks. It works in a tree of its own; no chat's tree and no checkout is touched.
// ADR-0600: with `archive.daily` a turn end starts it once a day, in a detached process.
import {closeSync, existsSync, openSync, readFileSync, rmSync, statSync, writeFileSync, writeSync} from 'node:fs';
import {spawn, spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {isMain} from './fsutil.mts';
import {noteDelivery} from './session-save.mts';
import {findProject, loadProfile} from './policy.mts';
import {pushAllowedFor} from './hook-handoff.mts';

type Result = {ok: boolean; out: string; all: string};
type Gh = (args: string[], cwd: string) => Result;
const HOUR = 3600000, DAY = 24 * HOUR;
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

const stampOf = (store: string) => join(store, 'orkestra-deliver.last');
const fresh = (stamp: string) => { try { return Date.now() - statSync(stamp).mtimeMs < DAY; } catch { return false; } };

// Tests that failed and then passed name themselves on such a line: in the pre-push output and in a run's annotations.
const unstable = (text: string) => text.split('\n').filter(line => /\b(KARARSIZ|FLAKY)\b/.test(line)).map(line => line.trim());

// Waits until every GitHub run of the commit is over. The pre-push tests passed on the same commit, so a red run is
// first run again, once (ADR-0606); `current` is false when a newer push replaced this one: that run stays as it is.
async function checks(gh: Gh, cwd: string, sha: string, pause: number, current: () => boolean): Promise<{red?: string; unstable: string[]}> {
  const start = Date.now(), again = new Map<number, string>();   // run id: how to read its first failure
  for (;;) {
    const listed = gh(['run', 'list', '--commit', sha, '--json', 'databaseId,name,status,conclusion,url,attempt'], cwd);
    if (!listed.ok) return {red: 'GitHub checks could not be read:\n' + tail(listed.all), unstable: []};
    const runs = JSON.parse(listed.out || '[]') as {databaseId: number; name: string; status: string; conclusion: string; url: string; attempt: number}[];
    // Right after the rerun GitHub may still list the first attempt.
    if (runs.length && runs.every(item => item.status === 'completed' && !(again.has(item.databaseId) && item.attempt === 1))) {
      const bad = runs.filter(item => !['success', 'skipped', 'neutral'].includes(item.conclusion));
      const log = (item: typeof runs[number]) => `${item.name}: ${item.conclusion} ${item.url}\n` + tail(gh(['run', 'view', String(item.databaseId), '--log-failed'], cwd).all);
      const first = bad.filter(item => item.attempt === 1);
      if (first.length && first.length === bad.length && current()) {
        if (first.every(item => gh(['run', 'rerun', String(item.databaseId), '--failed'], cwd).ok
          && again.set(item.databaseId, `${item.name}: first run failed, see gh run view ${item.databaseId} --attempt 1 --log-failed`))) continue;
      }
      const named = runs.flatMap(item => unstable(gh(['run', 'view', String(item.databaseId)], cwd).all));
      return bad.length ? {red: bad.map(log).join('\n'), unstable: named} : {unstable: [...named, ...again.values()]};
    }
    // GitHub lists a run some seconds after the push; a push no workflow listens to never gets one.
    if (!runs.length && Date.now() - start >= pause * 6) return {unstable: []};
    if (Date.now() - start > HOUR) return {red: 'GitHub checks still running after an hour', unstable: []};
    await new Promise(done => setTimeout(done, pause));
  }
}

export async function deliver(root: string, cwd: string, options: {gh?: Gh; pause?: number; daily?: boolean} = {}): Promise<{ok: boolean; report: string; held?: boolean; unstable?: string}> {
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
  const stamp = stampOf(store);
  const clear = () => { if (existsSync(tree)) git(['worktree', 'remove', '--force', tree]); };
  try {
    if (options.daily && fresh(stamp)) return {ok: true, report: 'Already delivered today.'};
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
    writeFileSync(stamp, '');
    const compared = options.daily && archive.hold?.length ? git(['diff', '--name-only', remote, sha, '--', ...archive.hold], tree) : null;
    if (compared && !compared.ok) return fail('archive.hold could not be compared', compared.all);
    const held = compared?.out;
    if (held) return {...fail(`${branch} waits for the user`, held), held: true};
    if (archive.prepare) {
      const prepared = run(archive.prepare, [], tree, true);
      if (!prepared.ok) return fail(archive.prepare, prepared.all);
    }
    const pushed = git(['push', 'origin', `${sha}:${local}`], tree);
    if (!pushed.ok) return fail('git push (its pre-push tests included)', pushed.all);
    // The queue follows the rebased commits unless a chat added work meanwhile; the next delivery's rebase drops the doubles.
    // One step in git (compare and move): a chat's work that arrives in between stays in the queue (ADR-0603).
    if (sha !== start) git(['push', '-q', '--no-verify', `--force-with-lease=${local}:${start}`, '.', `${sha}:${local}`]);
    const current = () => git(['ls-remote', 'origin', local]).out.split('\t')[0] === sha;
    const found = await checks(options.gh ?? ((args, at) => run('gh', args, at)), home, sha, options.pause ?? 10000, current);
    const shaky = [...new Set([...unstable(pushed.all), ...found.unstable])].join('\n');
    const more = shaky ? {unstable: shaky} : {}, note = shaky ? `\nUnstable, fix the cause:\n${shaky}` : '';
    return found.red ? {ok: false, report: `Pushed to ${branch}, but GitHub is not green.\n${found.red}${note}`, ...more} : {ok: true, report: `Delivered to ${branch}:\n${work}${note}`, ...more};
  } finally { clear(); rmSync(file, {force: true}); }
}

// The turn end's call: returns at once. The clock starts at the last delivery that had work, by hand or not.
export function deliverDaily(root: string, cwd: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.ORKESTRA_LIVE === 'off' || process.env.ORKESTRA_LIVE === 'off') return false;
  try {
    const project = findProject(root, cwd, env)?.project, archive = project ? loadProfile(root, project).policy?.archive : undefined;
    if (!archive?.daily || !archive.branch) return false;
    const common = run('git', ['rev-parse', '--git-common-dir'], cwd);
    if (!common.ok || fresh(stampOf(resolve(cwd, common.out)))) return false;
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'daily', root, cwd], {cwd: tmpdir(), detached: true, stdio: 'ignore', windowsHide: true, env});
    child.on('error', error => console.error('orkestra delivery: ' + error.message));
    child.unref();
    return true;
  } catch (error) { console.error('orkestra delivery: ' + (error instanceof Error ? error.message : String(error))); return false; }
}
// A delivery that did not go out, or passed only on a second try, waits as a note for the repository's next chat.
export async function runDaily(root: string, cwd: string, options: {gh?: Gh; pause?: number} = {}) {
  let done: Awaited<ReturnType<typeof deliver>>;
  try { done = await deliver(root, cwd, {...options, daily: true}); }
  catch (error) { done = {ok: false, report: error instanceof Error ? error.message : String(error)}; }
  if (!done.ok) noteDelivery(root, cwd, done.held ? 'held' : 'daily', done.report);
  else if (done.unstable) noteDelivery(root, cwd, 'unstable', done.unstable);
  return done;
}
if (isMain(import.meta.url) && process.argv[2] === 'daily') await runDaily(process.argv[3], process.argv[4]);
