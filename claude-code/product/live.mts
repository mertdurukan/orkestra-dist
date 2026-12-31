// ADR-0535: the live record. At every turn end of an interactive chat a detached process rewrites the chat's
// record (`state/live/<device>/<key>.json`) and document (`.md`, the handoff document without a model call),
// pushes a snapshot of its work tree to a hidden ref of the project's origin (`refs/orkestra/live/<device>/<key>`)
// and the machine's records to a hidden ref of the sync repository (`refs/orkestra/live/<device>`), one parentless
// commit force-pushed each time: no history grows. Another machine fetches them at session start and at `/devam`.
import {closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync} from 'node:fs';
import {spawn, spawnSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {constants, setPriority, tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {isMain} from './fsutil.mts';
import {atomicWrite} from './lean.mts';
import {computerName, deviceSlug} from './ceiling-measure.mts';
import {handoffChain, liveDocument, sessionKey} from './handoff.mts';
import {ownerAuth} from './config-sync.mts';
import {SECRETS} from './portable.mts';
import {snapshotCommit} from './session-save.mts';
import {type TravelRecord, WAIT_DAYS} from './travel.mts';

// Records older than the `/devam` window are of no use anywhere: pruned here, in the sync ref and in the origin.
export const LIVE_DAYS = WAIT_DAYS;
// Turn ends within a minute share one push; the last turn still leaves within a minute.
export const LIVE_EVERY_MS = 60_000;
// A chat that wrote its record this recently may still be running.
export const ACTIVE_MS = 10 * 60_000;
const LOCK_STALE_MS = 10 * 60_000;
const REF = 'refs/orkestra/live/';

// The computer's name as its owner set it (macOS: not the network host name, which DHCP turns into an IP address);
// ORKESTRA_DEVICE stands for it in tests (two machines in one process).
let named: string | undefined;
const host = () => process.env.ORKESTRA_DEVICE || (named ??= computerName());
export const deviceName = (name: string = host()) => deviceSlug(name);
const liveBase = (root: string) => join(root, 'state', 'live');
const ownDirectory = (root: string) => join(liveBase(root), deviceName());

type Run = {ok: boolean; out: string; err: string};
function git(cwd: string, args: string[], env: Record<string, string> = {}, timeout = 120_000): Run {
  const result = spawnSync('git', args, {cwd, encoding: 'utf8', windowsHide: true, timeout, env: {...process.env, GIT_TERMINAL_PROMPT: '0', ...env}});
  return {ok: result.status === 0, out: (result.stdout ?? '').trim(), err: (result.stderr ?? result.error?.message ?? '').trim().slice(0, 300)};
}
const readJson = (path: string) => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } };
const mtime = (path: string) => { try { return statSync(path).mtimeMs; } catch { return 0; } };
function note(root: string, text: string) {
  try { mkdirSync(liveBase(root), {recursive: true}); writeFileSync(join(liveBase(root), 'error.txt'), new Date().toISOString() + ' ' + text + '\n'); } catch { /* nowhere to write */ }
}

export type LiveInput = {platform: string; session: string; transcript: string; cwd: string; workspace: string; name?: string;
  // The key of the handoff this chat took; push: the project's policy lets the snapshot go to its origin.
  from?: string; push?: boolean};
export type LiveRecord = TravelRecord & {transcript_mtime: number};

