// One topic, one chat (ADR-0377). A root-wide registry (all platforms and projects) of who holds a
// topic key, what each live session first asked and which repository files it wrote. The hook reads
// it only when a prompt names a topic, on a session's first prompt and once per written file: no
// model call, no context text.
import {existsSync, mkdirSync, readFileSync, realpathSync} from 'node:fs';
import {dirname, isAbsolute, join, relative, resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {present, readText, transaction} from './state.mts';

export type TopicConfig = {enabled: boolean; live_hours: number; similarity: number; issue_prefixes: string[]};
export const TOPIC_DEFAULTS: TopicConfig = {enabled: true, live_hours: 12, similarity: 0.6, issue_prefixes: []};
export const TOUCH_MS = 5 * 60 * 1000;
export const MIN_STEMS = 6;

const CONFIG = {file: '', source: '', value: TOPIC_DEFAULTS};
export function topicConfig(root: string): TopicConfig {
  const file = join(root, 'config', 'topics.json');
  if (!present(file)) return TOPIC_DEFAULTS;
  const source = readText(file);
  if (CONFIG.file === file && CONFIG.source === source) return CONFIG.value;
  let parsed: any = {};
  try { parsed = JSON.parse(source); } catch { parsed = {}; }
  const value: TopicConfig = {
    enabled: parsed.enabled !== false,
    live_hours: Number(parsed.live_hours) > 0 ? Number(parsed.live_hours) : TOPIC_DEFAULTS.live_hours,
    similarity: Number(parsed.similarity) > 0 && Number(parsed.similarity) <= 1 ? Number(parsed.similarity) : TOPIC_DEFAULTS.similarity,
    issue_prefixes: Array.isArray(parsed.issue_prefixes)
      ? parsed.issue_prefixes.filter((p: unknown) => typeof p === 'string' && /^[A-Za-z][A-Za-z0-9]{0,15}$/.test(p)).map((p: string) => p.toUpperCase())
      : []};
  Object.assign(CONFIG, {file, source, value});
  return value;
}

// ---- keys -------------------------------------------------------------------------------------
const fold = (text: string) => text.toLocaleLowerCase('tr').normalize('NFKC');
const LINE = /^[ \t]*(?:konu|topic)[ \t]*:[ \t]*(.+)$/gim;
// Topic keys a prompt names: `Konu:` lines and issue keys with a configured prefix.
export function topicKeys(prompt: string, prefixes: string[]): string[] {
  const keys = new Set<string>();
  for (const match of prompt.matchAll(LINE)) {
    const name = fold(match[1]).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    if (name) keys.add('konu:' + name.slice(0, 120));
  }
  if (prefixes.length) {
    const issue = new RegExp('(?<![\\p{L}\\p{N}_-])(' + prefixes.join('|') + ')-(\\d{1,7})(?![\\p{L}\\p{N}_])', 'giu');
    for (const match of prompt.matchAll(issue)) keys.add('is:' + match[1].toUpperCase() + '-' + Number(match[2]));
  }
  return [...keys].slice(0, 8);
}
const STOP = new Set(['için', 'icin', 'olan', 'olarak', 'gibi', 'daha', 'şimdi', 'sonra', 'bunu', 'şunu', 'neden', 'nasıl',
  'lütfen', 'bir', 'var', 'yok', 'ile', 'veya', 'ama', 'and', 'the', 'for', 'with', 'this', 'that', 'from', 'please', 'what', 'how']);
// Five-letter stems: Turkish suffixes fall off, so "sohbette" and "sohbetler" meet.
export function stems(prompt: string): string[] {
  const out = new Set<string>();
  for (const word of fold(prompt).split(/[^\p{L}\p{N}]+/u)) {
    if (word.length < 3 || STOP.has(word) || /^\d+$/.test(word)) continue;
    out.add(word.slice(0, 5));
    if (out.size >= 200) break;
  }
  return [...out];
}
export function jaccard(a: string[], b: string[]) {
  if (!a.length || !b.length) return 0;
  const set = new Set(a);
  let shared = 0;
  for (const item of new Set(b)) if (set.has(item)) shared++;
  return shared / (set.size + new Set(b).size - shared);
}

// ---- repository -------------------------------------------------------------------------------
// The repository a work tree belongs to: a worktree's `.git` file names `<repo>/.git/worktrees/<name>`.
// Plain fs reads, no git process. Real paths: git writes the gitdir so, while the main checkout may be
// reached through a symlink (macOS /var is /private/var).
const real = (path: string) => { try { return realpathSync(path); } catch { return resolve(path); } };
export function repositoryOf(tree: string): string {
  const dotgit = join(tree, '.git');
  try {
    const text = readFileSync(dotgit, 'utf8');
    const match = /^gitdir:\s*(.+)$/m.exec(text);
    if (match) {
      const gitdir = resolve(tree, match[1].trim());
      const marker = gitdir.replace(/\\/g, '/').toLowerCase().lastIndexOf('/.git/worktrees/');
      if (marker >= 0) return real(gitdir.slice(0, marker)).toLowerCase();
    }
  } catch { /* a directory: the main checkout */ }
  return real(tree).toLowerCase();
}
export function treeOf(target: string): string | null {
  for (let directory = resolve(target); ; directory = dirname(directory)) {
    if (existsSync(join(directory, '.git'))) return directory;
    if (dirname(directory) === directory) return null;
  }
}

// ---- registry ---------------------------------------------------------------------------------
export type Holder = {holder: string; label: string; at: number; snippet?: string};
export class Topics {
  readonly db: DatabaseSync;
  constructor(root: string) {
    mkdirSync(join(root, 'state'), {recursive: true});
    this.db = new DatabaseSync(join(root, 'state', 'topics-v1.sqlite3'));
    this.db.exec(`PRAGMA busy_timeout=15000; PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS claims(repo TEXT NOT NULL, key TEXT NOT NULL, holder TEXT NOT NULL, label TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(repo, key));
      CREATE TABLE IF NOT EXISTS sessions(holder TEXT PRIMARY KEY, repo TEXT NOT NULL, label TEXT NOT NULL, stems TEXT NOT NULL, snippet TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS files(repo TEXT NOT NULL, path TEXT NOT NULL, holder TEXT NOT NULL, tree TEXT NOT NULL, label TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(repo, path, holder));
      CREATE INDEX IF NOT EXISTS sessions_repo ON sessions(repo, at); CREATE INDEX IF NOT EXISTS files_holder ON files(holder); CREATE INDEX IF NOT EXISTS claims_holder ON claims(holder);`);
  }
  close() { this.db.close(); }
  // Claim keys for holder: returns the first key a live other holder keeps, or null after claiming all.
  // take: the user said "burada devam": the keys move to this chat.
  claim(repo: string, keys: string[], holder: string, label: string, now: number, liveMs: number, take: boolean): (Holder & {key: string}) | null {
    return transaction(this.db, () => {
      if (!take) for (const key of keys) {
        const row = this.db.prepare('SELECT c.holder,c.label,c.at,s.snippet FROM claims c LEFT JOIN sessions s ON s.holder=c.holder WHERE c.repo=? AND c.key=?').get(repo, key) as any;
        if (row && row.holder !== holder && now - Number(row.at) <= liveMs) return {key, holder: row.holder, label: row.label, at: Number(row.at), snippet: row.snippet ?? undefined};
      }
      const upsert = this.db.prepare('INSERT INTO claims(repo,key,holder,label,at) VALUES(?,?,?,?,?) ON CONFLICT(repo,key) DO UPDATE SET holder=excluded.holder,label=excluded.label,at=excluded.at');
      for (const key of keys) upsert.run(repo, key, holder, label, now);
      return null;
    });
  }
  // A session's first prompt: the most similar live other session of the repository, then record it.
  similar(repo: string, holder: string, label: string, words: string[], snippet: string, now: number, liveMs: number, threshold: number): (Holder & {score: number}) | null {
    let best: (Holder & {score: number}) | null = null;
    if (words.length >= MIN_STEMS) {
      const rows = this.db.prepare('SELECT holder,label,stems,snippet,at FROM sessions WHERE repo=? AND at>=? AND holder<>?').all(repo, now - liveMs, holder) as any[];
      for (const row of rows) {
        const other = String(row.stems).split(' ').filter(Boolean);
        if (other.length < MIN_STEMS) continue;
        const score = jaccard(words, other);
        if (score >= threshold && (!best || score > best.score)) best = {holder: row.holder, label: row.label, at: Number(row.at), snippet: row.snippet, score};
      }
    }
    this.db.prepare('INSERT INTO sessions(holder,repo,label,stems,snippet,at) VALUES(?,?,?,?,?,?) ON CONFLICT(holder) DO UPDATE SET repo=excluded.repo,label=excluded.label,stems=excluded.stems,snippet=excluded.snippet,at=excluded.at')
      .run(holder, repo, label, words.join(' '), snippet, now);
    return best;
  }
  // A write of a repository file: live other holders that wrote the same file in another work tree.
  wrote(repo: string, path: string, tree: string, holder: string, label: string, now: number, liveMs: number): Holder[] {
    const rows = this.db.prepare('SELECT holder,label,at FROM files WHERE repo=? AND path=? AND holder<>? AND tree<>? AND at>=?')
      .all(repo, path, holder, tree, now - liveMs) as any[];
    this.db.prepare('INSERT INTO files(repo,path,holder,tree,label,at) VALUES(?,?,?,?,?,?) ON CONFLICT(repo,path,holder) DO UPDATE SET tree=excluded.tree,label=excluded.label,at=excluded.at')
      .run(repo, path, holder, tree, label, now);
    return rows.map(row => ({holder: row.holder, label: row.label, at: Number(row.at)}));
  }
  // Liveness: one statement per table.
  touch(holder: string, now: number) {
    for (const table of ['claims', 'sessions', 'files']) this.db.prepare('UPDATE ' + table + ' SET at=? WHERE holder=?').run(now, holder);
  }
  // A chat title the platform sent later (Claude Code UserPromptSubmit `session_title`, kept for Stop) names the chat in notices.
  rename(holder: string, label: string) {
    for (const table of ['claims', 'sessions', 'files']) this.db.prepare('UPDATE ' + table + ' SET label=? WHERE holder=?').run(label, holder);
  }
  // A handoff successor continues its predecessor's topics (K2).
  inherit(from: string, to: string, label: string, now: number) {
    transaction(this.db, () => {
      this.db.prepare('UPDATE claims SET holder=?,label=?,at=? WHERE holder=?').run(to, label, now, from);
      this.db.prepare('UPDATE files SET holder=?,label=?,at=? WHERE holder=? AND NOT EXISTS (SELECT 1 FROM files f WHERE f.repo=files.repo AND f.path=files.path AND f.holder=?)').run(to, label, now, from, to);
      this.db.prepare('UPDATE sessions SET holder=?,label=?,at=? WHERE holder=? AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.holder=?)').run(to, label, now, from, to);
      this.db.prepare('DELETE FROM sessions WHERE holder=?').run(from);
      this.db.prepare('DELETE FROM files WHERE holder=?').run(from);
    });
  }
}
// The long-lived hook server keeps one connection per root; a one-shot hook opens and closes.
const OPEN = new Map<string, Topics>();
export function withTopics<T>(root: string, keep: boolean, action: (topics: Topics) => T): T {
  if (keep) {
    let topics = OPEN.get(root);
    if (!topics) { topics = new Topics(root); OPEN.set(root, topics); }
    return action(topics);
  }
  const topics = new Topics(root);
  try { return action(topics); } finally { topics.close(); }
}
// Repository-relative path of a written file, or null outside a work tree.
export function repositoryFile(target: string): {repo: string; tree: string; path: string} | null {
  const tree = treeOf(dirname(target));
  if (!tree) return null;
  const path = relative(tree, target).replace(/\\/g, '/');
  if (!path || path.startsWith('..') || isAbsolute(path)) return null;
  return {repo: repositoryOf(tree), tree: resolve(tree).toLowerCase(), path: process.platform === 'win32' ? path.toLowerCase() : path};
}
