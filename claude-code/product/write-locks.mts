// The write lock between chats.
import {existsSync, mkdirSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {transaction} from './state.mts';
import {type HookEvent} from './hook-event.mts';
import {type Word, invoked, shellTargets} from './shell-lines.mts';
import {gitIndex, gitPlaces} from './git-rules.mts';

// ---- working-tree write lock -------------------------------------------------------------------
// One writer per file (per tree for whole-tree git commands, ADR-0438) across sessions and platforms,
// for the length of a turn (ADR-0378): the
// lock goes when the holder's turn ends (Stop), is handed off or the holder stops sending events. Every
// event of the holder renews it for LOCK_TTL_MS; a shell command keeps it for LOCK_INFLIGHT_MS until
// its PostToolUse (Claude Code's longest Bash timeout), so a long test run keeps its tree. A released
// row stays with until=0 and names the last writer, which the holder's next prompt reports when it is
// another session. No model command is involved.
export const LOCK_TTL_MS = 2 * 60 * 1000;
export const LOCK_INFLIGHT_MS = 10 * 60 * 1000;
const LOCKS_TABLE = 'PRAGMA busy_timeout=15000; CREATE TABLE IF NOT EXISTS locks(tree TEXT PRIMARY KEY, holder TEXT NOT NULL, label TEXT NOT NULL, until INTEGER NOT NULL)';
const lockPath = (root: string) => join(root, 'state', 'write-locks-v1.sqlite3');
// Rows written before ADR-0378 ran 15 minutes from the last write and were never released at Stop: a
// session whose turn had ended still held its tree (live 27.11.2026, revision 1). The first open by
// this code puts their live rows on the heartbeat, `user_version` 1 marks the table as done. A live
// holder's next write takes the lock again.
function openLocks(db: DatabaseSync, now: number) {
  db.exec(LOCKS_TABLE);
  if (Number((db.prepare('PRAGMA user_version').get() as any).user_version) >= 1) return;
  transaction(db, () => {
    if (Number((db.prepare('PRAGMA user_version').get() as any).user_version) >= 1) return;
    db.prepare('UPDATE locks SET until=? WHERE until>?').run(now + LOCK_TTL_MS, now + LOCK_TTL_MS);
    db.exec('PRAGMA user_version=1');
  });
}
function withLocks<T>(root: string, use: (db: DatabaseSync) => T, fallback: T, now = Date.now()): T {
  if (!existsSync(lockPath(root))) return fallback;
  const db = new DatabaseSync(lockPath(root));
  try { openLocks(db, now); return use(db); } finally { db.close(); }
}
// A lock belongs to the git work tree that holds the write target (a file, ADR-0438), not the project
// workspace of device.yaml: sessions in separate worktrees of one repository (Claude Desktop
// `<repo>/.claude/worktrees/<name>`) no longer block each other, and a target outside any work tree
// (e.g. a memory file under ~/.claude) takes no lock (ADR-0352 revision 1). A worktree has a `.git`
// file, a main checkout a `.git` directory; plain fs checks, no git process.
export function workTree(target: string): string | null {
  for (let directory = resolve(target); ; directory = dirname(directory)) {
    if (existsSync(join(directory, '.git'))) return directory;
    if (dirname(directory) === directory) return null;
  }
}
// A lock row's key: the resolved path, case-folded where the file system ignores case.
const lockKey = (path: string) => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
// The key is the written file; a whole-tree command (commit, checkout, merge...) keys its work tree
// (ADR-0438). A file row waits for another holder's row on the file or on its tree; a tree row waits
// for any row of another holder in the tree. A file write also leaves its tree row as the tree's last
// writer (until=0 unless the holder has the tree locked), which `changedTrees` reads.
export type LockTarget = {key: string; tree: string};
function liveIn(db: DatabaseSync, tree: string, holder: string, now: number): string | null {
  const row = db.prepare('SELECT holder,label,until FROM locks WHERE tree=?').get(tree);
  if (row && row.holder !== holder && Number(row.until) > now) return String(row.label);
  const prefix = tree + (process.platform === 'win32' ? '\\' : '/');
  for (const file of db.prepare('SELECT tree,label FROM locks WHERE holder<>? AND until>? AND substr(tree,1,?)=?').all(holder, now, prefix.length, prefix) as any[]) {
    // A row inside a nested work tree (`.claude/worktrees/<name>`) belongs to that tree.
    const owner = workTree(String(file.tree));
    if (owner && lockKey(owner) === tree) return String(file.label);
  }
  return null;
}
// What a call locks (ADR-0438): a write tool its file; a shell line the trees its whole-tree git runs
// change and the files it writes; a write whose target cannot be told, the cwd's tree. Only targets
// inside a work tree; outside one (a memory file under ~/.claude) nothing.
const TREE_GIT = /^(?:commit|checkout|switch|merge|rebase|reset|stash|pull|cherry-pick|revert)$/;
export function lockTargets(event: HookEvent): LockTarget[] {
  const found: LockTarget[] = [];
  const file = (path: string) => { const tree = workTree(path); if (tree) found.push({key: path, tree}); };
  const whole = (path: string) => { const tree = workTree(path); if (tree) found.push({key: tree, tree}); };
  if (event.tool === 'write' || event.tool === 'delete') { if (event.path) file(resolve(event.cwd, event.path)); return found; }
  if (event.tool !== 'shell' || !event.command) return found;
  const reads = /^(?:list|show)$/;
  const runs = (words: Word[], at: number) => TREE_GIT.test(words[at]?.text.toLowerCase() ?? '')
    && !(words[at].text.toLowerCase() === 'stash' && reads.test(words[at + 1]?.text.toLowerCase() ?? ''));
  if (invoked(event.command).runs.some(words => { const at = gitIndex(words); return at !== undefined && runs(words, at); })) {
    const places = gitPlaces(event.command, event.cwd, runs);
    if (places) for (const place of places) whole(place.repo); else whole(event.cwd);
  }
  const candidate = shellTargets(event.command, event.cwd);
  if (candidate?.unresolved) whole(event.cwd);
  else for (const target of candidate?.targets ?? []) file(target);
  return found;
}
export function writeLock(root: string, target: string | LockTarget[], holder: string, label: string, now = Date.now(), ttl = LOCK_TTL_MS): string | null {
  const targets = (typeof target === 'string' ? [{key: target, tree: target}] : target)
    .map(item => ({key: lockKey(item.key), tree: lockKey(item.tree)}));
  if (!targets.length) return null;
  mkdirSync(join(root, 'state'), {recursive:true});
  const db = new DatabaseSync(lockPath(root));
  try {
    openLocks(db, now);
    // The holder's own locks with more than half their TTL left need no write (one commit per half TTL).
    if (targets.every(item => { const held = db.prepare('SELECT holder,until FROM locks WHERE tree=?').get(item.key);
      return held && held.holder === holder && Number(held.until) - now > ttl / 2; })) return null;
    return transaction(db, () => {
      for (const item of targets) {
        const row = db.prepare('SELECT holder,label,until FROM locks WHERE tree=?').get(item.key);
        if (row && row.holder !== holder && Number(row.until) > now) return String(row.label);
        const tree = item.key === item.tree ? liveIn(db, item.tree, holder, now)
          : (row => row && row.holder !== holder && Number(row.until) > now ? String(row.label) : null)(db.prepare('SELECT holder,label,until FROM locks WHERE tree=?').get(item.tree));
        if (tree) return tree;
      }
      for (const item of targets) {
        db.prepare('INSERT OR REPLACE INTO locks VALUES(?,?,?,?)').run(item.key, holder, label, now + ttl);
        if (item.key !== item.tree) db.prepare('INSERT INTO locks VALUES(?,?,?,0) ON CONFLICT(tree) DO UPDATE SET holder=excluded.holder,label=excluded.label,until=0 WHERE NOT (locks.holder=excluded.holder AND locks.until>?)')
          .run(item.tree, holder, label, now);
      }
      return null;
    });
  } finally { db.close(); }
}

// Heartbeat: the holder's live locks run `ttl` from now. Written only when less than half is left, or
// to `shorten` a shell command's longer hold once it finished (one commit per minute at most); a call
// that runs beside the command leaves its hold.
export function renewLocks(root: string, holder: string, now = Date.now(), ttl = LOCK_TTL_MS, shorten = true) {
  const target = now + ttl;
  withLocks(root, db => { db.prepare('UPDATE locks SET until=? WHERE holder=? AND until>? AND (until<? OR until>?)')
    .run(target, holder, now, target - ttl / 2, shorten ? target : Number.MAX_SAFE_INTEGER); }, undefined, now);
}

// Trees another session wrote to after this session's turn ended, as "tree (writer)".
export function changedTrees(root: string, holder: string, trees: string[]): string[] {
  if (!trees.length) return [];
  return withLocks(root, db => trees.flatMap(tree => {
    const row = db.prepare('SELECT holder,label FROM locks WHERE tree=?').get(tree);
    return row && row.holder !== holder ? [tree + ' (' + String(row.label) + ')'] : [];
  }), [] as string[]);
}

// The live lock of another session on a work tree, as its label; null when free or held by `holder`.
export function lockedBy(root: string, tree: string, holder: string, now = Date.now()): string | null {
  return withLocks(root, db => liveIn(db, lockKey(tree), holder, now), null as string | null, now);
}

// The holder's turn ended (ADR-0378) or it was handed off (ADR-0367 revision 8): all of its locks go
// at once (files and trees, ADR-0438). The rows stay with until=0, a tree row as the tree's last
// writer. Returns the work trees it held.
export function releaseLock(root: string, holder: string): string[] {
  return withLocks(root, db => {
    const keys = db.prepare('SELECT tree FROM locks WHERE holder=? AND until>0').all(holder).map((row: any) => String(row.tree));
    if (keys.length) db.prepare('UPDATE locks SET until=0 WHERE holder=?').run(holder);
    return [...new Set(keys.map(key => { const tree = workTree(key); return tree ? lockKey(tree) : key; }))];
  }, [] as string[]);
}