// A snapshot retry belongs to the original turn: keep its document, timestamp and /devam key.
export function saveLive(root: string, input: LiveInput, now = Date.now()): LiveRecord | null {
  if (!existsSync(input.transcript)) return null;
  const directory = ownDirectory(root), key = sessionKey(input.session);
  const recordPath = join(directory, key + '.json'), documentPath = join(directory, key + '.md');
  const before = readJson(recordPath), changed = mtime(input.transcript);
  const same = before?.transcript_mtime === changed;
  if (same && before.snapshot_status !== 'pending') return null;
  mkdirSync(directory, {recursive: true});
  const document = same ? null : liveDocument({root, platform: input.platform, session: input.session, transcript: input.transcript, workspace: input.workspace, tree: input.cwd, from: input.from});
  const previous = before?.snapshot ?? before?.previous_snapshot;
  const snapshot = input.push ? pushSnapshot(input.cwd, key, previous) : undefined;
  if (same && input.push && !snapshot) return null;
  const chat = same ? before : {name: input.name || 'sohbet', document: documentPath, at: new Date(now).toISOString(), from_session: key, device: host(),
    live: true, platform: input.platform, ...(input.from ? {taken: input.from} : {}), chain: handoffChain(root, input.platform, input.session, input.from), transcript_mtime: changed};
  // Older readers also only see a snapshot when it matches this turn.
  const record = {...chat, snapshot, previous_snapshot: snapshot ? undefined : previous,
    snapshot_status: snapshot ? 'current' : input.push ? 'pending' : 'disabled'};
  // Whole or not at all: the push reads this folder while another chat writes.
  if (document !== null) atomicWrite(documentPath, document);
  atomicWrite(recordPath, JSON.stringify(record, null, 2));
  prune(root, now);
  return {...record, directory, key};
}

// The work tree as it stands (HEAD when clean) to the origin's hidden ref; the user's branch, index and files stay as they are.
function pushSnapshot(cwd: string, key: string, before?: {ref: string; sha: string; tree?: string; repo?: string}) {
  const tree = git(cwd, ['rev-parse', '--show-toplevel']);
  if (!tree.ok || !git(tree.out, ['remote', 'get-url', 'origin']).ok) return;
  const dirty = git(tree.out, ['status', '--porcelain']);
  if (!dirty.ok) return;
  const made = dirty.out ? snapshotCommit(tree.out, 'Orkestra canlı kayıt (ADR-0535)') : (() => { const head = git(tree.out, ['rev-parse', 'HEAD']); return head.ok ? {sha: head.out} : {error: head.err}; })();
  if ('error' in made) return;
  // A dirty snapshot differs at every commit-tree (its time); the same tree is not pushed again.
  const content = git(tree.out, ['rev-parse', made.sha + '^{tree}']);
  if (!content.ok || !content.out) return;
  const ref = REF + deviceName() + '/' + key;
  if (before?.repo === tree.out && before.ref === ref && before.tree === content.out && before.sha) return before;
  const pushed = git(tree.out, ['push', '-q', '-f', 'origin', made.sha + ':' + ref], ownerAuth(git(tree.out, ['remote', 'get-url', 'origin']).out));
  if (pushed.ok) return {ref, sha: made.sha, tree: content.out, repo: tree.out};
}

// This machine's records past LIVE_DAYS go, with their snapshot refs on the origin (best effort).
function prune(root: string, now: number) {
  const directory = ownDirectory(root);
  let names: string[] = [];
  try { names = readdirSync(directory).filter(name => name.endsWith('.json')); } catch { return; }
  for (const name of names) {
    const record = readJson(join(directory, name));
    if (record && now - Date.parse(record.at) <= LIVE_DAYS * 86400_000) continue;
    const snapshot = record?.snapshot ?? record?.previous_snapshot;
    if (snapshot?.repo && existsSync(snapshot.repo))
      git(snapshot.repo, ['push', '-q', 'origin', '--delete', snapshot.ref], ownerAuth(git(snapshot.repo, ['remote', 'get-url', 'origin']).out));
    rmSync(join(directory, name), {force: true});
    rmSync(join(directory, name.replace(/\.json$/, '.md')), {force: true});
  }
}

const repoOf = (root: string) => join(root, 'config');
const authOf = (repo: string) => ownerAuth(git(repo, ['remote', 'get-url', 'origin']).out);

// This machine's records as one parentless commit, force-pushed to the sync repository's hidden ref. A file with
// a secret's shape stays here (the documents are masked already; this is the sync's own last check).
export function pushLive(root: string): 'off' | 'same' | 'pushed' {
  const repo = repoOf(root), directory = ownDirectory(root);
  if (!existsSync(join(repo, '.git'))) return 'off';
  mkdirSync(directory, {recursive: true});
  const names = readdirSync(directory).filter(name => /^[0-9a-f]{16}\.(?:json|md)$/.test(name))
    .filter(name => !SECRETS.some(pattern => pattern.test(readFileSync(join(directory, name), 'utf8'))));
  const index = join(tmpdir(), 'orkestra-live-index-' + randomBytes(6).toString('hex'));
  const env = {GIT_INDEX_FILE: index}, gitDir = ['--git-dir', join(repo, '.git'), '--work-tree', directory];
  try {
    if (names.length) {
      const added = git(directory, [...gitDir, 'add', '-f', '--', ...names], env);
      if (!added.ok) throw new Error('git add: ' + added.err);
    }
    const tree = git(directory, [...gitDir, 'write-tree'], env);
    if (!tree.ok) throw new Error('git write-tree: ' + tree.err);
    const last = join(liveBase(root), 'pushed-tree');
    if (existsSync(last) && readFileSync(last, 'utf8').trim() === tree.out) return 'same';
    const commit = git(directory, [...gitDir, 'commit-tree', tree.out, '-m', 'live ' + deviceName()],
      {...env, GIT_AUTHOR_NAME: 'Orkestra', GIT_AUTHOR_EMAIL: 'orkestra@localhost', GIT_COMMITTER_NAME: 'Orkestra', GIT_COMMITTER_EMAIL: 'orkestra@localhost'});
    if (!commit.ok) throw new Error('git commit-tree: ' + commit.err);
    const pushed = git(repo, ['push', '-q', '-f', 'origin', commit.out + ':' + REF + deviceName()], authOf(repo));
    if (!pushed.ok) throw new Error('git push: ' + pushed.err);
    writeFileSync(last, tree.out + '\n');
    return 'pushed';
  } finally { rmSync(index, {force: true}); }
}

// The other machines' records from the sync repository, each machine's folder replaced whole (what it pruned goes here too).
export function fetchLive(root: string): string[] {
  const repo = repoOf(root);
  if (!existsSync(join(repo, '.git'))) return [];
  // The shared hook server waits here with every session behind it (ADR-0603): a slow network counts as offline.
  const fetched = git(repo, ['fetch', '-q', '--prune', 'origin', `+${REF}*:${REF}*`], authOf(repo), 10_000);
  if (!fetched.ok) throw new Error('git fetch: ' + fetched.err);
  const refs = git(repo, ['for-each-ref', '--format=%(refname)', REF]).out.split('\n').filter(Boolean);
  const own = deviceName(), devices = refs.map(ref => ref.slice(REF.length)).filter(device => device !== own && !device.includes('/'));
  for (const device of devices) {
    const target = join(liveBase(root), device), index = join(tmpdir(), 'orkestra-live-index-' + randomBytes(6).toString('hex'));
    rmSync(target, {recursive: true, force: true});
    mkdirSync(target, {recursive: true});
    try {
      const read = git(target, ['--git-dir', join(repo, '.git'), '--work-tree', target, 'read-tree', '--reset', '-u', REF + device], {GIT_INDEX_FILE: index});
      if (!read.ok) throw new Error('git read-tree: ' + read.err);
    } finally { rmSync(index, {force: true}); }
  }
  // A machine whose ref is gone has no records left anywhere.
  try {
    for (const entry of readdirSync(liveBase(root), {withFileTypes: true}))
      if (entry.isDirectory() && entry.name !== own && !devices.includes(entry.name)) rmSync(join(liveBase(root), entry.name), {recursive: true, force: true});
  } catch { /* no folder */ }
  return devices;
}

// One push at a time: a turn end during a running push marks `again`, the running one pushes once more, at most
// one per LIVE_EVERY_MS. The waiting is in this detached process, never in the hook.
export function pushCoalesced(root: string, wait: (ms: number) => void = sleep): 'queued' | 'off' | 'same' | 'pushed' {
  const base = liveBase(root), lock = join(base, 'push.lock'), again = join(base, 'push.again'), stamp = join(base, 'push.last');
  mkdirSync(base, {recursive: true});
  try { if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) unlinkSync(lock); } catch { /* no lock */ }
  try { closeSync(openSync(lock, 'wx')); } catch { writeFileSync(again, ''); return 'queued'; }
  let result: 'off' | 'same' | 'pushed' = 'pushed';
  try {
    for (let pass = 0; pass < 10; pass++) {
      rmSync(again, {force: true});
      const since = Date.now() - mtime(stamp);
      if (since < LIVE_EVERY_MS) wait(LIVE_EVERY_MS - since);
      result = pushLive(root);
      writeFileSync(stamp, '');
      if (result === 'off' || !existsSync(again)) break;
    }
  } catch (error) {
    writeFileSync(again, ''); // Let the next turn retry even if its transcript did not change.
    throw error;
  } finally { rmSync(lock, {force: true}); }
  // A turn end between the last look at `again` and the release found the lock taken and left its push to this one.
  return existsSync(again) ? pushCoalesced(root, wait) : result;
}
const sleep = (ms: number) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

// The hook's call: returns at once. ORKESTRA_LIVE=off disables it (tests, CI).
export function liveInBackground(root: string, input: LiveInput, env: NodeJS.ProcessEnv = process.env) {
  if (env.ORKESTRA_LIVE === 'off' || process.env.ORKESTRA_LIVE === 'off') return false;
  try {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'save', root, JSON.stringify(input)],
      {cwd: tmpdir(), detached: true, stdio: 'ignore', windowsHide: true, env});
    child.on('error', error => note(root, 'start failed: ' + error.message));
    child.unref();
    return true;
  } catch (error) { note(root, 'start failed: ' + (error instanceof Error ? error.message : String(error))); return false; }
}

// The note a successor gets when the chat it takes may still be running elsewhere.
export function activeNote(record: Pick<TravelRecord, 'live' | 'at' | 'device'>, now = Date.now()) {
  const minutes = Math.round((now - Date.parse(record.at)) / 60_000);
  if (!record.live || now - Date.parse(record.at) > ACTIVE_MS) return '';
  return `The chat this continues wrote its last turn ${minutes} min ago on ${record.device === host() ? 'this machine' : record.device}; it may still be running. `
    + 'Tell the user, and change no file on its branch until they confirm it stopped.';
}
// Where the other machine's uncommitted work is: a hidden ref of the project's origin.
export function snapshotNote(record: Pick<TravelRecord, 'snapshot' | 'snapshot_status' | 'previous_snapshot'>) {
  if (record.snapshot_status === 'pending' || record.snapshot_status === 'disabled') {
    const stale = record.previous_snapshot ? ` The previous copy (${record.previous_snapshot.sha.slice(0, 12)}) is stale.` : '';
    return `Work tree snapshot upload is ${record.snapshot_status}; this chat has no confirmed code snapshot for this turn.${stale}`;
  }
  if (!record.snapshot) return '';
  const sha = record.snapshot.sha.slice(0, 12);
  // Records written before snapshot_status existed are current. Only an explicit other status is stale.
  const warning = record.snapshot_status && record.snapshot_status !== 'current' ? 'This older record’s snapshot may be stale. ' : '';
  return warning + `The other machine's published work tree, uncommitted files included, is the commit ${sha} at \`${record.snapshot.ref}\` `
    + `of the project's origin: \`git fetch origin ${record.snapshot.ref}\`. Check that FETCH_HEAD matches ${sha} before comparing it with this folder.`;
}

if (isMain(import.meta.url) && process.argv[2] === 'save') {
  const [root, raw] = process.argv.slice(3);
  // Housekeeping yields to the user's work.
  try { setPriority(constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* normal priority */ }
  try {
    if (saveLive(root, JSON.parse(raw)) || existsSync(join(liveBase(root), 'push.again'))) pushCoalesced(root);
    rmSync(join(liveBase(root), 'error.txt'), {force: true});
  } catch (error) { note(root, error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
